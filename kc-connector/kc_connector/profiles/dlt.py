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

"""The dlt source profile.

How DataHub's dlt source maps to the ETL category:

  dlt                          DataHub                      Knowledge Catalog
  environment that runs the    no entity; the recipe's      instance
  pipelines                    `platform_instance`
  pipeline                     dataFlow, sub-type           pipeline
                               `dlt Pipeline`
  destination table, child     dataJob, sub-type            task
  tables too                   `dlt Resource`
  load in `_dlt_loads`         dataProcessInstance (only    the pipeline's
                               with include_run_history)    `run-summary`

dlt is a library: the pipelines of an environment have no common server, so
the instance is only what the operator names in the recipe. A pipeline is
identified by its name, a task by the name of its destination table; both are
names that dlt itself uses as identifiers.

DataHub reads a load of `_dlt_loads` as one run of the whole pipeline: the run
names a job (`{pipeline}`, `{schema name}`) that is not one of the tables. It
writes the time that dlt recorded the load as both the start and the end of
the run, so the run summary has an end time and no start time or duration.
A run that failed before dlt committed a load is not in `_dlt_loads`, and so
not in the run summary.
"""

from collections.abc import Mapping, Sequence
import dataclasses
import types
from typing import Any

from kc_connector.categories import etl
from kc_connector.core import model
from kc_connector.profiles import etl_common

_PIPELINE_SUB_TYPE = "dlt Pipeline"
_TABLE_SUB_TYPE = "dlt Resource"

# Facts about a pipeline and a table that dlt reports, by the name dlt gives
# them. The paths of the pipeline's folders on the machine that ran the
# extraction are not facts about the pipeline and are not read.
_PIPELINE_PROPERTIES = ("destination", "dataset_name")
_TABLE_PROPERTIES = (
    "write_disposition",
    "schema_name",
    "resource_name",
    "parent_table",
)

# DataHub's result of a run -> `run-summary.lastRunStatus`. DataHub maps
# dlt's load status 0 to SUCCESS and every other status to FAILURE.
_RUN_STATUS = types.MappingProxyType({
    "SUCCESS": "SUCCESS",
    "FAILURE": "FAILURE",
    "SKIPPED": "SKIPPED",
})


