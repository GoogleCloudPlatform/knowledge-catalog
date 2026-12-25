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

"""Tests of a whole run, with DataHub and Google Cloud replaced by stand-ins.

The golden test converts DataHub output that was recorded from a real MongoDB
with acryl-datahub 1.7.0.17 and compares the import file byte for byte.
"""

import dataclasses
import json
import os
import pathlib
import stat
import tempfile
import unittest
from unittest import mock

from kc_connector.core import errors
from kc_connector.core import extraction
from kc_connector.core import gcp
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import output as output_lib
from kc_connector.core import run as run_lib
from tests import fake_source
from tests import testing_support

_DEFAULT_NAME = (
    "kc_import_mongodb-2026_11_06-08_20_52-wg4whm_2026-11-06_08-20-56.jsonl"
)
_INSTANCE = "instance/shop-prod"
_DATABASE = "instance/shop-prod/databases/shop"
_ORDERS = "instance/shop-prod/databases/shop/schemas/orders"
# What the extractor itself reports when the source gives nothing, and the
# line that the connector prints for it when no record was written.
_NO_METADATA = extraction.LogEntry(
    "No metadata was produced by the source",
    "Please check the source configuration, filters, and permissions.",
)
_NO_METADATA_LINE = (
    "extractor warning left to a later check: No metadata was produced by the"
    " source: Please check the source configuration, filters, and"
    " permissions. It means: the extractor produced no records; the check for"
    " an empty result decides whether the run continues."
)


def _existing(*entry_ids: str):
  """Returns existing MongoDB entries of the test instance."""
  types = {1: "database-instance", 3: "database-database"}
  return [
      testing_support.existing_entry(
          entry_id, types.get(entry_id.count("/"), "database-schema")
      )
      for entry_id in entry_ids
  ]


class RunTestCase(unittest.TestCase):
  """Runs the connector in a temporary folder."""

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.folder = pathlib.Path(folder.name)
    self.output = self.folder / "kc_import.jsonl"
    self.lines: list[str] = []
    self.recipe = testing_support.mongodb_recipe()
    self.datahub = testing_support.FakeDatahub(
        testing_support.mongodb_records()
    )
    self.http = testing_support.google_cloud()

  def run_connector(self, **options) -> None:
    options.setdefault("output", self.output)
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=testing_support.ENTRY_GROUP,
            **options,
        ),
        testing_support.environment(
            self.recipe, self.datahub, self.http, self.lines
        ),
    )

  def assert_refused(
      self, message_pattern: str, **options
  ) -> errors.RefusalError:
    """Checks that the run is refused and that it changed nothing.

    No request that writes was sent, and the folder holds the files it held
    before, unchanged: no import file, no copy of DataHub's output and no
    temporary file.

    Args:
      message_pattern: What the refusal says, as a regular expression.
      **options: Options of the run.

    Returns:
      The refusal.
    """
    before = self.files()
    with self.assertRaisesRegex(errors.RefusalError, message_pattern) as raised:
      self.run_connector(**options)
    self.assertEqual(
        [r for r in self.http.requests if r[0] != "GET"], [], "a request wrote"
    )
    self.assertEqual(self.files(), before)
    return raised.exception

  def files(self) -> dict[str, bytes]:
    """Returns the content of every file in the temporary folder, by name."""
    return {
        str(path.relative_to(self.folder)): path.read_bytes()
        for path in sorted(self.folder.rglob("*"))
        if path.is_file()
    }

  def printed(self) -> str:
    return "\n".join(self.lines)

  def work_in_folder(self) -> None:
    """Makes the temporary folder the current folder for the test."""
    self.addCleanup(os.chdir, os.getcwd())
    os.chdir(self.folder)


