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

"""The Azure Data Factory (ADF) source profile.

How DataHub's Azure Data Factory source maps to the ETL category:

  Azure Data Factory           DataHub                      Knowledge Catalog
  subscription scope           no entity; the recipe's      instance
                               `platform_instance` (and     (`SUBSCRIPTION`)
                               `subscription_id` for FQNs)
  data factory                 container, sub-type          container
                               `Data Factory`               (`DATA_FACTORY`)
  pipeline                     dataFlow                     pipeline
                                                            (`PIPELINE`)
  activity                     dataJob                      task (native
                                                            `activity_type`)
  pipeline or activity run     dataProcessInstance          `run-summary` on
                                                            the pipeline/task

Data factories are stable containers keyed by factory name (globally unique in
Azure). Pipelines are keyed by pipeline name (ADF treats a rename as a new
object), and mutable ADF folders are stored in `pipeline.folderPath`. Activities
use the exact `activity_type` reported by ADF (such as `Copy` or `Delete`) as
`nativeType` rather than DataHub's display subtype labels.

Synthetic factory descriptions (`"Azure Data Factory: <name>"`), pipeline
`annotations` (which can carry user emails), run parameters (`param:*`), and
free-text run error messages (`message`, `error`) are omitted. Historical runs
whose pipeline or activity is no longer present in the extraction are skipped.
"""

from collections.abc import Mapping, Sequence
import dataclasses
import json
import re
import types
from typing import Any

from kc_connector.categories import etl
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.profiles import etl_common

_FACTORY_SUB_TYPE = "Data Factory"
_FACTORY_PROPERTIES = (
    "resource_group",
    "provisioning_state",
    "azure_resource_id",
)
_PIPELINE_PROPERTIES = ("concurrency", "azure_resource_id")
_ACTIVITY_PROPERTIES = ("calls_pipeline", "child_first_activity")
_RESOURCE_GROUP_RE = re.compile(r"/resourceGroups/([^/]+)/", re.IGNORECASE)
_UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
)
_MAX_TRANSFORM_BYTES = 100 * 1024
_TRANSFORM_WRAPPER_BYTES = len(
    json.dumps(
        {
            "data": {
                "language": "DATA_FLOW_SCRIPT",
                "code": "",
                "truncated": False,
            }
        },
        ensure_ascii=False,
    ).encode("utf-8")
)
_MAX_TRANSFORM_JSON_CODE_BYTES = (
    import_items.MAX_ASPECT_BYTES - _TRANSFORM_WRAPPER_BYTES
)
_MAX_TIMESTAMP_MS = 253_402_300_799_999

_RUN_STATUS = types.MappingProxyType({
    "Succeeded": "SUCCESS",
    "Failed": "FAILURE",
    "Cancelled": "SKIPPED",
    "Canceled": "SKIPPED",
    "Cancelling": "RUNNING",
    "Canceling": "RUNNING",
    "InProgress": "RUNNING",
    "Queued": "RUNNING",
})


