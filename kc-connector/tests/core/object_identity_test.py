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

"""Tests of flat entry IDs, slugs, given resources and FQN forms.

A category chooses how an entry ID is built from the hierarchy and how a name
is written in it. A profile can give an object's resource and the parts of its
fully qualified name. The tests use a made-up source, as `convert_test` does.
"""

import dataclasses
import string
import unittest

from kc_connector.core import convert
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
_PREFIX = (
    "projects/123456789012/locations/us-central1/entryGroups/streams/entries/"
)
_THREE_LEVELS = (
    model.Level("cluster", "stream-cluster", "cluster"),
    model.Level("tenant", "stream-tenant", "tenants"),
    model.Level(
        "topic", "stream-topic", "topics", allowed_parents=("cluster", "tenant")
    ),
)


def _profile_with(**category_parts) -> model.Profile:
  """Returns the made-up profile with a changed copy of its category."""
  profile = fake_source.StreamProfile()
  profile.category = dataclasses.replace(fake_source.CATEGORY, **category_parts)
  return profile


def _converted(*objects: model.SourceObject) -> convert.Converted:
  """Returns checked objects below a cluster, without running the checks."""
  top = model.SourceObject("cluster", _KEY, "CLUSTER", {})
  return convert.Converted(top, tuple(objects), {}, {})


def _topic(name: str, **parts) -> model.SourceObject:
  parts.setdefault("urn", fake_source.topic_urn(name))
  return model.SourceObject("topic", name, "TOPIC", {}, **parts)


def _tenant(name: str, **parts) -> model.SourceObject:
  parts.setdefault("urn", f"urn:li:tenant:{name}")
  return model.SourceObject("tenant", name, "TENANT", {}, **parts)


def _entry_ids(items) -> list[str]:
  return [item["entry"]["name"].removeprefix(_PREFIX) for item in items]