class SuccessfulRunTest(RunTestCase):

  def test_import_file_equals_the_golden_file(self):
    self.run_connector()

    self.assertEqual(
        self.output.read_bytes(), testing_support.MONGODB_GOLDEN.read_bytes()
    )

  def test_mongodb_fully_qualified_names(self):
    container = "urn:li:container:shop"
    dataset = (
        "urn:li:dataset:(urn:li:dataPlatform:mongodb,"
        "shop-prod.shop.events.v2,PROD)"
    )
    instance = testing_support.instance_aspect("mongodb", "shop-prod")
    self.datahub = testing_support.FakeDatahub([
        testing_support.record(
            container, "containerProperties", {"name": "shop"}
        ),
        testing_support.record(
            container, "subTypes", {"typeNames": ["Database"]}
        ),
        testing_support.record(container, "dataPlatformInstance", instance),
        testing_support.record(
            dataset, "datasetProperties", {"name": "events.v2"}
        ),
        testing_support.record(dataset, "container", {"container": container}),
        testing_support.record(dataset, "dataPlatformInstance", instance),
    ])

    self.run_connector()

    fqns = [
        json.loads(line)["entry"]["fullyQualifiedName"]
        for line in self.output.read_text(encoding="utf-8").splitlines()
    ]
    self.assertEqual(
        fqns,
        [
            "mongodb:shop-prod",
            "mongodb:shop-prod.shop",
            "mongodb:collection:shop-prod.shop.`events.v2`",
        ],
    )

  def test_field_name_with_a_dot_is_written_whole(self):
    container = "urn:li:container:shop"
    dataset = (
        "urn:li:dataset:(urn:li:dataPlatform:mongodb,shop-prod.shop.users,PROD)"
    )
    instance = testing_support.instance_aspect("mongodb", "shop-prod")

    def field(path, native_type):
      return {
          "fieldPath": path,
          "nullable": True,
          "nativeDataType": native_type,
          "type": {"type": {"com.linkedin.schema.StringType": {}}},
      }

    def written(name, data_type, metadata_type, fields=None):
      item = {
          "name": name,
          "dataType": data_type,
          "metadataType": metadata_type,
          "mode": "NULLABLE",
      }
      if fields is not None:
        item["fields"] = fields
      return item

    self.datahub = testing_support.FakeDatahub([
        testing_support.record(
            container, "containerProperties", {"name": "shop"}
        ),
        testing_support.record(
            container, "subTypes", {"typeNames": ["Database"]}
        ),
        testing_support.record(container, "dataPlatformInstance", instance),
        testing_support.record(dataset, "datasetProperties", {"name": "users"}),
        testing_support.record(dataset, "container", {"container": container}),
        testing_support.record(dataset, "dataPlatformInstance", instance),
        testing_support.record(
            dataset,
            "schemaMetadata",
            {
                "fields": [
                    # No field `a` is listed.
                    field("a.b", "string"),
                    # A string holds no fields.
                    field("s", "string"),
                    field("s.t", "integer"),
                    field("prefs", "OBJECT"),
                    field("prefs.ui.theme", "string"),
                    field("prefs.lang", "string"),
                ]
            },
        ),
    ])

    self.run_connector()

    lines = self.output.read_text(encoding="utf-8").splitlines()
    schema = json.loads(lines[-1])["entry"]["aspects"][
        "dataplex-types.global.schema"
    ]
    self.assertEqual(
        schema["data"]["fields"],
        [
            written("a.b", "string", "STRING"),
            written("s", "string", "STRING"),
            written("s.t", "integer", "NUMBER"),
            written(
                "prefs",
                "OBJECT",
                "STRUCT",
                [
                    written("ui.theme", "string", "STRING"),
                    written("lang", "string", "STRING"),
                ],
            ),
        ],
    )

  def test_same_input_gives_the_same_bytes(self):
    self.run_connector()
    first = self.output.read_bytes()
    self.run_connector()

    self.assertEqual(self.output.read_bytes(), first)

  def test_without_output_names_the_file_after_the_extraction(self):
    self.work_in_folder()

    self.run_connector(output=None)

    self.assertTrue((self.folder / _DEFAULT_NAME).is_file())
    self.assertIn(f"wrote the import file {_DEFAULT_NAME}", self.printed())

  def test_does_not_keep_datahub_output_by_default(self):
    self.run_connector()

    self.assertEqual(sorted(self.files()), ["kc_import.jsonl"])
    self.assertNotIn("kept the extractor's output", self.printed())

  def test_keeps_sanitized_datahub_output_with_0600_when_enabled(self):
    records = testing_support.mongodb_records()
    # Inject credentials in externalUrl and a recipe secret in an aspect field.
    uri = self.recipe["source"]["config"]["connect_uri"]
    records = [
        *records,
        testing_support.record(
            records[0]["entityUrn"],
            "datasetProperties",
            {
                "name": "orders",
                "externalUrl": (
                    "https://user:ext-secret@db.example/orders"
                    "?token=ext-query-tok&authSource=admin"
                ),
                "description": f"from {uri} with Bearer secret-tok",
                "customProperties": {f"key-{uri}": "val"},
            },
            run_id=records[0]["systemMetadata"]["runId"],
        ),
    ]
    self.datahub = testing_support.FakeDatahub(records)

    self.run_connector(keep_extractor_output=True)

    kept = self.folder / "kc_import.extractor.json"
    self.assertEqual(
        sorted(self.files()), ["kc_import.extractor.json", "kc_import.jsonl"]
    )
    self.assertEqual(stat.S_IMODE(kept.stat().st_mode), 0o600)
    saved_text = kept.read_text(encoding="utf-8")
    for leaked in (
        "ext-secret",
        "ext-query-tok",
        "not-a-real-password",
        uri,
        "secret-tok",
    ):
      self.assertNotIn(leaked, saved_text)
    saved = json.loads(saved_text)
    injected = saved[-1]["aspect"]["json"]
    self.assertEqual(
        injected["externalUrl"],
        "https://db.example/orders?token=***&authSource=admin",
    )
    self.assertEqual(injected["description"], "from *** with Bearer ***")
    self.assertEqual(injected["customProperties"], {"key-***": "val"})
    self.assertIn(f"kept the extractor's output as {kept}", self.lines)

  def test_datahub_runs_with_the_recipe_as_read(self):
    self.run_connector()

    self.assertEqual(self.datahub.recipes, [self.recipe])

  def test_says_what_was_not_used(self):
    self.run_connector()

    self.assertIn(
        "extractor output not used: 5 x browsePathsV2, 5 x status", self.lines
    )

  def test_says_nothing_about_unused_output_when_all_of_it_was_used(self):
    self.datahub = testing_support.FakeDatahub([
        record
        for record in testing_support.mongodb_records()
        if record["aspectName"] not in ("browsePathsV2", "status")
    ])

    self.run_connector()

    self.assertEqual(
        self.output.read_bytes(), testing_support.MONGODB_GOLDEN.read_bytes()
    )
    self.assertNotIn("not used", self.printed())

  def test_never_prints_the_connection_string(self):
    self.run_connector(bucket="my-bucket")

    self.assertNotIn("not-a-real-password", self.printed())
    self.assertNotIn("not-a-real-password", self.output.read_text())

  def test_without_bucket_writes_only_and_prints_the_commands(self):
    self.run_connector()

    self.assertEqual({r[0] for r in self.http.requests}, {"GET"})
    printed = self.printed()
    self.assertIn("not uploaded and not imported", printed)
    self.assertIn("replace YOUR_BUCKET with your bucket", printed)
    self.assertIn(
        "gs://YOUR_BUCKET/mongodb/shop-prod/20260102T030405Z/kc_import.jsonl",
        printed,
    )
    self.assertIn(
        "  gcloud dataplex metadata-jobs create"
        " mongodb-shop-prod-20260102-030405 \\",
        self.lines,
    )
    self.assertIn("    --import-entry-sync-mode=FULL \\", self.lines)
    self.assertIn("    --import-aspect-sync-mode=INCREMENTAL \\", self.lines)

  def test_bucket_uploads_and_starts_the_import_job(self):
    self.run_connector(bucket="my-bucket")

    uploads = self.http.sent("POST", r"storage\.googleapis\.com")
    self.assertEqual(len(uploads), 1)
    self.assertIn("/b/my-bucket/o?", uploads[0])
    self.assertIn("ifGenerationMatch=0", uploads[0])
    self.assertIn(
        "name=mongodb%2Fshop-prod%2F20260102T030405Z%2Fkc_import.jsonl",
        uploads[0],
    )
    jobs = [r for r in self.http.requests if "/metadataJobs?" in r[1]]
    self.assertEqual(len(jobs), 1)
    self.assertIn("metadataJobId=mongodb-shop-prod-20260102-030405", jobs[0][1])
    types = "projects/dataplex-connector-types/locations/global/entryTypes/"
    self.assertEqual(
        json.loads(jobs[0][2]),
        {
            "type": "IMPORT",
            "importSpec": {
                "sourceStorageUri": (
                    "gs://my-bucket/mongodb/shop-prod/20260102T030405Z/"
                ),
                "entrySyncMode": "FULL",
                "aspectSyncMode": "INCREMENTAL",
                "scope": {
                    "entryGroups": [
                        "projects/123456789012/locations/us-central1"
                        "/entryGroups/mongodb-shop-prod"
                    ],
                    "entryTypes": [
                        types + "database-instance",
                        types + "database-database",
                        types + "database-schema",
                    ],
                    "aspectTypes": [
                        (
                            "projects/dataplex-connector-types/locations/global"
                            "/aspectTypes/source-metadata"
                        ),
                        (
                            "projects/dataplex-types/locations/global"
                            "/aspectTypes/schema"
                        ),
                    ],
                },
            },
        },
    )
    self.assertRegex(self.lines[-1], "^import job started, not finished:")
    self.assertIn(
        "  gcloud dataplex metadata-jobs describe"
        " mongodb-shop-prod-20260102-030405 \\",
        self.lines,
    )

  def test_no_import_uploads_and_prints_the_import_command(self):
    self.run_connector(bucket="my-bucket", start_import=False)

    self.assertEqual(
        len(self.http.sent("POST", r"storage\.googleapis\.com")), 1
    )
    self.assertEqual(self.http.sent("POST", r"/metadataJobs\?"), [])
    self.assertIn("uploaded and not imported", self.printed())
    self.assertIn(
        "    --import-source-storage-uri="
        "gs://my-bucket/mongodb/shop-prod/20260102T030405Z/ \\",
        self.lines,
    )

  def test_project_number_in_the_name_needs_no_lookup(self):
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=gcp.EntryGroup(
                testing_support.PROJECT_NUMBER,
                "us-central1",
                "mongodb-shop-prod",
            ),
            output=self.output,
        ),
        testing_support.environment(
            self.recipe, self.datahub, self.http, self.lines
        ),
    )

    self.assertEqual(self.http.sent("GET", "cloudresourcemanager"), [])
    golden = testing_support.MONGODB_GOLDEN.read_bytes()
    expected = golden.replace(
        f'"resource": "projects/{testing_support.PROJECT}/'.encode(),
        f'"resource": "projects/{testing_support.PROJECT_NUMBER}/'.encode(),
    )
    self.assertNotEqual(expected, golden)
    self.assertEqual(self.output.read_bytes(), expected)

  def test_normal_warning_is_accepted_and_printed(self):
    self.datahub = testing_support.FakeDatahub(
        testing_support.mongodb_records(),
        warnings=[
            extraction.LogEntry(
                None, "Unrecognized column types found", ("Collection: x",)
            )
        ],
    )

    self.run_connector()

    self.assertTrue(self.output.is_file())
    self.assertIn(
        "extractor warning accepted as normal for this source: Unrecognized"
        " column types found (Collection: x)",
        self.printed(),
    )


