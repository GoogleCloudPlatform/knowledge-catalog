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

"""Tests of the conversion checks and of building import items.

Most tests use a made-up source with two levels, to show that the core does
not depend on MongoDB or on the database category.
"""

from collections.abc import Mapping
import dataclasses
import json
import re
import string
from typing import Any
import unittest

from kc_connector import profiles
from kc_connector.core import convert
from kc_connector.core import entities
from kc_connector.core import errors
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import schema_tree
from tests import fake_source
from tests import testing_support

_PROFILE = fake_source.StreamProfile()
_KEY = "c1"
_TARGET = import_items.Target(
    testing_support.PROJECT_NUMBER, "us-central1", "streams"
)
_PREFIX = (
    "projects/123456789012/locations/us-central1/entryGroups/streams/entries/"
)
_TYPES = "projects/dataplex-connector-types/locations/global/entryTypes/"
_PROPERTIES_KEY = "dataplex-connector-types.global.source-metadata"
_SCHEMA_KEY = "dataplex-types.global.schema"


def _topic(name: str, key: str = _KEY, **properties) -> list[dict[str, Any]]:
  """Returns the records of one topic of the made-up source."""
  urn = fake_source.topic_urn(name)
  return [
      testing_support.record(
          urn, "topicProperties", {"name": name, **properties}
      ),
      testing_support.record(
          urn,
          "dataPlatformInstance",
          testing_support.instance_aspect("stream", key),
      ),
      testing_support.record(urn, "status", {"removed": False}),
  ]


def _consumer(name: str, key: str = _KEY) -> list[dict[str, Any]]:
  """Returns the records of one consumer group, which the profile skips."""
  urn = f"urn:li:consumer:{name}"
  return [
      testing_support.record(urn, "status", {"removed": False}),
      testing_support.record(
          urn,
          "dataPlatformInstance",
          testing_support.instance_aspect("stream", key),
      ),
  ]


def _convert(records, allow_empty=False) -> convert.Converted:
  return convert.convert(
      _PROFILE, _KEY, {"region": "eu"}, entities.parse(records), allow_empty
  )


def _converted(*objects: model.SourceObject) -> convert.Converted:
  """Returns checked objects below a cluster, without running the checks."""
  top = model.SourceObject("cluster", _KEY, "CLUSTER", {"region": "eu"})
  return convert.Converted(top, tuple(objects), {}, {})


def _object(name: str, **parts) -> model.SourceObject:
  parts.setdefault("urn", fake_source.topic_urn(name))
  return model.SourceObject("topic", name, "TOPIC", {}, **parts)


def _decode_id_segment(segment: str) -> str:
  """Returns the name that `import_items.encode_id_segment` encoded."""
  return re.sub(
      rb"~([0-9A-F]{2})",
      lambda escaped: bytes.fromhex(escaped.group(1).decode("ascii")),
      segment.encode("ascii"),
  ).decode("utf-8")


def _nested_chain(depth: int) -> model.SchemaField:
  """Builds a single-branch `SchemaField` chain of `depth` levels."""
  node = model.SchemaField(f"f{depth - 1}", "string", "STRING", "NULLABLE", {})
  for i in range(depth - 2, -1, -1):
    node = model.SchemaField(
        f"f{i}", "record", "STRUCT", "NULLABLE", {}, (node,)
    )
  return node


class ConvertTest(unittest.TestCase):

  def assert_refused(
      self, message_pattern: str, records
  ) -> errors.RefusalError:
    with self.assertRaisesRegex(errors.RefusalError, message_pattern) as raised:
      _convert(records)
    return raised.exception

  def test_objects_of_a_two_level_source(self):
    converted = _convert(_topic("orders") + _topic("payments"))

    self.assertEqual(converted.top.name, "c1")
    self.assertEqual(
        [o.name for o in converted.objects], ["orders", "payments"]
    )

  def test_counts_what_was_skipped_and_what_was_not_used(self):
    consumer = _consumer("g1")

    converted = _convert(_topic("orders") + consumer)

    self.assertEqual(converted.skipped_by_rule, {"consumer group": 1})
    self.assertEqual(converted.unused_aspects, {"status": 2})

  def test_problem_of_the_profile_is_a_refusal(self):
    chart = testing_support.record("urn:li:chart:x", "status", {})

    refusal = self.assert_refused(
        "1 entities that the stream profile cannot map", _topic("a") + [chart]
    )

    self.assertEqual(refusal.details, ("urn:li:chart:x: not a topic",))

  def test_many_problems_are_listed_up_to_a_limit(self):
    charts = [
        testing_support.record(f"urn:li:chart:{i:02}", "status", {})
        for i in range(25)
    ]

    refusal = self.assert_refused("25 entities", charts)

    self.assertEqual(len(refusal.details), 21)
    self.assertEqual(refusal.details[-1], "... and 5 more")

  def test_entity_of_another_instance(self):
    refusal = self.assert_refused(
        "1 entities that are not of platform 'urn:li:dataPlatform:stream'",
        _topic("orders") + _topic("other", key="c2"),
    )

    self.assertIn("urn:li:topic:other", refusal.details[0])

  def test_skipped_entity_of_another_instance(self):
    refusal = self.assert_refused(
        "1 entities that are not of platform",
        _topic("orders") + _consumer("g1", key="c2"),
    )

    self.assertIn("urn:li:consumer:g1", refusal.details[0])

  def test_entity_without_an_instance(self):
    records = [
        r for r in _topic("a") if r["aspectName"] != "dataPlatformInstance"
    ]

    self.assert_refused("Make sure the recipe sets platform_instance", records)

  def test_objects_that_cannot_be_placed(self):
    cases = {
        "the name is empty": _topic(""),
        "is not in the output": _topic("a", parent="urn:li:topic:gone"),
        "is not one level above": (
            _topic("a") + _topic("b", parent="urn:li:topic:a")
        ),
        "level 'partition' is not below": _topic("a", level="partition"),
        "level 'cluster' is not below": _topic("a", level="cluster"),
    }
    for message, records in cases.items():
      with self.subTest(message=message):
        refusal = self.assert_refused("not consistent", records)
        self.assertRegex(refusal.details[0], message)

  def test_object_below_the_second_level_needs_a_parent(self):
    output = entities.parse(_topic("p0", level="partition"))

    with self.assertRaisesRegex(
        errors.RefusalError, "not consistent"
    ) as raised:
      convert.convert(_DeepProfile(), _KEY, {}, output, allow_empty=False)

    self.assertRegex(raised.exception.details[0], "no parent is named")

  def test_parent_must_be_exactly_one_level_above(self):
    output = entities.parse(
        _topic("orders")
        + _topic("p0", level="partition", parent="urn:li:topic:orders")
        + _topic("p0-0", level="segment", parent="urn:li:topic:orders")
    )

    with self.assertRaisesRegex(
        errors.RefusalError, "not consistent"
    ) as raised:
      convert.convert(_DeepProfile(), _KEY, {}, output, allow_empty=False)

    self.assertEqual(len(raised.exception.details), 1)
    self.assertRegex(
        raised.exception.details[0], "p0-0: parent .* is not one level above"
    )

  def test_empty_result_is_refused(self):
    self.assert_refused("no objects below the top level", [])

  def test_empty_result_with_only_skipped_entities_is_refused(self):
    consumer = _consumer("g1")

    self.assert_refused("no objects below the top level", consumer)

  def test_empty_result_is_accepted_with_the_override(self):
    converted = _convert([], allow_empty=True)

    self.assertEqual(converted.objects, ())
    self.assertEqual(converted.top.name, "c1")


