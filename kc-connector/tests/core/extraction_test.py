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

"""Tests of reading DataHub's output file and of the report check."""

import json
import pathlib
import re
import tempfile
from typing import Any
import unittest

from kc_connector.core import entities
from kc_connector.core import errors
from kc_connector.core import extraction
from kc_connector.core import model
from tests import testing_support

_URN = "urn:li:dataset:(urn:li:dataPlatform:mongodb,shop-prod.shop.orders,PROD)"
_RULES = (
    model.WarningRule("Too many fields", "Downsampling", "fewer fields"),
    model.WarningRule(None, "Unknown type", "a type is unknown"),
)
# What DataHub itself reports when a source gives nothing.
_NO_METADATA = extraction.LogEntry(
    "No metadata was produced by the source",
    "Please check the source configuration, filters, and permissions.",
)


def _snapshot(kind: str, urn: str, *aspects) -> dict[str, Any]:
  """Returns a record of one entity with several aspects."""
  return {
      "proposedSnapshot": {kind: {"urn": urn, "aspects": list(aspects)}},
      "systemMetadata": {"runId": "run-1", "lastObserved": 1793953256466},
  }


def _patch(urn: str, aspect_name: str, *operations) -> dict[str, Any]:
  """Returns a record that patches one aspect."""
  record = testing_support.record(urn, aspect_name, {})
  return {**record, "changeType": "PATCH", "aspect": {"json": list(operations)}}


