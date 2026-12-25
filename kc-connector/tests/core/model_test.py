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

"""Tests of the interface between the core and a profile."""

from collections.abc import Mapping
import dataclasses
import re
import unittest

from kc_connector import profiles
from kc_connector.core import model
from tests import fake_source

# What a subtype is in Knowledge Catalog's library for fully qualified names.
_FQN_SUBTYPE_PATTERN = r"[a-z0-9_-]+"


class _WithFqnSubtypes(fake_source.StreamProfile):
  """The made-up source with the given subtypes for its levels."""

  def __init__(
      self,
      fqn_subtypes: Mapping[str, str],
      levels: tuple[str, ...] | None = None,
  ):
    self.fqn_subtypes = fqn_subtypes
    self.levels = levels


def _fqn_subtype_errors(profile: model.Profile) -> list[str]:
  """Returns what is wrong with the `fqn_subtypes` of a profile."""
  active = {
      level.name for level in profile.category.active_levels(profile.levels)
  }
  found = []
  for level_name, subtype in profile.fqn_subtypes.items():
    if profile.category.level_index(level_name) is None:
      found.append(f"{level_name!r} is not a level of the category")
    elif level_name not in active:
      found.append(f"{level_name!r} is not in the profile's levels")
    if not re.fullmatch(_FQN_SUBTYPE_PATTERN, subtype):
      found.append(f"subtype {subtype!r} of level {level_name!r} is not valid")
  return found


def _resource_with_project_errors(profile: model.Profile) -> list[str]:
  """Returns what is wrong with `resource_with_project` of a profile."""
  value = profile.resource_with_project
  if value is None:
    return []
  if not isinstance(value, bool):
    return [f"resource_with_project {value!r} is not a boolean"]
  return []


class _WithoutConvert(model.Profile):
  """A profile that leaves out one of the two methods."""

  def top_level(self, key, settings):
    return model.SourceObject(
        level="cluster", name=key, native_type="CLUSTER", properties={}
    )


class _WithoutTopLevel(model.Profile):
  """A profile that leaves out the other method."""

  def convert(self, entities, settings):
    return model.Conversion((), (), ())


class ProfileTest(unittest.TestCase):

  def test_profile_without_convert_cannot_be_created(self):
    with self.assertRaisesRegex(TypeError, "convert"):
      _WithoutConvert()  # pylint: disable=abstract-class-instantiated

  def test_profile_without_top_level_cannot_be_created(self):
    with self.assertRaisesRegex(TypeError, "top_level"):
      _WithoutTopLevel()  # pylint: disable=abstract-class-instantiated

  def test_profile_with_both_methods_can_be_created(self):
    self.assertIsInstance(fake_source.StreamProfile(), model.Profile)

  def test_profile_names_no_fqn_subtype_unless_it_sets_one(self):
    self.assertEqual(fake_source.StreamProfile().fqn_subtypes, {})

  def test_fqn_subtypes_of_every_source_are_valid(self):
    # The core does not check a profile's attributes, so this test does. A
    # subtype for a level that the category does not have is never written,
    # and Knowledge Catalog accepts only these characters in a subtype.
    for source_type, profile in profiles.by_source_type().items():
      with self.subTest(source_type=source_type):
        self.assertEqual(_fqn_subtype_errors(profile), [])

  def test_levels_of_every_source_are_valid(self):
    for source_type, profile in profiles.by_source_type().items():
      with self.subTest(source_type=source_type):
        active = profile.category.active_levels(profile.levels)
        self.assertGreaterEqual(len(active), 1)

  def test_resource_with_project_of_every_source_is_valid(self):
    for source_type, profile in profiles.by_source_type().items():
      with self.subTest(source_type=source_type):
        self.assertEqual(_resource_with_project_errors(profile), [])

  def test_check_of_resource_with_project_accepts_none_and_booleans(self):
    for value in (None, True, False):
      with self.subTest(value=value):
        profile = fake_source.StreamProfile()
        profile.resource_with_project = value
        self.assertEqual(_resource_with_project_errors(profile), [])

  def test_check_of_resource_with_project_accepts_flat_and_rejects_non_booleans(
      self,
  ):
    for value in ("false", "true", 0, 1):
      with self.subTest(value=value):
        profile = fake_source.StreamProfile()
        profile.resource_with_project = value  # type: ignore[assignment]
        self.assertEqual(
            _resource_with_project_errors(profile),
            [f"resource_with_project {value!r} is not a boolean"],
        )
    for value in (True, False):
      with self.subTest(flat_value=value):
        profile = fake_source.StreamProfile()
        profile.category = dataclasses.replace(
            fake_source.CATEGORY, id_scheme=model.IdScheme.FLAT
        )
        profile.resource_with_project = value
        self.assertEqual(_resource_with_project_errors(profile), [])

  def test_check_of_fqn_subtypes_accepts_levels_with_valid_subtypes(self):
    profile = _WithFqnSubtypes({"cluster": "a-b_1", "topic": "queue"})

    self.assertEqual(_fqn_subtype_errors(profile), [])

  def test_check_of_fqn_subtypes_finds_a_level_the_category_does_not_have(self):
    profile = _WithFqnSubtypes({"partition": "queue"})

    self.assertEqual(
        _fqn_subtype_errors(profile),
        ["'partition' is not a level of the category"],
    )

  def test_check_of_fqn_subtypes_finds_a_level_outside_profile_levels(self):
    profile = _WithFqnSubtypes({"topic": "queue"}, levels=("cluster",))

    self.assertEqual(
        _fqn_subtype_errors(profile),
        ["'topic' is not in the profile's levels"],
    )

  def test_check_of_fqn_subtypes_finds_a_subtype_that_is_not_valid(self):
    for subtype in ("", "Queue", "a:b", "a.b", "queue\n"):
      with self.subTest(subtype=subtype):
        profile = _WithFqnSubtypes({"topic": subtype})
        self.assertEqual(
            _fqn_subtype_errors(profile),
            [f"subtype {subtype!r} of level 'topic' is not valid"],
        )


