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

"""Tests of the NiFi profile.

The golden test converts DataHub output that was recorded from a real NiFi
1.28.1 flow (SFTP list, fetch and put processors in nested process groups,
with processors that the extractor leaves out between them) with
acryl-datahub 1.7.0.17 and compares the import file byte for byte.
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
from kc_connector.core import extraction
from kc_connector.core import gcp
from kc_connector.core import import_items
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import run as run_lib
from kc_connector.profiles import nifi
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_NIFI_OUTPUT = testing_support.TESTDATA / "nifi" / "datahub_output.json"
_NIFI_GOLDEN = testing_support.TESTDATA / "nifi" / "kc_import.golden.jsonl"
_NIFI_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "nifi",
        "config": {
            "site_url": "https://nifi.example.com:8443/nifi/",
            "auth": "SINGLE_USER",
            "username": "nifi-reader",
            "password": "not-a-real-password",
            "site_name": "shop-nifi",
            "env": "PROD",
            "incremental_lineage": False,
            "emit_process_group_as_container": False,
            "stateful_ingestion": {"enabled": False},
        },
    },
}
_ENTRY_GROUP = gcp.EntryGroup(
    testing_support.PROJECT, "us-central1", "etl-nifi"
)
_ROOT = "454fa4eb-01a2-1000-701a-f935185b1d06"
_PIPELINE = f"instance/shop-nifi/pipelines/{_ROOT}"
_LIST = f"{_PIPELINE}/tasks/4550482f-01a2-1000-b35f-82edc09c0c9a"
_FETCH = f"{_PIPELINE}/tasks/455048dd-01a2-1000-c079-cdd2d5087526"
_PUT = f"{_PIPELINE}/tasks/45504b36-01a2-1000-ca82-80c15f53f09a"
_PROPERTIES = "dataplex-connector-types.global.source-metadata"
_TASK_IO = "dataplex-connector-types.global.task-io"


def _recipe() -> dict[str, Any]:
  return copy.deepcopy(dict(_NIFI_RECIPE))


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
            recipe or _recipe(),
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


def _items(records) -> dict[str, dict[str, Any]]:
  return _run(records)[0]


def _records() -> list[dict[str, Any]]:
  return testing_support.records_of(_NIFI_OUTPUT)


def _job_info(records, name: str) -> dict[str, Any]:
  for record in records:
    if (
        record["aspectName"] == "dataJobInfo"
        and record["aspect"]["json"]["name"] == name
    ):
      return record["aspect"]["json"]
  raise AssertionError(name)


class NifiGoldenTest(unittest.TestCase):

  def test_import_file_equals_the_golden_file(self):
    _, written, _ = _run(_records())

    self.assertEqual(written, _NIFI_GOLDEN.read_bytes())


class NifiProfileTest(unittest.TestCase):

  def test_flow_and_the_components_that_the_extractor_keeps(self):
    entries = _items(_records())

    self.assertCountEqual(
        entries, ["instance/shop-nifi", _PIPELINE, _LIST, _FETCH, _PUT]
    )

  def test_names_are_shown_and_ids_identify(self):
    entries = _items(_records())

    source = entries[_FETCH]["entrySource"]
    self.assertEqual(source["displayName"], "Fetch order file")
    self.assertEqual(
        source["resource"],
        "projects/example-project/instances/shop-nifi/pipelines/NiFi Flow"
        "/tasks/Fetch order file",
    )
    self.assertEqual(source["description"], "Downloads each listed order file.")

  def test_fully_qualified_names_use_the_host_of_the_site_url(self):
    entries = _items(_records())

    self.assertEqual(
        entries["instance/shop-nifi"]["fullyQualifiedName"],
        "nifi:instance:`nifi.example.com:8443`",
    )
    self.assertEqual(
        entries[_PIPELINE]["fullyQualifiedName"],
        f"nifi:flow:`nifi.example.com:8443`.{_ROOT}",
    )
    self.assertEqual(
        entries[_PUT]["fullyQualifiedName"],
        f"nifi:component:`nifi.example.com:8443`.{_ROOT}"
        ".45504b36-01a2-1000-ca82-80c15f53f09a",
    )

  def test_user_in_the_site_url_is_never_written(self):
    recipe = _recipe()
    recipe["source"]["config"][
        "site_url"
    ] = "https://reader:secret@nifi.example.com/nifi/"

    entries = _run(_records(), recipe=recipe)[0]

    self.assertEqual(
        entries["instance/shop-nifi"]["fullyQualifiedName"],
        "nifi:instance:`nifi.example.com`",
    )
    self.assertNotIn("secret", json.dumps(entries))

  def test_user_in_the_links_of_the_extractor_is_never_written(self):
    # The extractor builds its links from the recipe's site_url, so a site_url
    # with a user and a password puts them into every externalUrl.
    recipe = _recipe()
    recipe["source"]["config"][
        "site_url"
    ] = "https://reader:secret@nifi.example.com:8443/nifi/"
    records = _records()
    for record in records:
      info = record["aspect"]["json"]
      if record["aspectName"] in ("dataFlowInfo", "dataJobInfo"):
        info["externalUrl"] = info["externalUrl"].replace(
            "https://", "https://reader:secret@"
        )

    entries = _run(records, recipe=recipe)[0]

    self.assertNotIn("secret", json.dumps(entries))
    self.assertNotIn("reader", json.dumps(entries))
    self.assertEqual(
        entries[_PIPELINE]["aspects"][
            "dataplex-connector-types.global.pipeline"
        ]["data"]["externalUrl"],
        f"https://nifi.example.com:8443/nifi/?processGroupId={_ROOT}"
        "&componentIds=",
    )
    self.assertTrue(
        entries[_PUT]["aspects"][_PROPERTIES]["data"]["properties"][
            "externalUrl"
        ].startswith("https://nifi.example.com:8443/nifi/?")
    )

  def test_unsafe_external_url_schemes_are_dropped(self):
    records = _records()
    for record in records:
      info = record["aspect"]["json"]
      if record["aspectName"] == "dataFlowInfo":
        info["externalUrl"] = "javascript:alert(1)"
      elif record["aspectName"] == "dataJobInfo":
        info["externalUrl"] = "data:text/html,<script>alert(1)</script>"

    entries = _items(records)

    self.assertNotIn(
        "externalUrl",
        entries[_PIPELINE]["aspects"][
            "dataplex-connector-types.global.pipeline"
        ]["data"],
    )
    self.assertNotIn(
        "externalUrl",
        entries[_PUT]["aspects"][_PROPERTIES]["data"]["properties"],
    )

  def test_provenance_event_time_is_rfc_3339(self):
    entries = _items(_records())

    properties = entries[_PUT]["aspects"][_PROPERTIES]["data"]["properties"]
    self.assertEqual(
        properties["lastProvenanceEventTime"], "2026-12-05T08:27:42.287Z"
    )

  def test_component_without_provenance_events_has_no_event_time(self):
    # The extractor writes "None" for a component that has no provenance
    # events in the window, for example a processor that was just added.
    records = _records()
    _job_info(records, "Upload to archive")["customProperties"][
        "last_event_time"
    ] = "None"

    entries = _items(records)

    properties = entries[_PUT]["aspects"][_PROPERTIES]["data"]["properties"]
    self.assertNotIn("lastProvenanceEventTime", properties)
    self.assertNotIn('"None"', json.dumps(entries))
    # Without provenance events the files are unknown: `task-io` is left
    # out, so that Knowledge Catalog keeps the last one.
    self.assertNotIn(_TASK_IO, entries[_PUT]["aspects"])

  def test_upstream_tasks_across_left_out_processors_and_ports(self):
    entries = _items(_records())

    self.assertEqual(
        entries[_PUT]["aspects"][_TASK_IO]["data"],
        {
            "dependsOn": [_FETCH],
            # The `file` platform joins host and path with `.`: no
            # `filesystem:` name can be built, so DataHub's URN is kept.
            "outputs": [{
                "fullyQualifiedName": (
                    "urn:li:dataset:(urn:li:dataPlatform:file,sftp.example.com..incoming,PROD)"
                ),
                "system": "file",
                "name": "incoming",
            }],
        },
    )
    self.assertEqual(
        entries[_LIST]["aspects"][_TASK_IO]["data"]["dependsOn"], []
    )

  def test_task_with_empty_lists_keeps_only_its_upstream_tasks(self):
    # With upstream tasks reported, `dependsOn` is always written, even when
    # empty: it says that the task has no upstream task. Empty dataset lists
    # are not written.
    records = _records()
    for record in records:
      if record["aspectName"] == "dataJobInputOutput" and record[
          "entityUrn"
      ].endswith("4550482f-01a2-1000-b35f-82edc09c0c9a)"):
        record["aspect"]["json"] = {
            "inputDatasets": [],
            "outputDatasets": [],
            "inputDatajobs": [],
        }

    entries = _items(records)

    self.assertEqual(
        entries[_LIST]["aspects"][_TASK_IO]["data"], {"dependsOn": []}
    )

  def test_process_groups_and_scheduling_are_properties(self):
    entries = _items(_records())

    properties = entries[_PUT]["aspects"][_PROPERTIES]["data"]["properties"]
    self.assertEqual(properties["processGroupPath"], "archive")
    self.assertEqual(properties["schedulingPeriod"], "10 sec")
    self.assertNotIn("properties", properties)

  def test_processor_configuration_is_not_copied(self):
    entries = _items(_records())

    self.assertNotIn("Remote Path", json.dumps(entries))

  def test_unknown_component_kind_is_refused(self):
    records = _records()
    _job_info(records, "Fetch order file")["type"] = {"string": "NIFI_FUNNEL"}

    with self.assertRaisesRegex(errors.RefusalError, "cannot map") as raised:
      _items(records)
    self.assertRegex(raised.exception.details[0], "NIFI_FUNNEL")

  def test_process_group_as_container_in_the_browse_path_is_refused(self):
    records = _records()
    for record in records:
      if record["aspectName"] == "browsePathsV2":
        record["aspect"]["json"]["path"][1]["urn"] = "urn:li:container:x"
        break

    with self.assertRaisesRegex(errors.RefusalError, "cannot map") as raised:
      _items(records)
    self.assertRegex(raised.exception.details[0], "names of process groups")

  def test_entity_with_an_instance_is_refused(self):
    records = _records()
    records.append(
        testing_support.record(
            records[0]["entityUrn"],
            "dataPlatformInstance",
            testing_support.instance_aspect("nifi", "other-nifi"),
            run_id=records[0]["systemMetadata"]["runId"],
        )
    )

    with self.assertRaisesRegex(errors.RefusalError, "not of platform"):
      _items(records)

  def test_dropped_processor_warning_is_normal(self):
    warning = extraction.LogEntry(
        None,
        "Dropping NiFi Processor from lineage view: likely an Ingress or"
        " Egress node not currently supported in DataHub",
        ("type=PutFile",),
    )

    entries, _, lines = _run(_records(), warnings=[warning])

    self.assertEqual(len(entries), 5)
    self.assertIn("Dropping NiFi Processor", "\n".join(lines))

  def test_environment_with_an_underscore(self):
    # DataHub accepts envs such as NON_PROD in the URNs it builds.
    recipe = _recipe()
    recipe["source"]["config"]["env"] = "NON_PROD"
    records = json.loads(json.dumps(_records()).replace(",PROD)", ",NON_PROD)"))

    entries = _run(records, recipe=recipe)[0]

    self.assertCountEqual(
        entries, ["instance/shop-nifi", _PIPELINE, _LIST, _FETCH, _PUT]
    )

  def test_ipv6_site_url_is_bracketed_in_the_name(self):
    recipe = _recipe()
    recipe["source"]["config"]["site_url"] = "https://[::1]:8443/nifi/"

    entries = _run(_records(), recipe=recipe)[0]

    self.assertEqual(
        entries["instance/shop-nifi"]["fullyQualifiedName"],
        "nifi:instance:`[::1]:8443`",
    )

  def test_empty_names_are_refused(self):
    for aspect_name, message in (
        ("dataFlowInfo", "the dataFlow has no name or an empty one"),
        ("dataJobInfo", "the dataJob has no name or an empty one"),
    ):
      with self.subTest(aspect_name=aspect_name):
        records = _records()
        for record in records:
          if record["aspectName"] == aspect_name:
            record["aspect"]["json"]["name"] = ""
            break

        with self.assertRaisesRegex(
            errors.RefusalError, "cannot map"
        ) as raised:
          _items(records)
        self.assertRegex("\n".join(raised.exception.details), message)

  def test_import_scope_has_no_containers(self):
    profile = nifi.NifiProfile()
    target = import_items.Target(
        testing_support.PROJECT_NUMBER, "us-central1", "etl-nifi"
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

  def test_recipe_rules(self):
    cases = {
        "incremental_lineage": ("incremental_lineage", None),
        "emit_process_group_as_container": (
            "emit_process_group_as_container",
            True,
        ),
    }
    for message, (setting, value) in cases.items():
      with self.subTest(setting=setting):
        recipe = _recipe()
        if value is None:
          del recipe["source"]["config"][setting]
        else:
          recipe["source"]["config"][setting] = value
        with self.assertRaisesRegex(errors.RefusalError, message):
          recipe_lib.check(recipe, profiles.by_source_type())


class NifiRecipeTemplateTest(unittest.TestCase):
  """The recipe template passes the checks that the test recipe passes."""

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "nifi.yaml").read_text(encoding="utf-8")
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
        recipe_lib.check(_NIFI_RECIPE, profiles.by_source_type()).settings,
        checked.settings,
    )

  def test_template_defaults_to_authenticated_https(self):
    self.assertEqual(
        self.config["site_url"], "https://nifi.example.com:8443/nifi/"
    )
    self.assertEqual(self.config["auth"], "SINGLE_USER")
    self.assertEqual(self.config["username"], "${NIFI_USER}")
    self.assertEqual(self.config["password"], "${NIFI_PASSWORD}")


if __name__ == "__main__":
  unittest.main()