class RefusalBeforeExtractionTest(RunTestCase):

  def assert_datahub_did_not_run(self):
    self.assertEqual(self.datahub.recipes, [])
    self.assertFalse(self.output.exists())

  def test_recipe_that_fails_a_check(self):
    self.recipe["transformers"] = [{"type": "simple_add_dataset_tags"}]

    self.assert_refused("transformers block")

    self.assert_datahub_did_not_run()
    self.assertEqual(self.http.requests, [])

  def test_entry_group_that_does_not_exist(self):
    self.http.answer("GET", r"/entries\?", status=404)

    refusal = self.assert_refused("was not found.*the command above")

    self.assertEqual(
        refusal.details[1],
        "  gcloud dataplex entry-groups create mongodb-shop-prod \\",
    )
    self.assert_datahub_did_not_run()

  def test_output_that_is_a_folder(self):
    self.assert_refused("it is a folder", output=self.folder)

    self.assert_datahub_did_not_run()
    self.assertEqual(self.http.requests, [])
    self.assertNotIn("is from an earlier run", self.printed())

  def test_output_in_a_place_that_is_no_folder(self):
    (self.folder / "a_file").write_text("x")

    self.assert_refused(
        "is not a folder that you may write to",
        output=self.folder / "a_file" / "sub" / "out.jsonl",
    )

    self.assert_datahub_did_not_run()
    self.assertEqual(self.http.requests, [])

  def test_default_output_in_a_folder_that_cannot_be_written_to(self):
    self.work_in_folder()
    self.folder.chmod(0o500)
    self.addCleanup(self.folder.chmod, 0o700)
    if os.access(self.folder, os.W_OK):
      self.skipTest("this user may write to every folder")

    self.assert_refused(
        "without --output it goes to the current folder, which is not a"
        " folder that you may write to. Pass --output",
        output=None,
    )

    self.assert_datahub_did_not_run()
    self.assertEqual(self.http.requests, [])

  def test_default_output_is_checked_before_anything_else(self):
    self.work_in_folder()

    with mock.patch.object(os, "access", autospec=True, return_value=False):
      self.assert_refused("Pass --output with a path", output=None)

    self.assert_datahub_did_not_run()
    self.assertEqual(self.http.requests, [])

  def test_output_in_a_folder_that_does_not_exist_yet(self):
    self.output = self.folder / "new" / "deeper" / "out.jsonl"

    self.run_connector()

    self.assertTrue(self.output.is_file())

  def test_no_permission_to_list_the_entries(self):
    self.http.answer("GET", r"/entries\?", status=403)

    self.assert_refused(r"dataplex\.entries\.list")

    self.assert_datahub_did_not_run()

  def test_list_call_that_fails(self):
    self.http.answer("GET", r"/entries\?", status=500)

    self.assert_refused(r"HTTP 500")

    self.assert_datahub_did_not_run()

  def test_project_number_lookup_that_fails(self):
    self.http.answer("GET", "cloudresourcemanager", status=403)

    self.assert_refused(r"resourcemanager\.projects\.get")

    self.assert_datahub_did_not_run()

  def test_entry_group_with_another_instance(self):
    self.http = testing_support.google_cloud(_existing("instance/other-prod"))

    refusal = self.assert_refused("not of MONGODB instance 'shop-prod'")

    self.assertEqual(
        refusal.details,
        ("entry of another source instance: instance/other-prod",),
    )
    self.assert_datahub_did_not_run()

  def test_entry_group_with_another_source_system(self):
    self.http = testing_support.google_cloud([
        testing_support.existing_entry(
            _INSTANCE, "database-instance", system="MySQL"
        )
    ])

    self.assert_refused("not of MONGODB instance 'shop-prod'")

    self.assert_datahub_did_not_run()


