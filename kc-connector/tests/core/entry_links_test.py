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

"""Tests of entry links between the objects of one run.

A profile returns the references between its objects as links. The core checks
them, writes one import item per link after the entries, and puts the link
type into the scope of the import job.
"""

import dataclasses
import hashlib
import json
import pathlib
import tempfile
import unittest

from kc_connector.core import convert
from kc_connector.core import entities
from kc_connector.core import errors
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import publish
from kc_connector.core import run as run_lib
from kc_connector.profiles import mongodb
from tests import fake_source
from tests import testing_support

_KEY = "c1"
_TARGET = import_items.Target(
    testing_support.PROJECT_NUMBER, "us-central1", "streams"
)
_GROUP = "projects/123456789012/locations/us-central1/entryGroups/streams"
_REFERENCE = "projects/dataplex-types/locations/global/entryLinkTypes/reference"


def _urn(name: str) -> str:
  return fake_source.topic_urn(name)


def _link(source: str, target: str) -> model.Link:
  return model.Link(_urn(source), _urn(target))


def _records(name: str) -> list[dict[str, object]]:
  """Returns the records of one topic of the made-up source."""
  return [
      testing_support.record(_urn(name), "topicProperties", {"name": name}),
      testing_support.record(
          _urn(name),
          "dataPlatformInstance",
          testing_support.instance_aspect("stream", _KEY),
      ),
  ]


class _LinkingProfile(fake_source.StreamProfile):
  """The made-up source with topics that refer to each other."""

  def __init__(self, links, link_type="reference", skipped=(), **category):
    self.category = dataclasses.replace(
        fake_source.CATEGORY, link_type=link_type, **category
    )
    self._links = tuple(links)
    self._skipped = frozenset(skipped)

  def convert(self, entities_, settings):
    del settings
    objects = []
    skipped = []
    for entity in entities_:
      name = entity.aspects["topicProperties"]["name"]
      if name in self._skipped:
        skipped.append(model.Skipped(entity.urn, "left out"))
      else:
        objects.append(
            model.SourceObject("topic", name, "TOPIC", {}, urn=entity.urn)
        )
    return model.Conversion(tuple(objects), tuple(skipped), links=self._links)


class _LinkingMongoDb(mongodb.MongoDbProfile):
  """The MongoDB profile with a link from its first collection to its second."""

  category = dataclasses.replace(
      mongodb.MongoDbProfile.category, link_type="reference"
  )

  def convert(self, entities_, settings):
    conversion = super().convert(entities_, settings)
    leaves = [obj.urn for obj in conversion.objects if obj.parent_urn]
    return dataclasses.replace(
        conversion, links=(model.Link(leaves[0], leaves[1]),)
    )


def _converted(profile: model.Profile, *names: str) -> convert.Converted:
  records = []
  for name in names:
    records.extend(_records(name))
  return convert.convert(
      profile, _KEY, {}, entities.parse(records), allow_empty=False
  )


def _link_id(source_id: str, target_id: str) -> str:
  text = f"reference|{source_id}|{target_id}".encode("utf-8")
  return "l-" + hashlib.sha256(text).hexdigest()[:24]


class ConvertLinksTest(unittest.TestCase):

  def test_links_between_objects_are_kept_each_one_once(self):
    profile = _LinkingProfile(
        [_link("a", "b"), _link("b", "c"), _link("a", "b"), _link("b", "a")]
    )

    converted = _converted(profile, "a", "b", "c")

    self.assertEqual(
        converted.links, (_link("a", "b"), _link("b", "c"), _link("b", "a"))
    )

  def test_no_links_is_the_default(self):
    converted = _converted(_LinkingProfile([], link_type=None), "a")

    self.assertEqual(converted.links, ())

  def test_links_that_cannot_be_written_are_refused(self):
    cases = {
        "the category 'streaming' has no link type": _LinkingProfile(
            [_link("a", "b")], link_type=None
        ),
        "urn:li:topic:gone is not an object of the output": _LinkingProfile(
            [_link("a", "gone")]
        ),
        "urn:li:topic:b is not an object of the output": _LinkingProfile(
            [_link("b", "a")], skipped=("b",)
        ),
        "the link is from the object to itself": _LinkingProfile(
            [_link("a", "a")]
        ),
    }
    for detail, profile in cases.items():
      with self.subTest(detail=detail):
        with self.assertRaisesRegex(
            errors.RefusalError,
            "link that cannot be written.*error in the profile",
        ) as refused:
          _converted(profile, "a", "b")
        self.assertIn(detail, "\n".join(refused.exception.details))


