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

"""Tests of the name of the import file and of writing it."""

import pathlib
import stat
import tempfile
import unittest
from unittest import mock

from kc_connector.core import errors
from kc_connector.core import output as output_lib


class FileNameTest(unittest.TestCase):

  def test_name_carries_the_run_id_and_the_time_in_utc(self):
    self.assertEqual(
        output_lib.default_name(
            "mongodb-2026_11_06-08_20_52-wg4whm", 1793953256466
        ),
        "kc_import_mongodb-2026_11_06-08_20_52-wg4whm_2026-11-06_08-20-56"
        ".jsonl",
    )

  def test_characters_that_do_not_belong_in_a_file_name_are_replaced(self):
    self.assertEqual(
        output_lib.default_name("my run/../id: é", 0),
        "kc_import_my_run_.._id____1970-01-01_00-00-00.jsonl",
    )


class WriteTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.folder = pathlib.Path(folder.name)

  def test_writes_one_line_per_item(self):
    path = self.folder / "new_folder" / "out.jsonl"

    output_lib.write(path, ['{"a": "é"}', '{"b": 2}'])

    self.assertEqual(path.read_bytes(), '{"a": "é"}\n{"b": 2}\n'.encode())
    self.assertEqual(list(path.parent.iterdir()), [path])

  def test_replaces_a_file_that_is_there(self):
    path = self.folder / "out.jsonl"
    path.write_text("old\n")

    output_lib.write(path, ["new"])

    self.assertEqual(path.read_text(), "new\n")

  def test_failure_leaves_no_file_and_no_temporary_file(self):
    blocker = self.folder / "not_a_folder"
    blocker.write_text("a file where a folder is needed")

    with self.assertRaisesRegex(errors.RefusalError, "could not be written"):
      output_lib.write(blocker / "out.jsonl", ["line"])

    self.assertEqual(list(self.folder.iterdir()), [blocker])

  def test_failure_while_writing_keeps_the_old_file(self):
    path = self.folder / "out.jsonl"
    path.write_text("old\n")

    def lines():
      yield "first"
      raise OSError("disk full")

    with self.assertRaisesRegex(errors.RefusalError, "disk full"):
      output_lib.write(path, lines())

    self.assertEqual(path.read_text(), "old\n")
    self.assertEqual(list(self.folder.iterdir()), [path])

  def test_interrupt_while_writing_leaves_no_temporary_file(self):
    path = self.folder / "out.jsonl"

    def lines():
      yield "first"
      raise KeyboardInterrupt()

    with self.assertRaises(KeyboardInterrupt):
      output_lib.write(path, lines())

    self.assertEqual(list(self.folder.iterdir()), [])

  def test_text_that_is_not_valid_unicode_is_a_refusal(self):
    path = self.folder / "out.jsonl"

    with self.assertRaisesRegex(errors.RefusalError, "could not be written"):
      output_lib.write(path, ["\ud800"])

    self.assertEqual(list(self.folder.iterdir()), [])


class WriteTextTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.folder = pathlib.Path(folder.name)

  def test_writes_atomically_with_0600_and_creates_parent_dirs(self):
    path = self.folder / "nested" / "out.json"

    output_lib.write_text(path, '{"ok": true}')

    self.assertEqual(path.read_text(encoding="utf-8"), '{"ok": true}')
    self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
    self.assertEqual(list(path.parent.iterdir()), [path])

  def test_replaces_existing_world_readable_file_with_0600_mode(self):
    path = self.folder / "out.json"
    path.write_text("old", encoding="utf-8")
    path.chmod(0o644)

    output_lib.write_text(path, "new")

    self.assertEqual(path.read_text(encoding="utf-8"), "new")
    self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
    self.assertEqual(list(self.folder.iterdir()), [path])

  def test_cleans_up_temp_file_on_encode_or_replace_error(self):
    path = self.folder / "out.json"
    with self.assertRaises(UnicodeEncodeError):
      output_lib.write_text(path, "\ud800")
    self.assertEqual(list(self.folder.iterdir()), [])

    with mock.patch.object(
        output_lib.os, "replace", side_effect=OSError("disk full")
    ):
      with self.assertRaisesRegex(OSError, "disk full"):
        output_lib.write_text(path, "payload")
    self.assertEqual(list(self.folder.iterdir()), [])


if __name__ == "__main__":
  unittest.main()
