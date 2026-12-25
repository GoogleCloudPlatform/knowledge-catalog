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

"""Tests of a level that is its own allowed parent, as a folder is of folders."""

from collections.abc import Mapping
import dataclasses
import unittest

from kc_connector.core import convert
from kc_connector.core import entities
from kc_connector.core import errors
from kc_connector.core import import_items
from kc_connector.core import model
from tests import fake_source
from tests import testing_support

_KEY = "c1"
_TARGET = import_items.Target(
    testing_support.PROJECT_NUMBER, "us-central1", "streams"
)
_PREFIX = (
    "projects/123456789012/locations/us-central1/entryGroups/streams/entries/"
)
_NESTING_LEVELS = (
    model.Level("cluster", "stream-cluster", "cluster"),
    model.Level(
        "topic", "stream-topic", "topics", allowed_parents=("cluster", "topic")
    ),
)


def _records(name: str) -> list[dict[str, object]]:
  """Returns the records of one topic of the made-up source."""
  urn = fake_source.topic_urn(name)
  return [
      testing_support.record(urn, "topicProperties", {"name": name}),
      testing_support.record(
          urn,
          "dataPlatformInstance",
          testing_support.instance_aspect("stream", _KEY),
      ),
  ]


class _NestingProfile(fake_source.StreamProfile):
  """The made-up source with topics that can hold topics."""

  def __init__(self, parents: Mapping[str, str | None], **category_parts):
    self.category = dataclasses.replace(
        fake_source.CATEGORY, **{"levels": _NESTING_LEVELS, **category_parts}
    )
    self._parents = parents

  def convert(self, entities_, settings):
    del entities_, settings
    objects = []
    for name, parent in self._parents.items():
      parent_urn = None if parent is None else fake_source.topic_urn(parent)
      objects.append(
          model.SourceObject(
              "topic",
              name,
              "TOPIC",
              {},
              urn=fake_source.topic_urn(name),
              parent_urn=parent_urn,
          )
      )
    return model.Conversion(tuple(objects))


def _nested(parents: Mapping[str, str | None], **category_parts):
  """Converts topics with the given parents; returns profile and objects."""
  profile = _NestingProfile(parents, **category_parts)
  records = []
  for name in parents:
    records.extend(_records(name))
  converted = convert.convert(
      profile, _KEY, {}, entities.parse(records), allow_empty=False
  )
  return profile, converted


def _entry_ids(items) -> list[str]:
  return [item["entry"]["name"].removeprefix(_PREFIX) for item in items]