class LinkItemsTest(unittest.TestCase):

  def test_link_items_follow_the_entries_in_the_order_of_their_ends(self):
    profile = _LinkingProfile(
        [_link("b", "c"), _link("b", "a"), _link("a", "c")]
    )

    items = import_items.build(
        profile, _converted(profile, "a", "b", "c"), _TARGET
    )

    self.assertEqual(
        [import_items.is_entry(item) for item in items],
        [True, True, True, True, False, False, False],
    )
    ids = {name: f"cluster/c1/topics/{name}" for name in "abc"}
    self.assertEqual(
        items[4:],
        [
            {
                "entryLink": {
                    "name": (
                        f"{_GROUP}/entryLinks/{_link_id(ids[source], ids[target])}"
                    ),
                    "entryLinkType": _REFERENCE,
                    "entryReferences": [
                        {
                            "name": f"{_GROUP}/entries/{ids[source]}",
                            "type": "SOURCE",
                        },
                        {
                            "name": f"{_GROUP}/entries/{ids[target]}",
                            "type": "TARGET",
                        },
                    ],
                }
            }
            for source, target in (("a", "c"), ("b", "a"), ("b", "c"))
        ],
    )

  def test_link_id_is_made_from_the_type_and_the_entry_ids(self):
    profile = _LinkingProfile([_link("a", "b")])

    items = import_items.build(profile, _converted(profile, "a", "b"), _TARGET)

    # The value is written out, so that a change to the rule shows as a change
    # of the entry links of every source.
    self.assertEqual(
        items[-1]["entryLink"]["name"],
        f"{_GROUP}/entryLinks/l-506814292595a79048c5daf8",
    )

  def test_link_between_the_same_entries_gets_the_same_id_in_every_run(self):
    profile = _LinkingProfile([_link("a", "b")])

    first = import_items.build(profile, _converted(profile, "a", "b"), _TARGET)
    second = import_items.build(
        profile, _converted(profile, "b", "z", "a"), _TARGET
    )

    self.assertEqual(first[-1], second[-1])

  def test_links_in_two_directions_are_two_entry_links(self):
    profile = _LinkingProfile([_link("a", "b"), _link("b", "a")])

    items = import_items.build(profile, _converted(profile, "a", "b"), _TARGET)

    names = [item["entryLink"]["name"] for item in items[3:]]
    self.assertEqual(len(set(names)), 2)

  def test_link_uses_the_flat_entry_ids_of_its_ends(self):
    # With a level between the cluster and the topics, a flat entry ID differs
    # from a chained one, which would name the tenant.
    levels = (
        model.Level("cluster", "stream-cluster", "cluster"),
        model.Level("tenant", "stream-tenant", "tenants"),
        model.Level("topic", "stream-topic", "topics"),
    )
    profile = _LinkingProfile([], levels=levels, id_scheme=model.IdScheme.FLAT)
    tenant = model.SourceObject(
        "tenant", "acme", "TENANT", {}, urn="urn:li:tenant:acme"
    )
    topics = [
        model.SourceObject(
            "topic", name, "TOPIC", {}, urn=_urn(name), parent_urn=tenant.urn
        )
        for name in ("a", "b")
    ]
    converted = convert.Converted(
        model.SourceObject("cluster", _KEY, "CLUSTER", {}),
        (tenant, *topics),
        {},
        {},
        links=(_link("a", "b"),),
    )

    items = import_items.build(profile, converted, _TARGET)

    self.assertEqual(
        [ref["name"] for ref in items[-1]["entryLink"]["entryReferences"]],
        [
            f"{_GROUP}/entries/cluster/c1/topics/a",
            f"{_GROUP}/entries/cluster/c1/topics/b",
        ],
    )

  def test_no_link_items_without_links(self):
    profile = _LinkingProfile([])

    items = import_items.build(profile, _converted(profile, "a", "b"), _TARGET)

    self.assertTrue(all(import_items.is_entry(item) for item in items))

  def test_link_type_is_in_the_scope_only_if_the_category_has_one(self):
    self.assertEqual(
        import_items.entry_link_type_names(
            dataclasses.replace(fake_source.CATEGORY, link_type="reference"),
            _TARGET,
        ),
        [_REFERENCE],
    )
    self.assertEqual(
        import_items.entry_link_type_names(fake_source.CATEGORY, _TARGET), []
    )


