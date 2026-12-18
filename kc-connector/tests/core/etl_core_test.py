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

"""Tests of the parts of the core that the ETL category needs.

They use the ETL category with a profile that returns the objects it is given,
so that each check of the core can be shown on its own: optional levels,
further aspects with references to other objects, names that are shown instead
of stable IDs, segments of fully qualified names, long descriptions, and
sources whose extractor writes no platform instance.
"""

from collections.abc import Mapping, Sequence
import types
from typing import Any
import unittest

from kc_connector.categories import etl
from kc_connector.core import convert
from kc_connector.core import entities
from kc_connector.core import errors
from kc_connector.core import import_items
from kc_connector.core import model
from tests import testing_support

_KEY = "acme"
_TARGET = import_items.Target(
    testing_support.PROJECT_NUMBER, "us-central1", "etl"
)
_PREFIX = "projects/123456789012/locations/us-central1/entryGroups/etl/entries/"
_TYPES = "dataplex-connector-types.global."
_FLOW = "urn:li:dataFlow:(tool,acme.load,PROD)"


def _job_urn(name: str) -> str:
  return f"urn:li:dataJob:({_FLOW},{name})"


class _Profile(model.Profile):
  """A made-up ETL source whose conversion is set by the test."""

  source_type = "tool"
  platform = "tool"
  category = etl.MAPPING
  entry_source_system = "TOOL"
  properties_system = "TOOL"
  fqn_system = "tool"
  fqn_subtypes = types.MappingProxyType(
      {etl.INSTANCE: "instance", etl.PIPELINE: "pipeline", etl.TASK: "task"}
  )
  key_setting = "platform_instance"
  recipe_settings = ("platform_instance",)
  recipe_rules = ()
  normal_warnings = ()
  aspects_read = frozenset({"info"})

  def __init__(
      self,
      objects: Sequence[model.SourceObject],
      top: model.SourceObject | None = None,
      instance_less: frozenset[str] = frozenset(),
  ):
    self.objects = tuple(objects)
    self.top = top or model.SourceObject(etl.INSTANCE, _KEY, "INSTANCE", {})
    self.instance_less_entity_types = instance_less

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    return self.top

  def convert(
      self, entities_: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    return model.Conversion(self.objects)


def _records(
    profile: _Profile, instance: Mapping[str, str] | None = None
) -> list[dict[str, Any]]:
  """Returns one record per object, each with the aspect of the instance."""
  if instance is None:
    instance = testing_support.instance_aspect("tool", _KEY)
  records = []
  for obj in profile.objects:
    records.append(testing_support.record(obj.urn, "info", {}))
    if instance:
      records.append(
          testing_support.record(obj.urn, "dataPlatformInstance", instance)
      )
  return records


def _pipeline(**parts) -> model.SourceObject:
  parts.setdefault("urn", _FLOW)
  return model.SourceObject(etl.PIPELINE, "load", "PIPELINE", {}, **parts)


def _task(name: str, **parts) -> model.SourceObject:
  parts.setdefault("urn", _job_urn(name))
  parts.setdefault("parent_urn", _FLOW)
  return model.SourceObject(etl.TASK, name, "STEP", {}, **parts)


def _convert(profile: _Profile, records=None) -> convert.Converted:
  if records is None:
    records = _records(profile)
  return convert.convert(
      profile, _KEY, {}, entities.parse(records), allow_empty=False
  )


def _items(profile: _Profile) -> dict[str, dict[str, Any]]:
  """Converts and builds the items, by entry ID."""
  items = import_items.build(profile, _convert(profile), _TARGET)
  return {
      item["entry"]["name"].removeprefix(_PREFIX): item["entry"]
      for item in items
  }


class OptionalLevelTest(unittest.TestCase):

  def test_pipeline_directly_below_the_instance(self):
    entries = _items(_Profile([_pipeline(), _task("a")]))

    self.assertEqual(
        list(entries),
        [
            "instance/acme",
            "instance/acme/pipelines/load",
            "instance/acme/pipelines/load/tasks/a",
        ],
    )
    self.assertEqual(
        entries["instance/acme/pipelines/load"]["parentEntry"],
        _PREFIX + "instance/acme",
    )

  def test_pipeline_below_two_containers(self):
    factory = model.SourceObject(
        etl.CONTAINER, "f", "FACTORY", {}, urn="urn:li:container:f"
    )
    space = model.SourceObject(
        etl.SUBCONTAINER,
        "s",
        "SPACE",
        {},
        urn="urn:li:container:s",
        parent_urn="urn:li:container:f",
    )
    pipeline = _pipeline(parent_urn="urn:li:container:s")

    entries = _items(_Profile([factory, space, pipeline]))

    entry = entries["instance/acme/containers/f/containers/s/pipelines/load"]
    self.assertEqual(
        [
            ancestor["name"].removeprefix(_PREFIX)
            for ancestor in entry["entrySource"]["ancestors"]
        ],
        [
            "instance/acme/containers/f/containers/s",
            "instance/acme/containers/f",
            "instance/acme",
        ],
    )

  def test_level_that_is_not_allowed_above_is_refused(self):
    cases = {
        # A task needs its pipeline right above it.
        "no parent is named": [_task("a", parent_urn=None)],
        "is not an allowed parent": [
            model.SourceObject(
                etl.CONTAINER, "f", "FACTORY", {}, urn="urn:li:container:f"
            ),
            model.SourceObject(
                etl.SUBCONTAINER,
                "s",
                "SPACE",
                {},
                urn="urn:li:container:s",
                parent_urn="urn:li:container:f",
            ),
            # A first-level container belongs right below the instance.
            model.SourceObject(
                etl.CONTAINER,
                "g",
                "FACTORY",
                {},
                urn="urn:li:container:g",
                parent_urn="urn:li:container:s",
            ),
        ],
    }
    for message, objects in cases.items():
      with self.subTest(message=message):
        with self.assertRaisesRegex(
            errors.RefusalError, "not consistent"
        ) as raised:
          _convert(_Profile(objects))
        self.assertRegex(raised.exception.details[0], message)

  def test_scope_names_each_entry_type_once_and_no_schema(self):
    self.assertEqual(
        [
            name.rsplit("/", 1)[-1]
            for name in import_items.entry_type_names(etl.MAPPING, _TARGET)
        ],
        ["etl-instance", "etl-container", "etl-pipeline", "etl-task"],
    )
    self.assertEqual(
        [
            name.rsplit("/", 1)[-1]
            for name in import_items.aspect_type_names(etl.MAPPING, _TARGET)
        ],
        ["source-metadata", *etl.MAPPING.extra_aspects],
    )


class AspectTest(unittest.TestCase):

  def test_aspects_are_written_and_named_in_aspect_keys(self):
    pipeline = _pipeline(aspects={"run-summary": {"runsInExtraction": 2}})

    entries = _items(_Profile([pipeline]))

    entry = entries["instance/acme/pipelines/load"]
    self.assertEqual(
        entry["aspects"][_TYPES + "run-summary"],
        {"data": {"runsInExtraction": 2}},
    )
    self.assertEqual(
        list(entry["aspects"]),
        [_TYPES + "source-metadata", _TYPES + "run-summary"],
    )

  def test_aspect_keys_are_exactly_the_aspects(self):
    profile = _Profile([_pipeline(aspects={"pipeline": {}}), _task("a")])

    items = import_items.build(profile, _convert(profile), _TARGET)

    for item in items:
      self.assertEqual(item["aspectKeys"], list(item["entry"]["aspects"]))

  def test_reference_is_written_as_the_entry_id(self):
    upstream = _task("a")
    downstream = _task(
        "b",
        aspects={"task-io": {"dependsOn": [model.ObjectRef(_job_urn("a"))]}},
    )

    entries = _items(_Profile([_pipeline(), upstream, downstream]))

    self.assertEqual(
        entries["instance/acme/pipelines/load/tasks/b"]["aspects"][
            _TYPES + "task-io"
        ],
        {"data": {"dependsOn": ["instance/acme/pipelines/load/tasks/a"]}},
    )

  def test_refusals_for_aspects(self):
    cases = {
        "not in the 'etl' aspects allowed for level 'pipeline'": _pipeline(
            aspects={"task-io": {}}
        ),
        "aspect 'topic' is not in": _pipeline(aspects={"topic": {}}),
        # No KC-defined task aspect: a task's type is its native type.
        "aspect 'task' is not in": _pipeline(aspects={"task": {}}),
        "refers to urn:li:dataJob:gone": _pipeline(
            aspects={
                "pipeline": {"x": [model.ObjectRef("urn:li:dataJob:gone")]}
            }
        ),
        "has a schema, and the etl category has no schema aspect": _pipeline(
            schema=model.Schema(())
        ),
    }
    for message, obj in cases.items():
      with self.subTest(message=message):
        with self.assertRaisesRegex(
            errors.RefusalError, "not declared by its category"
        ) as raised:
          _convert(_Profile([obj]))
        self.assertRegex(raised.exception.details[0], message)


class NamesTest(unittest.TestCase):

  def test_display_name_is_shown_and_not_part_of_the_entry_id(self):
    pipeline = _pipeline(display_name="Load orders")
    task = _task("1f2e", display_name="Fetch file", description="Fetches.")

    entries = _items(_Profile([pipeline, task]))

    source = entries["instance/acme/pipelines/load/tasks/1f2e"]["entrySource"]
    self.assertEqual(source["displayName"], "Fetch file")
    self.assertEqual(
        source["resource"],
        "projects/123456789012/instances/acme/pipelines/Load orders"
        "/tasks/Fetch file",
    )
    self.assertEqual(source["description"], "Fetches.")

  def test_fqn_name_replaces_the_segment_of_an_object_and_its_children(self):
    top = model.SourceObject(
        etl.INSTANCE, _KEY, "INSTANCE", {}, fqn_name="tool.example.com:8443"
    )

    entries = _items(_Profile([_pipeline(), _task("a")], top=top))

    self.assertEqual(
        entries["instance/acme"]["fullyQualifiedName"],
        "tool:instance:`tool.example.com:8443`",
    )
    self.assertEqual(
        entries["instance/acme/pipelines/load/tasks/a"]["fullyQualifiedName"],
        "tool:task:`tool.example.com:8443`.load.a",
    )
    self.assertEqual(
        entries["instance/acme"]["entrySource"]["resource"],
        "projects/123456789012/instances/acme",
    )

  def test_too_long_description_is_left_out_and_counted(self):
    task = _task("a", description="x" * 2001)

    entries = _items(_Profile([_pipeline(), task]))

    entry = entries["instance/acme/pipelines/load/tasks/a"]
    self.assertNotIn("description", entry["entrySource"])
    self.assertEqual(
        entry["aspects"][_TYPES + "source-metadata"]["data"]["properties"],
        {"description_omitted_chars": "2001"},
    )

  def test_too_long_display_name_is_refused(self):
    task = _task("a", display_name="x" * 501)

    with self.assertRaisesRegex(errors.RefusalError, "display name"):
      _items(_Profile([_pipeline(), task]))


class InstanceLessSourceTest(unittest.TestCase):

  def test_entities_without_an_instance_pass(self):
    profile = _Profile(
        [_pipeline(), _task("a")],
        instance_less=frozenset({"dataFlow", "dataJob"}),
    )

    converted = _convert(profile, _records(profile, instance={}))

    self.assertEqual(len(converted.objects), 2)

  def test_entity_that_names_another_instance_is_refused(self):
    profile = _Profile(
        [_pipeline()], instance_less=frozenset({"dataFlow", "dataJob"})
    )
    other = testing_support.instance_aspect("tool", "other")

    with self.assertRaisesRegex(errors.RefusalError, "not of platform"):
      _convert(profile, _records(profile, instance=other))

  def test_other_sources_still_need_the_instance(self):
    profile = _Profile([_pipeline()])

    with self.assertRaisesRegex(errors.RefusalError, "not of platform"):
      _convert(profile, _records(profile, instance={}))


if __name__ == "__main__":
  unittest.main()
