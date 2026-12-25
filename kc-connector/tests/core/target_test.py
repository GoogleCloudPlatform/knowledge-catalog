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

"""Tests of the checks on the target entry group."""

from collections.abc import Mapping
from typing import Any
import unittest

from kc_connector.core import errors
from kc_connector.core import target as target_lib
from tests import fake_source
from tests import testing_support

_PROFILE = fake_source.StreamProfile()
_TYPES = "projects/p/locations/global/entryTypes"


def _entries(*entry_ids: str) -> list[target_lib.ExistingEntry]:
  return [
      target_lib.ExistingEntry(entry_id, "Stream") for entry_id in entry_ids
  ]


def _listed(
    entry_id: str, entry_type: str, system: str = "Stream"
) -> Mapping[str, Any]:
  """Returns an entry of the made-up source as the list call returns it."""
  return testing_support.existing_entry(entry_id, entry_type, system)


class ExistingEntriesTest(unittest.TestCase):

  def test_keeps_the_entries_of_the_import_jobs_types(self):
    listed = [
        _listed("cluster/a", "stream-cluster"),
        _listed("cluster/a/topics/t", "stream-topic"),
        _listed("cluster/a/topics/u", "stream-topic", system="X"),
        _listed("some-group_entry", "entrygroup"),
        _listed("some/table", "bigquery-table"),
    ]

    existing = target_lib.existing_entries(listed, fake_source.CATEGORY)

    self.assertEqual(
        existing,
        [
            target_lib.ExistingEntry("cluster/a", "Stream"),
            target_lib.ExistingEntry("cluster/a/topics/t", "Stream"),
            target_lib.ExistingEntry("cluster/a/topics/u", "X"),
        ],
    )

  def test_entry_that_cannot_be_read_is_refused(self):
    good = _listed("cluster/a", "stream-cluster")
    cases = {
        "not an object": "cluster/a",
        "no name": {"entryType": good["entryType"]},
        "a name of another form": {**good, "name": "cluster/a"},
        "no entry type": {"name": good["name"]},
        "an empty entry type": {**good, "entryType": ""},
    }
    for name, entry in cases.items():
      with self.subTest(name=name):
        with self.assertRaisesRegex(
            errors.RefusalError, "without a usable name or entry type"
        ):
          target_lib.existing_entries([good, entry], fake_source.CATEGORY)

  def test_entry_group_that_is_named_entries(self):
    listed = [{
        "name": "projects/1/locations/l/entryGroups/entries/entries/cluster/a",
        "entryType": f"{_TYPES}/stream-cluster",
        "entrySource": {"system": "Stream"},
    }]

    (entry,) = target_lib.existing_entries(listed, fake_source.CATEGORY)

    self.assertEqual(entry.entry_id, "cluster/a")

  def test_entry_without_a_source_system_has_none(self):
    listed = [{
        "name": testing_support.ENTRIES_PREFIX + "cluster/a",
        "entryType": f"{_TYPES}/stream-cluster",
    }]

    (entry,) = target_lib.existing_entries(listed, fake_source.CATEGORY)

    self.assertEqual(entry.system, "")


class OwnershipTest(unittest.TestCase):

  def test_entries_of_this_instance_pass(self):
    target_lib.check_ownership(
        _entries("cluster/shop", "cluster/shop/topics/t"), _PROFILE, "shop"
    )

  def test_empty_entry_group_passes(self):
    target_lib.check_ownership([], _PROFILE, "shop")

  def test_entries_of_another_instance_or_system_are_refused(self):
    cases = {
        "another key": _entries("cluster/other"),
        "a key that only starts the same": _entries("cluster/shop-2"),
        "a child of another key": _entries("cluster/shop-2/topics/t"),
        "another pattern": _entries("instance/shop"),
        "another system": [target_lib.ExistingEntry("cluster/shop", "MySQL")],
        "no system": [target_lib.ExistingEntry("cluster/shop", "")],
        "another letter case": [
            target_lib.ExistingEntry("cluster/shop", "STREAM")
        ],
    }
    for name, existing in cases.items():
      with self.subTest(name=name):
        with self.assertRaisesRegex(
            errors.RefusalError,
            "1 entries that are not of Stream instance 'shop'",
        ):
          target_lib.check_ownership(existing, _PROFILE, "shop")


class DeletionCheckTest(unittest.TestCase):

  def test_nothing_exists(self):
    lines = target_lib.check_deletions([], {"instance/a"}, 20.0)

    self.assertEqual(
        lines,
        ["deletion check: the import deletes none of the 0 existing entries"],
    )

  def test_nothing_is_deleted(self):
    lines = target_lib.check_deletions(_entries("a", "b"), {"a", "b", "c"}, 0.0)

    self.assertEqual(
        lines,
        ["deletion check: the import deletes none of the 2 existing entries"],
    )

  def test_share_at_the_threshold_passes(self):
    lines = target_lib.check_deletions(
        _entries("a", "b", "c", "d", "e"), {"a", "b", "c", "d"}, 20.0
    )

    self.assertEqual(
        lines,
        [
            "the import will delete: e",
            (
                "deletion check: the import will delete 1 of 5 existing entries"
                " (20.0%), which are not in the new import file"
            ),
        ],
    )

  def test_share_above_the_threshold_is_refused(self):
    with self.assertRaisesRegex(
        errors.RefusalError, r"will delete 2 of 5 existing entries \(40\.0%\)"
    ) as raised:
      target_lib.check_deletions(
          _entries("a", "b", "c", "d", "e"), {"a", "b", "c"}, 20.0
      )

    self.assertEqual(
        raised.exception.details,
        ("the import will delete: d", "the import will delete: e"),
    )

  def test_threshold_of_100_accepts_every_deletion(self):
    lines = target_lib.check_deletions(_entries("a", "b"), set(), 100.0)

    self.assertEqual(len(lines), 3)

  def test_threshold_of_0_refuses_any_deletion(self):
    with self.assertRaisesRegex(errors.RefusalError, "more than 0%"):
      target_lib.check_deletions(_entries(*"abcdefghij"), set("abcdefghi"), 0.0)

  def test_names_the_first_20_entries_and_counts_the_rest(self):
    existing = _entries(*(f"e{i:02}" for i in range(100)))
    kept = {f"e{i:02}" for i in range(25, 100)}

    lines = target_lib.check_deletions(existing, kept, 30.0)

    self.assertEqual(len(lines), 22)
    self.assertEqual(lines[0], "the import will delete: e00")
    self.assertEqual(lines[19], "the import will delete: e19")
    self.assertEqual(lines[20], "the import will delete: ... and 5 more")


if __name__ == "__main__":
  unittest.main()