def _plan(**parts) -> publish.Plan:
  return publish.Plan(
      source_type="mongodb",
      key="shop-prod",
      entry_group=testing_support.ENTRY_GROUP,
      target=import_items.Target(
          testing_support.PROJECT_NUMBER, "us-central1", "mongodb-shop-prod"
      ),
      entry_types=["types/a"],
      aspect_types=["aspects/a"],
      import_file=pathlib.Path("kc_import.jsonl"),
      started=testing_support.STARTED,
      **parts,
  )


class PlanTest(unittest.TestCase):

  def test_job_scope_names_the_link_type_and_where_its_entries_are(self):
    scope = _plan(entry_link_types=[_REFERENCE]).job("b")["importSpec"]["scope"]

    self.assertEqual(
        scope,
        {
            "entryGroups": [
                "projects/123456789012/locations/us-central1/entryGroups"
                "/mongodb-shop-prod"
            ],
            "entryTypes": ["types/a"],
            "aspectTypes": ["aspects/a"],
            "entryLinkTypes": [_REFERENCE],
            "referencedEntryScopes": ["projects/example-project"],
        },
    )

  def test_job_scope_is_unchanged_without_link_types(self):
    scope = _plan().job("b")["importSpec"]["scope"]

    self.assertEqual(
        sorted(scope), ["aspectTypes", "entryGroups", "entryTypes"]
    )

  def test_import_command_names_the_link_scope_last(self):
    command = publish.import_command(_plan(entry_link_types=[_REFERENCE]), "b")

    self.assertEqual(
        command[-3:],
        [
            "    --import-aspect-types=aspects/a \\",
            f"    --import-entry-link-types={_REFERENCE} \\",
            "    --import-referenced-entry-scopes=projects/example-project",
        ],
    )

  def test_import_command_is_unchanged_without_link_types(self):
    command = publish.import_command(_plan(), "b")

    self.assertEqual(command[-1], "    --import-aspect-types=aspects/a")


class RunTest(unittest.TestCase):

  def _run(self, profile: model.Profile):
    """Runs the MongoDB recording; returns lines, output file and requests."""
    lines: list[str] = []
    http = testing_support.google_cloud()
    environment = dataclasses.replace(
        testing_support.environment(
            testing_support.mongodb_recipe(),
            testing_support.FakeDatahub(testing_support.mongodb_records()),
            http,
            lines,
        ),
        profiles={"mongodb": profile},
    )
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    output = pathlib.Path(folder.name) / "kc_import.jsonl"

    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=testing_support.ENTRY_GROUP,
            output=output,
            bucket="b",
        ),
        environment,
    )
    return lines, output, http.requests

  def test_run_without_links_counts_only_entries(self):
    lines, output, _ = self._run(mongodb.MongoDbProfile())

    golden = testing_support.MONGODB_GOLDEN.read_text().splitlines()
    self.assertEqual(output.read_text().splitlines(), golden)
    self.assertIn(f"conversion: {len(golden)} entries", lines)
    self.assertIn(
        f"wrote the import file {output} ({len(golden)} entries)", lines
    )

  def test_run_writes_the_links_and_puts_their_type_into_the_job(self):
    lines, output, requests = self._run(_LinkingMongoDb())

    golden = testing_support.MONGODB_GOLDEN.read_text().splitlines()
    written = output.read_text().splitlines()
    # The entries are those of a run without links; one link follows them.
    self.assertEqual(written[:-1], golden)
    link = json.loads(written[-1])["entryLink"]
    self.assertEqual(link["entryLinkType"], _REFERENCE)
    # The link is from the first collection to the second; the first two
    # entries are the cluster and the database.
    self.assertEqual(
        link["entryReferences"],
        [
            {"name": json.loads(golden[2])["entry"]["name"], "type": "SOURCE"},
            {"name": json.loads(golden[3])["entry"]["name"], "type": "TARGET"},
        ],
    )
    self.assertIn(f"conversion: {len(golden)} entries, 1 entry links", lines)
    self.assertIn(
        f"wrote the import file {output} ({len(golden)} entries, 1 entry"
        " links)",
        lines,
    )
    (job,) = [
        json.loads(body)
        for method, url, body in requests
        if method == "POST" and "metadataJobs" in url
    ]
    scope = job["importSpec"]["scope"]
    self.assertEqual(scope["entryLinkTypes"], [_REFERENCE])
    self.assertEqual(
        scope["referencedEntryScopes"], ["projects/example-project"]
    )


if __name__ == "__main__":
  unittest.main()
