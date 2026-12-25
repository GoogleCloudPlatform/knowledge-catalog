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

"""Tests of Knowledge Catalog's own aspect types and of schema field parts.

A category can let its objects carry aspect types of Knowledge Catalog itself,
such as `contacts`. A schema field can have no mode, and can say whether it is
a dimension or a measure.
"""

import dataclasses
import unittest

from kc_connector.core import convert
from kc_connector.core import entities
from kc_connector.core import errors
from kc_connector.core import import_items
from kc_connector.core import model
from tests import fake_source
from tests import testing_support

_PROFILE = fake_source.StreamProfile()
_KEY = "c1"
_TARGET = import_items.Target(
    testing_support.PROJECT_NUMBER, "us-central1", "streams"
)
_PROPERTIES_KEY = "dataplex-connector-types.global.source-metadata"
_CONTACTS_KEY = "dataplex-types.global.contacts"
_TAGS_KEY = "dataplex-connector-types.global.business-tags"
_SCHEMA_KEY = "dataplex-types.global.schema"
_ASPECT_TYPES = "/locations/global/aspectTypes/"
_CONTACTS = {"identities": [{"role": "owner", "name": "Ada"}]}
_TAGS = {"tags": [{"tagKey": "pii", "tagValue": ""}]}


def _category(**parts) -> model.CategoryMapping:
  return dataclasses.replace(fake_source.CATEGORY, **parts)


def _profile_with(**category_parts) -> model.Profile:
  """Returns the made-up profile with a changed copy of its category."""
  profile = fake_source.StreamProfile()
  profile.category = _category(**category_parts)
  return profile


def _converted(*objects: model.SourceObject) -> convert.Converted:
  """Returns checked objects below a cluster, without running the checks."""
  top = model.SourceObject("cluster", _KEY, "CLUSTER", {})
  return convert.Converted(top, tuple(objects), {}, {})


def _topic(name: str, **parts) -> model.SourceObject:
  parts.setdefault("urn", fake_source.topic_urn(name))
  return model.SourceObject("topic", name, "TOPIC", {}, **parts)


class _AspectsProfile(fake_source.StreamProfile):
  """The made-up source with one topic that carries the given aspects."""

  def __init__(self, category: model.CategoryMapping, aspects):
    self.category = category
    self._aspects = aspects

  def convert(self, entities_, settings):
    del entities_, settings
    return model.Conversion((_topic("orders", aspects=self._aspects),))


def _checked(category: model.CategoryMapping, aspects) -> convert.Converted:
  urn = fake_source.topic_urn("orders")
  records = [
      testing_support.record(urn, "topicProperties", {"name": "orders"}),
      testing_support.record(
          urn,
          "dataPlatformInstance",
          testing_support.instance_aspect("stream", _KEY),
      ),
  ]
  return convert.convert(
      _AspectsProfile(category, aspects),
      _KEY,
      {},
      entities.parse(records),
      allow_empty=False,
  )