class ParseTest(unittest.TestCase):

  def test_groups_the_aspects_by_entity(self):
    output = entities.parse(testing_support.mongodb_records())

    self.assertEqual(output.records, 29)
    self.assertEqual(len(output.entities), 5)
    self.assertEqual(output.entities[0].entity_type, "container")
    self.assertEqual(
        sorted(output.entities[1].aspects),
        [
            "browsePathsV2",
            "container",
            "dataPlatformInstance",
            "datasetProperties",
            "schemaMetadata",
            "status",
        ],
    )

  def test_reads_the_run_id_and_the_latest_time(self):
    output = entities.parse(testing_support.mongodb_records())

    self.assertEqual(output.run_id, "mongodb-2026_11_06-08_20_52-wg4whm")
    self.assertEqual(output.last_observed_ms, 1793953256466)

  def test_no_records(self):
    output = entities.parse([])

    self.assertEqual(output.entities, ())
    self.assertIsNone(output.run_id)
    self.assertIsNone(output.last_observed_ms)

  def test_repeated_aspect_uses_the_last_and_is_counted(self):
    output = entities.parse([
        testing_support.record(_URN, "status", {"removed": True}),
        testing_support.record(_URN, "status", {"removed": False}),
    ])

    self.assertEqual(output.repeated_aspects, 1)
    self.assertEqual(output.entities[0].aspects["status"], {"removed": False})

  def test_record_in_another_form_is_refused(self):
    good = testing_support.record(_URN, "status", {"removed": False})
    cases = {
        "not a JSON object": "a string",
        "has no entityUrn": {**good, "entityUrn": ""},
        "has no entityType": {
            k: v for k, v in good.items() if k != "entityType"
        },
        "has no aspectName": {**good, "aspectName": None},
        "changeType is 'DELETE'": {**good, "changeType": "DELETE"},
        "patch is not a JSON array": {**good, "changeType": "PATCH"},
        "changeType is None": {
            k: v for k, v in good.items() if k != "changeType"
        },
        "entityUrn is not a URN of its entityType 'container'": {
            **good,
            "entityType": "container",
        },
        "entityUrn is not a URN of its entityType 'dataset'": {
            **good,
            "entityUrn": "dataset:x",
        },
        "lastObserved is no time": {
            **good,
            "systemMetadata": {"runId": "run-1", "lastObserved": 10**18},
        },
        "lastObserved is no time.": {
            **good,
            "systemMetadata": {"runId": "run-1", "lastObserved": -1},
        },
        "aspect is not a JSON object": {**good, "aspect": {"json": [1]}},
        "aspect is not a JSON object.": {**good, "aspect": {"value": "{}"}},
        "no systemMetadata.runId": {**good, "systemMetadata": {}},
        "no systemMetadata.lastObserved": {
            **good,
            "systemMetadata": {"runId": "run-1", "lastObserved": "now"},
        },
    }
    for message, record in cases.items():
      with self.subTest(message=message):
        with self.assertRaisesRegex(
            errors.RefusalError, f"Record 2 .*{message}"
        ):
          entities.parse([good, record])

  def test_snapshot_gives_one_entity_with_its_aspects(self):
    urn = "urn:li:chart:(superset,4)"
    snapshot = _snapshot(
        "ChartSnapshot",
        urn,
        {"com.linkedin.pegasus2avro.chart.ChartInfo": {"title": "Revenue"}},
        {"com.linkedin.pegasus2avro.common.Status": {"removed": False}},
        {"com.linkedin.pegasus2avro.common.DataPlatformInstance": {"x": 1}},
    )

    output = entities.parse(
        [snapshot, testing_support.record(urn, "browsePathsV2", {"path": []})]
    )

    self.assertEqual(output.records, 2)
    self.assertEqual(output.repeated_aspects, 0)
    self.assertEqual(output.run_id, "run-1")
    (entity,) = output.entities
    self.assertEqual(entity.urn, urn)
    self.assertEqual(entity.entity_type, "chart")
    self.assertEqual(
        dict(entity.aspects),
        {
            "chartInfo": {"title": "Revenue"},
            "status": {"removed": False},
            "dataPlatformInstance": {"x": 1},
            "browsePathsV2": {"path": []},
        },
    )

  def test_aspect_of_a_snapshot_that_repeats_one_is_counted(self):
    urn = "urn:li:chart:(superset,4)"
    status = "com.linkedin.pegasus2avro.common.Status"

    output = entities.parse([
        testing_support.record(urn, "status", {"removed": True}),
        _snapshot("ChartSnapshot", urn, {status: {"removed": False}}),
    ])

    self.assertEqual(output.repeated_aspects, 1)
    self.assertEqual(output.entities[0].aspects["status"], {"removed": False})

  def test_snapshot_in_another_form_is_refused(self):
    good = _snapshot("ChartSnapshot", "urn:li:chart:(superset,4)")
    inner = good["proposedSnapshot"]["ChartSnapshot"]
    one_entity = "it is not the snapshot of one entity."
    cases = (
        ("no snapshot", one_entity, {**good, "proposedSnapshot": []}),
        (
            "two snapshots",
            one_entity,
            {**good, "proposedSnapshot": {"A": inner, "B": inner}},
        ),
        (
            "no URN",
            "its snapshot has no URN of an entity.",
            {
                **good,
                "proposedSnapshot": {
                    "ChartSnapshot": {**inner, "urn": "chart:4"}
                },
            },
        ),
        (
            "no aspects",
            "its snapshot has no list of aspects.",
            {
                **good,
                "proposedSnapshot": {"ChartSnapshot": {"urn": inner["urn"]}},
            },
        ),
        (
            "two aspects in one",
            "an aspect of its snapshot is not one aspect.",
            {
                **good,
                "proposedSnapshot": {
                    "ChartSnapshot": {**inner, "aspects": [{"A": {}, "B": {}}]}
                },
            },
        ),
        (
            "aspect that is a list",
            "an aspect of its snapshot is not a named JSON object.",
            {
                **good,
                "proposedSnapshot": {
                    "ChartSnapshot": {**inner, "aspects": [{"a.Status": [1]}]}
                },
            },
        ),
        (
            "no run ID",
            "it has no systemMetadata.runId.",
            {**good, "systemMetadata": {}},
        ),
    )
    for case, message, record in cases:
      with self.subTest(case):
        with self.assertRaisesRegex(
            errors.RefusalError, f"Record 1 .*: {re.escape(message)}"
        ):
          entities.parse([record])

  def test_patch_changes_the_aspect_that_the_file_gave_before(self):
    output = entities.parse([
        testing_support.record(
            _URN, "datasetProperties", {"name": "orders", "tags": ["a"]}
        ),
        _patch(
            _URN,
            "datasetProperties",
            {"op": "add", "path": "/lastModified", "value": {"time": 5}},
            {"op": "replace", "path": "/name", "value": "orders_v2"},
            {"op": "remove", "path": "/tags"},
            {"op": "add", "path": "/custom/a~1b~0c~01d", "value": "x"},
        ),
    ])

    self.assertEqual(output.records, 2)
    self.assertEqual(output.repeated_aspects, 0)
    self.assertEqual(
        output.entities[0].aspects["datasetProperties"],
        {
            "name": "orders_v2",
            "lastModified": {"time": 5},
            "custom": {"a/b~c~1d": "x"},
        },
    )

  def test_patch_of_an_aspect_that_the_file_did_not_give_starts_empty(self):
    output = entities.parse([
        _patch(
            _URN,
            "datasetProperties",
            {"op": "add", "path": "/lastModified", "value": {"time": 5}},
            {"op": "remove", "path": "/name"},
        ),
    ])

    self.assertEqual(
        output.entities[0].aspects["datasetProperties"],
        {"lastModified": {"time": 5}},
    )

  def test_remove_of_a_member_that_is_not_there_changes_nothing(self):
    output = entities.parse([
        testing_support.record(_URN, "datasetProperties", {"name": "orders"}),
        _patch(
            _URN,
            "datasetProperties",
            {"op": "remove", "path": "/customProperties/legacy"},
            {"op": "remove", "path": "/a/b/c"},
        ),
    ])

    self.assertEqual(
        output.entities[0].aspects["datasetProperties"], {"name": "orders"}
    )

  def test_remove_of_a_nested_member(self):
    output = entities.parse([
        testing_support.record(
            _URN, "datasetProperties", {"custom": {"old": 1, "kept": 2}}
        ),
        _patch(
            _URN, "datasetProperties", {"op": "remove", "path": "/custom/old"}
        ),
    ])

    self.assertEqual(
        output.entities[0].aspects["datasetProperties"], {"custom": {"kept": 2}}
    )

  def test_patch_does_not_change_the_records(self):
    first = testing_support.record(_URN, "datasetProperties", {"a": {"b": 1}})
    patch = _patch(
        _URN,
        "datasetProperties",
        {"op": "add", "path": "/a/c", "value": 2},
        # The second operation changes the value that the first one gives.
        {"op": "add", "path": "/d", "value": {"e": 1}},
        {"op": "add", "path": "/d/f", "value": 2},
    )
    before = json.dumps([first, patch])

    output = entities.parse([first, patch])

    self.assertEqual(
        output.entities[0].aspects["datasetProperties"],
        {"a": {"b": 1, "c": 2}, "d": {"e": 1, "f": 2}},
    )
    self.assertEqual(json.dumps([first, patch]), before)

  def test_patch_that_the_connector_cannot_read_is_refused(self):
    unread = "its patch has an operation that the connector cannot read."
    no_object = "its patch changes a member of a value that is no object."
    cases = (
        ("operation that is not read", unread, {"op": "move", "path": "/a"}),
        ("operation that is a list", unread, {"op": ["add"], "path": "/a"}),
        ("no value", unread, {"op": "add", "path": "/a"}),
        ("no path", unread, {"op": "add", "value": 1}),
        (
            "path without a slash",
            unread,
            {"op": "add", "path": "a", "value": 1},
        ),
        ("operation that is no object", unread, "add"),
        (
            "add below a string",
            no_object,
            {"op": "add", "path": "/name/first", "value": 1},
        ),
        (
            "remove below a string",
            no_object,
            {"op": "remove", "path": "/name/first"},
        ),
    )
    for case, message, operation in cases:
      with self.subTest(case):
        with self.assertRaisesRegex(
            errors.RefusalError, f"Record 2 .*: {re.escape(message)}"
        ):
          entities.parse([
              testing_support.record(_URN, "datasetProperties", {"name": "o"}),
              _patch(_URN, "datasetProperties", operation),
          ])

  def test_records_of_two_runs_are_refused(self):
    with self.assertRaisesRegex(errors.RefusalError, "more than one run"):
      entities.parse([
          testing_support.record(_URN, "status", {}, run_id="run-1"),
          testing_support.record(_URN, "container", {}, run_id="run-2"),
      ])


class ReadTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.path = pathlib.Path(folder.name) / "extractor_output.json"

  def test_reads_the_recorded_output(self):
    output = entities.read(testing_support.MONGODB_OUTPUT)

    self.assertEqual(output.records, 29)

  def test_missing_file(self):
    with self.assertRaisesRegex(errors.RefusalError, "cannot be read"):
      entities.read(self.path)

  def test_file_that_was_cut_off(self):
    text = testing_support.MONGODB_OUTPUT.read_text()
    self.path.write_text(text[: len(text) // 2])

    with self.assertRaisesRegex(errors.RefusalError, "not valid JSON"):
      entities.read(self.path)

  def test_file_that_is_not_an_array(self):
    self.path.write_text(json.dumps({"records": []}))

    with self.assertRaisesRegex(errors.RefusalError, "not a JSON array"):
      entities.read(self.path)


class ReportCheckTest(unittest.TestCase):

  def extraction(self, **parts) -> extraction.Extraction:
    return extraction.Extraction(**parts)

  def test_clean_run_passes(self):
    self.assertEqual(extraction.check(self.extraction(), _RULES), [])

  def test_failure(self):
    failure = extraction.LogEntry("Pipeline Error", "It broke", ("where",))

    with self.assertRaisesRegex(
        errors.RefusalError, "reported a failure"
    ) as raised:
      extraction.check(
          self.extraction(failures=(failure,), failure_total=1), _RULES
      )

    self.assertEqual(
        raised.exception.details,
        ("extractor failure: Pipeline Error: It broke (where)",),
    )

  def test_failure_that_datahub_did_not_keep(self):
    with self.assertRaisesRegex(errors.RefusalError, "reported a failure"):
      extraction.check(self.extraction(failure_total=3), _RULES)

  def test_sink_failure(self):
    with self.assertRaisesRegex(errors.RefusalError, "could not write"):
      extraction.check(self.extraction(sink_failures=("disk full",)), _RULES)

  def test_sink_warning(self):
    with self.assertRaisesRegex(errors.RefusalError, "could not write"):
      extraction.check(self.extraction(sink_warnings=("slow",)), _RULES)

  def test_listed_warnings_are_accepted_and_named(self):
    warnings = (
        extraction.LogEntry("Too many fields", "Downsampling", ("orders",)),
        extraction.LogEntry(None, "Unknown type"),
    )

    accepted = extraction.check(
        self.extraction(warnings=warnings, warning_total=2), _RULES
    )

    self.assertEqual(
        accepted,
        [
            (
                "extractor warning accepted as normal for this source: Too many"
                " fields: Downsampling (orders). It means: fewer fields."
            ),
            (
                "extractor warning accepted as normal for this source: Unknown"
                " type. It means: a type is unknown."
            ),
        ],
    )

  def test_warning_must_match_title_and_message(self):
    cases = (
        extraction.LogEntry(None, "Downsampling"),
        extraction.LogEntry("Too many fields", "Downsampling a lot"),
        extraction.LogEntry("A title", "Unknown type"),
        extraction.LogEntry(None, "unknown type"),
    )
    for warning in cases:
      with self.subTest(warning=warning):
        with self.assertRaisesRegex(
            errors.RefusalError, "not known to be harmless"
        ):
          extraction.check(
              self.extraction(warnings=(warning,), warning_total=1), _RULES
          )

  def test_one_unlisted_warning_among_listed_ones(self):
    warnings = (
        extraction.LogEntry(None, "Unknown type"),
        extraction.LogEntry(None, "Registry unreachable"),
    )

    with self.assertRaisesRegex(errors.RefusalError, "not known") as raised:
      extraction.check(
          self.extraction(warnings=warnings, warning_total=2), _RULES
      )

    self.assertEqual(
        raised.exception.details, ("extractor warning: Registry unreachable",)
    )

  def test_no_metadata_warning_is_left_to_a_later_check(self):
    accepted = extraction.check(
        self.extraction(warnings=(_NO_METADATA,), warning_total=1), ()
    )

    self.assertEqual(
        accepted,
        [
            "extractor warning left to a later check: No metadata was produced"
            " by the source: Please check the source configuration, filters,"
            " and permissions. It means: the extractor produced no records;"
            " the check for an empty result decides whether the run"
            " continues."
        ],
    )

  def test_no_metadata_warning_with_records_written_is_refused(self):
    with self.assertRaisesRegex(
        errors.RefusalError, "not known to be harmless"
    ) as raised:
      extraction.check(
          self.extraction(
              warnings=(_NO_METADATA,), warning_total=1, records_written=1
          ),
          _RULES,
      )

    self.assertEqual(
        raised.exception.details,
        (
            (
                "extractor warning: No metadata was produced by the source:"
                " Please check the source configuration, filters, and"
                " permissions."
            ),
        ),
    )

  def test_no_metadata_warning_next_to_a_listed_warning(self):
    warnings = (extraction.LogEntry(None, "Unknown type"), _NO_METADATA)

    accepted = extraction.check(
        self.extraction(warnings=warnings, warning_total=2), _RULES
    )

    self.assertEqual(
        accepted,
        [
            (
                "extractor warning accepted as normal for this source: Unknown"
                " type. It means: a type is unknown."
            ),
            (
                "extractor warning left to a later check: No metadata was"
                " produced by the source: Please check the source"
                " configuration, filters, and permissions. It means: the"
                " extractor produced no records; the check for an empty result"
                " decides whether the run continues."
            ),
        ],
    )

  def test_no_metadata_warning_must_match_title_and_message(self):
    cases = (
        extraction.LogEntry(None, _NO_METADATA.message),
        extraction.LogEntry("No metadata was produced", _NO_METADATA.message),
        extraction.LogEntry(_NO_METADATA.title, "Please check the source."),
        extraction.LogEntry(_NO_METADATA.title, _NO_METADATA.message.lower()),
    )
    for warning in cases:
      with self.subTest(warning=warning):
        with self.assertRaisesRegex(
            errors.RefusalError, "not known to be harmless"
        ):
          extraction.check(
              self.extraction(warnings=(warning,), warning_total=1), _RULES
          )

  def test_unlisted_warning_next_to_the_no_metadata_warning(self):
    warnings = (_NO_METADATA, extraction.LogEntry(None, "Registry unreachable"))

    with self.assertRaisesRegex(errors.RefusalError, "not known") as raised:
      extraction.check(
          self.extraction(warnings=warnings, warning_total=2), _RULES
      )

    self.assertEqual(
        raised.exception.details, ("extractor warning: Registry unreachable",)
    )

  def test_more_kinds_of_warning_than_datahub_kept(self):
    warnings = (extraction.LogEntry(None, "Unknown type"),)

    with self.assertRaisesRegex(
        errors.RefusalError, "12 kinds of warning and kept only 1"
    ):
      extraction.check(
          self.extraction(warnings=warnings, warning_total=12), _RULES
      )


if __name__ == "__main__":
  unittest.main()
