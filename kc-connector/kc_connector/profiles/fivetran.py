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

"""The Fivetran source profile.

How DataHub's Fivetran source maps to the ETL category:

  Fivetran                     DataHub                      Knowledge Catalog
  account                      no entity; the recipe's      instance
                               `platform_instance` (and     (`ACCOUNT`)
                               optional `account_id`)
  connector                    dataFlow + connector-level   pipeline
                               dataJob (folded in)          (`CONNECTOR`)
  table sync                   per-table dataJob            task (`TABLE_SYNC`)
  sync run                     dataProcessInstance          `run-summary` on
                                                            the pipeline

Fivetran has no stable container level, so pipelines sit directly under the
instance (`instance/{platform_instance}/pipelines/{connector_id}`). The entry ID
uses the immutable `connector_id`, while `displayName` and
`entrySource.resource`
use the connector's readable name.

The extractor puts all connector metadata (`connector_id`, `connector_type`,
`paused`, `sync_frequency`, `destination_id`, `source.*`, `destination.*`) on a
connector-level `dataJob` whose job ID equals `connector_id`, and attaches sync
runs (`dataProcessInstance`) to that job. This profile folds that metadata and
those runs onto the `etl-pipeline` and skips the connector-level `dataJob` so it
does not appear as a redundant task.

Ownership aspects (which carry user emails) and extractor-only environment keys
(`source.env`, `destination.env`) are omitted. The extractor writes the literal
`"fivetran"` as `nativeResultType` on every sync run event; that placeholder is
not copied into `run-summary.nativeLastRunStatus`.
"""

from collections.abc import Mapping, Sequence
import dataclasses
import types
from typing import Any

from kc_connector.categories import etl
from kc_connector.core import model
from kc_connector.profiles import etl_common

_PIPELINE_PROPERTIES = (
    "connector_id",
    "source.database",
    "destination.database",
)
_PAUSED_STATE = types.MappingProxyType({
    "false": ("ACTIVE", "paused=false"),
    "true": ("PAUSED", "paused=true"),
})
_RUN_RESULT_MAP = types.MappingProxyType({
    "SUCCESS": "SUCCESS",
    "FAILURE": "FAILURE",
    "SKIPPED": "SKIPPED",
    "UP_FOR_RETRY": "RUNNING",
    "CLIENT_TIMEOUT_EXIT": "FAILURE",
    "UNKNOWN": "OTHER",
})