class _DeepProfile(fake_source.StreamProfile):
  """The made-up source with two more levels below the topic."""

  category = dataclasses.replace(
      fake_source.CATEGORY,
      levels=(
          *fake_source.CATEGORY.levels,
          model.Level("partition", "stream-partition", "partitions"),
          model.Level("segment", "stream-segment", "segments"),
      ),
  )


class _OtherTopProfile(fake_source.StreamProfile):
  """A profile with an error: it names the top level by itself."""

  def top_level(self, key, settings):
    return dataclasses.replace(super().top_level(key, settings), name="c2")


class _TwiceProfile(fake_source.StreamProfile):
  """A profile with an error: it returns every object twice."""

  def convert(self, entities_, settings):
    conversion = super().convert(entities_, settings)
    return model.Conversion(conversion.objects * 2)


class _ForgetfulProfile(fake_source.StreamProfile):
  """A profile with an error: it returns nothing for any entity."""

  def convert(self, entities_, settings):
    return model.Conversion(())


class AccountingTest(unittest.TestCase):

  def test_profile_cannot_drop_or_repeat_an_entity(self):
    output = entities.parse(_topic("orders"))
    for profile in (_TwiceProfile(), _ForgetfulProfile()):
      with self.subTest(profile=type(profile).__name__):
        with self.assertRaisesRegex(
            errors.RefusalError,
            "did not account for every entity of the extractor's output",
        ) as raised:
          convert.convert(profile, _KEY, {}, output, allow_empty=True)
        self.assertEqual(raised.exception.details, ("urn:li:topic:orders",))


class TopLevelTest(unittest.TestCase):

  def test_profile_cannot_name_another_top_level_than_the_recipe(self):
    output = entities.parse(_topic("orders"))

    with self.assertRaisesRegex(
        errors.RefusalError, "top-level object is not .* named by the recipe"
    ):
      convert.convert(_OtherTopProfile(), _KEY, {}, output, allow_empty=False)


class EntryNameTest(unittest.TestCase):

  def test_entry_id_of_an_entry_name(self):
    cases = {
        "projects/1/locations/l/entryGroups/g/entries/a": "a",
        "projects/1/locations/l/entryGroups/g/entries/a/b/c": "a/b/c",
        "projects/1/locations/l/entryGroups/entries/entries/a/b": "a/b",
        "projects/1/locations/l/entryGroups/g/entries/a/entries/b": (
            "a/entries/b"
        ),
    }
    for name, entry_id in cases.items():
      with self.subTest(name=name):
        self.assertEqual(import_items.entry_id_from_name(name), entry_id)

  def test_other_names_have_no_entry_id(self):
    names = (
        "",
        "a",
        "projects/1/locations/l/entryGroups/g",
        "projects/1/locations/l/entryGroups/g/entries/",
        "projects/1/locations/l/entryGroups/g/aspects/a",
        "x/projects/1/locations/l/entryGroups/g/entries/a",
    )
    for name in names:
      with self.subTest(name=name):
        self.assertIsNone(import_items.entry_id_from_name(name))


class _SubtypeProfile(fake_source.StreamProfile):
  """The made-up source as the system `stream`, with subtypes for its levels."""

  # Everything after `custom:` is one path for Knowledge Catalog, so a name
  # with a subtype needs a system of its own.
  fqn_system = "stream"

  def __init__(self, fqn_subtypes: Mapping[str, str]):
    self.fqn_subtypes = fqn_subtypes


_SUBTYPE_PROFILE = _SubtypeProfile({"topic": "queue"})


