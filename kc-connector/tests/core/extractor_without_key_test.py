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

"""Tests of a source whose extractor does not take the top-level key.

The key setting stays in the user's recipe. The core takes it out of the recipe
that the extractor gets, and expects entities that name no platform instance.
"""

import dataclasses
import pathlib
import tempfile
import unittest

import yaml

from kc_connector.core import convert
from kc_connector.core import entities
from kc_connector.core import errors
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import run as run_lib
from kc_connector.profiles import mongodb
from tests import fake_source
from tests import testing_support

_KEY = "c1"
_PLATFORM = {"platform": model.platform_urn("stream")}
_RECIPE = {
    "source": {
        "type": "stream",
        "config": {
            "platform_instance": "c1",
            "region": "eu",
            "read_messages": False,
        },
    },
    "flags": {"set_system_metadata": True},
}


class _KeylessProfile(fake_source.StreamProfile):
  extractor_takes_key = False


class _KeylessMongoDb(mongodb.MongoDbProfile):
  extractor_takes_key = False


def _topic(name: str, instance=None) -> list[dict[str, object]]:
  """Returns the records of one topic, with the given instance aspect."""
  urn = fake_source.topic_urn(name)
  records = [testing_support.record(urn, "topicProperties", {"name": name})]
  if instance is not None:
    records.append(
        testing_support.record(urn, "dataPlatformInstance", instance)
    )
  return records


def _convert(profile: model.Profile, records) -> convert.Converted:
  return convert.convert(
      profile, _KEY, {}, entities.parse(records), allow_empty=False
  )


class InstanceCheckTest(unittest.TestCase):

  def test_entity_of_the_platform_without_an_instance_passes(self):
    converted = _convert(_KeylessProfile(), _topic("orders", _PLATFORM))

    self.assertEqual([obj.name for obj in converted.objects], ["orders"])

  def test_entity_without_the_aspect_passes(self):
    converted = _convert(_KeylessProfile(), _topic("orders"))

    self.assertEqual([obj.name for obj in converted.objects], ["orders"])

  def test_entity_with_an_instance_is_refused(self):
    with self.assertRaisesRegex(
        errors.RefusalError,
        "1 entities that are not of platform 'urn:li:dataPlatform:stream'"
        " without a platform instance",
    ) as refused:
      _convert(
          _KeylessProfile(),
          _topic("orders", testing_support.instance_aspect("stream", _KEY)),
      )
    self.assertEqual(
        refused.exception.details,
        (
            (
                "urn:li:topic:orders: platform 'urn:li:dataPlatform:stream',"
                " instance"
                " 'urn:li:dataPlatformInstance:(urn:li:dataPlatform:stream,c1)'"
            ),
        ),
    )

  def test_entity_of_another_platform_is_refused(self):
    other = {"platform": model.platform_urn("other")}

    with self.assertRaisesRegex(
        errors.RefusalError, "without a platform instance"
    ) as refused:
      _convert(_KeylessProfile(), _topic("orders", other))
    self.assertEqual(
        refused.exception.details,
        (
            (
                "urn:li:topic:orders: platform 'urn:li:dataPlatform:other',"
                " instance None"
            ),
        ),
    )

  def test_entity_with_an_aspect_that_names_no_platform_is_refused(self):
    with self.assertRaisesRegex(
        errors.RefusalError,
        "1 entities that are not of platform 'urn:li:dataPlatform:stream'"
        " without a platform instance",
    ) as refused:
      _convert(_KeylessProfile(), _topic("orders", {}))
    self.assertEqual(
        refused.exception.details,
        ("urn:li:topic:orders: platform None, instance None",),
    )

  def test_extractor_with_key_still_needs_the_instance(self):
    for instance in (_PLATFORM, None):
      with self.subTest(instance=instance):
        with self.assertRaisesRegex(
            errors.RefusalError, "Make sure the recipe sets platform_instance"
        ):
          _convert(fake_source.StreamProfile(), _topic("orders", instance))


class ForExtractorTest(unittest.TestCase):

  def test_recipe_is_passed_on_if_the_extractor_takes_the_key(self):
    self.assertIs(
        recipe_lib.for_extractor(_RECIPE, fake_source.StreamProfile()), _RECIPE
    )

  def test_key_setting_is_taken_out_if_the_extractor_does_not_take_it(self):
    before = yaml.safe_dump(_RECIPE)

    for_extractor = recipe_lib.for_extractor(_RECIPE, _KeylessProfile())

    self.assertEqual(
        for_extractor,
        {
            "source": {
                "type": "stream",
                "config": {"region": "eu", "read_messages": False},
            },
            "flags": {"set_system_metadata": True},
        },
    )
    # The recipe that the core checked and reads the key from is unchanged.
    self.assertEqual(yaml.safe_dump(_RECIPE), before)

  def test_key_is_still_read_from_the_recipe(self):
    checked = recipe_lib.check(_RECIPE, {"stream": _KeylessProfile()})

    self.assertEqual(checked.key, "c1")


class RunTest(unittest.TestCase):

  def test_extractor_gets_the_recipe_without_the_key_setting(self):
    recipe = testing_support.mongodb_recipe()
    datahub = testing_support.FakeDatahub(testing_support.mongodb_records())
    lines: list[str] = []
    environment = dataclasses.replace(
        testing_support.environment(
            recipe, datahub, testing_support.google_cloud(), lines
        ),
        profiles={"mongodb": _KeylessMongoDb()},
    )
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    options = run_lib.Options(
        recipe=pathlib.Path("recipe.yaml"),
        entry_group=testing_support.ENTRY_GROUP,
        output=pathlib.Path(folder.name) / "kc_import.jsonl",
    )

    # The recorded entities name the instance, which such an extractor would
    # not write, so the run ends at the check of the instance.
    with self.assertRaisesRegex(
        errors.RefusalError, "without a platform instance"
    ):
      run_lib.run(options, environment)

    (for_extractor,) = datahub.recipes
    self.assertNotIn("platform_instance", for_extractor["source"]["config"])
    self.assertEqual(
        {**for_extractor["source"]["config"], "platform_instance": "shop-prod"},
        recipe["source"]["config"],
    )
    self.assertIn("recipe: source mongodb, platform_instance shop-prod", lines)


if __name__ == "__main__":
  unittest.main()