class AzureDataFactoryProfile(model.Profile):
  """DataHub's `azure-data-factory` source."""

  source_type = "azure-data-factory"
  platform = "azure-data-factory"
  category = etl.MAPPING
  levels = (etl.INSTANCE, etl.CONTAINER, etl.PIPELINE, etl.TASK)
  entry_source_system = "AZURE_DATA_FACTORY"
  properties_system = "AZURE_DATA_FACTORY"
  # Knowledge Catalog's `azure_data_factory` system:
  #   azure_data_factory:subscription:{subscriptionId}
  #   azure_data_factory:factory:{subscriptionId}.{resourceGroup}.{factoryName}
  #   azure_data_factory:pipeline:{subscriptionId}.{resourceGroup}.{factoryName}.{pipelineName}
  #   azure_data_factory:activity:{subscriptionId}.{resourceGroup}.{factoryName}.{pipelineName}.{activityName}
  fqn_system = "azure_data_factory"
  fqn_subtypes = types.MappingProxyType({
      etl.INSTANCE: "subscription",
      etl.CONTAINER: "factory",
      etl.PIPELINE: "pipeline",
      etl.TASK: "activity",
  })
  key_setting = "platform_instance"
  recipe_settings = ("platform_instance", "subscription_id", "resource_group")
  printable_settings = ("env", "credential.authentication_method")
  recipe_rules = (
      model.RecipeRule(
          setting="include_lineage",
          allowed=(True,),
          required=False,
          reason=(
              "without it the extractor drops activity dataset inputs and"
              " outputs"
          ),
      ),
  )
  normal_warnings = (
      model.WarningRule(
          title="Unmapped Linked Service Type",
          message=(
              "Lineage skipped for dataset using unsupported linked service"
              " type."
          ),
          meaning=(
              "the extractor does not map that permanently unsupported linked"
              " service type (for example GoogleBigQueryV2); edges for that"
              " linked service are left out while any supported side of"
              " task-io is still written (overwriting prior task-io on that"
              " task)"
          ),
      ),
      model.WarningRule(
          title="Failed to Fetch Execution History",
          message="Unable to retrieve pipeline runs.",
          meaning=(
              "execution history for a factory could not be read; run-summary"
              " is left out and Knowledge Catalog keeps the last value"
          ),
      ),
  )
  aspects_read = frozenset({
      "container",
      "containerProperties",
      "dataFlowInfo",
      "dataJobInfo",
      "dataJobInputOutput",
      "dataProcessInstanceProperties",
      "dataProcessInstanceRelationships",
      "dataProcessInstanceRunEvent",
      "dataTransformLogic",
      "subTypes",
  })
  instance_less_entity_types = frozenset({"dataset"})

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    raw_sub = settings.get("subscription_id")
    sub_id = raw_sub.strip().lower() if isinstance(raw_sub, str) else ""
    if not _UUID_RE.fullmatch(sub_id):
      sub_id = ""
    return model.SourceObject(
        level=etl.INSTANCE,
        name=key,
        native_type="SUBSCRIPTION",
        properties={},
        fqn_name=sub_id or None,
        omit_fqn=not sub_id,
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    raw_rg = settings.get("resource_group")
    default_rg = (
        raw_rg.strip() if isinstance(raw_rg, str) and raw_rg.strip() else None
    )
    flow_urns = {e.urn for e in entities if e.entity_type == "dataFlow"}
    job_urns = {e.urn for e in entities if e.entity_type == "dataJob"}
    runs_by_tpl, skipped, problems = _collect_runs(
        entities, flow_urns | job_urns
    )
    objects: list[model.SourceObject] = []
    for entity in entities:
      if entity.entity_type == "dataProcessInstance":
        continue
      elif entity.entity_type == "container":
        result = _factory(entity, default_rg)
      elif entity.entity_type == "dataFlow":
        result = _pipeline(entity, runs_by_tpl.get(entity.urn, ()))
      elif entity.entity_type == "dataJob":
        result = _activity(entity, job_urns, runs_by_tpl.get(entity.urn, ()))
      elif entity.entity_type == "dataset":
        result = model.Skipped(
            entity.urn, "dataset read or written by an activity, in task-io"
        )
      else:
        result = model.Problem(
            entity.urn,
            f"entities of type {entity.entity_type!r} are not known to come"
            " from the Azure Data Factory extractor",
        )
      if isinstance(result, model.SourceObject):
        objects.append(result)
      elif isinstance(result, model.Skipped):
        skipped.append(result)
      else:
        problems.append(result)
    return model.Conversion(tuple(objects), tuple(skipped), tuple(problems))


@dataclasses.dataclass(frozen=True)
class _Run:
  status: str
  native_status: str | None
  start_ms: int | None
  end_ms: int | None

  @property
  def sort_key(self) -> tuple[int, int]:
    primary = self.end_ms if self.end_ms is not None else self.start_ms
    return (
        primary if primary is not None else -1,
        self.end_ms if self.end_ms is not None else -1,
    )


def _valid_timestamp_ms(value: Any) -> int | None:
  if model.is_whole_number(value) and 0 <= value <= _MAX_TIMESTAMP_MS:
    return value
  return None


def _collect_runs(
    entities: Sequence[model.Entity], known_templates: set[str]
) -> tuple[dict[str, list[_Run]], list[model.Skipped], list[model.Problem]]:
  """Groups pipeline and activity runs by parent template URN."""
  by_tpl: dict[str, list[_Run]] = {}
  skipped: list[model.Skipped] = []
  problems: list[model.Problem] = []
  for entity in entities:
    if entity.entity_type != "dataProcessInstance":
      continue
    template = entity.aspects.get("dataProcessInstanceRelationships", {}).get(
        "parentTemplate"
    )
    if not isinstance(template, str) or template not in known_templates:
      skipped.append(
          model.Skipped(
              entity.urn,
              "historical run for a pipeline or activity not in the extraction",
          )
      )
      continue
    props = entity.aspects.get("dataProcessInstanceProperties", {})
    custom = etl_common.custom_properties(props)
    event = entity.aspects.get("dataProcessInstanceRunEvent", {})
    created = props.get("created", {})
    start_ms = _valid_timestamp_ms(
        created.get("time") if isinstance(created, dict) else None
    )
    event_status = event.get("status")
    event_ms = _valid_timestamp_ms(event.get("timestampMillis"))
    if start_ms is None and event_status == "STARTED" and event_ms is not None:
      start_ms = event_ms
    native = custom.get("status")
    if native:
      mapped = _RUN_STATUS.get(native, "OTHER")
    elif event_status == "COMPLETE":
      result = event.get("result", {})
      rtype = result.get("type") if isinstance(result, dict) else None
      native = (
          result.get("nativeResultType") if isinstance(result, dict) else None
      )
      mapped = rtype if rtype in ("SUCCESS", "FAILURE", "SKIPPED") else "OTHER"
    elif event_status == "STARTED":
      mapped = "RUNNING"
    else:
      problems.append(
          model.Problem(entity.urn, "the run has no status or run event")
      )
      continue
    end_ms = (
        event_ms
        if mapped != "RUNNING"
        and event_status == "COMPLETE"
        and event_ms is not None
        else None
    )
    by_tpl.setdefault(template, []).append(
        _Run(
            mapped,
            native if isinstance(native, str) and native else None,
            start_ms,
            end_ms,
        )
    )
    skipped.append(
        model.Skipped(entity.urn, "run, recorded in the object's run-summary")
    )
  return by_tpl, skipped, problems


def _summarize_runs(runs: Sequence[_Run]) -> Mapping[str, Any]:
  """Builds the `run-summary` aspect payload for one pipeline or activity."""
  latest = max(runs, key=lambda r: r.sort_key)
  summary: dict[str, Any] = {"lastRunStatus": latest.status}
  if latest.native_status:
    summary["nativeLastRunStatus"] = latest.native_status
  if latest.start_ms is not None:
    summary["lastRunStartTime"] = etl_common.timestamp(latest.start_ms)
  if latest.end_ms is not None:
    summary["lastRunEndTime"] = etl_common.timestamp(latest.end_ms)
  if (
      latest.start_ms is not None
      and latest.end_ms is not None
      and latest.end_ms >= latest.start_ms
  ):
    summary["lastRunDurationMs"] = latest.end_ms - latest.start_ms
  success_times = [
      r.end_ms
      for r in runs
      if r.status == "SUCCESS" and r.end_ms is not None
  ]
  if success_times:
    summary["lastSuccessfulRunTime"] = etl_common.timestamp(max(success_times))
  summary["runsInExtraction"] = len(runs)
  summary["failedRunsInExtraction"] = sum(
      1 for r in runs if r.status == "FAILURE"
  )
  return summary


def _resource_group(
    custom: Mapping[str, str], default_rg: str | None
) -> str | None:
  raw_rg = custom.get("resource_group")
  if isinstance(raw_rg, str) and raw_rg.strip():
    return raw_rg.strip()
  resource_id = custom.get("azure_resource_id", "")
  match = _RESOURCE_GROUP_RE.search(resource_id)
  if match:
    return match.group(1)
  return default_rg


def _factory(
    entity: model.Entity, default_rg: str | None
) -> model.SourceObject | model.Problem:
  """Maps a Data Factory container."""
  sub_types = entity.aspects.get("subTypes", {}).get("typeNames")
  if sub_types != [_FACTORY_SUB_TYPE]:
    return model.Problem(
        entity.urn,
        f"the container has sub-types {sub_types!r}; the Azure Data Factory"
        f" extractor is known to emit only [{_FACTORY_SUB_TYPE!r}]",
    )
  props = entity.aspects.get("containerProperties", {})
  name = props.get("name")
  if not isinstance(name, str) or not name:
    return model.Problem(entity.urn, "the data factory has no name")
  custom = etl_common.custom_properties(props)
  rg = _resource_group(custom, default_rg)
  properties = {
      key: custom[key] for key in _FACTORY_PROPERTIES if custom.get(key)
  }
  tags = sorted(
      (
          {"tagKey": key[4:], "tagValue": value}
          for key, value in custom.items()
          if key.startswith("tag:") and key[4:]
      ),
      key=lambda item: (item["tagKey"], item["tagValue"]),
  )
  aspects: dict[str, Mapping[str, Any]] = {}
  if tags:
    aspects[etl.BUSINESS_TAGS_ASPECT] = {"tags": tags}
  raw_desc = props.get("description")
  description = None
  if (
      isinstance(raw_desc, str)
      and raw_desc
      and raw_desc != f"Azure Data Factory: {name}"
  ):
    description = raw_desc
  return model.SourceObject(
      level=etl.CONTAINER,
      name=name,
      native_type="DATA_FACTORY",
      properties=properties,
      urn=entity.urn,
      aspects=aspects,
      description=description,
      region=custom.get("location") or None,
      fqn_segments=(rg, name) if rg else None,
      omit_fqn=not rg,
  )


def _pipeline(
    entity: model.Entity, runs: Sequence[_Run]
) -> model.SourceObject | model.Problem:
  """Maps an ADF pipeline dataFlow."""
  info = entity.aspects.get("dataFlowInfo", {})
  name = info.get("name")
  if not isinstance(name, str) or not name:
    return model.Problem(entity.urn, "the pipeline has no name")
  parent_urn = entity.aspects.get("container", {}).get("container")
  if not isinstance(parent_urn, str) or not parent_urn:
    parent_urn = None
  custom = etl_common.custom_properties(info)
  # `annotations` can contain user emails and is intentionally omitted.
  properties = {
      key: custom[key] for key in _PIPELINE_PROPERTIES if custom.get(key)
  }
  pipeline: dict[str, Any] = {}
  if custom.get("folder"):
    pipeline["folderPath"] = custom["folder"]
  url = etl_common.external_url(info.get("externalUrl"))
  if url:
    pipeline["externalUrl"] = url
  aspects: dict[str, Mapping[str, Any]] = {etl.PIPELINE_ASPECT: pipeline}
  raw_triggers = custom.get("triggers", "")
  triggers = [t.strip() for t in raw_triggers.split(",") if t.strip()]
  if triggers:
    aspects[etl.SCHEDULE_ASPECT] = {"triggers": triggers}
  if runs:
    aspects[etl.RUN_SUMMARY_ASPECT] = _summarize_runs(runs)
  return model.SourceObject(
      level=etl.PIPELINE,
      name=name,
      native_type="PIPELINE",
      properties=properties,
      urn=entity.urn,
      parent_urn=parent_urn,
      aspects=aspects,
      description=info.get("description") or None,
      omit_fqn=parent_urn is None,
  )


def _fits_transform_budget(code: str) -> bool:
  raw_bytes = len(code.encode("utf-8"))
  if raw_bytes > _MAX_TRANSFORM_BYTES:
    return False
  json_code_bytes = len(json.dumps(code, ensure_ascii=False).encode("utf-8")) - 2
  return json_code_bytes <= _MAX_TRANSFORM_JSON_CODE_BYTES


def _transform_logic(aspect: Mapping[str, Any]) -> Mapping[str, Any] | None:
  """Extracts the first transform script, capped by raw and serialized size."""
  transforms = aspect.get("transforms")
  if not isinstance(transforms, list):
    return None
  for item in transforms:
    if not isinstance(item, dict):
      continue
    stmt = item.get("queryStatement")
    if not isinstance(stmt, dict):
      continue
    value = stmt.get("value")
    if not isinstance(value, str) or not value:
      continue
    # Slice before encoding so oversized scripts never allocate unbounded bytes,
    # and drop any lone surrogates before JSON serialization.
    exceeded = len(value) > _MAX_TRANSFORM_BYTES
    sanitized = (
        value[:_MAX_TRANSFORM_BYTES]
        .encode("utf-8", errors="ignore")
        .decode("utf-8")
    )
    if not sanitized:
      continue
    if not exceeded and _fits_transform_budget(sanitized):
      return {
          "language": "DATA_FLOW_SCRIPT",
          "code": sanitized,
          "truncated": False,
      }
    lo, hi = 0, len(sanitized)
    while lo < hi:
      mid = (lo + hi + 1) // 2
      if _fits_transform_budget(sanitized[:mid]):
        lo = mid
      else:
        hi = mid - 1
    return {
        "language": "DATA_FLOW_SCRIPT",
        "code": sanitized[:lo],
        "truncated": exceeded or lo < len(sanitized),
    }
  return None


def _activity(
    entity: model.Entity, known_job_urns: set[str], runs: Sequence[_Run]
) -> model.SourceObject | model.Problem:
  """Maps an ADF activity dataJob."""
  info = entity.aspects.get("dataJobInfo", {})
  name = info.get("name")
  flow_urn = info.get("flowUrn")
  if not isinstance(name, str) or not name:
    return model.Problem(entity.urn, "the activity has no name")
  if not isinstance(flow_urn, str) or not flow_urn:
    return model.Problem(entity.urn, "the activity names no pipeline")
  custom = etl_common.custom_properties(info)
  native_type = custom.get("activity_type") or "ACTIVITY"
  properties = {
      key: custom[key] for key in _ACTIVITY_PROPERTIES if custom.get(key)
  }
  aspects: dict[str, Mapping[str, Any]] = {}
  if "dataJobInputOutput" in entity.aspects:
    raw_io = entity.aspects["dataJobInputOutput"]
    raw_upstreams = raw_io.get("inputDatajobs")
    upstream = list(
        dict.fromkeys(
            u
            for u in (
                raw_upstreams if isinstance(raw_upstreams, list) else ()
            )
            if isinstance(u, str) and u in known_job_urns and u != entity.urn
        )
    )
    if upstream:
      filtered_io = {**raw_io, "inputDatajobs": upstream}
      io_data = etl_common.task_io(filtered_io, with_depends_on=True)
    else:
      io_data = etl_common.task_io(raw_io, with_depends_on=False)
    if io_data:
      aspects[etl.TASK_IO_ASPECT] = io_data
  if "dataTransformLogic" in entity.aspects:
    logic = _transform_logic(entity.aspects["dataTransformLogic"])
    if logic is not None:
      aspects[etl.TRANSFORM_LOGIC_ASPECT] = logic
  if runs:
    aspects[etl.RUN_SUMMARY_ASPECT] = _summarize_runs(runs)
  return model.SourceObject(
      level=etl.TASK,
      name=name,
      native_type=native_type,
      properties=properties,
      urn=entity.urn,
      parent_urn=flow_urn,
      aspects=aspects,
      description=info.get("description") or None,
  )