class ImportItemsTest(unittest.TestCase):

  def build(
      self, *objects: model.SourceObject, profile: model.Profile = _PROFILE
  ) -> list[dict[str, Any]]:
    return list(import_items.build(profile, _converted(*objects), _TARGET))

  def test_top_level_item(self):
    (item,) = self.build()

    self.assertEqual(
        item,
        {
            "entry": {
                "name": _PREFIX + "cluster/c1",
                "entryType": _TYPES + "stream-cluster",
                "fullyQualifiedName": "custom:stream:c1",
                "entrySource": {
                    "system": "Stream",
                    "displayName": "c1",
                    "resource": "c1",
                },
                "aspects": {
                    _PROPERTIES_KEY: {
                        "data": {
                            "system": "STREAM",
                            "nativeType": "CLUSTER",
                            "properties": {"region": "eu"},
                        }
                    }
                },
            },
            "aspectKeys": [_PROPERTIES_KEY],
        },
    )

  def test_child_item_names_its_parent(self):
    _, item = self.build(_object("orders"))

    entry = item["entry"]
    self.assertEqual(entry["name"], _PREFIX + "cluster/c1/topics/orders")
    self.assertEqual(entry["entryType"], _TYPES + "stream-topic")
    self.assertEqual(entry["parentEntry"], _PREFIX + "cluster/c1")
    self.assertEqual(entry["fullyQualifiedName"], "custom:stream:c1.orders")
    self.assertEqual(
        entry["entrySource"],
        {
            "system": "Stream",
            "displayName": "orders",
            "resource": "c1/orders",
            "ancestors": [{
                "name": _PREFIX + "cluster/c1",
                "type": _TYPES + "stream-cluster",
            }],
        },
    )

  def test_object_without_properties_has_no_properties_field(self):
    _, item = self.build(_object("orders"))

    self.assertEqual(
        item["entry"]["aspects"][_PROPERTIES_KEY],
        {"data": {"system": "STREAM", "nativeType": "TOPIC"}},
    )
    self.assertEqual(item["aspectKeys"], [_PROPERTIES_KEY])

  def test_object_with_properties_keeps_them(self):
    # A property with an empty value is a value that the profile set.
    obj = model.SourceObject(
        "topic",
        "orders",
        "TOPIC",
        {"retention": "7d", "owner": ""},
        urn=fake_source.topic_urn("orders"),
    )

    _, item = self.build(obj)

    self.assertEqual(
        item["entry"]["aspects"][_PROPERTIES_KEY],
        {
            "data": {
                "system": "STREAM",
                "nativeType": "TOPIC",
                "properties": {"retention": "7d", "owner": ""},
            }
        },
    )

  def test_items_are_sorted_parents_first_then_by_name(self):
    items = self.build(_object("b"), _object("a"), _object("C"))

    self.assertEqual(
        [item["entry"]["entrySource"]["displayName"] for item in items],
        ["c1", "C", "a", "b"],
    )

  def test_names_are_encoded_in_the_entry_id_and_kept_elsewhere(self):
    cases = {
        "a/b": "a~2Fb",
        "100%": "100~25",
        "a b": "a~20b",
        "tête": "t~C3~AAte",
        "a%2Fb": "a~252Fb",
        "ünï": "~C3~BCn~C3~AF",
        "a/b?c#d%e": "a~2Fb~3Fc~23d~25e",
        "back`tick": "back~60tick",
        "colon:name": "colon~3Aname",
        "a~b": "a~7Eb",
        "a+b": "a~2Bb",
        "日本語": "~E6~97~A5~E6~9C~AC~E8~AA~9E",
        "a😀": "a~F0~9F~98~80",
    }
    for name, encoded in cases.items():
      with self.subTest(name=name):
        _, item = self.build(_object(name))
        entry = item["entry"]
        self.assertEqual(entry["name"], f"{_PREFIX}cluster/c1/topics/{encoded}")
        self.assertEqual(entry["entrySource"]["displayName"], name)
        self.assertEqual(entry["entrySource"]["resource"], f"c1/{name}")

  def test_plain_names_are_not_changed_in_the_entry_id(self):
    names = (
        "orders",
        "Orders_2026-v1.0",
        "0",
        "_",
        "-",
        "a.b",
        ".",
        "..",
        ".hidden",
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-",
    )
    for name in names:
      with self.subTest(name=name):
        self.assertEqual(import_items.encode_id_segment(name), name)

  def test_encoded_entry_id_has_only_characters_that_the_import_accepts(self):
    # The import decodes percent-encoding and `+` in an entry name, and
    # accepts neither `:` nor `//` in the entry ID of a third-party entry.
    names = (
        "ünï",
        "a b",
        "a/b?c#d%e",
        "back`tick",
        "colon:name",
        "a~b",
        "a+b",
        "//",
        "%41",
        "日本語",
        "a😀",
        "line\nbreak",
        "\x00",
    )
    for name in names:
      with self.subTest(name=name):
        self.assertRegex(
            import_items.encode_id_segment(name),
            r"\A([a-zA-Z0-9._-]|~[0-9A-F]{2})+\Z",
        )

  def test_two_names_never_get_the_same_encoded_name(self):
    # Each group holds a name with texts that could be taken for it: what an
    # encoding of it looks like, and names that differ from it only a little.
    groups = (
        ("a b", "a~20b", "a%20b", "a+b", "a~7E20b"),
        ("~", "~7E", "~7E7E", "%7E"),
        ("a/b", "a~2Fb", "a~2fb", "a%2Fb"),
        ("ü", "~C3~BC", "Ã¼", "u"),
        ("a.b", "a~2Eb"),
    )
    for names in groups:
      with self.subTest(names=names):
        encoded = {import_items.encode_id_segment(name) for name in names}
        self.assertEqual(len(encoded), len(names))

  def test_name_that_looks_encoded_gets_its_own_entry_id(self):
    items = self.build(_object("a b"), _object("a~20b"))

    self.assertEqual(
        [item["entry"]["name"] for item in items[1:]],
        [
            f"{_PREFIX}cluster/c1/topics/a~20b",
            f"{_PREFIX}cluster/c1/topics/a~7E20b",
        ],
    )

  def test_every_ascii_character_is_kept_or_escaped(self):
    kept = string.ascii_letters + string.digits + "._-"
    for code in range(128):
      char = chr(code)
      with self.subTest(code=code):
        self.assertEqual(
            import_items.encode_id_segment(char),
            char if char in kept else f"~{code:02X}",
        )

  def test_encoded_name_can_be_decoded_to_the_name(self):
    names = (
        "a b",
        "a~20b",
        "~",
        "~~",
        "a/b?c#d%e",
        "ünï",
        "a😀",
        "plain",
        "%7E",
        "\x00\x7f",
    )
    for name in names:
      with self.subTest(name=name):
        encoded = import_items.encode_id_segment(name)
        self.assertEqual(_decode_id_segment(encoded), name)

  def test_name_of_only_escaped_characters_gives_a_segment(self):
    cases = {"/": "~2F", "//": "~2F~2F", " ": "~20", "~": "~7E", "%": "~25"}
    for name, encoded in cases.items():
      with self.subTest(name=name):
        _, item = self.build(_object(name))
        self.assertEqual(
            item["entry"]["name"], f"{_PREFIX}cluster/c1/topics/{encoded}"
        )

  def test_parent_and_ancestors_have_the_encoded_entry_ids(self):
    topic = _object("a b")
    partition = model.SourceObject(
        "partition",
        "ünï",
        "PARTITION",
        {},
        "urn:li:partition:1",
        parent_urn=topic.urn,
    )
    segment = model.SourceObject(
        "segment",
        "colon:name",
        "SEGMENT",
        {},
        "urn:li:segment:1",
        parent_urn=partition.urn,
    )

    items = self.build(topic, partition, segment, profile=_DeepProfile())

    topic_name = f"{_PREFIX}cluster/c1/topics/a~20b"
    partition_name = f"{topic_name}/partitions/~C3~BCn~C3~AF"
    entry = items[3]["entry"]
    self.assertEqual(entry["name"], f"{partition_name}/segments/colon~3Aname")
    self.assertEqual(entry["parentEntry"], partition_name)
    self.assertEqual(
        [ancestor["name"] for ancestor in entry["entrySource"]["ancestors"]],
        [partition_name, topic_name, f"{_PREFIX}cluster/c1"],
    )
    self.assertEqual(entry["entrySource"]["resource"], "c1/a b/ünï/colon:name")

  def test_fqn_segments_that_need_backticks(self):
    cases = {
        "orders": "orders",
        "orders.v1": "`orders.v1`",
        "a:b": "`a:b`",
        "a b": "`a b`",
        "a`b": "`a``b`",
    }
    for name, segment in cases.items():
      with self.subTest(name=name):
        _, item = self.build(_object(name))
        self.assertEqual(
            item["entry"]["fullyQualifiedName"], f"custom:stream:c1.{segment}"
        )

  def test_level_with_a_subtype_has_it_in_the_fqn(self):
    _, item = self.build(_object("orders"), profile=_SUBTYPE_PROFILE)

    self.assertEqual(
        item["entry"]["fullyQualifiedName"], "stream:queue:c1.orders"
    )

  def test_level_without_a_subtype_has_none_in_the_fqn(self):
    top, _ = self.build(_object("orders"), profile=_SUBTYPE_PROFILE)

    self.assertEqual(top["entry"]["fullyQualifiedName"], "stream:c1")

  def test_subtype_of_the_top_level_is_not_passed_to_a_child(self):
    profile = _SubtypeProfile({"cluster": "broker"})

    top, child = self.build(_object("orders"), profile=profile)

    self.assertEqual(top["entry"]["fullyQualifiedName"], "stream:broker:c1")
    self.assertEqual(child["entry"]["fullyQualifiedName"], "stream:c1.orders")

  def test_name_with_a_colon_is_in_backticks_after_a_subtype(self):
    _, item = self.build(_object("a:b"), profile=_SUBTYPE_PROFILE)

    self.assertEqual(
        item["entry"]["fullyQualifiedName"], "stream:queue:c1.`a:b`"
    )

  def test_subtype_changes_nothing_but_the_fqn(self):
    items = self.build(_object("orders"))
    items_with_subtype = self.build(_object("orders"), profile=_SUBTYPE_PROFILE)

    # The two profiles differ in the system too, which is in the same field.
    for item in (*items, *items_with_subtype):
      del item["entry"]["fullyQualifiedName"]
    self.assertEqual(items_with_subtype, items)

  def test_two_objects_with_the_same_entry_id(self):
    with self.assertRaisesRegex(errors.RefusalError, "same entry ID"):
      self.build(_object("a"), _object("a", urn="urn:li:topic:other"))

  def test_object_without_a_schema_names_no_schema_aspect(self):
    _, item = self.build(_object("a"))

    self.assertEqual(item["aspectKeys"], [_PROPERTIES_KEY])
    self.assertEqual(
        item["entry"]["aspects"],
        {
            _PROPERTIES_KEY: {
                "data": {"system": "STREAM", "nativeType": "TOPIC"}
            }
        },
    )

  def test_object_with_a_schema(self):
    field = model.SchemaField(
        "id",
        "long",
        "NUMBER",
        "REQUIRED",
        {"k": "v"},
        (model.SchemaField("part", "int", "NUMBER", "NULLABLE", {}),),
    )

    _, item = self.build(_object("a", schema=model.Schema((field,), ("@x",))))

    self.assertEqual(item["aspectKeys"], [_PROPERTIES_KEY, _SCHEMA_KEY])
    aspects = item["entry"]["aspects"]
    self.assertEqual(
        aspects[_SCHEMA_KEY],
        {
            "data": {
                "fields": [{
                    "name": "id",
                    "dataType": "long",
                    "metadataType": "NUMBER",
                    "mode": "REQUIRED",
                    "annotations": {"k": "v"},
                    "fields": [{
                        "name": "part",
                        "dataType": "int",
                        "metadataType": "NUMBER",
                        "mode": "NULLABLE",
                    }],
                }]
            }
        },
    )
    self.assertEqual(
        aspects[_PROPERTIES_KEY]["data"]["properties"]["schema_fields_omitted"],
        "1 (@x)",
    )

  def test_schema_without_fields_is_written_as_an_empty_list(self):
    _, item = self.build(_object("a", schema=model.Schema(())))

    self.assertEqual(item["aspectKeys"], [_PROPERTIES_KEY, _SCHEMA_KEY])
    self.assertEqual(
        item["entry"]["aspects"][_SCHEMA_KEY], {"data": {"fields": []}}
    )

  def test_omitted_fields_are_named_only_while_the_names_are_short(self):
    cases = {
        (): "0",
        ("@a", "b*"): "2 (@a, b*)",
        tuple(f"@field{i}" for i in range(1000)): "1000",
    }
    for omitted, expected in cases.items():
      with self.subTest(expected=expected):
        _, item = self.build(_object("a", schema=model.Schema((), omitted)))
        properties = item["entry"]["aspects"][_PROPERTIES_KEY]["data"]
        self.assertEqual(
            properties["properties"]["schema_fields_omitted"], expected
        )

  def test_all_omitted_schema_writes_property_without_schema_aspect(self):
    cases = {
        ("", "@1"): "2 (, @1)",
        tuple(f"@field{i}" for i in range(1000)): "1000",
    }
    for omitted, expected in cases.items():
      with self.subTest(expected=expected):
        _, item = self.build(_object("a", omitted_schema_fields=omitted))
        self.assertEqual(item["aspectKeys"], [_PROPERTIES_KEY])
        self.assertNotIn(_SCHEMA_KEY, item["entry"]["aspects"])
        properties = item["entry"]["aspects"][_PROPERTIES_KEY]["data"]
        self.assertEqual(
            properties["properties"]["schema_fields_omitted"], expected
        )

  def test_omitted_schema_fields_refused_on_category_without_schema_aspect(
      self,
  ):
    class _NoSchemaProfile(fake_source.StreamProfile):
      category = dataclasses.replace(fake_source.CATEGORY, schema_aspect=None)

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
                    omitted_schema_fields=("@1",),
                )
                for e in entities_seq
            )
        )

    output = entities.parse(_topic("orders"))
    with self.assertRaisesRegex(errors.RefusalError, "error in the profile"):
      convert.convert(
          _NoSchemaProfile(), _KEY, {"region": "eu"}, output, allow_empty=False
      )

  def test_limits_of_knowledge_catalog(self):
    big_schema = model.Schema(
        tuple(
            model.SchemaField(f"f{i}", "x" * 300, "STRING", "NULLABLE", {})
            for i in range(6000)
        )
    )
    cases = {
        "display name of .* has 501 characters": _object("n" * 501),
        "entry ID of .* has 4020 characters": _object("/" * 1334),
        # The limit counts the encoded name, which has nine characters for
        # one `日`. The name itself is shorter than a display name may be.
        "entry ID of .* has 4005 characters": _object("日" * 443),
        # A dot adds two backticks to the fully qualified name only.
        "fully qualified name of .* has 4001 characters": _object(
            "a." + "x" * 3980
        ),
        "source-metadata aspect of 'a' is": model.SourceObject(
            "topic", "a", "TOPIC", {"p": "x" * (120 * 1024)}, "urn:li:topic:a"
        ),
        "schema aspect of 'a' is": _object("a", schema=big_schema),
    }
    for message, obj in cases.items():
      with self.subTest(message=message):
        with self.assertRaisesRegex(errors.RefusalError, message):
          self.build(obj)

  def test_fqn_limit_counts_the_subtype(self):
    # The subtype is long, so that the fully qualified name exceeds its limit
    # and the entry ID, which is checked first, does not.
    subtype = "partitioned-queue"
    name = "x" * (import_items.MAX_FQN_CHARS + 1 - len(f"stream:{subtype}:c1."))

    with self.assertRaisesRegex(
        errors.RefusalError, "fully qualified name of .* has 4001 characters"
    ):
      self.build(_object(name), profile=_SubtypeProfile({"topic": subtype}))
    # Without the subtype the fully qualified name is within its limit. The
    # display name, which is checked next, is not.
    with self.assertRaisesRegex(errors.RefusalError, "display name of"):
      self.build(_object(name), profile=_SubtypeProfile({}))

  def test_schema_that_a_profile_built_wrongly_is_refused(self):
    def field(name):
      return model.SchemaField(name, "x", "STRING", "NULLABLE", {})

    nested = dataclasses.replace(field("ok"), fields=(field("b*"),))
    too_many = tuple(field(f"f{i}") for i in range(10001))
    cases = {
        r"field name that Knowledge Catalog rejects \('@a'\)": (field("@a"),),
        r"field name that Knowledge Catalog rejects \(''\)": (field(""),),
        r"field name that Knowledge Catalog rejects \('b\*'\)": (nested,),
        "has 10001 fields": too_many,
    }
    for message, fields in cases.items():
      with self.subTest(message=message):
        with self.assertRaisesRegex(
            errors.RefusalError, message + ".*error in the profile"
        ):
          self.build(_object("a", schema=model.Schema(fields)))

  def test_schema_with_dotted_field_names_is_accepted(self):
    names = ("a.b", "a.", ".a", "a..b", ".")
    nested = model.SchemaField(
        "m",
        "OBJECT",
        "STRUCT",
        "NULLABLE",
        {},
        tuple(
            model.SchemaField(name, "x", "STRING", "NULLABLE", {})
            for name in ("a.", ".b", ".")
        ),
    )
    fields = (
        *(
            model.SchemaField(name, "x", "STRING", "NULLABLE", {})
            for name in names
        ),
        nested,
    )

    _, item = self.build(_object("a", schema=model.Schema(fields)))

    written = item["entry"]["aspects"][_SCHEMA_KEY]["data"]["fields"]
    self.assertEqual([field["name"] for field in written], [*names, "m"])
    self.assertEqual(
        [field["name"] for field in written[-1]["fields"]], ["a.", ".b", "."]
    )

  def test_schema_with_the_most_fields_is_accepted(self):
    fields = tuple(
        model.SchemaField(f"f{i}", "x", "STRING", "NULLABLE", {})
        for i in range(10000)
    )

    _, item = self.build(_object("a", schema=model.Schema(fields)))

    self.assertEqual(
        len(item["entry"]["aspects"][_SCHEMA_KEY]["data"]["fields"]), 10000
    )

  def test_schema_at_max_depth_is_accepted_and_deeper_is_refused(self):
    # Exact MAX_DEPTH succeeds.
    _, item = self.build(
        _object(
            "a", schema=model.Schema((_nested_chain(schema_tree.MAX_DEPTH),))
        )
    )
    self.assertEqual(
        item["entry"]["aspects"][_SCHEMA_KEY]["data"]["fields"][0]["name"], "f0"
    )

    # MAX_DEPTH + 1 and a very deep tree are refused without RecursionError.
    for depth in (schema_tree.MAX_DEPTH + 1, 1500):
      with self.subTest(depth=depth):
        with self.assertRaisesRegex(
            errors.RefusalError,
            f"nested {schema_tree.MAX_DEPTH + 1} levels deep.*error in the"
            " profile",
        ):
          self.build(_object("a", schema=model.Schema((_nested_chain(depth),))))

  def test_schema_field_json_handles_deep_tree_and_preserves_key_order(self):
    depth = 1500
    leaf = model.SchemaField(
        name="leaf",
        data_type="string",
        metadata_type="STRING",
        mode="NULLABLE",
        annotations={"enum_values": "A, B"},
        description="desc",
        default_value="A",
    )
    current = leaf
    for i in range(depth - 2, 0, -1):
      current = model.SchemaField(
          f"n{i}", "record", "STRUCT", "NULLABLE", {}, (current,)
      )
    sibling = model.SchemaField("first", "int", "NUMBER", "REQUIRED", {})
    root = model.SchemaField(
        "root", "record", "STRUCT", "NULLABLE", {}, (sibling, current)
    )

    rendered = import_items._schema_field(root)

    self.assertEqual(
        list(rendered.keys()),
        ["name", "dataType", "metadataType", "mode", "fields"],
    )
    self.assertEqual(
        [child["name"] for child in rendered["fields"]], ["first", "n1"]
    )
    node = rendered["fields"][1]
    seen = 2
    while "fields" in node:
      (node,) = node["fields"]
      seen += 1
    self.assertEqual(seen, depth)
    self.assertEqual(
        list(node.keys()),
        [
            "name",
            "dataType",
            "metadataType",
            "mode",
            "annotations",
            "description",
            "defaultValue",
        ],
    )

  def test_text_that_is_not_valid_unicode_is_refused(self):
    cases = {
        "a name": _object("a\ud800"),
        "a property": model.SourceObject(
            "topic", "a", "TOPIC", {"p": "\ud800"}, "urn:li:topic:a"
        ),
    }
    for name, obj in cases.items():
      with self.subTest(name=name):
        with self.assertRaisesRegex(
            errors.RefusalError, "not valid Unicode text"
        ):
          self.build(obj)

  def test_longest_display_name_is_accepted(self):
    _, item = self.build(_object("n" * 500))

    self.assertEqual(len(item["entry"]["entrySource"]["displayName"]), 500)

  def test_resource_name_overrides_display_name_in_resource_only(self):
    obj = model.SourceObject(
        "topic",
        "dir/orders",
        "TOPIC",
        {},
        "urn:li:topic:dir/orders",
        display_name="orders",
        resource_name="dir/orders",
    )
    for with_project, expected in (
        (False, "c1/dir/orders"),
        (
            True,
            f"projects/{_TARGET.resource_project}/cluster/c1/topics/dir/orders",
        ),
    ):
      with self.subTest(with_project=with_project):
        profile = fake_source.StreamProfile()
        profile.resource_with_project = with_project
        _, item = self.build(obj, profile=profile)
        source = item["entry"]["entrySource"]
        self.assertEqual(source["displayName"], "orders")
        self.assertEqual(source["resource"], expected)

  def test_empty_resource_name_falls_back_to_shown_name(self):
    obj = model.SourceObject(
        "topic",
        "dir/orders",
        "TOPIC",
        {},
        "urn:li:topic:dir/orders",
        display_name="orders",
        resource_name="",
    )
    profile = fake_source.StreamProfile()
    profile.resource_with_project = True
    _, item = self.build(obj, profile=profile)
    self.assertEqual(
        item["entry"]["entrySource"]["resource"],
        f"projects/{_TARGET.resource_project}/cluster/c1/topics/orders",
    )