class FlatEntryIdTest(unittest.TestCase):

  def test_chained_entry_id_has_every_level(self):
    tenant = _tenant("acme")
    topic = _topic("orders", parent_urn=tenant.urn)

    items = import_items.build(
        _profile_with(levels=_THREE_LEVELS), _converted(tenant, topic), _TARGET
    )

    self.assertEqual(
        _entry_ids(items),
        [
            "cluster/c1",
            "cluster/c1/tenants/acme",
            "cluster/c1/tenants/acme/topics/orders",
        ],
    )
    entry = items[2]["entry"]
    self.assertEqual(
        entry["fullyQualifiedName"], "custom:stream:c1.acme.orders"
    )
    self.assertEqual(entry["parentEntry"], _PREFIX + "cluster/c1/tenants/acme")
    self.assertEqual(
        entry["entrySource"]["ancestors"],
        [
            {
                "name": _PREFIX + "cluster/c1/tenants/acme",
                "type": (
                    "projects/dataplex-connector-types/locations/global"
                    "/entryTypes/stream-tenant"
                ),
            },
            {
                "name": _PREFIX + "cluster/c1",
                "type": (
                    "projects/dataplex-connector-types/locations/global"
                    "/entryTypes/stream-cluster"
                ),
            },
        ],
    )

  def test_flat_entry_id_fqn_and_ancestors_leave_out_the_levels_between(self):
    tenant = _tenant("acme")
    topic = _topic("42", display_name="Orders", parent_urn=tenant.urn)

    items = import_items.build(
        _profile_with(levels=_THREE_LEVELS, id_scheme=model.IdScheme.FLAT),
        _converted(tenant, topic),
        _TARGET,
    )

    self.assertEqual(
        _entry_ids(items),
        ["cluster/c1", "cluster/c1/tenants/acme", "cluster/c1/topics/42"],
    )
    top_entry = items[0]["entry"]
    self.assertNotIn("parentEntry", top_entry)
    self.assertNotIn("ancestors", top_entry["entrySource"])

    expected_top_ancestor = [{
        "name": _PREFIX + "cluster/c1",
        "type": (
            "projects/dataplex-connector-types/locations/global"
            "/entryTypes/stream-cluster"
        ),
    }]
    entry = items[2]["entry"]
    self.assertEqual(entry["fullyQualifiedName"], "custom:stream:c1.42")
    self.assertEqual(entry["entrySource"]["displayName"], "Orders")
    # `parentEntry` and `entrySource.ancestors` are immutable, so under FLAT
    # they name only the top-level instance entry.
    self.assertEqual(entry["parentEntry"], _PREFIX + "cluster/c1")
    self.assertEqual(entry["entrySource"]["ancestors"], expected_top_ancestor)
    self.assertEqual(items[1]["entry"]["parentEntry"], _PREFIX + "cluster/c1")
    self.assertEqual(
        items[1]["entry"]["entrySource"]["ancestors"], expected_top_ancestor
    )

  def test_flat_entry_stays_unchanged_when_the_parent_changes(self):
    profile = _profile_with(levels=_THREE_LEVELS, id_scheme=model.IdScheme.FLAT)
    tenant_a = _tenant("acme")
    tenant_b = _tenant("beta")

    below_a = import_items.build(
        profile,
        _converted(
            tenant_a, tenant_b, _topic("orders", parent_urn=tenant_a.urn)
        ),
        _TARGET,
    )
    below_b = import_items.build(
        profile,
        _converted(
            tenant_a, tenant_b, _topic("orders", parent_urn=tenant_b.urn)
        ),
        _TARGET,
    )
    below_cluster = import_items.build(
        profile,
        _converted(tenant_a, tenant_b, _topic("orders")),
        _TARGET,
    )

    self.assertEqual(_entry_ids(below_a), _entry_ids(below_b))
    self.assertEqual(_entry_ids(below_a), _entry_ids(below_cluster))
    expected_top_ancestor = [{
        "name": _PREFIX + "cluster/c1",
        "type": (
            "projects/dataplex-connector-types/locations/global"
            "/entryTypes/stream-cluster"
        ),
    }]
    entry_a = below_a[3]["entry"]
    entry_b = below_b[3]["entry"]
    entry_cluster = below_cluster[3]["entry"]
    self.assertEqual(entry_a["name"], _PREFIX + "cluster/c1/topics/orders")
    self.assertEqual(entry_a, entry_b)
    self.assertEqual(entry_a, entry_cluster)
    self.assertEqual(entry_a["parentEntry"], _PREFIX + "cluster/c1")
    self.assertEqual(entry_a["entrySource"]["ancestors"], expected_top_ancestor)

  def test_flat_mutable_parent_in_aspect_updates_while_ancestors_stay_fixed(
      self,
  ):
    profile = _profile_with(
        levels=_THREE_LEVELS,
        id_scheme=model.IdScheme.FLAT,
        extra_aspects=("placement",),
    )
    tenant_a = _tenant("acme")
    tenant_b = _tenant("beta")

    before_item = import_items.build(
        profile,
        _converted(
            tenant_a,
            tenant_b,
            _topic(
                "orders",
                parent_urn=tenant_a.urn,
                aspects={
                    "placement": {"parent": model.ObjectRef(tenant_a.urn)}
                },
            ),
        ),
        _TARGET,
    )[3]
    after_item = import_items.build(
        profile,
        _converted(
            tenant_a,
            tenant_b,
            _topic(
                "orders",
                parent_urn=tenant_b.urn,
                aspects={
                    "placement": {"parent": model.ObjectRef(tenant_b.urn)}
                },
            ),
        ),
        _TARGET,
    )[3]
    before = before_item["entry"]
    after = after_item["entry"]

    expected_top_ancestor = [{
        "name": _PREFIX + "cluster/c1",
        "type": (
            "projects/dataplex-connector-types/locations/global"
            "/entryTypes/stream-cluster"
        ),
    }]
    self.assertEqual(before["name"], _PREFIX + "cluster/c1/topics/orders")
    self.assertEqual(before["name"], after["name"])
    self.assertEqual(before["parentEntry"], _PREFIX + "cluster/c1")
    self.assertEqual(before["parentEntry"], after["parentEntry"])
    self.assertEqual(before["entrySource"]["ancestors"], expected_top_ancestor)
    self.assertEqual(
        before["entrySource"]["ancestors"], after["entrySource"]["ancestors"]
    )
    aspect_key = "dataplex-connector-types.global.placement"
    self.assertIn(aspect_key, before_item["aspectKeys"])
    self.assertIn(aspect_key, after_item["aspectKeys"])
    self.assertEqual(
        before["aspects"][aspect_key]["data"]["parent"],
        "cluster/c1/tenants/acme",
    )
    self.assertEqual(
        after["aspects"][aspect_key]["data"]["parent"],
        "cluster/c1/tenants/beta",
    )

  def test_flat_fqn_uses_the_fqn_name_of_the_object_and_of_the_top(self):
    top = model.SourceObject("cluster", _KEY, "CLUSTER", {}, fqn_name="host")
    tenant = _tenant("acme", fqn_name="not-used")
    topic = _topic("42", fqn_name="orders-v2", parent_urn=tenant.urn)

    items = import_items.build(
        _profile_with(levels=_THREE_LEVELS, id_scheme=model.IdScheme.FLAT),
        convert.Converted(top, (tenant, topic), {}, {}),
        _TARGET,
    )

    self.assertEqual(
        [item["entry"]["fullyQualifiedName"] for item in items],
        [
            "custom:stream:host",
            "custom:stream:host.not-used",
            "custom:stream:host.orders-v2",
        ],
    )

  def test_flat_objects_with_one_name_at_one_level_are_refused(self):
    tenant = _tenant("acme")

    with self.assertRaisesRegex(errors.RefusalError, "same entry ID"):
      import_items.build(
          _profile_with(levels=_THREE_LEVELS, id_scheme=model.IdScheme.FLAT),
          _converted(
              tenant,
              _topic("orders", urn="urn:li:topic:1", parent_urn=tenant.urn),
              _topic("orders", urn="urn:li:topic:2"),
          ),
          _TARGET,
      )


