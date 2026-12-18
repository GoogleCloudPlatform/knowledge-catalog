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

"""Tests of the checks on the recipe."""

import re
import unittest

import yaml

from kc_connector.core import errors
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from tests import fake_source

_PROFILES = {"stream": fake_source.StreamProfile()}


class _CompressingProfile(fake_source.StreamProfile):
  """The made-up source with an optional rule that allows two values."""

  recipe_rules = (
      *fake_source.StreamProfile.recipe_rules,
      model.RecipeRule(
          setting="compression",
          allowed=("none", "gzip"),
          required=False,
          reason="the connector reads no other compression",
      ),
  )


class RecipeCheckTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.recipe = {
        "source": {
            "type": "stream",
            "config": {
                "bootstrap": "reader:not-a-real-password@broker.example:9092",
                "platform_instance": "cluster-1",
                "region": "europe",
                "read_messages": False,
                "stateful_ingestion": {"enabled": False},
            },
        },
        "pipeline_name": "kc-stream-cluster-1",
    }
    self.config = self.recipe["source"]["config"]

  def assert_refused(self, message_pattern: str) -> errors.RefusalError:
    with self.assertRaisesRegex(errors.RefusalError, message_pattern) as raised:
      recipe_lib.check(self.recipe, _PROFILES)
    return raised.exception

  def test_recipe_of_a_supported_source_passes(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.profile.source_type, "stream")
    self.assertEqual(checked.key, "cluster-1")

  def test_profile_gets_only_the_settings_it_names(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(
        checked.settings, {"platform_instance": "cluster-1", "region": "europe"}
    )

  def test_settings_leave_out_what_the_recipe_does_not_set(self):
    del self.config["region"]

    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertNotIn("region", checked.settings)

  def test_source_without_a_profile_lists_the_supported_sources(self):
    self.recipe["source"]["type"] = "oracle"

    refusal = self.assert_refused("source.type is 'oracle'")

    self.assertEqual(refusal.details, ("supported source: stream",))

  def test_missing_source_type(self):
    for recipe in ({}, {"source": None}, {"source": {"config": {}}}):
      with self.subTest(recipe=recipe):
        with self.assertRaisesRegex(errors.RefusalError, "source.type is None"):
          recipe_lib.check(recipe, _PROFILES)

  def test_missing_source_config(self):
    del self.recipe["source"]["config"]

    self.assert_refused("no source.config block")

  def test_sink_block(self):
    self.recipe["sink"] = {"type": "file", "config": {"filename": "x.json"}}

    self.assert_refused("has a sink block")

  def test_transformers_block(self):
    self.recipe["transformers"] = [{"type": "simple_add_dataset_tags"}]

    self.assert_refused("transformers block")

  def test_blocks_that_need_a_datahub_server(self):
    blocks = {
        "datahub_api": {"server": "http://localhost:8080"},
        "reporting": [{"type": "datahub"}],
    }
    for name, block in blocks.items():
      with self.subTest(name=name):
        recipe = {**self.recipe, name: block}
        with self.assertRaisesRegex(
            errors.RefusalError,
            f"has a {name} block.*needs no server for the extractor",
        ):
          recipe_lib.check(recipe, _PROFILES)

  def test_system_metadata_switched_off(self):
    for value in (False, "true", 1, None):
      with self.subTest(value=value):
        self.recipe["flags"] = {"set_system_metadata": value}
        self.assert_refused("flags.set_system_metadata")

  def test_system_metadata_left_on_passes(self):
    self.recipe["flags"] = {"set_system_metadata": True}

    recipe_lib.check(self.recipe, _PROFILES)

  def test_stateful_ingestion_switched_on(self):
    for value in (True, "false", "true", 1, None):
      with self.subTest(value=value):
        self.config["stateful_ingestion"] = {"enabled": value}
        self.assert_refused("stateful_ingestion.enabled")

  def test_stateful_ingestion_block_without_enabled_passes(self):
    self.config["stateful_ingestion"] = {}

    recipe_lib.check(self.recipe, _PROFILES)

  def test_missing_top_level_key(self):
    del self.config["platform_instance"]

    self.assert_refused("does not set source.config.platform_instance")

  def test_empty_top_level_key(self):
    self.config["platform_instance"] = ""

    self.assert_refused("does not set source.config.platform_instance")

  def test_top_level_key_that_yaml_does_not_read_as_text(self):
    quote = r"\. Put the value in quotes\. It names"
    cases = {
        "123": r"YAML reads it as a number \(123\)" + quote,
        "010": r"YAML reads it as a number \(8\)" + quote,
        "0x1F": r"YAML reads it as a number \(31\)" + quote,
        "12:30:00": r"YAML reads it as a number \(45000\)" + quote,
        "1.5": r"YAML reads it as a number \(1\.5\)" + quote,
        "yes": r"YAML reads it as a boolean \(true\)" + quote,
        "No": r"YAML reads it as a boolean \(false\)" + quote,
        "2026-12-01": r"YAML reads it as a date \(2026-12-01\)" + quote,
        "null": r"it has no value \(YAML also reads null as no value\)\. It",
        "": r"it has no value \(YAML also reads null as no value\)\. It",
        "[a]": r"it is of the type list\. It names",
    }
    for written, pattern in cases.items():
      with self.subTest(written=written):
        self.config.update(yaml.safe_load(f"platform_instance: {written}"))
        refusal = self.assert_refused(
            r"source\.config\.platform_instance must be text, and " + pattern
        )
        self.assertNotIn("does not set", str(refusal))
        self.assertIn("Set it to a name that matches", str(refusal))

  def test_top_level_key_that_does_not_match_the_pattern(self):
    for key in ("Cluster-1", "cluster 1", "-cluster", "cluster/1", "c" * 22):
      with self.subTest(key=key):
        self.config["platform_instance"] = key
        self.assert_refused("does not match")

  def test_longest_valid_top_level_key(self):
    self.config["platform_instance"] = "c" * 21

    self.assertEqual(recipe_lib.check(self.recipe, _PROFILES).key, "c" * 21)

  def test_setting_with_a_value_that_a_rule_does_not_allow(self):
    self.config["read_messages"] = True

    self.assert_refused(
        r"source.config.read_messages is True \(the connector reads no"
        r" messages\).*one of: False"
    )

  def test_refusal_does_not_print_the_other_settings(self):
    self.config["read_messages"] = True

    refusal = self.assert_refused("read_messages")

    self.assertNotIn("not-a-real-password", str(refusal))
    self.assertNotIn("broker.example", str(refusal))


class RequiredRuleTest(unittest.TestCase):

  def recipe(self, **config):
    return {"source": {"type": "stream", "config": config}}

  def test_required_setting_that_is_missing(self):
    with self.assertRaisesRegex(
        errors.RefusalError, "does not set source.config.read_messages"
    ):
      recipe_lib.check(self.recipe(platform_instance="c1"), _PROFILES)

  def test_zero_is_not_false(self):
    with self.assertRaisesRegex(errors.RefusalError, "read_messages is 0"):
      recipe_lib.check(
          self.recipe(platform_instance="c1", read_messages=0), _PROFILES
      )

  def test_string_is_not_a_boolean(self):
    with self.assertRaisesRegex(
        errors.RefusalError, "read_messages is 'false'"
    ):
      recipe_lib.check(
          self.recipe(platform_instance="c1", read_messages="false"), _PROFILES
      )

  def test_required_setting_with_the_allowed_value(self):
    checked = recipe_lib.check(
        self.recipe(platform_instance="c1", read_messages=False, region="eu"),
        _PROFILES,
    )

    self.assertEqual(
        checked.settings, {"platform_instance": "c1", "region": "eu"}
    )


class OptionalRuleTest(unittest.TestCase):

  def check(self, **config) -> recipe_lib.CheckedRecipe:
    config = {"platform_instance": "c1", "read_messages": False, **config}
    return recipe_lib.check(
        {"source": {"type": "stream", "config": config}},
        {"stream": _CompressingProfile()},
    )

  def test_optional_setting_that_is_absent_passes(self):
    self.assertEqual(self.check().key, "c1")

  def test_each_allowed_value_passes(self):
    for value in ("none", "gzip"):
      with self.subTest(value=value):
        self.assertEqual(self.check(compression=value).key, "c1")

  def test_other_value_is_refused_with_the_allowed_values(self):
    with self.assertRaisesRegex(
        errors.RefusalError,
        r"source.config.compression is 'zstd' \(the connector reads no other"
        r" compression\)\. Set it to one of: 'none', 'gzip'\.",
    ):
      self.check(compression="zstd")

  def test_number_as_text_gets_no_hint_if_the_number_would_not_pass(self):
    with self.assertRaisesRegex(
        errors.RefusalError,
        r"source\.config\.compression is '1' \(the connector reads no other"
        r" compression\)\. Set it to one of: 'none', 'gzip'\.$",
    ):
      self.check(compression="1")


class _SamplingProfile(fake_source.StreamProfile):
  """The made-up source with rules that take numbers or accept no value."""

  recipe_rules = (
      *fake_source.StreamProfile.recipe_rules,
      model.RecipeRule(
          setting="sample_depth",
          allowed=(),
          required=False,
          reason="the connector shows no schema of unlimited depth",
          minimum=0,
      ),
      model.RecipeRule(
          setting="sampleDepth",
          allowed=(),
          required=False,
          reason="the connector checks sample_depth, not this other name of it",
      ),
      model.RecipeRule(
          setting="sample.size",
          allowed=("all",),
          required=False,
          reason="a sample needs a record",
          minimum=1,
      ),
      model.RecipeRule(
          setting="sample_limit",
          allowed=(-1, True),
          required=False,
          reason="a limit of 0 to 9 records is too small",
          minimum=10,
      ),
      model.RecipeRule(
          setting="partitions",
          allowed=(1, 2),
          required=False,
          reason="the connector reads one or two partitions",
      ),
  )


class _RequiredDepthProfile(fake_source.StreamProfile):
  """The made-up source with a required rule that has a minimum."""

  recipe_rules = (
      model.RecipeRule(
          setting="sample_depth",
          allowed=(),
          required=True,
          reason="the depth has no default",
          minimum=2,
      ),
  )


class MinimumRuleTest(unittest.TestCase):

  def check(
      self, profile: model.Profile | None = None, **config
  ) -> recipe_lib.CheckedRecipe:
    config = {"platform_instance": "c1", "read_messages": False, **config}
    return recipe_lib.check(
        {"source": {"type": "stream", "config": config}},
        {"stream": profile or _SamplingProfile()},
    )

  def test_setting_that_is_absent_passes(self):
    self.assertEqual(self.check().key, "c1")

  def test_whole_number_from_the_minimum_upwards_passes(self):
    for value in (0, 1, 2, 10**12):
      with self.subTest(value=value):
        self.assertEqual(self.check(sample_depth=value).key, "c1")

  def test_whole_number_below_the_minimum_is_refused(self):
    for value in (-1, -2, -(10**12)):
      with self.subTest(value=value):
        with self.assertRaisesRegex(
            errors.RefusalError,
            rf"source\.config\.sample_depth is {value} \(the connector shows no"
            r" schema of unlimited depth\)\. Set it to a whole number that is"
            r" 0 or more\.$",
        ):
          self.check(sample_depth=value)

  def test_value_that_is_not_a_whole_number_is_refused(self):
    for value in (True, False, 1.0, 0.5, None, [1], {"depth": 1}):
      with self.subTest(value=value):
        with self.assertRaisesRegex(
            errors.RefusalError,
            r"sample_depth is .*Set it to a whole number that is 0 or more\.$",
        ):
          self.check(sample_depth=value)

  def test_number_as_text_is_refused_and_the_message_says_it_is_text(self):
    for value in ("1", "0", "+2", " 3 ", "007", "9" * 4000):
      with self.subTest(value=value):
        with self.assertRaisesRegex(
            errors.RefusalError,
            rf"sample_depth is {re.escape(repr(value))} .*a whole number that"
            r" is 0 or more\."
            r" The value is text, not a number\. Write the number in the recipe"
            r" itself, without quotes\. A value filled in from an environment"
            r" variable \(\$\{NAME\}\) is read as text too\.$",
        ):
          self.check(sample_depth=value)

  def test_number_as_text_below_the_minimum_is_refused_without_the_hint(self):
    # Without the quotes it would be refused again. The last value has more
    # digits than Python converts to a number.
    for value in ("-1", " -20 ", "-" + "9" * 5000, "9" * 5000):
      with self.subTest(value=value[:10]):
        with self.assertRaisesRegex(
            errors.RefusalError,
            rf"sample_depth is {re.escape(repr(value))} .*a whole number that"
            r" is 0 or more\.$",
        ):
          self.check(sample_depth=value)

  def test_other_text_is_refused_without_the_hint_for_a_number(self):
    for value in ("", "deep", "1.0", "1e3", "one 1", "1_000", "1 000"):
      with self.subTest(value=value):
        with self.assertRaisesRegex(
            errors.RefusalError,
            rf"sample_depth is {re.escape(repr(value))} .*a whole number that"
            r" is 0 or more\.$",
        ):
          self.check(sample_depth=value)

  def test_rule_that_accepts_no_value_says_to_remove_the_setting(self):
    for value in (1, -1, "not-a-real-password", None):
      with self.subTest(value=value):
        with self.assertRaisesRegex(
            errors.RefusalError,
            r"^The recipe sets source\.config\.sampleDepth \(the connector"
            r" checks sample_depth, not this other name of it\)\. Remove the"
            r" setting\.$",
        ):
          self.check(sampleDepth=value)

  def test_allowed_value_or_number_from_the_minimum_upwards_passes(self):
    for value in ("all", 1, 500):
      with self.subTest(value=value):
        self.assertEqual(self.check(sample={"size": value}).key, "c1")

  def test_value_that_is_neither_allowed_nor_from_the_minimum_is_refused(self):
    for value in (0, -1, "none", True, "0"):
      with self.subTest(value=value):
        with self.assertRaisesRegex(
            errors.RefusalError,
            r"source\.config\.sample\.size is .* \(a sample needs a record\)\."
            r" Set it to one of: 'all', or to a whole number that is 1 or"
            r" more\.$",
        ):
          self.check(sample={"size": value})

  def test_number_as_text_gets_the_hint_after_both_ways_to_pass(self):
    with self.assertRaisesRegex(
        errors.RefusalError,
        r"source\.config\.sample\.size is '5' \(a sample needs a record\)\."
        r" Set it to one of: 'all', or to a whole number that is 1 or more\."
        r" The value is text, not a number\. Write the number in the recipe"
        r" itself, without quotes\. A value filled in from an environment"
        r" variable \(\$\{NAME\}\) is read as text too\.$",
    ):
      self.check(sample={"size": "5"})

  def test_allowed_number_as_text_gets_the_hint(self):
    with self.assertRaisesRegex(
        errors.RefusalError,
        r"source\.config\.sample_limit is '-1' .* Set it to one of: -1, True,"
        r" or to a whole number that is 10 or more\."
        r" The value is text, not a number\. Write the number in the recipe"
        r" itself, without quotes\. A value filled in from an environment"
        r" variable \(\$\{NAME\}\) is read as text too\.$",
    ):
      self.check(sample_limit="-1")

  def test_number_as_text_that_no_way_accepts_is_refused_without_the_hint(self):
    # 1 is not True, so "1" without its quotes would be refused again.
    for value in ("1", "9", "-2", "True"):
      with self.subTest(value=value):
        with self.assertRaisesRegex(
            errors.RefusalError,
            rf"sample_limit is {re.escape(repr(value))} .* or to a whole number"
            r" that is 10 or more\.$",
        ):
          self.check(sample_limit=value)

  def test_allowed_number_as_text_gets_the_hint_without_a_minimum(self):
    with self.assertRaisesRegex(
        errors.RefusalError,
        r"source\.config\.partitions is '2' \(the connector reads one or two"
        r" partitions\)\. Set it to one of: 1, 2\."
        r" The value is text, not a number\. Write the number in the recipe"
        r" itself, without quotes\. A value filled in from an environment"
        r" variable \(\$\{NAME\}\) is read as text too\.$",
    ):
      self.check(partitions="2")

  def test_other_number_as_text_gets_no_hint_without_a_minimum(self):
    with self.assertRaisesRegex(
        errors.RefusalError,
        r"source\.config\.partitions is '3' .*\. Set it to one of: 1, 2\.$",
    ):
      self.check(partitions="3")

  def test_required_setting_from_its_minimum_upwards_passes(self):
    self.assertEqual(
        self.check(_RequiredDepthProfile(), sample_depth=2).key, "c1"
    )

  def test_required_setting_that_is_missing_is_refused_with_the_minimum(self):
    with self.assertRaisesRegex(
        errors.RefusalError,
        r"does not set source\.config\.sample_depth \(the depth has no"
        r" default\)\. Set it to a whole number that is 2 or more\.$",
    ):
      self.check(_RequiredDepthProfile())

  def test_required_setting_below_its_minimum_is_refused(self):
    with self.assertRaisesRegex(errors.RefusalError, "sample_depth is 1 "):
      self.check(_RequiredDepthProfile(), sample_depth=1)


if __name__ == "__main__":
  unittest.main()