class FivetranProfile(model.Profile):
  """DataHub's `fivetran` source."""

  source_type = "fivetran"
  platform = "fivetran"
  category = etl.MAPPING
  levels = (etl.INSTANCE, etl.PIPELINE, etl.TASK)
  entry_source_system = "FIVETRAN"
  properties_system = "FIVETRAN"
  # Knowledge Catalog's `fivetran` system:
  #   fivetran:account:{accountId}
  #   fivetran:connection:{connectionId}
  #   fivetran:table_sync:{connectionId}.{schema}.{table}
  # `connection` and `table_sync` do not include `{accountId}`, so each uses an
  # explicit `FqnForm` and omitting `account_id` suppresses only the account's
  # own FQN.
  fqn_system = "fivetran"
  fqn_subtypes = types.MappingProxyType({
      etl.INSTANCE: "account",
      etl.PIPELINE: "connection",
      etl.TASK: "table_sync",
  })
  key_setting = "platform_instance"
  recipe_settings = (
      "platform_instance",
      "account_id",
      "include_column_lineage",
  )
  connector_only_settings = ("account_id",)
  printable_settings = ("env", "log_source", "api_config.base_url")
  recipe_rules = (
      model.RecipeRule(
          setting="include_column_lineage",
          allowed=(True, False),
          required=False,
          reason=(
              "the connector reads include_column_lineage to decide whether to"
              " omit empty fineGrainedLineages; write an unquoted YAML boolean"
          ),
      ),
  )
  # Keep normal_warnings empty: accepting `Table lineage truncated` (or
  # `Fivetran connector table lineage truncated` in REST mode) would let a FULL
  # sync delete table-sync entries beyond max_table_lineage_per_connector.
  normal_warnings = ()
  aspects_read = frozenset({
      "dataFlowInfo",
      "dataJobInfo",
      "dataJobInputOutput",
      "dataProcessInstanceProperties",
      "dataProcessInstanceRelationships",
      "dataProcessInstanceRunEvent",
  })
  instance_less_entity_types = frozenset({"dataset"})

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    raw_account = settings.get("account_id")
    account_id = raw_account.strip() if isinstance(raw_account, str) else ""
    return model.SourceObject(
        level=etl.INSTANCE,
        name=key,
        native_type="ACCOUNT",
        properties={},
        fqn_name=account_id or None,
        omit_own_fqn=not account_id,
    )

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    platform_instance = settings.get("platform_instance")
    instance_prefix = (
        f"{platform_instance}."
        if isinstance(platform_instance, str) and platform_instance
        else ""
    )
    flows = {e.urn: e for e in entities if e.entity_type == "dataFlow"}
    connector_jobs_by_flow: dict[str, model.Entity] = {}
    connector_job_to_flow: dict[str, str] = {}
    table_jobs: list[model.Entity] = []
    skipped: list[model.Skipped] = []
    problems: list[model.Problem] = []

    for entity in entities:
      if entity.entity_type != "dataJob":
        continue
      info = entity.aspects.get("dataJobInfo", {})
      flow_urn = info.get("flowUrn")
      if not isinstance(flow_urn, str) or flow_urn not in flows:
        problems.append(
            model.Problem(
                entity.urn, "the job names no extracted Fivetran connector"
            )
        )
        continue
      custom = etl_common.custom_properties(info)
      job_id = _job_id_from_urn(entity.urn, flow_urn)
      connector_id = custom.get("connector_id") or _connector_id_from_flow_urn(
          flow_urn, instance_prefix
      )
      is_table_sync = bool(
          custom.get("source_table") or custom.get("destination_table")
      )
      if not is_table_sync and connector_id and job_id == connector_id:
        connector_jobs_by_flow[flow_urn] = entity
        connector_job_to_flow[entity.urn] = flow_urn
        skipped.append(
            model.Skipped(
                entity.urn,
                "connector-level job, folded into the connector pipeline",
            )
        )
      elif is_table_sync:
        table_jobs.append(entity)
      else:
        problems.append(
            model.Problem(
                entity.urn,
                "the job is neither a connector-level job nor a table sync",
            )
        )

    known_targets = set(flows) | {j.urn for j in table_jobs}
    runs_by_target, dpi_skipped, dpi_problems = _collect_runs(
        entities, known_targets, connector_job_to_flow
    )
    skipped.extend(dpi_skipped)
    problems.extend(dpi_problems)

    objects: list[model.SourceObject] = []
    flow_connector_ids: dict[str, str] = {}
    for entity in entities:
      if entity.entity_type == "dataFlow":
        conn_job = connector_jobs_by_flow.get(entity.urn)
        result, conn_id = _connector(
            entity,
            conn_job,
            instance_prefix,
            runs_by_target.get(entity.urn, ()),
        )
        if isinstance(result, model.SourceObject) and conn_id:
          objects.append(result)
          flow_connector_ids[entity.urn] = conn_id
        elif isinstance(result, model.Problem):
          problems.append(result)
      elif entity.entity_type == "dataset":
        skipped.append(
            model.Skipped(
                entity.urn,
                "dataset read or written by a table sync, in task-io",
            )
        )
      elif entity.entity_type not in ("dataJob", "dataProcessInstance"):
        problems.append(
            model.Problem(
                entity.urn,
                f"entities of type {entity.entity_type!r} are not known to come"
                " from the Fivetran extractor",
            )
        )

    include_column_lineage = settings.get("include_column_lineage", True) is True
    for entity in table_jobs:
      flow_urn = entity.aspects.get("dataJobInfo", {}).get("flowUrn", "")
      conn_id = flow_connector_ids.get(flow_urn)
      if not conn_id:
        continue
      result = _table_sync(
          entity,
          flow_urn,
          conn_id,
          runs_by_target.get(entity.urn, ()),
          include_column_lineage=include_column_lineage,
      )
      if isinstance(result, model.SourceObject):
        objects.append(result)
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
    return (self.start_ms or self.end_ms or 0, self.end_ms or 0)


def _job_id_from_urn(urn: str, flow_urn: str) -> str:
  prefix = f"urn:li:dataJob:({flow_urn},"
  if urn.startswith(prefix) and urn.endswith(")"):
    return urn[len(prefix) : -1]
  return ""


def _connector_id_from_flow_urn(flow_urn: str, instance_prefix: str) -> str:
  prefix = "urn:li:dataFlow:("
  if not flow_urn.startswith(prefix) or not flow_urn.endswith(")"):
    return ""
  parts = flow_urn[len(prefix) : -1].split(",")
  if len(parts) != 3:
    return ""
  flow_id = parts[1]
  if instance_prefix and flow_id.startswith(instance_prefix):
    return flow_id[len(instance_prefix) :]
  return flow_id