def _without_dataset_urns_in_task_io(line: str) -> str:
  """Returns an import item without the dataset URNs that `task-io` may hold.

  `task-io` names a dataset by DataHub's URN when no fully qualified name of
  Knowledge Catalog can be built from it; that is the only DataHub URN an entry
  may hold.

  Args:
    line: One line of an import file.
  """
  item = json.loads(line)
  for key, aspect in item.get("entry", {}).get("aspects", {}).items():
    if not key.endswith(".task-io"):
      continue
    for side in ("inputs", "outputs"):
      for dataset in aspect["data"].get(side, []):
        if dataset["fullyQualifiedName"].startswith("urn:li:dataset:"):
          dataset["fullyQualifiedName"] = "(dataset URN)"
  return json.dumps(item)


class NoDatahubUrnOrNameTest(unittest.TestCase):
  """No entry holds a DataHub URN or the text `datahub`, whatever the source.

  A field's type is DataHub's label on purpose and is not checked here. The
  one exception is a dataset of `task-io` that keeps DataHub's URN because no
  fully qualified name of Knowledge Catalog can be built from it.
  """

  def assert_no_datahub_urn_or_name(self, what: str, text: str) -> None:
    for forbidden in ("datahub", "urn:li:"):
      with self.subTest(what=what, forbidden=forbidden):
        self.assertNotIn(forbidden, text.lower())

  def test_items_of_the_made_up_source(self):
    field = model.SchemaField("id", "long", "NUMBER", "REQUIRED", {})
    converted = _converted(
        _object("orders", schema=model.Schema((field,), ("a@b",))),
        _object("payments"),
    )

    for item in import_items.build(_PROFILE, converted, _TARGET):
      self.assert_no_datahub_urn_or_name(
          item["entry"]["name"], import_items.dumps(item)
      )

  # Sources that verify import output via profile unit tests rather than a
  # checked-in `tests/testdata/<source>/kc_import.golden.jsonl` file.
  _SOURCES_WITHOUT_GOLDEN: frozenset[str] = frozenset({
      "abs",
      "delta-lake",
      "elasticsearch",
      "glue",
      "hive",
      "hive-metastore",
      "iceberg",
      "s3",
  })

  def test_expected_import_file_of_every_source(self):
    paths = sorted(testing_support.TESTDATA.glob("*/kc_import.golden.jsonl"))
    golden_sources = {path.parent.name for path in paths}

    self.assertIn(testing_support.MONGODB_GOLDEN, paths)
    self.assertFalse(golden_sources & self._SOURCES_WITHOUT_GOLDEN)
    self.assertEqual(
        golden_sources | self._SOURCES_WITHOUT_GOLDEN,
        set(profiles.by_source_type()),
    )
    for path in paths:
      lines = path.read_text(encoding="utf-8").splitlines()
      self.assert_no_datahub_urn_or_name(
          path.parent.name,
          "\n".join(_without_dataset_urns_in_task_io(l) for l in lines),
      )


