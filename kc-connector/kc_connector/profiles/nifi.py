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

"""The Apache NiFi source profile.

How DataHub's NiFi source maps to the ETL category:

  NiFi                         DataHub                      Knowledge Catalog
  NiFi instance or cluster     no entity; the recipe's      instance
                               `site_name`
  root process group (the      dataFlow                     pipeline
  whole flow)
  processor or remote port     dataJob                      task
  process group                a name in browsePathsV2      task property
                                                            `processGroupPath`
  file or bucket read or       dataset                      listed in the
  written                                                   task's `task-io`

DataHub's NiFi source has no setting for a platform instance. The instance is
named by the recipe's `site_name`, which DataHub uses only to name the
datasets of remote ports. The fully qualified names use the host and port of
the recipe's `site_url`, as NiFi's lineage producers do.

The pipeline and the tasks are identified by the IDs that NiFi gives the root
process group and the components, which stay the same when a component is
renamed or moved to another process group. Process groups can be moved, so
they are not entries; their names are recorded on the tasks.

DataHub keeps only the processors that it knows to read or write data outside
NiFi (the SFTP and S3 ones) and remote ports. Every other processor, port and
funnel is left out, and the connections through them are joined, so a task
depends on the nearest upstream task that DataHub kept.
"""

from collections.abc import Mapping, Sequence
import re
import types
from typing import Any

from kc_connector.categories import etl
from kc_connector.core import model
from kc_connector.profiles import dataset_fqn
from kc_connector.profiles import etl_common

# The kind of a component, as DataHub labels it -> as NiFi names it.
_COMPONENT_KINDS = types.MappingProxyType({
    "NIFI_PROCESSOR": "PROCESSOR",
    "NIFI_REMOTE_INPUT_PORT": "REMOTE_INPUT_PORT",
    "NIFI_REMOTE_OUTPUT_PORT": "REMOTE_OUTPUT_PORT",
})

# Scheduling facts of a processor, under NiFi's names. The configured
# properties of a processor are not copied: they can hold host names, user
# names and other connection details.
_PROCESSOR_PROPERTIES = (
    "schedulingPeriod",
    "schedulingStrategy",
    "executionNode",
    "concurrentlySchedulableTaskCount",
)
# NiFi's facts about the instance, as DataHub reports them on the flow.
_FLOW_PROPERTIES = ("version", "clustered")

# The IDs in DataHub's identifiers of the flow and of a component. NiFi's IDs
# are UUIDs.
_UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
_ENV = dataset_fqn.ENV_PATTERN
_FLOW_URN_RE = re.compile(rf"urn:li:dataFlow:\(nifi,({_UUID}),{_ENV}\)")
_JOB_URN_RE = re.compile(
    rf"urn:li:dataJob:\((urn:li:dataFlow:\(nifi,{_UUID},{_ENV}\)),({_UUID})\)"
)