def _collect_runs(
    entities: Sequence[model.Entity],
    known_targets: set[str],
    connector_job_to_flow: Mapping[str, str],
) -> tuple[dict[str, list[_Run]], list[model.Skipped], list[model.Problem]]:
  """Groups sync runs by their target pipeline or table-sync URN."""
  by_target: dict[str, list[_Run]] = {}
  skipped: list[model.Skipped] = []
  problems: list[model.Problem] = []
  for entity in entities:
    if entity.entity_type != "dataProcessInstance":
      continue
    template = entity.aspects.get("dataProcessInstanceRelationships", {}).get(
        "parentTemplate"
    )
    if isinstance(template, str) and template in connector_job_to_flow:
      target = connector_job_to_flow[template]
    elif isinstance(template, str) and template in known_targets:
      target = template
    else:
      problems.append(
          model.Problem(
              entity.urn,
              "the sync run belongs to no extracted Fivetran connector or table"
              " sync",
          )
      )
      continue
    props = entity.aspects.get("dataProcessInstanceProperties", {})
    event = entity.aspects.get("dataProcessInstanceRunEvent", {})
    created = props.get("created", {})
    start_ms = created.get("time") if isinstance(created, dict) else None
    if not model.is_whole_number(start_ms):
      start_ms = None
    event_status = event.get("status")
    event_ms = event.get("timestampMillis")
    native: str | None = None
    if event_status == "COMPLETE":
      result = event.get("result", {})
      rtype = result.get("type") if isinstance(result, dict) else None
      raw_native = (
          result.get("nativeResultType") if isinstance(result, dict) else None
      )
      # The Fivetran extractor writes the constant "fivetran" instead of the
      # source status (for example FAILURE_WITH_TASK); omit that placeholder.
      if (
          isinstance(raw_native, str)
          and raw_native
          and raw_native != "fivetran"
      ):
        native = raw_native
      mapped = (
          _RUN_RESULT_MAP.get(rtype, "OTHER")
          if isinstance(rtype, str)
          else "OTHER"
      )
    elif event_status == "STARTED":
      mapped = "RUNNING"
    else:
      problems.append(
          model.Problem(entity.urn, "the sync run has no run event status")
      )
      continue
    end_ms = (
        event_ms
        if event_status == "COMPLETE"
        and mapped != "RUNNING"
        and model.is_whole_number(event_ms)
        else None
    )
    if (
        start_ms is None
        and event_status == "STARTED"
        and model.is_whole_number(event_ms)
    ):
      start_ms = event_ms
    by_target.setdefault(target, []).append(
        _Run(mapped, native, start_ms, end_ms)
    )
    skipped.append(
        model.Skipped(
            entity.urn, "sync run, recorded in the object's run-summary"
        )
    )
  return by_target, skipped, problems


def _summarize_runs(runs: Sequence[_Run]) -> Mapping[str, Any]:
  """Builds the `run-summary` aspect payload for one connector or task."""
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
      r.end_ms if r.end_ms is not None else r.start_ms
      for r in runs
      if r.status == "SUCCESS"
      and (r.end_ms is not None or r.start_ms is not None)
  ]
  if success_times:
    summary["lastSuccessfulRunTime"] = etl_common.timestamp(max(success_times))
  summary["runsInExtraction"] = len(runs)
  summary["failedRunsInExtraction"] = sum(
      1 for r in runs if r.status == "FAILURE"
  )
  return summary