class CoreExtensionsTest(unittest.TestCase):
  """Tests for extra aspects, optional levels, description/labels, and FQNs."""

  def test_undeclared_extra_aspect_is_refused_as_profile_error(self):
    class _BadAspectProfile(fake_source.StreamProfile):

      def top_level(self, key, settings):
        return dataclasses.replace(
            super().top_level(key, settings),
            aspects={"undeclared": {"x": 1}},
        )

    output = entities.parse(_topic("orders"))
    with self.assertRaisesRegex(
        errors.RefusalError,
        "aspect that is not declared by its category.*error in the profile",
    ):
      convert.convert(_BadAspectProfile(), _KEY, {}, output, allow_empty=False)

  def test_declared_extra_aspect_is_emitted_and_size_checked(self):
    category = dataclasses.replace(
        fake_source.CATEGORY, extra_aspects=("topic",)
    )

    class _ExtraAspectProfile(fake_source.StreamProfile):
      pass

    profile = _ExtraAspectProfile()
    profile.category = category

    _, item = import_items.build(
        profile,
        _converted(_object("orders", aspects={"topic": {"partitionCount": 3}})),
        _TARGET,
    )

    topic_key = "dataplex-connector-types.global.topic"
    self.assertIn(topic_key, item["aspectKeys"])
    self.assertEqual(
        item["entry"]["aspects"][topic_key], {"data": {"partitionCount": 3}}
    )

    with self.assertRaisesRegex(
        errors.RefusalError, "topic aspect of 'orders'"
    ):
      import_items.build(
          profile,
          _converted(
              _object("orders", aspects={"topic": {"big": "x" * (120 * 1024)}})
          ),
          _TARGET,
      )

  def test_column_scoped_extra_aspect_is_validated_and_emitted(self):
    category = dataclasses.replace(
        fake_source.CATEGORY, extra_aspects=("business-tags",)
    )

    class _ColumnAspectProfile(fake_source.StreamProfile):

      def __init__(self, aspect_key: str):
        self.category = category
        self._aspect_key = aspect_key

      def convert(self, entities_, settings):
        del entities_, settings
        return model.Conversion((
            _object(
                "orders",
                aspects={
                    self._aspect_key: {
                        "tags": [{"tagKey": "pii", "tagValue": ""}]
                    }
                },
            ),
        ))

    output = entities.parse(_topic("orders"))
    valid_profile = _ColumnAspectProfile("business-tags@Schema.customer.email")
    converted = convert.convert(
        valid_profile, _KEY, {}, output, allow_empty=False
    )
    _, item = import_items.build(valid_profile, converted, _TARGET)

    col_key = (
        "dataplex-connector-types.global.business-tags@Schema.customer.email"
    )
    self.assertIn(col_key, item["aspectKeys"])
    self.assertEqual(
        item["entry"]["aspects"][col_key],
        {"data": {"tags": [{"tagKey": "pii", "tagValue": ""}]}},
    )

    for bad_key in (
        "business-tags@Other.email",
        "business-tags@Schema.",
        "undeclared@Schema.email",
    ):
      with self.subTest(bad_key=bad_key):
        with self.assertRaisesRegex(
            errors.RefusalError, "not declared by its category"
        ):
          convert.convert(
              _ColumnAspectProfile(bad_key), _KEY, {}, output, allow_empty=False
          )

  def test_description_labels_and_fqn_overrides(self):
    top = model.SourceObject(
        "cluster", _KEY, "CLUSTER", {}, fqn_name="broker1:9092"
    )
    topic = _object(
        "shop.orders", description="Order stream.", labels={"orders": ""}
    )
    cluster_item, topic_item = import_items.build(
        _PROFILE, convert.Converted(top, (topic,), {}, {}), _TARGET
    )

    self.assertEqual(
        cluster_item["entry"]["fullyQualifiedName"],
        "custom:stream:`broker1:9092`",
    )
    self.assertEqual(
        topic_item["entry"]["fullyQualifiedName"],
        "custom:stream:`broker1:9092`.`shop.orders`",
    )
    self.assertEqual(
        topic_item["entry"]["entrySource"]["description"], "Order stream."
    )
    self.assertEqual(
        topic_item["entry"]["entrySource"]["labels"], {"orders": ""}
    )

  def test_omit_fqn_on_top_omits_fqn_for_whole_chain(self):
    top = model.SourceObject("cluster", _KEY, "CLUSTER", {}, omit_fqn=True)
    items = import_items.build(
        _PROFILE, convert.Converted(top, (_object("orders"),), {}, {}), _TARGET
    )

    for item in items:
      self.assertNotIn("fullyQualifiedName", item["entry"])

  def test_allowed_parents_supports_optional_intermediate_levels(self):
    category = dataclasses.replace(
        fake_source.CATEGORY,
        levels=(
            model.Level("cluster", "stream-cluster", "cluster"),
            model.Level("tenant", "stream-tenant", "tenants"),
            model.Level(
                "topic",
                "stream-topic",
                "topics",
                allowed_parents=("cluster", "tenant"),
            ),
        ),
    )

    class _FlexProfile(fake_source.StreamProfile):
      pass

    profile = _FlexProfile()
    profile.category = category
    output = entities.parse(_topic("orders"))

    converted = convert.convert(profile, _KEY, {}, output, allow_empty=False)

    self.assertEqual(len(converted.objects), 1)

  def test_description_exceeding_limit_is_left_out_and_counted(self):
    # By default, a description over the limit is left out and counted.
    too_long = import_items.MAX_DESCRIPTION_CHARS + 1
    items = import_items.build(
        _PROFILE,
        _converted(_object("orders", description="x" * too_long)),
        _TARGET,
    )

    entry = items[1]["entry"]
    self.assertNotIn("description", entry["entrySource"])
    self.assertEqual(
        entry["aspects"][_PROPERTIES_KEY]["data"]["properties"],
        {"description_omitted_chars": str(too_long)},
    )

  def test_description_exceeding_limit_is_shortened_when_profile_opts_in(self):
    class _TruncatingProfile(fake_source.StreamProfile):
      truncate_long_description = True

    limit = import_items.MAX_DESCRIPTION_CHARS
    too_long = "a" * limit + "tail"
    exact = "b" * limit
    items = import_items.build(
        _TruncatingProfile(),
        _converted(
            _object("long", description=too_long),
            _object("exact", description=exact),
            _object("empty", description=""),
            _object("none"),
        ),
        _TARGET,
    )
    by_name = {
        item["entry"]["entrySource"]["displayName"]: item["entry"]
        for item in items[1:]
    }

    self.assertEqual(by_name["long"]["entrySource"]["description"], "a" * limit)
    self.assertEqual(
        by_name["long"]["aspects"][_PROPERTIES_KEY]["data"]["properties"],
        {
            "description_truncated": "true",
            "description_original_chars": str(len(too_long)),
        },
    )
    self.assertEqual(by_name["exact"]["entrySource"]["description"], exact)
    self.assertNotIn(
        "properties", by_name["exact"]["aspects"][_PROPERTIES_KEY]["data"]
    )
    self.assertNotIn("description", by_name["empty"]["entrySource"])
    self.assertNotIn(
        "properties", by_name["empty"]["aspects"][_PROPERTIES_KEY]["data"]
    )
    self.assertNotIn("description", by_name["none"]["entrySource"])
    self.assertNotIn(
        "properties", by_name["none"]["aspects"][_PROPERTIES_KEY]["data"]
    )

  def test_top_level_long_description_is_shortened_when_profile_opts_in(self):
    class _TruncatingProfile(fake_source.StreamProfile):
      truncate_long_description = True

    limit = import_items.MAX_DESCRIPTION_CHARS
    too_long = "x" * (limit + 5)
    top = model.SourceObject(
        "cluster", _KEY, "CLUSTER", {"region": "eu"}, description=too_long
    )
    converted = convert.Converted(top, (_object("orders"),), {}, {})

    items = import_items.build(_TruncatingProfile(), converted, _TARGET)

    top_entry = items[0]["entry"]
    self.assertEqual(top_entry["entrySource"]["description"], "x" * limit)
    self.assertEqual(
        top_entry["aspects"][_PROPERTIES_KEY]["data"]["properties"],
        {
            "region": "eu",
            "description_truncated": "true",
            "description_original_chars": str(len(too_long)),
        },
    )

  def test_description_limit_uses_utf16_code_units_without_splitting_pairs(
      self,
  ):
    class _TruncatingProfile(fake_source.StreamProfile):
      truncate_long_description = True

    limit = import_items.MAX_DESCRIPTION_CHARS
    emoji = "\U0001f600"  # 1 Python code point, 2 UTF-16 code units.
    # 2,000 UTF-16 units: fits in both modes.
    non_bmp_exact = emoji * (limit // 2)
    # 2,002 UTF-16 units (1,001 code points): exceeds the limit.
    non_bmp_over = emoji * (limit // 2 + 1)
    # 2,001 UTF-16 units with a surrogate pair straddling the 2,000-unit edge.
    straddle = "a" * (limit - 1) + emoji
    straddle_with_tail = straddle + "z"

    # Default mode: omit descriptions over 2,000 UTF-16 code units and report
    # UTF-16 code unit count in description_omitted_chars.
    default_items = import_items.build(
        _PROFILE,
        _converted(
            _object("exact", description=non_bmp_exact),
            _object("over", description=non_bmp_over),
            _object("straddle", description=straddle),
        ),
        _TARGET,
    )
    default_by_name = {
        item["entry"]["entrySource"]["displayName"]: item["entry"]
        for item in default_items[1:]
    }
    self.assertEqual(
        default_by_name["exact"]["entrySource"]["description"], non_bmp_exact
    )
    self.assertNotIn(
        "properties",
        default_by_name["exact"]["aspects"][_PROPERTIES_KEY]["data"],
    )
    self.assertNotIn("description", default_by_name["over"]["entrySource"])
    self.assertEqual(
        default_by_name["over"]["aspects"][_PROPERTIES_KEY]["data"][
            "properties"
        ],
        {"description_omitted_chars": str(limit + 2)},
    )
    self.assertNotIn("description", default_by_name["straddle"]["entrySource"])
    self.assertEqual(
        default_by_name["straddle"]["aspects"][_PROPERTIES_KEY]["data"][
            "properties"
        ],
        {"description_omitted_chars": str(limit + 1)},
    )

    # Opt-in mode: shorten to <= 2,000 UTF-16 code units without splitting
    # surrogate pairs, and report original UTF-16 code unit count.
    trunc_items = import_items.build(
        _TruncatingProfile(),
        _converted(
            _object("exact", description=non_bmp_exact),
            _object("over", description=non_bmp_over),
            _object("straddle", description=straddle),
            _object("straddle_tail", description=straddle_with_tail),
        ),
        _TARGET,
    )
    trunc_by_name = {
        item["entry"]["entrySource"]["displayName"]: item["entry"]
        for item in trunc_items[1:]
    }
    self.assertEqual(
        trunc_by_name["exact"]["entrySource"]["description"], non_bmp_exact
    )
    self.assertNotIn(
        "properties",
        trunc_by_name["exact"]["aspects"][_PROPERTIES_KEY]["data"],
    )
    self.assertEqual(
        trunc_by_name["over"]["entrySource"]["description"], non_bmp_exact
    )
    self.assertEqual(
        trunc_by_name["over"]["aspects"][_PROPERTIES_KEY]["data"]["properties"],
        {
            "description_truncated": "true",
            "description_original_chars": str(limit + 2),
        },
    )
    self.assertEqual(
        trunc_by_name["straddle"]["entrySource"]["description"],
        "a" * (limit - 1),
    )
    self.assertEqual(
        import_items.description_length(
            trunc_by_name["straddle"]["entrySource"]["description"]
        ),
        limit - 1,
    )
    self.assertEqual(
        trunc_by_name["straddle"]["aspects"][_PROPERTIES_KEY]["data"][
            "properties"
        ],
        {
            "description_truncated": "true",
            "description_original_chars": str(limit + 1),
        },
    )
    self.assertEqual(
        trunc_by_name["straddle_tail"]["entrySource"]["description"],
        "a" * (limit - 1),
    )
    self.assertEqual(
        trunc_by_name["straddle_tail"]["aspects"][_PROPERTIES_KEY]["data"][
            "properties"
        ],
        {
            "description_truncated": "true",
            "description_original_chars": str(limit + 2),
        },
    )

  def test_allowed_parents_rejects_same_level_or_descendant_parent_cycles(self):
    category = dataclasses.replace(
        fake_source.CATEGORY,
        levels=(
            model.Level("cluster", "stream-cluster", "cluster"),
            model.Level(
                "topic",
                "stream-topic",
                "topics",
                allowed_parents=("cluster", "topic"),
            ),
        ),
    )

    class _CyclicProfile(fake_source.StreamProfile):

      def __init__(self):
        self.category = category

      def convert(self, entities_, settings):
        del entities_, settings
        return model.Conversion((
            model.SourceObject(
                "topic",
                "orders",
                "TOPIC",
                {},
                urn="urn:li:topic:orders",
                parent_urn="urn:li:topic:orders",
            ),
        ))

    output = entities.parse(_topic("orders"))

    with self.assertRaisesRegex(
        errors.RefusalError, "cannot be placed in the hierarchy"
    ):
      convert.convert(_CyclicProfile(), _KEY, {}, output, allow_empty=False)


if __name__ == "__main__":
  unittest.main()