class RefusalAfterExtractionTest(RunTestCase):

  def test_datahub_failure(self):
    self.datahub = testing_support.FakeDatahub(
        testing_support.mongodb_records()[:5],
        failures=[
            extraction.LogEntry(
                "Pipeline Error",
                "Ingestion pipeline raised an unexpected exception!",
            )
        ],
    )

    refusal = self.assert_refused("The extractor reported a failure")

    self.assertIn("Pipeline Error", refusal.details[0])
    self.assertFalse(self.output.exists())

  def test_warning_that_is_not_listed_as_normal(self):
    self.datahub = testing_support.FakeDatahub(
        testing_support.mongodb_records(),
        warnings=[extraction.LogEntry(None, "Something else happened")],
    )

    self.assert_refused("warning that is not known to be harmless")

    self.assertFalse(self.output.exists())

  def test_file_with_fewer_records_than_datahub_wrote(self):
    self.datahub = testing_support.FakeDatahub(
        testing_support.mongodb_records(), records_written=30
    )

    self.assert_refused("wrote 30 records, and its file holds 29")

  def test_entities_of_another_instance(self):
    self.recipe["source"]["config"]["platform_instance"] = "other-prod"

    self.assert_refused("5 entities that are not of platform")

  def test_child_without_its_parent(self):
    records = [
        r
        for r in testing_support.mongodb_records()
        if r["entityType"] != "container"
    ]
    self.datahub = testing_support.FakeDatahub(records)

    refusal = self.assert_refused("not consistent: 4 objects")

    self.assertIn("is not in the output", refusal.details[0])

  def test_empty_result(self):
    self.datahub = testing_support.FakeDatahub([])

    self.assert_refused("no objects below the top level.*--allow-empty")

  def test_allow_empty_accepts_an_empty_result(self):
    self.datahub = testing_support.FakeDatahub([])

    self.run_connector(allow_empty=True)

    lines = self.output.read_text().splitlines()
    self.assertEqual(len(lines), 1)
    self.assertRegex(json.loads(lines[0])["entry"]["name"], f"/{_INSTANCE}$")
    self.assertIn(
        "override: --allow-empty accepts a result with no objects below the"
        " top level",
        self.lines,
    )

  def test_allow_empty_without_records_needs_output(self):
    self.datahub = testing_support.FakeDatahub([])

    self.work_in_folder()

    self.assert_refused("Pass --output", allow_empty=True, output=None)

    self.assertEqual(list(self.folder.iterdir()), [])

  def test_no_metadata_warning_gives_the_empty_result_refusal(self):
    self.datahub = testing_support.FakeDatahub([], warnings=[_NO_METADATA])

    self.assert_refused("no objects below the top level.*--allow-empty")

    self.assertIn(_NO_METADATA_LINE, self.lines)
    self.assertNotIn("accepted as normal", self.printed())

  def test_allow_empty_accepts_a_result_with_the_no_metadata_warning(self):
    self.datahub = testing_support.FakeDatahub([], warnings=[_NO_METADATA])

    self.run_connector(allow_empty=True)

    lines = self.output.read_text().splitlines()
    self.assertEqual(len(lines), 1)
    self.assertRegex(json.loads(lines[0])["entry"]["name"], f"/{_INSTANCE}$")
    self.assertIn(_NO_METADATA_LINE, self.lines)
    self.assertIn(
        "override: --allow-empty accepts a result with no objects below the"
        " top level",
        self.lines,
    )

  def test_no_metadata_warning_with_allow_empty_still_needs_output(self):
    self.datahub = testing_support.FakeDatahub([], warnings=[_NO_METADATA])

    self.work_in_folder()

    self.assert_refused("Pass --output", allow_empty=True, output=None)

    self.assertEqual(list(self.folder.iterdir()), [])

  def test_no_metadata_warning_with_allow_empty_still_checks_deletions(self):
    self.datahub = testing_support.FakeDatahub([], warnings=[_NO_METADATA])
    self.http = testing_support.google_cloud(
        _existing(_INSTANCE, _DATABASE, _ORDERS)
    )

    self.assert_refused("will delete 2 of 3", allow_empty=True)

    self.assertFalse(self.output.exists())

  def test_no_metadata_warning_with_records_is_refused(self):
    self.datahub = testing_support.FakeDatahub(
        testing_support.mongodb_records(), warnings=[_NO_METADATA]
    )

    refusal = self.assert_refused("warning that is not known to be harmless")

    self.assertEqual(
        refusal.details,
        (
            (
                "extractor warning: No metadata was produced by the source:"
                " Please check the source configuration, filters, and"
                " permissions."
            ),
        ),
    )
    self.assertFalse(self.output.exists())

  def test_another_warning_next_to_the_no_metadata_warning_is_refused(self):
    self.datahub = testing_support.FakeDatahub(
        [],
        warnings=[
            _NO_METADATA,
            extraction.LogEntry(None, "Something else happened"),
        ],
    )

    refusal = self.assert_refused(
        "warning that is not known to be harmless", allow_empty=True
    )

    self.assertEqual(
        refusal.details, ("extractor warning: Something else happened",)
    )

  def test_deletions_above_the_threshold(self):
    gone = [f"{_DATABASE}/schemas/gone{i}" for i in range(3)]
    self.http = testing_support.google_cloud(
        _existing(_INSTANCE, _DATABASE, _ORDERS, *gone)
    )

    refusal = self.assert_refused(
        r"will delete 3 of 6 existing entries \(50\.0%\).*more than 20%"
    )

    self.assertEqual(
        refusal.details, tuple(f"the import will delete: {e}" for e in gone)
    )
    self.assertFalse(self.output.exists())

  def test_deletions_below_the_threshold_are_printed(self):
    self.http = testing_support.google_cloud(
        _existing(
            _INSTANCE,
            _DATABASE,
            _ORDERS,
            f"{_DATABASE}/schemas/customers",
            f"{_DATABASE}/schemas/active_orders",
            f"{_DATABASE}/schemas/gone",
        )
    )

    self.run_connector()

    self.assertIn(
        f"the import will delete: {_DATABASE}/schemas/gone", self.lines
    )
    self.assertIn(
        "deletion check: the import will delete 1 of 6 existing entries"
        " (16.7%), which are not in the new import file",
        self.lines,
    )

  def test_max_delete_percent_raises_the_threshold(self):
    gone = [f"{_DATABASE}/schemas/gone{i}" for i in range(3)]
    self.http = testing_support.google_cloud(
        _existing(_INSTANCE, _DATABASE, _ORDERS, *gone)
    )

    self.run_connector(max_delete_percent=50.0)

    self.assertTrue(self.output.is_file())
    self.assertIn(
        "override: --max-delete-percent sets the deletion threshold to 50%",
        self.lines,
    )

  def test_empty_result_for_a_full_entry_group_needs_both_overrides(self):
    self.datahub = testing_support.FakeDatahub([])
    self.http = testing_support.google_cloud(
        _existing(_INSTANCE, _DATABASE, _ORDERS)
    )

    self.assert_refused("will delete 2 of 3", allow_empty=True)
    self.run_connector(allow_empty=True, max_delete_percent=100.0)

    self.assertEqual(len(self.output.read_text().splitlines()), 1)

  def test_refusal_keeps_a_file_of_an_earlier_run_and_warns(self):
    self.output.write_text("from an earlier run\n")
    self.datahub = testing_support.FakeDatahub([])

    self.assert_refused("no objects below the top level")

    self.assertEqual(self.output.read_text(), "from an earlier run\n")
    self.assertIn(
        f"warning: {self.output} is from an earlier run. It was not replaced;"
        " do not import it.",
        self.lines,
    )

  def test_refusal_with_the_default_name_has_no_file_to_warn_about(self):
    self.work_in_folder()
    self.datahub = testing_support.FakeDatahub(
        testing_support.mongodb_records(), records_written=30
    )

    self.assert_refused("wrote 30 records", output=None)

    self.assertNotIn("is from an earlier run", self.printed())

  def test_failed_write_keeps_a_file_of_an_earlier_run_and_warns(self):
    self.output.write_text("from an earlier run\n")
    failed = errors.RefusalError("The import file could not be written")

    with mock.patch.object(
        output_lib, "write", autospec=True, side_effect=failed
    ):
      self.assert_refused("could not be written")

    self.assertIn(
        f"warning: {self.output} is from an earlier run. It was not replaced;"
        " do not import it.",
        self.lines,
    )

  def test_error_that_is_no_refusal_also_warns_about_an_earlier_file(self):
    self.output.write_text("from an earlier run\n")
    self.datahub = testing_support.FakeDatahub([], error=RuntimeError("bug"))

    with self.assertRaisesRegex(RuntimeError, "bug"):
      self.run_connector()

    self.assertEqual(
        self.files(), {"kc_import.jsonl": b"from an earlier run\n"}
    )
    self.assertIn("is from an earlier run", self.lines[-1])

  def test_interrupt_also_warns_about_an_earlier_file(self):
    self.output.write_text("from an earlier run\n")
    self.datahub = testing_support.FakeDatahub([], error=KeyboardInterrupt())

    with self.assertRaises(KeyboardInterrupt):
      self.run_connector()

    self.assertEqual(
        self.files(), {"kc_import.jsonl": b"from an earlier run\n"}
    )
    self.assertIn("is from an earlier run", self.lines[-1])

  def test_datahub_output_that_cannot_be_kept_is_a_warning(self):
    with mock.patch.object(
        output_lib,
        "write_text",
        autospec=True,
        side_effect=OSError("disk full"),
    ):
      self.run_connector(bucket="my-bucket", keep_extractor_output=True)

    self.assertEqual(
        self.output.read_bytes(), testing_support.MONGODB_GOLDEN.read_bytes()
    )
    self.assertIn(
        "warning: the extractor's output could not be kept as"
        f" {self.folder / 'kc_import.extractor.json'} (disk full)",
        self.lines,
    )
    self.assertEqual(len(self.http.sent("POST", r"/metadataJobs\?")), 1)