class SameLevelParentTest(unittest.TestCase):

  def test_object_below_an_object_of_its_level_is_placed(self):
    profile, converted = _nested({"c": "b", "b": "a", "a": None})

    items = import_items.build(profile, converted, _TARGET)

    self.assertEqual(
        _entry_ids(items),
        [
            "cluster/c1",
            "cluster/c1/topics/a",
            "cluster/c1/topics/a/topics/b",
            "cluster/c1/topics/a/topics/b/topics/c",
        ],
    )
    entry = items[3]["entry"]
    self.assertEqual(
        entry["parentEntry"], _PREFIX + "cluster/c1/topics/a/topics/b"
    )
    self.assertEqual(
        [ancestor["name"] for ancestor in entry["entrySource"]["ancestors"]],
        [
            _PREFIX + "cluster/c1/topics/a/topics/b",
            _PREFIX + "cluster/c1/topics/a",
            _PREFIX + "cluster/c1",
        ],
    )

  def test_parents_are_written_before_children_with_flat_entry_ids(self):
    profile, converted = _nested(
        {"a": "z", "z": None, "m": "a"}, id_scheme=model.IdScheme.FLAT
    )

    items = import_items.build(profile, converted, _TARGET)

    self.assertEqual(
        _entry_ids(items),
        [
            "cluster/c1",
            "cluster/c1/topics/z",
            "cluster/c1/topics/a",
            "cluster/c1/topics/m",
        ],
    )
    expected_top_ancestor = [{
        "name": _PREFIX + "cluster/c1",
        "type": (
            "projects/dataplex-connector-types/locations/global"
            "/entryTypes/stream-cluster"
        ),
    }]
    self.assertEqual(
        [item["entry"].get("parentEntry") for item in items],
        [
            None,
            _PREFIX + "cluster/c1",
            _PREFIX + "cluster/c1",
            _PREFIX + "cluster/c1",
        ],
    )
    self.assertEqual(
        [item["entry"]["entrySource"].get("ancestors") for item in items],
        [
            None,
            expected_top_ancestor,
            expected_top_ancestor,
            expected_top_ancestor,
        ],
    )

  def test_reparenting_same_level_flat_object_keeps_immutable_fields(self):
    before_profile, before_converted = _nested(
        {"z": None, "y": None, "a": "z", "m": "a"},
        id_scheme=model.IdScheme.FLAT,
    )
    after_profile, after_converted = _nested(
        {"z": None, "y": None, "a": "y", "m": "a"},
        id_scheme=model.IdScheme.FLAT,
    )

    before_items = import_items.build(before_profile, before_converted, _TARGET)
    after_items = import_items.build(after_profile, after_converted, _TARGET)
    before_by_id = {
        item["entry"]["name"].removeprefix(_PREFIX): item["entry"]
        for item in before_items
    }
    after_by_id = {
        item["entry"]["name"].removeprefix(_PREFIX): item["entry"]
        for item in after_items
    }

    expected_top_ancestor = [{
        "name": _PREFIX + "cluster/c1",
        "type": (
            "projects/dataplex-connector-types/locations/global"
            "/entryTypes/stream-cluster"
        ),
    }]
    for entry_id in ("cluster/c1/topics/a", "cluster/c1/topics/m"):
      with self.subTest(entry_id=entry_id):
        entry = after_by_id[entry_id]
        self.assertEqual(before_by_id[entry_id], entry)
        self.assertEqual(entry["parentEntry"], _PREFIX + "cluster/c1")
        self.assertEqual(
            entry["entrySource"]["ancestors"], expected_top_ancestor
        )

  def test_objects_whose_parents_lead_back_to_themselves_are_refused(self):
    own = "urn:li:topic:{}: the object is its own ancestor".format
    cases = (
        ({"a": "a"}, (own("a"),)),
        ({"a": "b", "b": "a"}, (own("a"), own("b"))),
        (
            {"a": "b", "b": "c", "c": "a", "d": None},
            (own("a"), own("b"), own("c")),
        ),
    )
    for parents, details in cases:
      with self.subTest(parents=parents):
        with self.assertRaisesRegex(
            errors.RefusalError, "cannot be placed in the hierarchy"
        ) as refused:
          _nested(parents)
        self.assertEqual(refused.exception.details, details)

  def test_object_below_a_loop_names_the_ancestor_that_loops(self):
    with self.assertRaisesRegex(
        errors.RefusalError, "3 objects cannot be placed in the hierarchy"
    ) as refused:
      _nested({"a": "b", "b": "a", "child": "a", "ok": None})
    self.assertEqual(
        refused.exception.details,
        (
            "urn:li:topic:a: the object is its own ancestor",
            "urn:li:topic:b: the object is its own ancestor",
            (
                "urn:li:topic:child: its ancestor urn:li:topic:a is its own"
                " ancestor"
            ),
        ),
    )

  def test_object_below_an_object_without_its_parent_is_not_refused_too(self):
    with self.assertRaisesRegex(
        errors.RefusalError, "1 objects cannot be placed in the hierarchy"
    ) as refused:
      _nested({"a": "missing", "b": "a"})
    self.assertEqual(
        refused.exception.details,
        ("urn:li:topic:a: parent urn:li:topic:missing is not in the output",),
    )

  def test_level_that_does_not_name_itself_refuses_a_parent_of_its_level(self):
    levels = (
        model.Level("cluster", "stream-cluster", "cluster"),
        model.Level(
            "topic", "stream-topic", "topics", allowed_parents=("cluster",)
        ),
    )

    with self.assertRaisesRegex(
        errors.RefusalError, "1 objects cannot be placed in the hierarchy"
    ) as refused:
      _nested({"a": None, "b": "a"}, levels=levels)
    self.assertEqual(
        refused.exception.details,
        ("urn:li:topic:b: parent urn:li:topic:a is not an allowed parent",),
    )

  def test_parent_of_a_lower_level_is_still_refused(self):
    levels = (
        model.Level("cluster", "stream-cluster", "cluster"),
        model.Level(
            "tenant",
            "stream-tenant",
            "tenants",
            allowed_parents=("cluster", "tenant", "topic"),
        ),
        model.Level("topic", "stream-topic", "topics"),
    )

    class _UpsideDownProfile(fake_source.StreamProfile):

      def __init__(self):
        self.category = dataclasses.replace(fake_source.CATEGORY, levels=levels)

      def convert(self, entities_, settings):
        del entities_, settings
        tenant = model.SourceObject(
            "tenant",
            "acme",
            "TENANT",
            {},
            urn=fake_source.topic_urn("acme"),
            parent_urn=fake_source.topic_urn("orders"),
        )
        topic = model.SourceObject(
            "topic",
            "orders",
            "TOPIC",
            {},
            urn=fake_source.topic_urn("orders"),
            parent_urn=tenant.urn,
        )
        return model.Conversion((tenant, topic))

    records = _records("acme") + _records("orders")

    with self.assertRaisesRegex(
        errors.RefusalError, "cannot be placed in the hierarchy"
    ) as refused:
      convert.convert(
          _UpsideDownProfile(),
          _KEY,
          {},
          entities.parse(records),
          allow_empty=False,
      )
    self.assertIn("not an allowed parent", "\n".join(refused.exception.details))


if __name__ == "__main__":
  unittest.main()
