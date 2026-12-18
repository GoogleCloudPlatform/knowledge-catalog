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

"""The Apache Flink source profile.

How DataHub's Flink source maps to the ETL category:

  Flink                        DataHub                      Knowledge Catalog
  cluster (JobManager)         no entity; the recipe's      instance
                               `platform_instance`
  job                          dataFlow                     pipeline
  vertex of the job graph      dataJob (with                task
                               `operator_granularity:
                               vertex`)
  current execution            dataProcessInstance          the job's
                                                            `run-summary`
  Kafka topic read or written  dataset                      listed in the
                                                            task's `task-io`

A job is identified by its name, as the extractor identifies it: a job that is
resubmitted gets a new Flink job ID and keeps its entries. A vertex is
identified by the ID that Flink derives from the job graph; it stays the same
while the job's topology stays the same. A vertex is shown with the names of
the operators that Flink chained into it.

DataHub reads the topics of Kafka sources and sinks from the names of the
DataStream operators (`KafkaSource-{topic}`, `KafkaSink-{topic}`). It doesn't
report the Kafka cluster, so no `kafka:` name of a topic can be built: `task-io`
lists the topics by DataHub's URNs. DataHub reports no upstream vertex of a
vertex either, so `task-io` has no `dependsOn`.
"""

from collections.abc import Mapping, Sequence
import re
import types
from typing import Any

from kc_connector.categories import etl
from kc_connector.core import model
from kc_connector.profiles import dataset_fqn
from kc_connector.profiles import etl_common

# Facts about a job that Flink reports, under the names in DataHub's output.
# `duration_ms` of a running job changes on every run, and `start_time` is the
# start of the current execution, which the run summary holds.
_JOB_PROPERTIES = (
    "flink_job_id",
    "flink_version",
    "state_backend",
    "checkpoint_interval_ms",
    "checkpoint_mode",
    "externalized_checkpoints",
)
_VERTEX_PROPERTIES = ("parallelism",)

# A job's state as Flink reports it -> `pipeline.state`.
_JOB_STATES = types.MappingProxyType({
    "RUNNING": "RUNNING",
    "FAILED": "FAILED",
    "FAILING": "FAILED",
    "SUSPENDED": "PAUSED",
})
# The state of an execution as Flink reports it -> `run-summary.lastRunStatus`.
_RUN_STATUS = types.MappingProxyType({
    "RUNNING": "RUNNING",
    "FINISHED": "SUCCESS",
    "FAILED": "FAILURE",
})
_FINISHED_STATES = frozenset({"FINISHED", "FAILED", "CANCELED"})

_FLOW_URN_RE = re.compile(
    rf"urn:li:dataFlow:\(flink,(?:[^,]+\.)?([^,]+),{dataset_fqn.ENV_PATTERN}\)"
)
_BREAK = "<br/>"
_TREE_PREFIX_RE = re.compile(r"^[\s+\-]*")