class LeftOutTest(RunTestCase):

  def test_says_what_the_profile_skipped_and_what_datahub_repeated(self):
    urn = (
        "urn:li:dataset:(urn:li:dataPlatform:mongodb,"
        "shop-prod.shop.system.views,PROD)"
    )
    records = testing_support.mongodb_records()
    records += [
        testing_support.record(
            urn,
            "datasetProperties",
            {"name": "system.views"},
            run_id=records[0]["systemMetadata"]["runId"],
        ),
        testing_support.record(
            urn,
            "dataPlatformInstance",
            testing_support.instance_aspect("mongodb", "shop-prod"),
            run_id=records[0]["systemMetadata"]["runId"],
        ),
        records[1],
    ]
    self.datahub = testing_support.FakeDatahub(records)

    self.run_connector()

    self.assertEqual(
        self.output.read_bytes(), testing_support.MONGODB_GOLDEN.read_bytes()
    )
    self.assertIn(
        "left out by a rule of the profile: 1 x system collection", self.lines
    )
    self.assertIn(
        "the extractor repeated 1 aspects; the last one of each was used",
        self.lines,
    )

  def test_says_how_many_schema_fields_were_left_out(self):
    self.run_connector()

    self.assertIn(
        "schema fields left out, because Knowledge Catalog rejects their"
        " names or takes no more than 10,000 fields in one schema: 3",
        self.lines,
    )

  def test_counts_all_omitted_schema_fields_in_summary_and_properties(self):
    class _AllOmittedProfile(fake_source.StreamProfile):

      def convert(self, entities_seq, settings):
        del settings
        return model.Conversion(
            tuple(
                model.SourceObject(
                    "topic",
                    "orders",
                    "TOPIC",
                    {},
                    urn=e.urn,
                    omitted_schema_fields=("", "@1"),
                )
                for e in entities_seq
            )
        )

    profile = _AllOmittedProfile()
    recipe = {
        "source": {
            "type": "stream",
            "config": {
                "platform_instance": "c1",
                "region": "eu",
                "read_messages": False,
            },
        }
    }
    urn = fake_source.topic_urn("orders")
    records = [
        testing_support.record(urn, "topicProperties", {"name": "orders"}),
        testing_support.record(
            urn,
            "dataPlatformInstance",
            testing_support.instance_aspect("stream", "c1"),
        ),
    ]
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=testing_support.ENTRY_GROUP,
            output=self.output,
        ),
        dataclasses.replace(
            testing_support.environment(
                recipe,
                testing_support.FakeDatahub(records),
                self.http,
                self.lines,
            ),
            profiles={"stream": profile},
        ),
    )

    self.assertIn(
        "schema fields left out, because Knowledge Catalog rejects their"
        " names or takes no more than 10,000 fields in one schema: 2",
        self.lines,
    )
    items = [
        json.loads(line)
        for line in self.output.read_text(encoding="utf-8").splitlines()
    ]
    topic_entry = items[-1]["entry"]
    self.assertNotIn("dataplex-types.global.schema", topic_entry["aspects"])
    properties = topic_entry["aspects"][
        "dataplex-connector-types.global.source-metadata"
    ]["data"]["properties"]
    self.assertEqual(properties["schema_fields_omitted"], "2 (, @1)")


