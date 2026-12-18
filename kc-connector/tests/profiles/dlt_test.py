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

"""Tests of the dlt profile.

The golden test converts DataHub output that was recorded from a real dlt
pipeline (three loads into DuckDB, a merge, a replace and an incremental
resource with a child table) with acryl-datahub 1.7.0.17 and compares the
import file byte for byte.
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
from kc_connector.core import entities
from kc_connector.core import errors
from kc_connector.core import extraction
from kc_connector.core import gcp
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import run as run_lib
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_DLT_OUTPUT = testing_support.TESTDATA / "dlt" / "datahub_output.json"
_DLT_GOLDEN = testing_support.TESTDATA / "dlt" / "kc_import.golden.jsonl"
_DLT_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "dlt",
        "config": {
            "platform_instance": "shop-dlt",
            "env": "PROD",
            "pipelines_dir": "/srv/dlt/pipelines",
            "include_lineage": True,
            "include_run_history": True,
            "stateful_ingestion": {"enabled": False},
        },
    },
}
_ENTRY_GROUP = gcp.EntryGroup(testing_support.PROJECT, "us-central1", "etl-dlt")
_PIPELINE = "instance/shop-dlt/pipelines/retail_orders"
_RUN_SUMMARY = "dataplex-connector-types.global.run-summary"
_TASK_IO = "dataplex-connector-types.global.task-io"


def _items(records) -> dict[str, dict[str, Any]]:
  """Runs the connector on records and returns the entries by entry ID."""
  return _run(records)[0]


def _run(records, warnings=(), recipe=None):
  """Runs the connector on records.

  Args:
    records: DataHub's output.
    warnings: The warnings that DataHub reports.
    recipe: The recipe. None: the one of the golden test.

  Returns:
    The entries by entry ID, the import file and the progress lines.
  """
  with tempfile.TemporaryDirectory() as folder:
    output = pathlib.Path(folder) / "kc_import.jsonl"
    lines: list[str] = []
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=_ENTRY_GROUP,
            output=output,
        ),
        testing_support.environment(
            recipe or copy.deepcopy(dict(_DLT_RECIPE)),
            testing_support.FakeDatahub(records, warnings=warnings),
            testing_support.google_cloud(),
            lines,
        ),
    )
    entries = {}
    for line in output.read_text(encoding="utf-8").splitlines():
      entry = json.loads(line)["entry"]
      entries[entry["name"].split("/entries/", 1)[1]] = entry
    return entries, output.read_bytes(), lines


def _records() -> list[dict[str, Any]]:
  return testing_support.records_of(_DLT_OUTPUT)


def _without_runs(records):
  return [r for r in records if r["entityType"] != "dataProcessInstance"]


class DltGoldenTest(unittest.TestCase):

  def test_import_file_equals_the_golden_file(self):
    _, written, _ = _run(_records())

    self.assertEqual(written, _DLT_GOLDEN.read_bytes())


class DltProfileTest(unittest.TestCase):

  def test_one_pipeline_with_a_task_per_destination_table(self):
    entries = _items(_records())

    self.assertEqual(
        sorted(entries),
        [
            "instance/shop-dlt",
            _PIPELINE,
            f"{_PIPELINE}/tasks/customers",
            f"{_PIPELINE}/tasks/orders",
            f"{_PIPELINE}/tasks/orders__items",
            f"{_PIPELINE}/tasks/products",
        ],
    )
    self.assertEqual(
        entries[f"{_PIPELINE}/tasks/orders"]["fullyQualifiedName"],
        "dlt:resource:shop-dlt.retail_orders.orders",
    )

  def test_child_table_names_its_parent_table(self):
    entries = _items(_records())

    properties = entries[f"{_PIPELINE}/tasks/orders__items"]["aspects"][
        "dataplex-connector-types.global.source-metadata"
    ]["data"]["properties"]
    self.assertEqual(properties["parent_table"], "orders")
    self.assertEqual(
        entries[f"{_PIPELINE}/tasks/orders__items"]["aspects"][
            "dataplex-connector-types.global.source-metadata"
        ]["data"]["nativeType"],
        "RESOURCE",
    )
    self.assertNotIn("resource_name", properties)

  def test_run_summary_of_the_loads(self):
    entries = _items(_records())

    self.assertEqual(
        entries[_PIPELINE]["aspects"][_RUN_SUMMARY]["data"],
        {
            "lastRunStatus": "SUCCESS",
            "lastRunEndTime": "2026-12-05T08:22:12.313Z",
            "lastSuccessfulRunTime": "2026-12-05T08:22:12.313Z",
            "runsInExtraction": 3,
            "failedRunsInExtraction": 0,
        },
    )

  def test_failed_latest_load(self):
    records = _records()
    latest = max(
        (
            r
            for r in records
            if r["aspectName"] == "dataProcessInstanceRunEvent"
            and r["aspect"]["json"]["status"] == "COMPLETE"
        ),
        key=lambda r: r["aspect"]["json"]["timestampMillis"],
    )
    latest["aspect"]["json"]["result"]["type"] = "FAILURE"

    summary = _items(records)[_PIPELINE]["aspects"][_RUN_SUMMARY]["data"]

    self.assertEqual(summary["lastRunStatus"], "FAILURE")
    self.assertEqual(summary["failedRunsInExtraction"], 1)
    self.assertLess(summary["lastSuccessfulRunTime"], summary["lastRunEndTime"])

  def test_no_loads_leave_the_run_summary_out(self):
    entries, _, lines = _run(
        _without_runs(_records()),
        warnings=[
            extraction.LogEntry(
                "Run history query failed",
                "Exception while querying _dlt_loads. Check destination"
                " credentials and see logs.",
                ("retail_orders",),
            )
        ],
    )

    self.assertNotIn(_RUN_SUMMARY, entries[_PIPELINE]["aspects"])
    self.assertIn("Run history query failed", "\n".join(lines))

  def test_without_the_dlt_library_the_run_summary_is_left_out(self):
    # The connector's `dlt` extra does not install the dlt library. Without
    # it, the extractor reads the pipelines' state from disk and reports no
    # loads.
    entries, _, lines = _run(
        _without_runs(_records()),
        warnings=[
            extraction.LogEntry(
                "Run history unavailable",
                "dlt package is not installed. Install with: pip install dlt",
                ("retail_orders",),
            )
        ],
    )

    self.assertEqual(sorted(entries), sorted(_items(_records())))
    self.assertNotIn(_RUN_SUMMARY, entries[_PIPELINE]["aspects"])
    self.assertIn(_TASK_IO, entries[f"{_PIPELINE}/tasks/orders"]["aspects"])
    self.assertIn("Run history unavailable", "\n".join(lines))

  def test_environment_with_an_underscore(self):
    # DataHub accepts envs such as NON_PROD in the URNs it builds.
    recipe = copy.deepcopy(dict(_DLT_RECIPE))
    recipe["source"]["config"]["env"] = "NON_PROD"
    records = json.loads(
        json.dumps(_records()).replace(",PROD)", ",NON_PROD)")
    )

    entries = _run(records, recipe=recipe)[0]

    self.assertEqual(sorted(entries), sorted(_items(_records())))

  def test_import_scope_has_no_container_entry_type(self):
    profile = profiles.by_source_type()["dlt"]
    target = import_items.Target(
        testing_support.PROJECT_NUMBER, "us-central1", "etl-dlt"
    )

    names = import_items.entry_type_names(
        profile.category, target, levels=profile.levels
    )

    self.assertEqual(
        [name.rsplit("/", 1)[-1] for name in names],
        ["etl-instance", "etl-pipeline", "etl-task"],
    )

  def test_boolean_load_time_is_refused(self):
    records = _records()
    events = [
        r for r in records if r["aspectName"] == "dataProcessInstanceRunEvent"
    ]
    # Every event of one load: DataHub's output repeats the aspect, and the
    # last one is used.
    for record in events:
      if record["entityUrn"] == events[0]["entityUrn"]:
        record["aspect"]["json"]["timestampMillis"] = True

    with self.assertRaisesRegex(errors.RefusalError, "cannot map") as raised:
      _items(records)
    self.assertRegex(
        "\n".join(raised.exception.details), "the run has no status and time"
    )

  def test_empty_names_are_problems(self):
    profile = profiles.by_source_type()["dlt"]
    flow = "urn:li:dataFlow:(dlt,shop-dlt.retail_orders,PROD)"
    cases = {
        "the dataFlow has no name or an empty one": model.Entity(
            flow,
            "dataFlow",
            {
                "subTypes": {"typeNames": ["dlt Pipeline"]},
                "dataFlowInfo": {"name": ""},
            },
        ),
        "the dataJob has no name or an empty one": model.Entity(
            f"urn:li:dataJob:({flow},orders)",
            "dataJob",
            {
                "subTypes": {"typeNames": ["dlt Resource"]},
                "dataJobInfo": {"name": "", "flowUrn": flow},
            },
        ),
        "the dataJob names no pipeline": model.Entity(
            f"urn:li:dataJob:({flow},orders)",
            "dataJob",
            {
                "subTypes": {"typeNames": ["dlt Resource"]},
                "dataJobInfo": {"name": "orders", "flowUrn": ""},
            },
        ),
    }
    for message, entity in cases.items():
      with self.subTest(message=message):
        conversion = profile.convert([entity], {})

        self.assertEqual(conversion.objects, ())
        self.assertEqual([p.message for p in conversion.problems], [message])

  def test_null_aspects_are_problems_not_crashes(self):
    profile = profiles.by_source_type()["dlt"]
    flow = "urn:li:dataFlow:(dlt,shop-dlt.retail_orders,PROD)"
    pipeline = model.Entity(
        flow,
        "dataFlow",
        {
            "subTypes": {"typeNames": ["dlt Pipeline"]},
            "dataFlowInfo": {"name": "retail_orders"},
        },
    )
    cases = {
        "belongs to no pipeline": {"dataProcessInstanceRelationships": None},
        "no status and time": {
            "dataProcessInstanceRelationships": {
                "parentTemplate": f"urn:li:dataJob:({flow},retail_orders)"
            },
            "dataProcessInstanceRunEvent": None,
        },
        "no result": {
            "dataProcessInstanceRelationships": {
                "parentTemplate": f"urn:li:dataJob:({flow},retail_orders)"
            },
            "dataProcessInstanceRunEvent": {
                "status": "COMPLETE",
                "timestampMillis": 1,
                "result": None,
            },
        },
    }
    for message, aspects in cases.items():
      with self.subTest(message=message):
        run = model.Entity(
            "urn:li:dataProcessInstance:x", "dataProcessInstance", aspects
        )

        conversion = profile.convert([pipeline, run], {})

        self.assertEqual(len(conversion.problems), 1)
        self.assertRegex(conversion.problems[0].message, message)
    for entity_type, aspect in (
        ("dataFlow", "dataFlowInfo"),
        ("dataJob", "dataJobInfo"),
    ):
      with self.subTest(aspect=aspect):
        sub_type = (
            "dlt Pipeline" if entity_type == "dataFlow" else "dlt Resource"
        )
        entity = model.Entity(
            flow if entity_type == "dataFlow" else f"urn:li:dataJob:({flow},x)",
            entity_type,
            {"subTypes": {"typeNames": [sub_type]}, aspect: None},
        )

        conversion = profile.convert([entity], {})

        self.assertEqual(len(conversion.problems), 1)
        self.assertRegex(conversion.problems[0].message, "no name")

  def test_empty_task_io_is_left_out(self):
    profile = profiles.by_source_type()["dlt"]
    flow = "urn:li:dataFlow:(dlt,shop-dlt.retail_orders,PROD)"

    def task(io):
      entity = model.Entity(
          f"urn:li:dataJob:({flow},orders)",
          "dataJob",
          {
              "subTypes": {"typeNames": ["dlt Resource"]},
              "dataJobInfo": {"name": "orders", "flowUrn": flow},
              "dataJobInputOutput": io,
          },
      )
      (obj,) = profile.convert([entity], {}).objects
      return obj

    for io in ({}, {"outputDatasets": [], "fineGrainedLineages": None}):
      with self.subTest(io=io):
        self.assertNotIn("task-io", task(io).aspects)
    # A count of left-out datasets is not empty: it is kept.
    self.assertEqual(
        task({"outputDatasets": ["not a dataset urn"]}).aspects["task-io"],
        {"outputsOmitted": 1},
    )

  def test_task_io_lists_the_destination_table(self):
    entries = _items(_records())

    # Knowledge Catalog has no DuckDB system: the table keeps DataHub's URN.
    self.assertEqual(
        entries[f"{_PIPELINE}/tasks/customers"]["aspects"][_TASK_IO]["data"],
        {
            "outputs": [{
                "fullyQualifiedName": (
                    "urn:li:dataset:(urn:li:dataPlatform:duckdb,shop_warehouse.retail.customers,PROD)"
                ),
                "system": "duckdb",
                "name": "customers",
            }],
            "columnMappingCount": 0,
        },
    )

  def test_unknown_sub_type_is_refused(self):
    records = _records()
    for record in records:
      if (
          record["entityType"] == "dataJob"
          and record["aspectName"] == "subTypes"
      ):
        record["aspect"]["json"]["typeNames"] = ["dlt Source"]
        break

    with self.assertRaisesRegex(errors.RefusalError, "cannot map") as raised:
      _items(records)
    self.assertRegex(raised.exception.details[0], "dlt Source")

  def test_run_of_no_pipeline_is_refused(self):
    records = _records()
    for record in records:
      if record["aspectName"] == "dataProcessInstanceRelationships":
        record["aspect"]["json"][
            "parentTemplate"
        ] = "urn:li:dataJob:(urn:li:dataFlow:(dlt,shop-dlt.other,PROD),x)"
        break

    with self.assertRaisesRegex(errors.RefusalError, "cannot map") as raised:
      _items(records)
    self.assertRegex(raised.exception.details[0], "belongs to no pipeline")

  def test_conversion_is_deterministic(self):
    profile = profiles.by_source_type()["dlt"]
    output = entities.parse(_records())

    first = profile.convert(output.entities, {})
    second = profile.convert(output.entities, {})

    self.assertEqual(first, second)

  def test_recipe_that_switches_lineage_off_is_refused(self):
    recipe = copy.deepcopy(dict(_DLT_RECIPE))
    recipe["source"]["config"]["include_lineage"] = False

    with self.assertRaisesRegex(errors.RefusalError, "include_lineage"):
      recipe_lib.check(recipe, profiles.by_source_type())


class DltRecipeTemplateTest(unittest.TestCase):
  """The recipe template passes the checks that the test recipe passes."""

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "dlt.yaml").read_text(encoding="utf-8")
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
        recipe_lib.check(_DLT_RECIPE, profiles.by_source_type()).settings,
        checked.settings,
    )


if __name__ == "__main__":
  unittest.main()