class FlinkProfile(model.Profile):
  """DataHub's `flink` source."""

  source_type = "flink"
  platform = "flink"
  category = etl.MAPPING
  # A job is right below the cluster: there are no containers.
  levels = (etl.INSTANCE, etl.PIPELINE, etl.TASK)
  entry_source_system = "FLINK"
  properties_system = "FLINK"
  # Knowledge Catalog's `flink` system: `flink:cluster:{host}`,
  # `flink:job:{host}.{job}` and `flink:vertex:{host}.{job}.{vertex ID}`.
  fqn_system = "flink"
  fqn_subtypes = types.MappingProxyType({
      etl.INSTANCE: "cluster",
      etl.PIPELINE: "job",
      etl.TASK: "vertex",
  })
  key_setting = "platform_instance"
  recipe_settings = ("platform_instance", "connection.rest_api_url")
  printable_settings = ("env",)
  recipe_rules = (
      model.RecipeRule(
          setting="operator_granularity",
          allowed=("vertex",),
          required=True,
          reason=(
              "the tasks of a job are its vertices; with `job` the extractor"
              " writes one made-up job per job"
          ),
      ),
      model.RecipeRule(
          setting="include_lineage",
          allowed=(True,),
          required=False,
          reason=(
              "without it the extractor reports no topic for any vertex, which"
              " the import would record as a vertex that reads nothing"
          ),
      ),
  )
  normal_warnings = (
      model.WarningRule(
          title="Failed to build run history",
          message="DPI construction failed. Job metadata was still emitted.",
          meaning=(
              "a job's current execution could not be read; its run summary is"
              " left out and Knowledge Catalog keeps the last value"
          ),
      ),
  )
  aspects_read = frozenset({
      "dataFlowInfo",
      "dataJobInfo",
      "dataJobInputOutput",
      "dataProcessInstanceProperties",
      "dataProcessInstanceRelationships",
      "dataProcessInstanceRunEvent",
  })
  # The topics that jobs read and write carry no platform instance.
  instance_less_entity_types = frozenset({"dataset"})

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    return model.SourceObject(
        level=etl.INSTANCE,
        name=key,
        native_type="CLUSTER",
        properties={},
        fqn_name=etl_common.host(settings.get("connection.rest_api_url")),
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    flows = {e.urn for e in entities if e.entity_type == "dataFlow"}
    runs_by_flow, skipped, problems = _runs(entities, flows)
    objects: list[model.SourceObject] = []
    for entity in entities:
      if entity.entity_type == "dataFlow":
        result = _job(entity, runs_by_flow.get(entity.urn))
      elif entity.entity_type == "dataJob":
        result = _vertex(entity)
      elif entity.entity_type == "dataset":
        result = model.Skipped(
            entity.urn, "topic read or written by a task, listed in task-io"
        )
      elif entity.entity_type == "dataProcessInstance":
        continue
      else:
        result = model.Problem(
            entity.urn,
            f"entities of type {entity.entity_type!r} are not known to come"
            " from the Flink extractor",
        )
      if isinstance(result, model.SourceObject):
        objects.append(result)
      elif isinstance(result, model.Skipped):
        skipped.append(result)
      else:
        problems.append(result)
    return model.Conversion(tuple(objects), tuple(skipped), tuple(problems))


def _runs(
    entities: Sequence[model.Entity], flow_urns: set[str]
) -> tuple[
    dict[str, Mapping[str, Any]], list[model.Skipped], list[model.Problem]
]:
  """Reads the current execution of each job, by the URN of its job."""
  runs: dict[str, Mapping[str, Any]] = {}
  skipped: list[model.Skipped] = []
  problems: list[model.Problem] = []
  for entity in entities:
    if entity.entity_type != "dataProcessInstance":
      continue
    template = (
        entity.aspects.get("dataProcessInstanceRelationships") or {}
    ).get("parentTemplate")
    flow = next(
        (
            urn
            for urn in flow_urns
            if isinstance(template, str)
            and template.startswith(f"urn:li:dataJob:({urn},")
        ),
        None,
    )
    if flow is None or flow in runs:
      problems.append(
          model.Problem(
              entity.urn,
              "the execution belongs to no job of the output, or the job has"
              " more than one",
          )
      )
      continue
    summary = _run_summary(entity)
    if isinstance(summary, str):
      problems.append(model.Problem(entity.urn, summary))
      continue
    runs[flow] = summary
    skipped.append(
        model.Skipped(
            entity.urn, "execution, recorded in the job's run summary"
        )
    )
  return runs, skipped, problems


def _run_summary(entity: model.Entity) -> Mapping[str, Any] | str:
  """Summarizes a job's current execution, or says what is wrong with it."""
  started = entity.aspects.get("dataProcessInstanceProperties") or {}
  created = (started.get("created") or {}).get("time")
  state = etl_common.custom_properties(started).get("job_state")
  event = entity.aspects.get("dataProcessInstanceRunEvent") or {}
  if not model.is_whole_number(created) or not isinstance(state, str):
    return "the execution has no start time or state"
  summary: dict[str, Any] = {
      "lastRunStatus": _RUN_STATUS.get(state, "OTHER"),
      "nativeLastRunStatus": state,
      "lastRunStartTime": etl_common.timestamp(created),
  }
  ended = event.get("timestampMillis")
  # An end before the start (clocks that differ, or a run event of another
  # execution) gives no end time and no duration rather than a negative one.
  if (
      event.get("status") == "COMPLETE"
      and state in _FINISHED_STATES
      and model.is_whole_number(ended)
      and ended >= created
  ):
    summary["lastRunEndTime"] = etl_common.timestamp(ended)
    summary["lastRunDurationMs"] = ended - created
    if state == "FINISHED":
      summary["lastSuccessfulRunTime"] = etl_common.timestamp(ended)
  summary["runsInExtraction"] = 1
  summary["failedRunsInExtraction"] = 1 if state == "FAILED" else 0
  return summary


def _job(
    entity: model.Entity, run: Mapping[str, Any] | None
) -> model.SourceObject | model.Problem:
  """Maps a dataFlow to a pipeline."""
  info = entity.aspects.get("dataFlowInfo") or {}
  name = info.get("name")
  if not isinstance(name, str) or not name:
    return model.Problem(entity.urn, "the dataFlow has no name or an empty one")
  custom = etl_common.custom_properties(info)
  pipeline: dict[str, Any] = {}
  state = custom.get("job_state")
  if state:
    pipeline["state"] = _JOB_STATES.get(state, "OTHER")
    pipeline["nativeState"] = state
  url = etl_common.external_url(info.get("externalUrl"))
  if url:
    pipeline["externalUrl"] = url
  aspects: dict[str, Mapping[str, Any]] = {etl.PIPELINE_ASPECT: pipeline}
  if run is not None:
    aspects[etl.RUN_SUMMARY_ASPECT] = run
  return model.SourceObject(
      level=etl.PIPELINE,
      name=name,
      native_type="JOB",
      properties={
          key: custom[key] for key in _JOB_PROPERTIES if custom.get(key)
      },
      urn=entity.urn,
      aspects=aspects,
      # The extractor writes the same text, "Flink job", for every job; it is
      # not a description of the job.
  )


def _vertex(entity: model.Entity) -> model.SourceObject | model.Problem:
  """Maps a dataJob to a vertex of its job."""
  info = entity.aspects.get("dataJobInfo", {})
  flow_urn = info.get("flowUrn")
  custom = etl_common.custom_properties(info)
  vertex_id = custom.get("vertex_id")
  operators = _operator_names(custom.get("operator_description"))
  if not isinstance(flow_urn, str) or not _FLOW_URN_RE.fullmatch(flow_urn):
    return model.Problem(entity.urn, "the dataJob names no Flink job")
  if not vertex_id:
    return model.Problem(entity.urn, "the dataJob names no vertex")
  if not operators:
    return model.Problem(entity.urn, "the dataJob names no operators")
  properties = {
      key: custom[key] for key in _VERTEX_PROPERTIES if custom.get(key)
  }
  properties["operators"] = "\n".join(operators)
  aspects: dict[str, Mapping[str, Any]] = {}
  # An aspect with no topic and no count says nothing: it is not written.
  task_io = etl_common.task_io(
      entity.aspects.get("dataJobInputOutput") or {}, with_depends_on=False
  )
  if task_io:
    aspects[etl.TASK_IO_ASPECT] = task_io
  return model.SourceObject(
      level=etl.TASK,
      name=vertex_id,
      display_name=" -> ".join(operators),
      # Flink gives a vertex no type of its own.
      native_type="VERTEX",
      properties=properties,
      urn=entity.urn,
      parent_urn=flow_urn,
      aspects=aspects,
  )


def _operator_names(description: Any) -> list[str]:
  """Returns the names of the operators that Flink chained into a vertex."""
  if not isinstance(description, str):
    return []
  names = []
  for line in description.split(_BREAK):
    name = _TREE_PREFIX_RE.sub("", line).strip()
    if name:
      names.append(name)
  return names