class SecretsTest(RunTestCase):
  """DataHub's text is printed without the recipe's other values."""

  _URI = "mongodb://reader:not-a-real-password@localhost"

  def test_failure_context_that_quotes_the_connection_string(self):
    self.datahub = testing_support.FakeDatahub(
        [],
        failures=[
            extraction.LogEntry(
                "Pipeline Error", "It broke", (f"cannot reach {self._URI}",)
            )
        ],
    )

    refusal = self.assert_refused("The extractor reported a failure")

    self.assertEqual(
        refusal.details,
        ("extractor failure: Pipeline Error: It broke (cannot reach ***)",),
    )

  def test_failure_title_and_message_that_quote_the_connection_string(self):
    self.datahub = testing_support.FakeDatahub(
        [],
        failures=[
            extraction.LogEntry(
                f"Failed for {self._URI}",
                "Auth rejected password 'not-a-real-password'",
                (f"uri={self._URI}",),
            )
        ],
    )

    refusal = self.assert_refused("The extractor reported a failure")

    self.assertEqual(
        refusal.details,
        (
            (
                "extractor failure: Failed for ***: Auth rejected password"
                " '***' (uri=***)"
            ),
        ),
    )
    self.assertNotIn("not-a-real-password", str(refusal))
    self.assertIsNone(refusal.__cause__)
    self.assertTrue(refusal.__suppress_context__)

  def test_error_that_quotes_a_part_of_the_connection_string(self):
    self.datahub = testing_support.FakeDatahub(
        [],
        error=errors.RefusalError(
            "The extractor could not run (ConfigError: bad password"
            " 'not-a-real-password' for reader)",
            ["detail with reader:not-a-real-password"],
        ),
    )

    refusal = self.assert_refused("bad password '\\*\\*\\*' for reader")

    self.assertEqual(refusal.details, ("detail with ***",))
    self.assertIsNone(refusal.__cause__)
    self.assertTrue(refusal.__suppress_context__)

  def test_unmatched_warning_title_and_message_are_masked(self):
    self.datahub = testing_support.FakeDatahub(
        testing_support.mongodb_records(),
        warnings=[
            extraction.LogEntry(
                f"Warning for {self._URI}",
                "Rejected 'not-a-real-password'",
                (f"at {self._URI}",),
            )
        ],
    )

    refusal = self.assert_refused("warning that is not known to be harmless")

    self.assertEqual(
        refusal.details,
        ("extractor warning: Warning for ***: Rejected '***' (at ***)",),
    )
    self.assertNotIn("not-a-real-password", str(refusal))
    self.assertIsNone(refusal.__cause__)
    self.assertTrue(refusal.__suppress_context__)

  def test_accepted_warning_that_quotes_the_connection_string(self):
    self.datahub = testing_support.FakeDatahub(
        testing_support.mongodb_records(),
        warnings=[
            extraction.LogEntry(
                None, "Unrecognized column types found", (self._URI,)
            )
        ],
    )

    self.run_connector(bucket="my-bucket")

    self.assertNotIn("not-a-real-password", self.printed())
    self.assertIn("Unrecognized column types found (***)", self.printed())

  def test_normal_warning_matches_when_secret_is_a_substring(self):
    uri = "mongodb://reader:column@localhost"
    self.recipe["source"]["config"]["connect_uri"] = uri
    self.datahub = testing_support.FakeDatahub(
        testing_support.mongodb_records(),
        warnings=[
            extraction.LogEntry(
                None, "Unrecognized column types found", (f"uri={uri}",)
            )
        ],
    )

    self.run_connector()

    self.assertTrue(self.output.is_file())
    self.assertIn(
        "extractor warning accepted as normal for this source:"
        " Unrecognized *** types found (uri=***)",
        self.printed(),
    )
    self.assertNotIn("column", self.printed())

  def test_settings_that_the_profile_names_are_not_replaced(self):
    self.datahub = testing_support.FakeDatahub(
        [],
        failures=[
            extraction.LogEntry(
                None, "It broke", ("instance shop-prod, PROD, SELF_HOSTED",)
            )
        ],
    )

    refusal = self.assert_refused("The extractor reported a failure")

    self.assertEqual(
        refusal.details,
        (
            (
                "extractor failure: It broke (instance shop-prod, PROD,"
                " SELF_HOSTED)"
            ),
        ),
    )