class ResourceTest(unittest.TestCase):

  def test_chained_entry_gets_the_readable_path(self):
    _, item = import_items.build(
        _PROFILE, _converted(_topic("42", display_name="Orders")), _TARGET
    )

    self.assertEqual(item["entry"]["entrySource"]["resource"], "c1/Orders")

  def test_flat_entry_has_no_resource_unless_the_profile_gives_one(self):
    profile = _profile_with(id_scheme=model.IdScheme.FLAT)

    _, without = import_items.build(
        profile, _converted(_topic("orders")), _TARGET
    )
    _, given = import_items.build(
        profile,
        _converted(_topic("orders", resource="https://example.com/t/1")),
        _TARGET,
    )

    self.assertEqual(
        list(without["entry"]["entrySource"]),
        ["system", "displayName", "ancestors"],
    )
    self.assertEqual(
        given["entry"]["entrySource"]["resource"], "https://example.com/t/1"
    )

  def test_given_resource_replaces_the_readable_path(self):
    _, item = import_items.build(
        _PROFILE,
        _converted(_topic("orders", resource="https://example.com/t/1")),
        _TARGET,
    )

    self.assertEqual(
        item["entry"]["entrySource"]["resource"], "https://example.com/t/1"
    )

  def test_given_resource_over_the_limit_is_refused(self):
    with self.assertRaisesRegex(
        errors.RefusalError,
        f"resource of 'c1/orders'.*{import_items.MAX_RESOURCE_CHARS}",
    ):
      import_items.build(
          _PROFILE,
          _converted(
              _topic(
                  "orders",
                  resource="x" * (import_items.MAX_RESOURCE_CHARS + 1),
              )
          ),
          _TARGET,
      )

  def test_refusal_of_a_flat_entry_names_the_readable_path(self):
    with self.assertRaisesRegex(
        errors.RefusalError, "display name of 'c1/x{97}\\.\\.\\.'"
    ):
      import_items.build(
          _profile_with(id_scheme=model.IdScheme.FLAT),
          _converted(
              _topic(
                  "42",
                  display_name="x" * (import_items.MAX_DISPLAY_NAME_CHARS + 1),
              )
          ),
          _TARGET,
      )

  def test_profile_resource_with_project_true_overrides_category_false(self):
    levels = (
        model.Level(
            "cluster", "stream-cluster", "cluster", resource_segment="clusters"
        ),
        model.Level("topic", "stream-topic", "topics"),
    )
    profile = _profile_with(levels=levels, resource_with_project=False)
    profile.resource_with_project = True
    target = import_items.Target(
        testing_support.PROJECT_NUMBER,
        "us-central1",
        "streams",
        project_id="my-project",
    )

    top, topic = import_items.build(
        profile, _converted(_topic("42", display_name="Orders")), target
    )

    self.assertEqual(
        top["entry"]["entrySource"]["resource"],
        "projects/my-project/clusters/c1",
    )
    self.assertEqual(
        topic["entry"]["entrySource"]["resource"],
        "projects/my-project/clusters/c1/topics/Orders",
    )
    _, fallback = import_items.build(
        profile, _converted(_topic("42", display_name="Orders")), _TARGET
    )
    self.assertEqual(
        fallback["entry"]["entrySource"]["resource"],
        "projects/123456789012/clusters/c1/topics/Orders",
    )
    empty_project_target = import_items.Target(
        testing_support.PROJECT_NUMBER,
        "us-central1",
        "streams",
        project_id="",
    )
    _, empty_fallback = import_items.build(
        profile,
        _converted(_topic("42", display_name="Orders")),
        empty_project_target,
    )
    self.assertEqual(
        empty_fallback["entry"]["entrySource"]["resource"],
        "projects/123456789012/clusters/c1/topics/Orders",
    )

  def test_profile_resource_with_project_false_overrides_category_true(self):
    levels = (
        model.Level(
            "cluster", "stream-cluster", "cluster", resource_segment="clusters"
        ),
        model.Level("topic", "stream-topic", "topics"),
    )
    profile = _profile_with(levels=levels, resource_with_project=True)
    profile.resource_with_project = False

    top, topic = import_items.build(
        profile, _converted(_topic("42", display_name="Orders")), _TARGET
    )

    self.assertEqual(top["entry"]["entrySource"]["resource"], "c1")
    self.assertEqual(topic["entry"]["entrySource"]["resource"], "c1/Orders")

  def test_profile_resource_with_project_none_inherits_category(self):
    levels = (
        model.Level(
            "cluster", "stream-cluster", "cluster", resource_segment="clusters"
        ),
        model.Level("topic", "stream-topic", "topics"),
    )
    for category_flag, expected in (
        (True, "projects/123456789012/clusters/c1/topics/Orders"),
        (False, "c1/Orders"),
    ):
      with self.subTest(category_flag=category_flag):
        profile = _profile_with(
            levels=levels, resource_with_project=category_flag
        )
        _, topic = import_items.build(
            profile, _converted(_topic("42", display_name="Orders")), _TARGET
        )
        self.assertIsNone(profile.resource_with_project)
        self.assertEqual(topic["entry"]["entrySource"]["resource"], expected)

  def test_profile_resource_with_project_respects_given_resource_and_flat_ids(
      self,
  ):
    chained = _profile_with(resource_with_project=False)
    chained.resource_with_project = True
    _, given = import_items.build(
        chained,
        _converted(_topic("orders", resource="https://example.com/t/1")),
        _TARGET,
    )
    self.assertEqual(
        given["entry"]["entrySource"]["resource"], "https://example.com/t/1"
    )

    flat = _profile_with(
        id_scheme=model.IdScheme.FLAT, resource_with_project=False
    )
    _, omitted = import_items.build(flat, _converted(_topic("orders")), _TARGET)
    self.assertNotIn("resource", omitted["entry"]["entrySource"])

    flat.resource_with_project = True
    _, prefixed = import_items.build(
        flat, _converted(_topic("orders")), _TARGET
    )
    self.assertEqual(
        prefixed["entry"]["entrySource"]["resource"],
        "projects/123456789012/cluster/c1/topics/orders",
    )

    _, explicit = import_items.build(
        flat,
        _converted(_topic("orders", resource="https://example.com/t/1")),
        _TARGET,
    )
    self.assertEqual(
        explicit["entry"]["entrySource"]["resource"],
        "https://example.com/t/1",
    )

  def test_project_prefixed_resource_over_the_limit_is_refused(self):
    profile = _profile_with(resource_with_project=False)
    profile.resource_with_project = True
    # `projects/{project_id}/cluster/c1` has 20 fixed characters around
    # `project_id`, so `MAX_RESOURCE_CHARS - 20` hits the exact limit.
    exact_project = "p" * (
        import_items.MAX_RESOURCE_CHARS - len("projects//cluster/c1")
    )
    exact_target = import_items.Target(
        testing_support.PROJECT_NUMBER,
        "us-central1",
        "streams",
        project_id=exact_project,
    )
    top_only = convert.Converted(
        model.SourceObject("cluster", _KEY, "CLUSTER", {}), (), {}, {}
    )
    (top_item,) = import_items.build(profile, top_only, exact_target)
    self.assertEqual(
        len(top_item["entry"]["entrySource"]["resource"]),
        import_items.MAX_RESOURCE_CHARS,
    )

    # Adding a child under the exact-limit top entry pushes only the child's
    # resource over `MAX_RESOURCE_CHARS` while its bare path (`c1/orders`) fits.
    with self.assertRaisesRegex(
        errors.RefusalError,
        f"resource of 'c1/orders'.*{import_items.MAX_RESOURCE_CHARS}",
    ):
      import_items.build(profile, _converted(_topic("orders")), exact_target)

    over_target = import_items.Target(
        testing_support.PROJECT_NUMBER,
        "us-central1",
        "streams",
        project_id=exact_project + "p",
    )
    with self.assertRaisesRegex(
        errors.RefusalError,
        f"resource of 'c1'.*{import_items.MAX_RESOURCE_CHARS}",
    ):
      import_items.build(profile, _converted(_topic("orders")), over_target)

  def test_non_boolean_profile_resource_with_project_is_refused(self):
    top = model.SourceObject(
        "cluster", _KEY, "CLUSTER", {}, resource="https://example.com/c"
    )
    converted = convert.Converted(
        top, (_topic("orders", resource="https://example.com/t"),), {}, {}
    )
    for bad_value in ("false", "true", 0, 1):
      for id_scheme in (model.IdScheme.CHAINED, model.IdScheme.FLAT):
        with self.subTest(bad_value=bad_value, id_scheme=id_scheme):
          profile = _profile_with(id_scheme=id_scheme)
          profile.resource_with_project = bad_value  # type: ignore[assignment]
          with self.assertRaisesRegex(
              ValueError, "resource_with_project.*neither None nor a boolean"
          ):
            import_items.build(profile, converted, _TARGET)