class SystemAspectsTest(unittest.TestCase):

  def test_system_aspect_is_written_in_the_system_types_project(self):
    profile = _profile_with(
        extra_aspects=("business-tags",), system_aspects=("contacts",)
    )

    _, item = import_items.build(
        profile,
        _converted(
            _topic(
                "orders",
                aspects={"contacts": _CONTACTS, "business-tags": _TAGS},
            )
        ),
        _TARGET,
    )

    self.assertEqual(
        item["aspectKeys"], [_PROPERTIES_KEY, _CONTACTS_KEY, _TAGS_KEY]
    )
    self.assertEqual(
        item["entry"]["aspects"][_CONTACTS_KEY], {"data": _CONTACTS}
    )
    self.assertEqual(item["entry"]["aspects"][_TAGS_KEY], {"data": _TAGS})

  def test_system_aspect_of_a_column_is_in_the_system_types_project_too(self):
    profile = _profile_with(system_aspects=("contacts",))
    field = model.SchemaField("amount", "NUMBER", "NUMBER", None, {})
    schema = model.Schema((field,))

    _, item = import_items.build(
        profile,
        _converted(
            _topic(
                "orders",
                aspects={"contacts@Schema.amount": _CONTACTS},
                schema=schema,
            )
        ),
        _TARGET,
    )

    column_key = _CONTACTS_KEY + "@Schema.amount"
    self.assertEqual(
        item["aspectKeys"], [_PROPERTIES_KEY, column_key, _SCHEMA_KEY]
    )
    self.assertEqual(item["entry"]["aspects"][column_key], {"data": _CONTACTS})

  def test_system_aspects_are_in_the_scope_of_the_import_job(self):
    category = _category(
        extra_aspects=("business-tags",), system_aspects=("contacts",)
    )

    self.assertEqual(
        import_items.aspect_type_names(category, _TARGET),
        [
            f"projects/dataplex-connector-types{_ASPECT_TYPES}source-metadata",
            f"projects/dataplex-connector-types{_ASPECT_TYPES}business-tags",
            f"projects/dataplex-types{_ASPECT_TYPES}schema",
            f"projects/dataplex-types{_ASPECT_TYPES}contacts",
        ],
    )

  def test_scope_is_unchanged_without_system_aspects(self):
    self.assertEqual(
        import_items.aspect_type_names(fake_source.CATEGORY, _TARGET),
        [
            f"projects/dataplex-connector-types{_ASPECT_TYPES}source-metadata",
            f"projects/dataplex-types{_ASPECT_TYPES}schema",
        ],
    )

  def test_system_aspect_passes_the_check_only_if_the_category_names_it(self):
    aspects = {"contacts": _CONTACTS}

    converted = _checked(_category(system_aspects=("contacts",)), aspects)

    self.assertEqual(len(converted.objects), 1)
    with self.assertRaisesRegex(
        errors.RefusalError, "not declared by its category"
    ):
      _checked(fake_source.CATEGORY, aspects)

  def test_level_can_leave_a_system_aspect_out(self):
    levels = (
        model.Level("cluster", "stream-cluster", "cluster"),
        model.Level(
            "topic", "stream-topic", "topics", aspects=("business-tags",)
        ),
    )
    category = _category(
        levels=levels,
        extra_aspects=("business-tags",),
        system_aspects=("contacts",),
    )

    self.assertEqual(
        len(_checked(category, {"business-tags": _TAGS}).objects), 1
    )
    with self.assertRaisesRegex(
        errors.RefusalError, "not declared by its category"
    ) as refused:
      _checked(category, {"contacts": _CONTACTS})
    self.assertEqual(
        refused.exception.details,
        (
            (
                "urn:li:topic:orders: aspect 'contacts' is not in the"
                " 'streaming' aspects allowed for level 'topic'"
            ),
        ),
    )

  def test_level_can_name_a_system_aspect_only_if_the_category_names_it(self):
    levels = (
        model.Level("cluster", "stream-cluster", "cluster"),
        model.Level("topic", "stream-topic", "topics", aspects=("contacts",)),
    )
    aspects = {"contacts": _CONTACTS}

    converted = _checked(
        _category(levels=levels, system_aspects=("contacts",)), aspects
    )

    self.assertEqual(len(converted.objects), 1)
    with self.assertRaisesRegex(
        errors.RefusalError, "not declared by its category"
    ):
      _checked(_category(levels=levels), aspects)

  def test_aspects_that_are_not_a_tuple_are_refused(self):
    for parts in (
        {"system_aspects": "owner"},
        {"extra_aspects": "chart"},
        {"extra_aspects": ["chart"]},
    ):
      with self.subTest(parts=parts):
        with self.assertRaisesRegex(ValueError, "not a tuple"):
          _category(**parts)

  def test_aspect_type_named_twice_by_a_category_is_refused(self):
    for parts in (
        {"extra_aspects": ("contacts",), "system_aspects": ("contacts",)},
        {"system_aspects": ("schema",)},
        {"extra_aspects": ("source-metadata",)},
        {"extra_aspects": ("topic", "topic")},
    ):
      with self.subTest(parts=parts):
        with self.assertRaisesRegex(ValueError, "more than once"):
          _category(**parts)

  def test_category_without_a_schema_aspect_is_accepted(self):
    category = _category(schema_aspect=None, system_aspects=("contacts",))

    self.assertEqual(
        import_items.aspect_type_names(category, _TARGET),
        [
            f"projects/dataplex-connector-types{_ASPECT_TYPES}source-metadata",
            f"projects/dataplex-types{_ASPECT_TYPES}contacts",
        ],
    )


class SchemaFieldPartsTest(unittest.TestCase):

  def _fields(self, *fields: model.SchemaField):
    _, item = import_items.build(
        _PROFILE,
        _converted(_topic("orders", schema=model.Schema(tuple(fields)))),
        _TARGET,
    )
    return item["entry"]["aspects"][_SCHEMA_KEY]["data"]["fields"]

  def test_field_without_a_mode_gets_none(self):
    fields = self._fields(
        model.SchemaField("amount", "NUMBER", "NUMBER", None, {})
    )

    self.assertEqual(
        fields,
        [{"name": "amount", "dataType": "NUMBER", "metadataType": "NUMBER"}],
    )

  def test_semantic_is_written_after_the_mode(self):
    fields = self._fields(
        model.SchemaField(
            "amount", "NUMBER", "NUMBER", "NULLABLE", {}, semantic="MEASURE"
        ),
        model.SchemaField(
            "region", "STRING", "STRING", None, {}, semantic="DIMENSION"
        ),
    )

    self.assertEqual(
        [list(field.items()) for field in fields],
        [
            [
                ("name", "amount"),
                ("dataType", "NUMBER"),
                ("metadataType", "NUMBER"),
                ("mode", "NULLABLE"),
                ("semantic", "MEASURE"),
            ],
            [
                ("name", "region"),
                ("dataType", "STRING"),
                ("metadataType", "STRING"),
                ("semantic", "DIMENSION"),
            ],
        ],
    )


if __name__ == "__main__":
  unittest.main()