class PublishFailureTest(RunTestCase):

  def test_failed_upload_starts_no_import_and_prints_the_commands(self):
    self.http.answer("POST", r"storage\.googleapis\.com", status=403)

    with self.assertRaisesRegex(errors.RefusalError, "Nothing was imported"):
      self.run_connector(bucket="my-bucket")

    self.assertEqual(self.http.sent("POST", r"/metadataJobs\?"), [])
    self.assertNotIn("is from an earlier run", self.printed())
    self.assertEqual(
        self.output.read_bytes(), testing_support.MONGODB_GOLDEN.read_bytes()
    )
    self.assertIn("  gcloud storage cp \\", self.lines)
    self.assertIn(
        "  gcloud dataplex metadata-jobs create"
        " mongodb-shop-prod-20260102-030405 \\",
        self.lines,
    )

  def test_credentials_rejected_at_the_upload(self):
    self.http.answer("POST", r"storage\.googleapis\.com", status=401)

    with self.assertRaisesRegex(
        errors.RefusalError,
        "did not accept the credentials.*Nothing was imported",
    ):
      self.run_connector(bucket="my-bucket")

    self.assertEqual(self.http.sent("POST", r"/metadataJobs\?"), [])

  def test_failed_job_creation_prints_the_status_and_import_commands(self):
    self.http.answer("POST", r"/metadataJobs\?", status=403)

    with self.assertRaisesRegex(errors.RefusalError, "nothing was imported"):
      self.run_connector(bucket="my-bucket")

    self.assertIn(
        "  gcloud dataplex metadata-jobs describe"
        " mongodb-shop-prod-20260102-030405 \\",
        self.lines,
    )
    self.assertIn(
        "  gcloud dataplex metadata-jobs create"
        " mongodb-shop-prod-20260102-030405 \\",
        self.lines,
    )
    self.assertNotIn("import job started", self.printed())