class SlugTest(unittest.TestCase):

  def test_name_of_kept_characters_is_kept(self):
    for name in (
        "42",
        "9f8e7d6c5b4a",
        "6f1d8a3c-2b4e-4c7a-9f10-3e5d7b9a1c2e",
        "analytics_db.sales.orders",
        "a~b",
        string.ascii_letters + string.digits + "._~-",
        "",
    ):
      with self.subTest(name=name):
        self.assertEqual(import_items.slug_id_segment(name), name)

  def test_runs_of_other_characters_are_replaced_and_a_hash_is_added(self):
    for name, slug in (
        ("Sales Analytics", "Sales-Analytics-f7a4beb3"),
        ("/Finance/Q1 Reports", "Finance-Q1-Reports-"),
        ("a  /  b", "a-b-"),
        ("été", "t-"),
        ("%20", "20-"),
    ):
      with self.subTest(name=name):
        encoded = import_items.slug_id_segment(name)
        self.assertTrue(encoded.startswith(slug), encoded)
        self.assertRegex(encoded, r"-[0-9a-f]{8}\Z")
        self.assertRegex(encoded, r"\A[a-zA-Z0-9._~-]+\Z")

  def test_slug_of_no_kept_character_is_not_empty(self):
    for name in (" ", "///", "日本"):
      with self.subTest(name=name):
        self.assertRegex(
            import_items.slug_id_segment(name), r"\Ax-[0-9a-f]{8}\Z"
        )

  def test_slug_is_cut_to_fifty_characters_before_the_hash(self):
    encoded = import_items.slug_id_segment("a" * 49 + " " + "b" * 200)

    self.assertRegex(encoded, r"\Aa{49}-[0-9a-f]{8}\Z")

  def test_names_with_one_slug_are_kept_apart(self):
    names = ("Sales Analytics", "Sales/Analytics", "Sales  Analytics")

    self.assertEqual(len({import_items.slug_id_segment(n) for n in names}), 3)

  def test_slug_encoding_is_used_for_the_entry_id_only(self):
    _, item = import_items.build(
        _profile_with(id_encoding=model.IdEncoding.SLUG),
        _converted(_topic("Sales Analytics")),
        _TARGET,
    )

    entry = item["entry"]
    self.assertEqual(
        entry["name"], _PREFIX + "cluster/c1/topics/Sales-Analytics-f7a4beb3"
    )
    self.assertEqual(
        entry["fullyQualifiedName"], "custom:stream:c1.`Sales Analytics`"
    )
    self.assertEqual(entry["entrySource"]["displayName"], "Sales Analytics")

  def test_slug_equal_to_a_kept_name_is_refused(self):
    with self.assertRaisesRegex(errors.RefusalError, "same entry ID"):
      import_items.build(
          _profile_with(id_encoding=model.IdEncoding.SLUG),
          _converted(
              _topic("Sales Analytics"), _topic("Sales-Analytics-f7a4beb3")
          ),
          _TARGET,
      )

  def test_escaped_encoding_is_the_default(self):
    _, item = import_items.build(
        _PROFILE, _converted(_topic("Sales Analytics")), _TARGET
    )

    self.assertEqual(
        item["entry"]["name"], _PREFIX + "cluster/c1/topics/Sales~20Analytics"
    )