class RecipeRuleTest(unittest.TestCase):

  def test_rule_has_no_minimum_by_default(self):
    rule = model.RecipeRule("depth", (1,), required=False, reason="why")

    self.assertIsNone(rule.minimum)

  def test_rule_with_a_minimum_can_be_created(self):
    for minimum in (0, 1, -1):
      with self.subTest(minimum=minimum):
        rule = model.RecipeRule(
            "depth", (), required=True, reason="why", minimum=minimum
        )
        self.assertEqual(rule.minimum, minimum)

  def test_optional_rule_that_accepts_no_value_can_be_created(self):
    rule = model.RecipeRule("depth", (), required=False, reason="why")

    self.assertEqual(rule.allowed, ())
    self.assertTrue(rule.accepts_no_value)

  def test_rule_with_an_allowed_value_or_a_minimum_accepts_a_value(self):
    rules = {
        "allowed": model.RecipeRule(
            "depth", (1,), required=False, reason="why"
        ),
        "minimum": model.RecipeRule(
            "depth", (), required=False, reason="why", minimum=0
        ),
    }
    for name, rule in rules.items():
      with self.subTest(name=name):
        self.assertFalse(rule.accepts_no_value)

  def test_minimum_that_is_not_a_whole_number_is_refused(self):
    for minimum in (True, False, 0.0, "0"):
      with self.subTest(minimum=minimum):
        with self.assertRaisesRegex(ValueError, "depth.*not a whole number"):
          model.RecipeRule(
              "depth", (), required=False, reason="why", minimum=minimum
          )

  def test_required_rule_that_accepts_no_value_is_refused(self):
    with self.assertRaisesRegex(ValueError, "depth.*accepts no value"):
      model.RecipeRule("depth", (), required=True, reason="why")

  def test_allowed_values_that_are_not_a_tuple_are_refused(self):
    # A tuple of one value that is written without its comma is the value.
    for allowed in (None, "all", ["all"], 1):
      with self.subTest(allowed=allowed):
        with self.assertRaisesRegex(ValueError, "depth.*not a tuple"):
          model.RecipeRule("depth", allowed, required=False, reason="why")


class IsWholeNumberTest(unittest.TestCase):

  def test_integers_are_whole_numbers(self):
    for value in (0, 1, -1, 10**30):
      with self.subTest(value=value):
        self.assertTrue(model.is_whole_number(value))

  def test_booleans_text_and_fractions_are_not_whole_numbers(self):
    for value in (True, False, "1", 1.0, 0.5, None, [1]):
      with self.subTest(value=value):
        self.assertFalse(model.is_whole_number(value))


class CategoryMappingTest(unittest.TestCase):

  def test_levels_are_counted_from_the_top_level(self):
    self.assertEqual(fake_source.CATEGORY.level_index("cluster"), 0)
    self.assertEqual(fake_source.CATEGORY.level_index("topic"), 1)

  def test_level_that_the_category_does_not_have(self):
    self.assertIsNone(fake_source.CATEGORY.level_index("partition"))

  def test_non_boolean_resource_with_project_is_refused(self):
    for value in ("false", "true", 0, 1, None):
      with self.subTest(value=value):
        with self.assertRaisesRegex(
            ValueError, "resource_with_project.*not a boolean"
        ):
          dataclasses.replace(
              fake_source.CATEGORY,
              resource_with_project=value,  # type: ignore[arg-type]
          )


class SourceObjectTest(unittest.TestCase):

  def test_omitted_schema_fields_accepted_without_schema(self):
    obj = model.SourceObject(
        "topic",
        "orders",
        "TOPIC",
        {},
        omitted_schema_fields=("", "@1"),
    )

    self.assertEqual(obj.omitted_schema_fields, ("", "@1"))

  def test_omitted_schema_fields_with_schema_is_refused(self):
    with self.assertRaisesRegex(
        ValueError, "omitted_schema_fields must be empty when schema is set"
    ):
      model.SourceObject(
          "topic",
          "orders",
          "TOPIC",
          {},
          schema=model.Schema(()),
          omitted_schema_fields=("@1",),
      )

  def test_non_tuple_omitted_schema_fields_is_refused(self):
    for bad in ("@1", ["@1"]):
      with self.subTest(bad=bad):
        with self.assertRaisesRegex(
            ValueError, "omitted_schema_fields must be a tuple"
        ):
          model.SourceObject(
              "topic",
              "orders",
              "TOPIC",
              {},
              omitted_schema_fields=bad,  # type: ignore[arg-type]
          )


class UrnTest(unittest.TestCase):

  def test_platform(self):
    self.assertEqual(model.platform_urn("stream"), "urn:li:dataPlatform:stream")

  def test_platform_instance(self):
    self.assertEqual(
        model.platform_instance_urn("stream", "c1"),
        "urn:li:dataPlatformInstance:(urn:li:dataPlatform:stream,c1)",
    )


if __name__ == "__main__":
  unittest.main()
