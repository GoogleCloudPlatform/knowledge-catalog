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

"""Tests of the upload plan, the printed commands, the upload and the job."""

import json
import pathlib
import tempfile
import unittest

from kc_connector.core import errors
from kc_connector.core import import_items
from kc_connector.core import publish
from tests import testing_support


def _plan(key: str, import_file: pathlib.Path) -> publish.Plan:
  return publish.Plan(
      source_type="mongodb",
      key=key,
      entry_group=testing_support.ENTRY_GROUP,
      target=import_items.Target(
          testing_support.PROJECT_NUMBER, "us-central1", "mongodb-shop-prod"
      ),
      entry_types=["types/a", "types/b"],
      aspect_types=["aspects/a"],
      import_file=import_file,
      started=testing_support.STARTED,
  )


class PlanTest(unittest.TestCase):

  def plan(self, key="shop-prod", file_name="kc_import.jsonl") -> publish.Plan:
    return _plan(key, pathlib.Path(file_name))

  def test_job_id_has_only_lower_case_letters_digits_and_hyphens(self):
    self.assertEqual(
        self.plan(key="shop_prod__2").job_id,
        "mongodb-shop-prod-2-20260102-030405",
    )

  def test_job_id_is_at_most_63_characters_and_keeps_the_time(self):
    job_id = self.plan(key="k" * 63).job_id

    self.assertEqual(len(job_id), 63)
    self.assertRegex(job_id, r"^mongodb-k+-20260102-030405$")

  def test_upload_command_quotes_the_file_name(self):
    self.assertEqual(
        publish.upload_command(self.plan(file_name="my file.jsonl"), "b"),
        [
            "  gcloud storage cp \\",
            "    --if-generation-match=0 \\",
            "    'my file.jsonl' \\",
            "    'gs://b/mongodb/shop-prod/20260102T030405Z/my file.jsonl'",
        ],
    )

  def test_import_command_has_each_flag_on_its_own_line(self):
    self.assertEqual(
        publish.import_command(self.plan(), "b"),
        [
            (
                "  gcloud dataplex metadata-jobs create"
                " mongodb-shop-prod-20260102-030405 \\"
            ),
            "    --project=example-project \\",
            "    --location=us-central1 \\",
            "    --type=IMPORT \\",
            (
                "    --import-source-storage-uri="
                "gs://b/mongodb/shop-prod/20260102T030405Z/ \\"
            ),
            "    --import-entry-sync-mode=FULL \\",
            "    --import-aspect-sync-mode=INCREMENTAL \\",
            (
                "    --import-entry-groups=projects/123456789012/locations"
                "/us-central1/entryGroups/mongodb-shop-prod \\"
            ),
            "    --import-entry-types=types/a,types/b \\",
            "    --import-aspect-types=aspects/a",
        ],
    )

  def test_status_command(self):
    self.assertEqual(
        publish.status_command(self.plan()),
        [
            (
                "  gcloud dataplex metadata-jobs describe"
                " mongodb-shop-prod-20260102-030405 \\"
            ),
            "    --project=example-project \\",
            "    --location=us-central1",
        ],
    )


class PublishTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    import_file = pathlib.Path(folder.name) / "kc_import.jsonl"
    import_file.write_text("{}\n", encoding="utf-8")
    self.plan = _plan("shop-prod", import_file)
    self.http = testing_support.FakeHttp()
    self.http.answer("POST", r"storage\.googleapis\.com/upload")
    self.http.answer("POST", r"/metadataJobs\?")
    self.lines = []

  def publish(self, bucket: str | None, start_import: bool = True) -> None:
    publish.publish(
        testing_support.client(self.http),
        self.plan,
        bucket,
        start_import,
        self.lines.append,
    )

  def test_job_is_a_full_import_of_the_plans_types(self):
    self.assertEqual(
        self.plan.job("b"),
        {
            "type": "IMPORT",
            "importSpec": {
                "sourceStorageUri": (
                    "gs://b/mongodb/shop-prod/20260102T030405Z/"
                ),
                "entrySyncMode": "FULL",
                "aspectSyncMode": "INCREMENTAL",
                "scope": {
                    "entryGroups": [
                        "projects/123456789012/locations/us-central1"
                        "/entryGroups/mongodb-shop-prod"
                    ],
                    "entryTypes": ["types/a", "types/b"],
                    "aspectTypes": ["aspects/a"],
                },
            },
        },
    )

  def test_without_a_bucket_both_commands_are_printed(self):
    self.publish(None)

    self.assertEqual(self.http.requests, [])
    self.assertRegex(
        self.lines[0], "^not uploaded and not imported: no --bucket"
    )
    self.assertEqual(
        self.lines[1:],
        [
            *publish.upload_command(self.plan, "YOUR_BUCKET"),
            *publish.import_command(self.plan, "YOUR_BUCKET"),
        ],
    )

  def test_without_the_import_only_the_upload_is_sent(self):
    self.publish("b", start_import=False)

    ((method, url, _),) = self.http.requests
    self.assertEqual(method, "POST")
    self.assertRegex(
        url,
        r"storage.*name=mongodb%2Fshop-prod%2F20260102T030405Z"
        r"%2Fkc_import\.jsonl$",
    )
    self.assertEqual(
        self.lines[1:],
        [
            "uploaded and not imported: --no-import was given. To import, run:",
            *publish.import_command(self.plan, "b"),
        ],
    )

  def test_job_is_started_after_the_upload(self):
    self.publish("b")

    (_, upload_url, _), (_, job_url, job_body) = self.http.requests
    self.assertIn("storage.googleapis.com/upload", upload_url)
    self.assertIn("/metadataJobs?", job_url)
    self.assertEqual(json.loads(job_body), self.plan.job("b"))
    self.assertEqual(
        self.lines,
        [
            (
                "uploading the import file to gs://b/mongodb/shop-prod"
                "/20260102T030405Z/kc_import.jsonl"
            ),
            "starting the import job mongodb-shop-prod-20260102-030405",
            "to see the state of the import job, run:",
            *publish.status_command(self.plan),
            (
                "import job started, not finished:"
                " projects/example-project/locations/us-central1/metadataJobs/mongodb-shop-prod-20260102-030405."
                " Whether it succeeds shows in its state."
            ),
        ],
    )

  def test_failed_upload_starts_no_job(self):
    self.http.answer(
        "POST", "storage", {"error": {"message": "denied"}}, status=403
    )

    with self.assertRaisesRegex(errors.RefusalError, "HTTP 403: denied"):
      self.publish("b")

    self.assertEqual(len(self.http.requests), 1)
    self.assertRegex(
        self.lines[1], "^not uploaded and not imported: the upload"
    )
    self.assertEqual(
        self.lines[2:],
        [
            *publish.upload_command(self.plan, "b"),
            *publish.import_command(self.plan, "b"),
        ],
    )

  def test_failed_start_of_the_job_prints_what_to_run(self):
    self.http.answer(
        "POST", "metadataJobs", {"error": {"message": "denied"}}, status=403
    )

    with self.assertRaisesRegex(errors.RefusalError, "HTTP 403: denied"):
      self.publish("b")

    self.assertEqual(
        self.lines[2:],
        [
            (
                "uploaded; the start of the import job failed. To see whether"
                " the job exists all the same, run:"
            ),
            *publish.status_command(self.plan),
            "If it does not exist, start it once the cause is fixed with:",
            *publish.import_command(self.plan, "b"),
        ],
    )


if __name__ == "__main__":
  unittest.main()