class LongDescriptionRunTest(RunTestCase):
  """Tests how a run reports descriptions over Knowledge Catalog's limit."""

  def _run_with_descriptions(
      self,
      descriptions: dict[str, str | None],
      *,
      truncate: bool,
      top_description: str | None = None,
  ) -> list[dict[str, object]]:
    class _DescribingProfile(fake_source.StreamProfile):
      truncate_long_description = truncate

      def top_level(self, key, settings):
        top = super().top_level(key, settings)
        if top_description is None:
          return top
        return dataclasses.replace(top, description=top_description)

      def convert(self, entities_, settings):
        del settings
        objects = []
        for entity in entities_:
          props = entity.aspects.get("topicProperties", {})
          objects.append(
              model.SourceObject(
                  level="topic",
                  name=props["name"],
                  native_type="TOPIC",
                  properties={},
                  urn=entity.urn,
                  description=props.get("description"),
              )
          )
        return model.Conversion(tuple(objects))

    recipe = {
        "source": {
            "type": "stream",
            "config": {
                "platform_instance": "c1",
                "region": "eu",
                "read_messages": False,
            },
        },
        "pipeline_name": "kc-stream-c1",
    }
    instance = testing_support.instance_aspect("stream", "c1")
    records = []
    for name, description in descriptions.items():
      urn = fake_source.topic_urn(name)
      props = {"name": name}
      if description is not None:
        props["description"] = description
      records.extend([
          testing_support.record(urn, "topicProperties", props),
          testing_support.record(urn, "dataPlatformInstance", instance),
      ])
    datahub = testing_support.FakeDatahub(records)
    env = dataclasses.replace(
        testing_support.environment(recipe, datahub, self.http, self.lines),
        profiles={"stream": _DescribingProfile()},
    )
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=testing_support.ENTRY_GROUP,
            output=self.output,
        ),
        env,
    )
    return [
        json.loads(line)
        for line in self.output.read_text(encoding="utf-8").splitlines()
    ]

  def test_shortened_descriptions_are_printed_and_marked(self):
    limit = import_items.MAX_DESCRIPTION_CHARS
    items = self._run_with_descriptions(
        {
            "a": "a" * (limit + 10),
            "b": "b" * (limit + 25),
            "c": "c" * limit,
        },
        truncate=True,
    )

    self.assertIn(
        "descriptions shortened, because Knowledge Catalog takes no more than"
        " 2,000 characters: 2",
        self.lines,
    )
    self.assertNotIn("descriptions left out", self.printed())
    by_name = {
        item["entry"]["entrySource"]["displayName"]: item["entry"]
        for item in items[1:]
    }
    self.assertEqual(by_name["a"]["entrySource"]["description"], "a" * limit)
    self.assertEqual(
        by_name["a"]["aspects"][
            "dataplex-connector-types.global.source-metadata"
        ]["data"]["properties"],
        {
            "description_truncated": "true",
            "description_original_chars": str(limit + 10),
        },
    )
    self.assertEqual(by_name["c"]["entrySource"]["description"], "c" * limit)

  def test_default_omits_long_descriptions_and_prints_left_out_line(self):
    limit = import_items.MAX_DESCRIPTION_CHARS
    items = self._run_with_descriptions(
        {"a": "a" * (limit + 1), "b": "b" * limit},
        truncate=False,
    )

    self.assertIn(
        "descriptions left out, because Knowledge Catalog takes no more than"
        " 2,000 characters: 1",
        self.lines,
    )
    self.assertNotIn("descriptions shortened", self.printed())
    by_name = {
        item["entry"]["entrySource"]["displayName"]: item["entry"]
        for item in items[1:]
    }
    self.assertNotIn("description", by_name["a"]["entrySource"])
    self.assertEqual(
        by_name["a"]["aspects"][
            "dataplex-connector-types.global.source-metadata"
        ]["data"]["properties"],
        {"description_omitted_chars": str(limit + 1)},
    )

  def test_descriptions_within_limit_print_no_notice(self):
    limit = import_items.MAX_DESCRIPTION_CHARS
    self._run_with_descriptions({"a": "a" * limit, "b": None}, truncate=True)

    self.assertNotIn("descriptions shortened", self.printed())
    self.assertNotIn("descriptions left out", self.printed())

  def test_top_level_long_description_is_included_in_run_count(self):
    limit = import_items.MAX_DESCRIPTION_CHARS
    items = self._run_with_descriptions(
        {"a": "a" * (limit + 5), "b": "b" * limit},
        truncate=True,
        top_description="t" * (limit + 3),
    )

    self.assertIn(
        "descriptions shortened, because Knowledge Catalog takes no more than"
        " 2,000 characters: 2",
        self.lines,
    )
    top_entry = items[0]["entry"]
    self.assertEqual(top_entry["entrySource"]["description"], "t" * limit)
    self.assertEqual(
        top_entry["aspects"]["dataplex-connector-types.global.source-metadata"][
            "data"
        ]["properties"],
        {
            "region": "eu",
            "description_truncated": "true",
            "description_original_chars": str(limit + 3),
        },
    )

  def test_non_bmp_description_over_utf16_limit_is_counted_in_run_summary(self):
    limit = import_items.MAX_DESCRIPTION_CHARS
    emoji = "\U0001f600"
    self._run_with_descriptions(
        {"a": emoji * (limit // 2 + 1), "b": emoji * (limit // 2)},
        truncate=True,
    )

    self.assertIn(
        "descriptions shortened, because Knowledge Catalog takes no more than"
        " 2,000 characters: 1",
        self.lines,
    )


class SecretsOutTest(RunTestCase):

  def test_populates_profile_secrets_on_normal_run(self):
    secrets: list[str] = []
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=testing_support.ENTRY_GROUP,
            output=self.output,
        ),
        testing_support.environment(
            self.recipe, self.datahub, self.http, self.lines
        ),
        secrets_out=secrets,
    )

    self.assertIn("not-a-real-password", secrets)
    self.assertIn("mongodb://reader:not-a-real-password@localhost", secrets)
    # Profile-named settings are removed once the profile is resolved.
    self.assertNotIn("shop-prod", secrets)

  def test_populates_fallback_secrets_before_recipe_check(self):
    secrets: list[str] = []
    with mock.patch.object(
        run_lib.recipe_lib,
        "check",
        side_effect=RuntimeError("boom"),
    ):
      with self.assertRaisesRegex(RuntimeError, "boom"):
        run_lib.run(
            run_lib.Options(
                recipe=pathlib.Path("recipe.yaml"),
                entry_group=testing_support.ENTRY_GROUP,
                output=self.output,
            ),
            testing_support.environment(
                self.recipe, self.datahub, self.http, self.lines
            ),
            secrets_out=secrets,
        )

    self.assertIn("not-a-real-password", secrets)
    self.assertIn("mongodb://reader:not-a-real-password@localhost", secrets)

  def test_clears_stale_secrets_out_before_loading_recipe(self):
    secrets = ["stale-secret"]
    env = dataclasses.replace(
        testing_support.environment(
            self.recipe, self.datahub, self.http, self.lines
        ),
        load_recipe=mock.Mock(side_effect=RuntimeError("load failed")),
    )
    with self.assertRaisesRegex(RuntimeError, "load failed"):
      run_lib.run(
          run_lib.Options(
              recipe=pathlib.Path("recipe.yaml"),
              entry_group=testing_support.ENTRY_GROUP,
              output=self.output,
          ),
          env,
          secrets_out=secrets,
      )

    self.assertEqual(secrets, [])


if __name__ == "__main__":
  unittest.main()
