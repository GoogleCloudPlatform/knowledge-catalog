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

"""Tests of the Flink profile.

The golden test converts DataHub output that was recorded from a real Flink
1.18.1 cluster running a DataStream job (Kafka topic `orders` -> filter ->
map -> Kafka topic `orders_enriched`, three vertices) with acryl-datahub
1.7.0.17 and compares the import file byte for byte.
"""

from collections.abc import Mapping
import copy
import json
import pathlib
import tempfile
from typing import Any
import unittest

import yaml

import kc_connector
from kc_connector import profiles
from kc_connector.core import errors
from kc_connector.core import gcp
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import run as run_lib
from kc_connector.profiles import flink
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_FLINK_OUTPUT = testing_support.TESTDATA / "flink" / "datahub_output.json"
_FLINK_GOLDEN = testing_support.TESTDATA / "flink" / "kc_import.golden.jsonl"
_FLINK_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "flink",
        "config": {
            "connection": {"rest_api_url": "https://flink.example.com:8081"},
            "platform_instance": "shop-flink",
            "env": "PROD",
            "operator_granularity": "vertex",
            "include_lineage": True,
            "include_run_history": True,
            "stateful_ingestion": {"enabled": False},
        },
    },
}
_ENTRY_GROUP = gcp.EntryGroup(
    testing_support.PROJECT, "us-central1", "etl-flink"
)
_JOB = "instance/shop-flink/pipelines/orders-enrichment"
_SOURCE = f"{_JOB}/tasks/bc764cd8ddf7a0cff126f51c16239658"
_FILTER = f"{_JOB}/tasks/0a448493b4782967b150582570326227"
_SINK = f"{_JOB}/tasks/e70bbd798b564e0a50e10e343f1ac56b"
_PROPERTIES = "dataplex-connector-types.global.source-metadata"
_PIPELINE = "dataplex-connector-types.global.pipeline"
_RUN_SUMMARY = "dataplex-connector-types.global.run-summary"
_TASK_IO = "dataplex-connector-types.global.task-io"


def _recipe() -> dict[str, Any]:
  return copy.deepcopy(dict(_FLINK_RECIPE))


def _run(records, recipe=None):
  """Runs the connector on records.

  Args:
    records: DataHub's output.
    recipe: The recipe. None: the one of the golden test.

  Returns:
    The entries by entry ID and the import file.
  """
  with tempfile.TemporaryDirectory() as folder:
    output = pathlib.Path(folder) / "kc_import.jsonl"
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=_ENTRY_GROUP,
            output=output,
        ),
        testing_support.environment(
            recipe or _recipe(),
            testing_support.FakeDatahub(records),
            testing_support.google_cloud(),
            [],
        ),
    )
    entries = {}
    for line in output.read_text(encoding="utf-8").splitlines():
      entry = json.loads(line)["entry"]
      entries[entry["name"].split("/entries/", 1)[1]] = entry
    return entries, output.read_bytes()


def _records() -> list[dict[str, Any]]:
  return testing_support.records_of(_FLINK_OUTPUT)


def _execution_aspect(records, name: str) -> dict[str, Any]:
  for record in records:
    if record["aspectName"] == name:
      return record
  raise AssertionError(name)


def _with_run_event(records, delta_ms: int, state: str = "FINISHED"):
  """Finishes the execution `delta_ms` after its start."""
  properties = _execution_aspect(records, "dataProcessInstanceProperties")
  properties["aspect"]["json"]["customProperties"]["job_state"] = state
  started = properties["aspect"]["json"]["created"]["time"]
  records.append(
      testing_support.record(
          properties["entityUrn"],
          "dataProcessInstanceRunEvent",
          {
              "timestampMillis": started + delta_ms,
              "status": "COMPLETE",
              "result": {"type": "SUCCESS", "nativeResultType": "flink"},
          },
          run_id=records[0]["systemMetadata"]["runId"],
      )
  )
  return records