class FqnFormTest(unittest.TestCase):

  def test_fqn_form_of_an_object_replaces_the_built_name(self):
    form = model.FqnForm(
        "tableau", ("analytics.example.com", "SITE", "w1"), subtype="workbook"
    )

    top_item, item = import_items.build(
        _PROFILE, _converted(_topic("Sales", fqn=form)), _TARGET
    )

    self.assertEqual(
        item["entry"]["fullyQualifiedName"],
        "tableau:workbook:`analytics.example.com`.SITE.w1",
    )
    self.assertEqual(
        top_item["entry"]["fullyQualifiedName"], "custom:stream:c1"
    )

  def test_fqn_form_without_a_subtype(self):
    form = model.FqnForm("custom", ("stream", "c1", "a b"))

    _, item = import_items.build(
        _PROFILE, _converted(_topic("Sales", fqn=form)), _TARGET
    )

    self.assertEqual(
        item["entry"]["fullyQualifiedName"], "custom:stream.c1.`a b`"
    )

  def test_omit_fqn_also_omits_an_fqn_form(self):
    form = model.FqnForm("custom", ("stream", "c1", "sales"))

    _, item = import_items.build(
        _PROFILE,
        _converted(_topic("Sales", fqn=form, omit_fqn=True)),
        _TARGET,
    )

    self.assertNotIn("fullyQualifiedName", item["entry"])

  def test_fqn_form_over_the_limit_is_refused(self):
    form = model.FqnForm("custom", ("x" * import_items.MAX_FQN_CHARS,))

    with self.assertRaisesRegex(
        errors.RefusalError, "fully qualified name of 'c1/Sales'"
    ):
      import_items.build(
          _PROFILE, _converted(_topic("Sales", fqn=form)), _TARGET
      )

  def test_fqn_form_needs_a_segment(self):
    with self.assertRaisesRegex(ValueError, "at least one segment"):
      model.FqnForm("custom", ())


if __name__ == "__main__":
  unittest.main()