class DltProfile(model.Profile):
  """DataHub's `dlt` source."""

  source_type = "dlt"
  platform = "dlt"
  category = etl.MAPPING
  # A pipeline is right below the instance: there are no containers.
  levels = (etl.INSTANCE, etl.PIPELINE, etl.TASK)
  entry_source_system = "DLT"
  properties_system = "DLT"
  # Knowledge Catalog's `dlt` system: `dlt:instance:{instance}`,
  # `dlt:pipeline:{instance}.{pipeline}` and
  # `dlt:resource:{instance}.{pipeline}.{table}`.
  fqn_system = "dlt"
  fqn_subtypes = types.MappingProxyType({
      etl.INSTANCE: "instance",
      etl.PIPELINE: "pipeline",
      etl.TASK: "resource",
  })
  key_setting = "platform_instance"
  recipe_settings = ("platform_instance",)
  # DataHub quotes the folder of the pipelines in its messages, and `env` in
  # its identifiers. Neither is a secret, and neither is written to an entry.
  printable_settings = ("pipelines_dir", "env")
  recipe_rules = (
      model.RecipeRule(
          setting="include_lineage",
          allowed=(True,),
          required=False,
          reason=(
              "without it the extractor reports no destination table for any"
              " task, which the import would record as a task that writes"
              " nothing"
          ),
      ),
  )
  normal_warnings = (
      model.WarningRule(
          title="Run history query failed",
          message=(
              "Exception while querying _dlt_loads. Check destination"
              " credentials and see logs."
          ),
          meaning=(
              "the loads of a pipeline could not be read from its"
              " destination; the pipeline's run summary is left out and"
              " Knowledge Catalog keeps its last value"
          ),
      ),
      model.WarningRule(
          title="Run history unavailable",
          message="dlt package is not installed. Install with: pip install dlt",
          meaning=(
              "no loads were read; the run summaries are left out and"
              " Knowledge Catalog keeps their last values"
          ),
      ),
  )
  aspects_read = frozenset({
      "dataFlowInfo",
      "dataJobInfo",
      "dataJobInputOutput",
      "subTypes",
      "dataProcessInstanceProperties",
      "dataProcessInstanceRelationships",
      "dataProcessInstanceRunEvent",
  })

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    return model.SourceObject(
        level=etl.INSTANCE, name=key, native_type="INSTANCE", properties={}
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    flows = [e for e in entities if e.entity_type == "dataFlow"]
    runs_by_flow, skipped, problems = _runs(entities, {e.urn for e in flows})
    objects: list[model.SourceObject] = []
    for entity in entities:
      if entity.entity_type == "dataFlow":
        result = _pipeline(entity, runs_by_flow.get(entity.urn, ()))
      elif entity.entity_type == "dataJob":
        result = _table(entity)
      elif entity.entity_type == "dataProcessInstance":
        continue
      else:
        result = model.Problem(
            entity.urn,
            f"entities of type {entity.entity_type!r} are not known to come"
            " from the dlt extractor",
        )
      if isinstance(result, model.SourceObject):
        objects.append(result)
      else:
        problems.append(result)
    return model.Conversion(tuple(objects), tuple(skipped), tuple(problems))


@dataclasses.dataclass(frozen=True)
class _Run:
  """What DataHub says about one load.

  Attributes:
    result: DataHub's result of the run. None if the run has not ended.
    ended_ms: When the run ended, in milliseconds since 1970. None if it has not
      ended.
  """

  result: str | None
  ended_ms: int | None


def _runs(
    entities: Sequence[model.Entity], flow_urns: set[str]
) -> tuple[dict[str, list[_Run]], list[model.Skipped], list[model.Problem]]:
  """Reads the runs and groups them by the URN of their pipeline."""
  runs_by_flow: dict[str, list[_Run]] = {}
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
    if flow is None:
      problems.append(
          model.Problem(
              entity.urn, "the run belongs to no pipeline of the output"
          )
      )
      continue
    event = entity.aspects.get("dataProcessInstanceRunEvent") or {}
    status = event.get("status")
    time_ms = event.get("timestampMillis")
    if status not in ("STARTED", "COMPLETE") or not model.is_whole_number(
        time_ms
    ):
      problems.append(
          model.Problem(entity.urn, "the run has no status and time")
      )
      continue
    if status == "COMPLETE":
      result = (event.get("result") or {}).get("type")
      if not isinstance(result, str):
        problems.append(model.Problem(entity.urn, "the run has no result"))
        continue
      run = _Run(result, time_ms)
    else:
      run = _Run(None, None)
    runs_by_flow.setdefault(flow, []).append(run)
    skipped.append(
        model.Skipped(
            entity.urn, "load, recorded in the pipeline's run summary"
        )
    )
  return runs_by_flow, skipped, problems


def _pipeline(
    entity: model.Entity, runs: Sequence[_Run]
) -> model.SourceObject | model.Problem:
  """Maps a dataFlow to a pipeline."""
  sub_types = (entity.aspects.get("subTypes") or {}).get("typeNames")
  if sub_types != [_PIPELINE_SUB_TYPE]:
    return model.Problem(
        entity.urn,
        f"the dataFlow has sub-types {sub_types!r}; the dlt extractor is known"
        f" to emit only [{_PIPELINE_SUB_TYPE!r}]",
    )
  info = entity.aspects.get("dataFlowInfo") or {}
  name = info.get("name")
  if not isinstance(name, str) or not name:
    return model.Problem(entity.urn, "the dataFlow has no name or an empty one")
  custom = etl_common.custom_properties(info)
  properties = {
      key: custom[key] for key in _PIPELINE_PROPERTIES if custom.get(key)
  }
  pipeline: dict[str, Any] = {}
  if custom.get("destination"):
    destination = {"system": custom["destination"]}
    if custom.get("dataset_name"):
      destination["name"] = custom["dataset_name"]
    pipeline["destinations"] = [destination]
  aspects: dict[str, Mapping[str, Any]] = {etl.PIPELINE_ASPECT: pipeline}
  if runs:
    aspects[etl.RUN_SUMMARY_ASPECT] = _run_summary(runs)
  return model.SourceObject(
      level=etl.PIPELINE,
      name=name,
      native_type="PIPELINE",
      properties=properties,
      urn=entity.urn,
      aspects=aspects,
      description=info.get("description") or None,
  )


def _run_summary(runs: Sequence[_Run]) -> Mapping[str, Any]:
  """Summarizes the loads of one pipeline that DataHub returned."""
  ended = [run for run in runs if run.ended_ms is not None]
  summary: dict[str, Any] = {}
  if len(ended) < len(runs):
    # A load that has not ended is the latest one.
    summary["lastRunStatus"] = "RUNNING"
  elif ended:
    last = max(ended, key=lambda run: run.ended_ms)
    summary["lastRunStatus"] = _RUN_STATUS.get(last.result, "OTHER")
    summary["lastRunEndTime"] = etl_common.timestamp(last.ended_ms)
  successful = [run.ended_ms for run in ended if run.result == "SUCCESS"]
  if successful:
    summary["lastSuccessfulRunTime"] = etl_common.timestamp(max(successful))
  summary["runsInExtraction"] = len(runs)
  summary["failedRunsInExtraction"] = sum(
      1 for run in ended if run.result == "FAILURE"
  )
  return summary


def _table(entity: model.Entity) -> model.SourceObject | model.Problem:
  """Maps a dataJob to the task that loads one destination table."""
  sub_types = (entity.aspects.get("subTypes") or {}).get("typeNames")
  if sub_types != [_TABLE_SUB_TYPE]:
    return model.Problem(
        entity.urn,
        f"the dataJob has sub-types {sub_types!r}; the dlt extractor is known"
        f" to emit only [{_TABLE_SUB_TYPE!r}]",
    )
  info = entity.aspects.get("dataJobInfo") or {}
  name = info.get("name")
  flow_urn = info.get("flowUrn")
  if not isinstance(name, str) or not name:
    return model.Problem(entity.urn, "the dataJob has no name or an empty one")
  if not isinstance(flow_urn, str) or not flow_urn:
    return model.Problem(entity.urn, "the dataJob names no pipeline")
  custom = etl_common.custom_properties(info)
  properties = {
      key: custom[key] for key in _TABLE_PROPERTIES if custom.get(key)
  }
  aspects: dict[str, Mapping[str, Any]] = {}
  io = entity.aspects.get("dataJobInputOutput")
  if isinstance(io, dict):
    # dlt reports no order between the tables of a pipeline.
    task_io = etl_common.task_io(io, with_depends_on=False)
    # An empty aspect says nothing: it is left out, so that Knowledge Catalog
    # keeps nothing in its place.
    if task_io:
      aspects[etl.TASK_IO_ASPECT] = task_io
  return model.SourceObject(
      level=etl.TASK,
      name=name,
      # dlt reports no type for the job that loads a table, so the task gets
      # the coarse kind.
      native_type="RESOURCE",
      properties=properties,
      urn=entity.urn,
      parent_urn=flow_urn,
      aspects=aspects,
      description=info.get("description") or None,
  )