class NifiProfile(model.Profile):
  """DataHub's `nifi` source."""

  source_type = "nifi"
  platform = "nifi"
  category = etl.MAPPING
  # The flow is right below the instance: process groups are not containers.
  levels = (etl.INSTANCE, etl.PIPELINE, etl.TASK)
  entry_source_system = "NIFI"
  properties_system = "NIFI"
  # Knowledge Catalog's `nifi` system: `nifi:instance:{host}`,
  # `nifi:flow:{host}.{root process group ID}` and
  # `nifi:component:{host}.{root process group ID}.{component ID}`.
  fqn_system = "nifi"
  fqn_subtypes = types.MappingProxyType({
      etl.INSTANCE: "instance",
      etl.PIPELINE: "flow",
      etl.TASK: "component",
  })
  key_setting = "site_name"
  recipe_settings = ("site_name", "site_url")
  printable_settings = ("env",)
  recipe_rules = (
      model.RecipeRule(
          setting="incremental_lineage",
          allowed=(False,),
          required=True,
          reason=(
              "otherwise the extractor writes the inputs and outputs of tasks"
              " as changes to earlier values, which the connector cannot read"
          ),
      ),
      model.RecipeRule(
          setting="emit_process_group_as_container",
          allowed=(False,),
          required=False,
          reason=(
              "process groups can be moved, so they are recorded on the tasks"
              " and are not entries"
          ),
      ),
  )
  normal_warnings = (
      model.WarningRule(
          title=None,
          message=(
              "Dropping NiFi Processor from lineage view: likely an Ingress or"
              " Egress node not currently supported in DataHub"
          ),
          meaning=(
              "a processor whose name starts with Get, List, Fetch or Put is"
              " of a type that the extractor does not model; like every"
              " processor of such a type, it is not imported"
          ),
      ),
  )
  aspects_read = frozenset({
      "dataFlowInfo",
      "dataJobInfo",
      "dataJobInputOutput",
      "browsePathsV2",
  })
  instance_less_entity_types = frozenset({"dataFlow", "dataJob", "dataset"})

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    return model.SourceObject(
        level=etl.INSTANCE,
        name=key,
        native_type="INSTANCE",
        properties={},
        fqn_name=etl_common.host(settings.get("site_url")),
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    objects: list[model.SourceObject] = []
    skipped: list[model.Skipped] = []
    problems: list[model.Problem] = []
    for entity in entities:
      if entity.entity_type == "dataFlow":
        result = _flow(entity)
      elif entity.entity_type == "dataJob":
        result = _component(entity)
      elif entity.entity_type == "dataset":
        result = model.Skipped(
            entity.urn, "dataset read or written by a task, listed in task-io"
        )
      else:
        result = model.Problem(
            entity.urn,
            f"entities of type {entity.entity_type!r} are not known to come"
            " from the NiFi extractor",
        )
      if isinstance(result, model.SourceObject):
        objects.append(result)
      elif isinstance(result, model.Skipped):
        skipped.append(result)
      else:
        problems.append(result)
    return model.Conversion(tuple(objects), tuple(skipped), tuple(problems))


def _flow(entity: model.Entity) -> model.SourceObject | model.Problem:
  """Maps the dataFlow of the root process group to a pipeline."""
  match = _FLOW_URN_RE.fullmatch(entity.urn)
  if not match:
    return model.Problem(
        entity.urn, "the dataFlow does not name the root process group's ID"
    )
  info = entity.aspects.get("dataFlowInfo") or {}
  name = info.get("name")
  if not isinstance(name, str) or not name:
    return model.Problem(entity.urn, "the dataFlow has no name or an empty one")
  custom = etl_common.custom_properties(info)
  pipeline = {}
  url = etl_common.external_url(info.get("externalUrl"))
  if url:
    pipeline["externalUrl"] = url
  return model.SourceObject(
      level=etl.PIPELINE,
      name=match.group(1),
      display_name=name,
      native_type="ROOT_PROCESS_GROUP",
      properties={
          key: custom[key] for key in _FLOW_PROPERTIES if key in custom
      },
      urn=entity.urn,
      aspects={etl.PIPELINE_ASPECT: pipeline},
      description=info.get("description") or None,
  )


def _component(entity: model.Entity) -> model.SourceObject | model.Problem:
  """Maps a dataJob to a processor or a remote port."""
  match = _JOB_URN_RE.fullmatch(entity.urn)
  if not match:
    return model.Problem(
        entity.urn, "the dataJob does not name its flow and component ID"
    )
  info = entity.aspects.get("dataJobInfo") or {}
  name = info.get("name")
  if not isinstance(name, str) or not name:
    return model.Problem(entity.urn, "the dataJob has no name or an empty one")
  label = info.get("type")
  label = label.get("string") if isinstance(label, dict) else label
  if label not in _COMPONENT_KINDS:
    return model.Problem(
        entity.urn,
        f"the dataJob has the type {label!r}; the NiFi extractor is known to"
        f" emit only {sorted(_COMPONENT_KINDS)}",
    )
  custom = etl_common.custom_properties(info)
  properties = {
      key: custom[key] for key in _PROCESSOR_PROPERTIES if key in custom
  }
  if custom.get("last_event_time") not in (None, "", "None"):
    # The time of the latest provenance event of the component in NiFi, which
    # the extractor writes as Python prints a time. For a component without
    # provenance events it writes "None", which is not a time.
    properties["lastProvenanceEventTime"] = etl_common.rfc3339(
        custom["last_event_time"]
    )
  url = etl_common.external_url(info.get("externalUrl"))
  if url:
    properties["externalUrl"] = url
  try:
    path = _process_group_path(
        entity.aspects.get("browsePathsV2"), match.group(1)
    )
  except ValueError as e:
    return model.Problem(entity.urn, str(e))
  if path:
    properties["processGroupPath"] = path
  aspects: dict[str, Mapping[str, Any]] = {}
  # The extractor finds the files and buckets of a component only in its
  # provenance events of the last `provenance_days`. Without any event, it
  # reports none, which does not mean that the component reads or writes
  # nothing: `task-io` is then left out, and Knowledge Catalog keeps the last
  # one, rather than replacing the lists with none.
  if (
      "dataJobInputOutput" in entity.aspects
      and "lastProvenanceEventTime" in properties
  ):
    task_io = etl_common.task_io(
        entity.aspects.get("dataJobInputOutput") or {}, with_depends_on=True
    )
    if task_io:
      aspects[etl.TASK_IO_ASPECT] = task_io
  return model.SourceObject(
      level=etl.TASK,
      name=match.group(2),
      display_name=name,
      native_type=_COMPONENT_KINDS[label],
      properties=properties,
      urn=entity.urn,
      parent_urn=match.group(1),
      aspects=aspects,
      description=info.get("description") or None,
  )


def _process_group_path(browse_paths: Any, flow_urn: str) -> str | None:
  """Returns the names of the process groups that hold a component.

  Args:
    browse_paths: DataHub's `browsePathsV2` aspect of the component: the flow,
      then one entry per process group, outermost first.
    flow_urn: URN of the component's flow.

  Returns:
    The names joined by `/`. None if the component is in the root process
    group, or if the aspect is missing.

  Raises:
    ValueError: The aspect has another form.
  """
  if browse_paths is None:
    return None
  path = browse_paths.get("path") if isinstance(browse_paths, dict) else None
  if (
      not isinstance(path, list)
      or not path
      or not isinstance(path[0], dict)
      or path[0].get("urn") != flow_urn
  ):
    raise ValueError("the dataJob's browse path does not start at its flow")
  names = []
  for step in path[1:]:
    if (
        not isinstance(step, dict)
        or "urn" in step
        or not isinstance(step.get("id"), str)
    ):
      raise ValueError(
          "the dataJob's browse path holds more than the names of process"
          " groups"
      )
    names.append(step["id"])
  return "/".join(names) or None