def _connector(
    entity: model.Entity,
    conn_job: model.Entity | None,
    instance_prefix: str,
    runs: Sequence[_Run],
) -> tuple[model.SourceObject | model.Problem, str | None]:
  """Maps a Fivetran connector dataFlow (plus its folded connector-level job)."""
  info = entity.aspects.get("dataFlowInfo", {})
  job_info = conn_job.aspects.get("dataJobInfo", {}) if conn_job else {}
  custom = {
      **etl_common.custom_properties(info),
      **etl_common.custom_properties(job_info),
  }
  connector_id = custom.get("connector_id") or _connector_id_from_flow_urn(
      entity.urn, instance_prefix
  )
  if not connector_id:
    return (
        model.Problem(entity.urn, "the connector has no connector_id"),
        None,
    )
  raw_name = info.get("name") or job_info.get("name")
  display_name = raw_name if isinstance(raw_name, str) and raw_name else None
  properties = {
      key: custom[key] for key in _PIPELINE_PROPERTIES if custom.get(key)
  }

  pipeline: dict[str, Any] = {}
  paused = (custom.get("paused") or "").strip()
  if paused and paused.lower() != "none":
    mapped = _PAUSED_STATE.get(paused.lower())
    if mapped is not None:
      pipeline["state"], pipeline["nativeState"] = mapped
    else:
      pipeline["state"] = "OTHER"
      pipeline["nativeState"] = f"paused={paused}"
  url = etl_common.external_url(
      info.get("externalUrl")
  ) or etl_common.external_url(job_info.get("externalUrl"))
  if url:
    pipeline["externalUrl"] = url
  source_system = custom.get("source.platform") or custom.get("connector_type")
  if source_system:
    src: dict[str, str] = {"system": source_system}
    if custom.get("connector_type"):
      src["connectorType"] = custom["connector_type"]
    src_instance = custom.get("source.platform_instance")
    if src_instance:
      src["platformInstance"] = src_instance
    pipeline["sources"] = [src]
  dest_system = custom.get("destination.platform")
  if dest_system:
    dst: dict[str, str] = {"system": dest_system}
    if custom.get("destination_id"):
      dst["name"] = custom["destination_id"]
    dst_instance = custom.get("destination.platform_instance")
    if dst_instance:
      dst["platformInstance"] = dst_instance
    pipeline["destinations"] = [dst]

  aspects: dict[str, Mapping[str, Any]] = {etl.PIPELINE_ASPECT: pipeline}
  raw_freq = custom.get("sync_frequency", "").strip()
  if raw_freq.isascii() and raw_freq.isdigit():
    minutes = int(raw_freq)
    if minutes > 0:
      aspects[etl.SCHEDULE_ASPECT] = {
          "scheduleType": "INTERVAL",
          "intervalMinutes": minutes,
      }
  if runs:
    aspects[etl.RUN_SUMMARY_ASPECT] = _summarize_runs(runs)

  raw_desc = info.get("description") or job_info.get("description")
  description = raw_desc if isinstance(raw_desc, str) and raw_desc else None

  return (
      model.SourceObject(
          level=etl.PIPELINE,
          name=connector_id,
          display_name=display_name,
          native_type="CONNECTOR",
          properties=properties,
          urn=entity.urn,
          aspects=aspects,
          description=description,
          fqn=model.FqnForm("fivetran", (connector_id,), "connection"),
      ),
      connector_id,
  )


def _table_sync(
    entity: model.Entity,
    flow_urn: str,
    connector_id: str,
    runs: Sequence[_Run],
    include_column_lineage: bool = True,
) -> model.SourceObject | model.Problem:
  """Maps a per-table Fivetran sync dataJob."""
  info = entity.aspects.get("dataJobInfo", {})
  custom = etl_common.custom_properties(info)
  job_id = _job_id_from_urn(entity.urn, flow_urn)
  if not job_id:
    return model.Problem(entity.urn, "the table sync URN has no job ID")
  prefix = f"{connector_id}."
  name = job_id[len(prefix) :] if job_id.startswith(prefix) else job_id
  if not name:
    name = job_id
  raw_display = info.get("name")
  display_name = (
      raw_display if isinstance(raw_display, str) and raw_display else None
  )
  source_table = custom.get("source_table", "")
  dest_table = custom.get("destination_table", "")
  properties: dict[str, str] = {}
  if source_table:
    properties["source_table"] = source_table
  if dest_table:
    properties["destination_table"] = dest_table

  fqn: model.FqnForm | None = None
  omit_own_fqn = True
  parts = source_table.split(".") if source_table else []
  if len(parts) == 2 and parts[0] and parts[1]:
    fqn = model.FqnForm(
        "fivetran", (connector_id, parts[0], parts[1]), "table_sync"
    )
    omit_own_fqn = False

  aspects: dict[str, Mapping[str, Any]] = {}
  if "dataJobInputOutput" in entity.aspects:
    raw_io = dict(entity.aspects["dataJobInputOutput"])
    # The extractor returns `fineGrainedLineages: []` when column lineage is
    # disabled or when the input or output dataset is unresolved; drop the key
    # so `etl_common.task_io` does not overwrite with a false `0`.
    has_inputs = bool(
        raw_io.get("inputDatasets") or raw_io.get("inputDatasetEdges")
    )
    has_outputs = bool(
        raw_io.get("outputDatasets") or raw_io.get("outputDatasetEdges")
    )
    if not include_column_lineage or (
        not raw_io.get("fineGrainedLineages")
        and not (has_inputs and has_outputs)
    ):
      raw_io.pop("fineGrainedLineages", None)
    io_data = etl_common.task_io(raw_io, with_depends_on=False)
    if io_data:
      aspects[etl.TASK_IO_ASPECT] = io_data
  if runs:
    aspects[etl.RUN_SUMMARY_ASPECT] = _summarize_runs(runs)

  raw_desc = info.get("description")
  description = raw_desc if isinstance(raw_desc, str) and raw_desc else None

  return model.SourceObject(
      level=etl.TASK,
      name=name,
      display_name=display_name,
      native_type="TABLE_SYNC",
      properties=properties,
      urn=entity.urn,
      parent_urn=flow_urn,
      aspects=aspects,
      description=description,
      fqn=fqn,
      omit_own_fqn=omit_own_fqn,
  )