class FlinkGoldenTest(unittest.TestCase):

  def test_import_file_equals_the_golden_file(self):
    _, written = _run(_records())

    self.assertEqual(written, _FLINK_GOLDEN.read_bytes())


class FlinkProfileTest(unittest.TestCase):

  def test_job_and_its_vertices(self):
    entries = _run(_records())[0]

    self.assertCountEqual(
        entries, ["instance/shop-flink", _JOB, _SOURCE, _FILTER, _SINK]
    )
    self.assertEqual(
        entries[_SINK]["entrySource"]["displayName"],
        "Tag region -> KafkaSink-orders_enriched: Writer ->"
        " KafkaSink-orders_enriched: Committer",
    )
    self.assertEqual(
        entries[_SOURCE]["fullyQualifiedName"],
        "flink:vertex:`flink.example.com:8081`.orders-enrichment"
        ".bc764cd8ddf7a0cff126f51c16239658",
    )

  def test_job_state_and_current_execution(self):
    job = _run(_records())[0][_JOB]

    self.assertEqual(job["aspects"][_PIPELINE]["data"]["state"], "RUNNING")
    summary = job["aspects"][_RUN_SUMMARY]["data"]
    self.assertEqual(summary["lastRunStatus"], "RUNNING")
    self.assertEqual(summary["nativeLastRunStatus"], "RUNNING")
    self.assertNotIn("lastRunEndTime", summary)
    self.assertEqual(summary["runsInExtraction"], 1)

  def test_moving_and_generated_values_are_not_written(self):
    job = _run(_records())[0][_JOB]

    properties = job["aspects"][_PROPERTIES]["data"]["properties"]
    self.assertNotIn("duration_ms", properties)
    # The extractor writes "Flink job" for every job.
    self.assertNotIn("description", job["entrySource"])

  def test_user_in_the_rest_api_url_is_never_written(self):
    # The extractor builds the job's link from connection.rest_api_url.
    recipe = _recipe()
    recipe["source"]["config"]["connection"][
        "rest_api_url"
    ] = "https://reader:secret@flink.example.com:8081"
    records = _records()
    for record in records:
      info = record["aspect"]["json"]
      if record["aspectName"] in ("dataFlowInfo", "dataJobInfo"):
        info["externalUrl"] = info["externalUrl"].replace(
            "https://", "https://reader:secret@"
        )

    entries = _run(records, recipe=recipe)[0]

    self.assertNotIn("secret", json.dumps(entries))
    self.assertTrue(
        entries[_JOB]["aspects"][_PIPELINE]["data"]["externalUrl"].startswith(
            "https://flink.example.com:8081/#/jobs/"
        )
    )

  def test_unsafe_external_url_scheme_is_dropped(self):
    records = _records()
    for record in records:
      if record["aspectName"] == "dataFlowInfo":
        record["aspect"]["json"]["externalUrl"] = "javascript:alert(1)"

    entries = _run(records)[0]

    self.assertNotIn("externalUrl", entries[_JOB]["aspects"][_PIPELINE]["data"])

  def test_topics_are_listed_on_the_vertices_that_use_them(self):
    entries = _run(_records())[0]

    # DataHub names no Kafka cluster, so the topics keep DataHub's URNs.
    self.assertEqual(
        entries[_SOURCE]["aspects"][_TASK_IO]["data"],
        {
            "inputs": [{
                "fullyQualifiedName": (
                    "urn:li:dataset:(urn:li:dataPlatform:kafka,orders,PROD)"
                ),
                "system": "kafka",
                "name": "orders",
            }]
        },
    )
    self.assertEqual(
        entries[_SINK]["aspects"][_TASK_IO]["data"],
        {
            "outputs": [{
                "fullyQualifiedName": (
                    "urn:li:dataset:(urn:li:dataPlatform:kafka,orders_enriched,PROD)"
                ),
                "system": "kafka",
                "name": "orders_enriched",
            }]
        },
    )
    # The extractor reports no inputs or outputs for the filter vertex.
    self.assertNotIn(_TASK_IO, entries[_FILTER]["aspects"])

  def test_vertex_with_empty_topic_lists_has_no_task_io(self):
    records = _records()
    for record in records:
      if record["aspectName"] == "dataJobInputOutput" and record[
          "entityUrn"
      ].endswith("bc764cd8ddf7a0cff126f51c16239658)"):
        record["aspect"]["json"] = {"inputDatasets": [], "outputDatasets": []}

    entries = _run(records)[0]

    self.assertNotIn(_TASK_IO, entries[_SOURCE]["aspects"])
    self.assertIn(_TASK_IO, entries[_SINK]["aspects"])

  def test_finished_execution(self):
    records = _records()
    for record in records:
      aspect = record["aspect"]["json"]
      if record["aspectName"] == "dataProcessInstanceProperties":
        aspect["customProperties"]["job_state"] = "FINISHED"
        started = aspect["created"]["time"]
    execution = next(
        r["entityUrn"]
        for r in records
        if r["entityType"] == "dataProcessInstance"
    )
    records.append(
        testing_support.record(
            execution,
            "dataProcessInstanceRunEvent",
            {
                "timestampMillis": started + 5000,
                "status": "COMPLETE",
                "result": {"type": "SUCCESS", "nativeResultType": "flink"},
            },
            run_id=records[0]["systemMetadata"]["runId"],
        )
    )

    summary = _run(records)[0][_JOB]["aspects"][_RUN_SUMMARY]["data"]

    self.assertEqual(summary["lastRunStatus"], "SUCCESS")
    self.assertEqual(summary["lastRunDurationMs"], 5000)
    self.assertEqual(
        summary["lastSuccessfulRunTime"], summary["lastRunEndTime"]
    )

  def test_environment_with_an_underscore(self):
    # DataHub accepts envs such as NON_PROD in the URNs it builds.
    recipe = _recipe()
    recipe["source"]["config"]["env"] = "NON_PROD"
    records = json.loads(json.dumps(_records()).replace(",PROD)", ",NON_PROD)"))

    entries = _run(records, recipe=recipe)[0]

    self.assertCountEqual(
        entries, ["instance/shop-flink", _JOB, _SOURCE, _FILTER, _SINK]
    )

  def test_ipv6_rest_api_url_is_bracketed_in_the_name(self):
    recipe = _recipe()
    recipe["source"]["config"]["connection"][
        "rest_api_url"
    ] = "http://[::1]:8081"

    entries = _run(_records(), recipe=recipe)[0]

    self.assertEqual(
        entries["instance/shop-flink"]["fullyQualifiedName"],
        "flink:cluster:`[::1]:8081`",
    )

  def test_end_before_the_start_gives_no_end_time_and_no_duration(self):
    # A negative duration is never written: the end time and the duration are
    # left out, and the run is still counted.
    records = _with_run_event(_records(), -5000)

    summary = _run(records)[0][_JOB]["aspects"][_RUN_SUMMARY]["data"]

    self.assertEqual(summary["lastRunStatus"], "SUCCESS")
    self.assertNotIn("lastRunEndTime", summary)
    self.assertNotIn("lastRunDurationMs", summary)
    self.assertNotIn("lastSuccessfulRunTime", summary)
    self.assertEqual(summary["runsInExtraction"], 1)

  def test_end_equal_to_the_start_gives_a_zero_duration(self):
    records = _with_run_event(_records(), 0)

    summary = _run(records)[0][_JOB]["aspects"][_RUN_SUMMARY]["data"]

    self.assertEqual(summary["lastRunDurationMs"], 0)

  def test_boolean_end_time_is_not_a_time(self):
    records = _with_run_event(_records(), 5000)
    records[-1]["aspect"]["json"]["timestampMillis"] = True

    summary = _run(records)[0][_JOB]["aspects"][_RUN_SUMMARY]["data"]

    self.assertNotIn("lastRunEndTime", summary)

  def test_execution_with_a_null_or_boolean_start_is_refused(self):
    for created in (None, {"time": None}, {"time": True}):
      with self.subTest(created=created):
        records = _records()
        properties = _execution_aspect(
            records, "dataProcessInstanceProperties"
        )
        properties["aspect"]["json"]["created"] = created

        with self.assertRaisesRegex(
            errors.RefusalError, "cannot map"
        ) as raised:
          _run(records)
        self.assertRegex(
            "\n".join(raised.exception.details), "no start time or state"
        )

  def test_execution_with_null_aspects_is_a_problem_not_a_crash(self):
    # The core refuses an aspect that is not a JSON object before the profile
    # sees it; the profile still reads a null aspect as a missing one.
    flow = "urn:li:dataFlow:(flink,orders-enrichment,PROD)"
    job = model.Entity(
        flow, "dataFlow", {"dataFlowInfo": {"name": "orders-enrichment"}}
    )
    cases = {
        "belongs to no job": {"dataProcessInstanceRelationships": None},
        "no start time or state": {
            "dataProcessInstanceRelationships": {
                "parentTemplate": f"urn:li:dataJob:({flow},v)"
            },
            "dataProcessInstanceProperties": None,
            "dataProcessInstanceRunEvent": None,
        },
    }
    for message, aspects in cases.items():
      with self.subTest(message=message):
        execution = model.Entity(
            "urn:li:dataProcessInstance:e", "dataProcessInstance", aspects
        )

        conversion = flink.FlinkProfile().convert([job, execution], {})

        self.assertEqual(len(conversion.problems), 1)
        self.assertRegex(conversion.problems[0].message, message)

  def test_job_with_an_empty_name_is_refused(self):
    records = _records()
    for record in records:
      if record["aspectName"] == "dataFlowInfo":
        record["aspect"]["json"]["name"] = ""

    with self.assertRaisesRegex(errors.RefusalError, "cannot map") as raised:
      _run(records)
    self.assertRegex(
        "\n".join(raised.exception.details), "no name or an empty one"
    )

  def test_import_scope_has_no_containers(self):
    profile = flink.FlinkProfile()
    target = import_items.Target(
        testing_support.PROJECT_NUMBER, "us-central1", "etl-flink"
    )

    self.assertEqual(
        [
            name.rsplit("/", 1)[-1]
            for name in import_items.entry_type_names(
                profile.category, target, levels=profile.levels
            )
        ],
        ["etl-instance", "etl-pipeline", "etl-task"],
    )

  def test_recipe_must_ask_for_vertices(self):
    recipe = _recipe()
    recipe["source"]["config"]["operator_granularity"] = "job"

    with self.assertRaisesRegex(errors.RefusalError, "operator_granularity"):
      recipe_lib.check(recipe, profiles.by_source_type())

  def test_vertex_without_operators_is_refused(self):
    records = _records()
    for record in records:
      if record["aspectName"] == "dataJobInfo":
        del record["aspect"]["json"]["customProperties"]["operator_description"]
        break

    with self.assertRaisesRegex(errors.RefusalError, "cannot map"):
      _run(records)


class FlinkRecipeTemplateTest(unittest.TestCase):
  """The recipe template passes the checks that the test recipe passes."""

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "flink.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_sets_every_setting_the_profile_reads(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_has_no_sink_and_no_transformers(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertNotIn("datahub", self.text.lower())

  def test_template_and_test_recipe_give_the_same_settings(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertEqual(
        recipe_lib.check(_FLINK_RECIPE, profiles.by_source_type()).settings,
        checked.settings,
    )


if __name__ == "__main__":
  unittest.main()
