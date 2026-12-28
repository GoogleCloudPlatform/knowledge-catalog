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

"""Tests of table and view levels, level requirements and profile levels."""

from collections.abc import Mapping, Sequence
import json
import pathlib
import re
import tempfile
import types
from typing import Any
import unittest

from kc_connector.categories import database
from kc_connector.core import convert
from kc_connector.core import entities
from kc_connector.core import errors
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import run as run_lib
from kc_connector.core import target as target_lib
from kc_connector.profiles import mongodb
from tests import testing_support

_KEY = "shop-prod"
_TARGET = import_items.Target(
    testing_support.PROJECT_NUMBER, "us-central1", "db-eg"
)
_CUSTOM_TARGET = import_items.Target(
    testing_support.PROJECT_NUMBER,
    "us-central1",
    "db-eg",
    types_project="custom-connector-types",
    system_types_project="custom-system-types",
)
_SCHEMA = model.Schema(
    fields=(model.SchemaField("id", "uuid", "STRING", "NULLABLE", {}),)
)
_SQL_ACCESS = types.MappingProxyType({"dialect": "Cassandra"})


def _entity(
    urn: str, entity_type: str = "dataset", platform: str = "cassandra"
) -> model.Entity:
  return model.Entity(
      urn=urn,
      entity_type=entity_type,
      aspects={
          "dataPlatformInstance": {
              "platform": model.platform_urn(platform),
              "instance": model.platform_instance_urn(platform, _KEY),
          }
      },
  )


class _FakeDbProfile(model.Profile):
  """Minimal database profile returning pre-built objects for core tests."""

  source_type = "fakedb"
  platform = "cassandra"
  category = database.MAPPING
  entry_source_system = "CASSANDRA"
  properties_system = "CASSANDRA"
  fqn_system = "cassandra"
  key_setting = "platform_instance"
  recipe_settings = ("platform_instance",)
  recipe_rules = ()
  normal_warnings = ()
  aspects_read = frozenset()

  def __init__(
      self,
      objects: Sequence[model.SourceObject],
      *,
      levels: tuple[str, ...] | None = None,
      top_aspects: Mapping[str, Mapping[str, Any]] | None = None,
      resource_with_project: bool | None = None,
  ):
    self._objects = tuple(objects)
    self.levels = levels
    self._top_aspects = top_aspects or {}
    self.resource_with_project = resource_with_project

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    del settings
    return model.SourceObject(
        level=database.INSTANCE,
        name=key,
        native_type="CLUSTER",
        properties={},
        aspects=self._top_aspects,
    )

  def convert(
      self,
      entity_list: Sequence[model.Entity],
      settings: Mapping[str, Any],
  ) -> model.Conversion:
    del entity_list, settings
    return model.Conversion(self._objects)


def _convert_and_build(
    profile: _FakeDbProfile,
    objects: Sequence[model.SourceObject],
    target: import_items.Target = _TARGET,
) -> Sequence[import_items.Json]:
  output = entities.DatahubOutput(
      entities=tuple(_entity(obj.urn or "") for obj in objects),
      records=len(objects),
      repeated_aspects=0,
      run_id=None,
      last_observed_ms=None,
  )
  converted = convert.convert(profile, _KEY, {}, output, allow_empty=False)
  return import_items.build(profile, converted, target)


class CategoryValidationTest(unittest.TestCase):

  def test_schema_required_without_schema_aspect_is_refused(self):
    with self.assertRaisesRegex(ValueError, "requires a schema.*no schema"):
      model.CategoryMapping(
          name="test",
          levels=(
              model.Level("top", "test-top", "top"),
              model.Level("leaf", "test-leaf", "leaves", schema_required=True),
          ),
          key_pattern=re.compile(r"[a-z]+"),
          properties_aspect="source-metadata",
          schema_aspect=None,
      )

  def test_required_aspect_not_declared_or_not_allowed_is_refused(self):
    cases = {
        "undeclared": (
            model.Level(
                "top", "test-top", "top", required_aspects=("missing",)
            ),
        ),
        "not allowed on level": (
            model.Level(
                "top",
                "test-top",
                "top",
                aspects=(),
                required_aspects=("sql-access",),
            ),
        ),
    }
    for name, levels in cases.items():
      with self.subTest(name=name):
        with self.assertRaisesRegex(ValueError, "requires aspect"):
          model.CategoryMapping(
              name="test",
              levels=levels,
              key_pattern=re.compile(r"[a-z]+"),
              properties_aspect="source-metadata",
              schema_aspect="schema",
              system_aspects=("sql-access",),
          )

  def test_required_aspects_not_a_tuple_is_refused(self):
    for bad in ("a", "sql-access", ["a"]):
      with self.subTest(bad=bad):
        with self.assertRaisesRegex(ValueError, "not a tuple"):
          model.CategoryMapping(
              name="test",
              levels=(
                  model.Level(
                      "top",
                      "test-top",
                      "top",
                      required_aspects=bad,  # type: ignore[arg-type]
                  ),
              ),
              key_pattern=re.compile(r"[a-z]+"),
              properties_aspect="source-metadata",
              schema_aspect=None,
              extra_aspects=("a",),
          )

  def test_active_levels_validates_and_preserves_category_order(self):
    self.assertEqual(
        [level.name for level in database.MAPPING.active_levels(None)],
        ["instance", "database", "schema", "table", "view"],
    )
    self.assertEqual(
        [
            level.name
            for level in database.MAPPING.active_levels(
                (database.VIEW, database.INSTANCE, database.DATABASE)
            )
        ],
        ["instance", "database", "view"],
    )
    with self.assertRaisesRegex(ValueError, "has no level"):
      database.MAPPING.active_levels((database.INSTANCE, "nonexistent"))
    with self.assertRaisesRegex(ValueError, "must include the top level"):
      database.MAPPING.active_levels((database.DATABASE, database.TABLE))
    with self.assertRaisesRegex(ValueError, "must include the top level"):
      database.MAPPING.active_levels(())

  def test_active_levels_rejects_bare_string_and_unreachable_levels(self):
    short_names = model.CategoryMapping(
        name="short",
        levels=(
            model.Level("a", "short-a", "a"),
            model.Level("b", "short-b", "b"),
        ),
        key_pattern=re.compile(r"[a-z]+"),
        properties_aspect="source-metadata",
        schema_aspect=None,
    )
    with self.assertRaisesRegex(ValueError, "not a string"):
      short_names.active_levels("ab")
    with self.assertRaisesRegex(ValueError, "not a string"):
      database.MAPPING.active_levels(database.INSTANCE)

    for bad_levels in (
        (database.INSTANCE, database.TABLE),
        (database.INSTANCE, database.VIEW),
    ):
      with self.subTest(bad_levels=bad_levels):
        with self.assertRaisesRegex(ValueError, "has no reachable parent"):
          database.MAPPING.active_levels(bad_levels)
    self.assertEqual(
        [
            level.name
            for level in database.MAPPING.active_levels(
                (database.INSTANCE, database.SCHEMA)
            )
        ],
        [database.INSTANCE, database.SCHEMA],
    )

    self_parent = model.CategoryMapping(
        name="nested",
        levels=(
            model.Level("top", "nested-top", "top"),
            model.Level("mid", "nested-mid", "mid"),
            model.Level(
                "sub", "nested-sub", "sub", allowed_parents=("mid", "sub")
            ),
        ),
        key_pattern=re.compile(r"[a-z]+"),
        properties_aspect="source-metadata",
        schema_aspect=None,
    )
    with self.assertRaisesRegex(ValueError, "has no reachable parent"):
      self_parent.active_levels(("top", "sub"))
    self.assertEqual(
        [
            level.name
            for level in self_parent.active_levels(("top", "mid", "sub"))
        ],
        ["top", "mid", "sub"],
    )

  def test_aspect_type_names_filters_extra_and_system_aspects_by_levels(self):
    category = model.CategoryMapping(
        name="mixed",
        levels=(
            model.Level("top", "mixed-top", "top", aspects=()),
            model.Level("a", "mixed-a", "a", aspects=("extra-a",)),
            model.Level(
                "b",
                "mixed-b",
                "b",
                allowed_parents=("top",),
                aspects=("sys-b",),
            ),
        ),
        key_pattern=re.compile(r"[a-z]+"),
        properties_aspect="source-metadata",
        schema_aspect="schema",
        extra_aspects=("extra-a",),
        system_aspects=("sys-b",),
    )
    self.assertEqual(
        import_items.aspect_type_names(category, _TARGET, levels=("top", "a")),
        [
            (
                "projects/dataplex-connector-types/locations/global/"
                "aspectTypes/source-metadata"
            ),
            (
                "projects/dataplex-connector-types/locations/global/"
                "aspectTypes/extra-a"
            ),
            "projects/dataplex-types/locations/global/aspectTypes/schema",
        ],
    )
    self.assertEqual(
        import_items.aspect_type_names(category, _TARGET, levels=("top", "b")),
        [
            (
                "projects/dataplex-connector-types/locations/global/"
                "aspectTypes/source-metadata"
            ),
            "projects/dataplex-types/locations/global/aspectTypes/schema",
            "projects/dataplex-types/locations/global/aspectTypes/sys-b",
        ],
    )


class ThreeLevelDatabaseTest(unittest.TestCase):
  """Cassandra/MariaDB/TiDB shape: instance -> database -> table/view."""

  _LEVELS = (
      database.INSTANCE,
      database.DATABASE,
      database.TABLE,
      database.VIEW,
  )

  def test_builds_tables_and_views_directly_under_database_with_sql_access(
      self,
  ):
    ks = model.SourceObject(
        database.DATABASE, "shop", "KEYSPACE", {}, urn="u:ks"
    )
    tbl = model.SourceObject(
        database.TABLE,
        "orders",
        "TABLE",
        {},
        urn="u:tbl",
        parent_urn="u:ks",
        schema=_SCHEMA,
        aspects={database.SQL_ACCESS_ASPECT: _SQL_ACCESS},
    )
    view = model.SourceObject(
        database.VIEW,
        "orders_by_customer",
        "MATERIALIZED_VIEW",
        {},
        urn="u:view",
        parent_urn="u:ks",
        schema=_SCHEMA,
        aspects={database.SQL_ACCESS_ASPECT: _SQL_ACCESS},
    )
    profile = _FakeDbProfile((ks, tbl, view), levels=self._LEVELS)

    items = _convert_and_build(profile, (ks, tbl, view))

    by_id = {
        import_items.entry_id_from_name(item["entry"]["name"]): item
        for item in items
    }
    self.assertEqual(
        list(by_id),
        [
            "instance/shop-prod",
            "instance/shop-prod/databases/shop",
            "instance/shop-prod/databases/shop/tables/orders",
            "instance/shop-prod/databases/shop/views/orders_by_customer",
        ],
    )
    tbl_item = by_id["instance/shop-prod/databases/shop/tables/orders"]
    self.assertEqual(
        tbl_item["entry"]["entryType"],
        "projects/dataplex-connector-types/locations/global/entryTypes/"
        "database-table",
    )
    self.assertEqual(
        tbl_item["entry"]["fullyQualifiedName"],
        "cassandra:shop-prod.shop.orders",
    )
    sql_key = "dataplex-types.global.sql-access"
    self.assertIn(sql_key, tbl_item["aspectKeys"])
    self.assertEqual(
        tbl_item["entry"]["aspects"][sql_key],
        {"data": {"dialect": "Cassandra"}},
    )
    view_item = by_id[
        "instance/shop-prod/databases/shop/views/orders_by_customer"
    ]
    self.assertEqual(
        view_item["entry"]["entryType"],
        "projects/dataplex-connector-types/locations/global/entryTypes/"
        "database-view",
    )
    self.assertEqual(
        view_item["entry"]["fullyQualifiedName"],
        "cassandra:shop-prod.shop.orders_by_customer",
    )
    self.assertIn(sql_key, view_item["aspectKeys"])

  def test_table_and_view_with_same_name_have_distinct_entry_ids_and_same_fqn(
      self,
  ):
    ks = model.SourceObject(
        database.DATABASE, "shop", "KEYSPACE", {}, urn="u:ks"
    )
    tbl = model.SourceObject(
        database.TABLE,
        "orders",
        "TABLE",
        {},
        urn="u:tbl",
        parent_urn="u:ks",
        schema=_SCHEMA,
        aspects={database.SQL_ACCESS_ASPECT: _SQL_ACCESS},
    )
    view = model.SourceObject(
        database.VIEW,
        "orders",
        "MATERIALIZED_VIEW",
        {},
        urn="u:view",
        parent_urn="u:ks",
        schema=_SCHEMA,
        aspects={database.SQL_ACCESS_ASPECT: _SQL_ACCESS},
    )
    profile = _FakeDbProfile((ks, tbl, view), levels=self._LEVELS)

    items = _convert_and_build(profile, (ks, tbl, view))

    by_id = {
        import_items.entry_id_from_name(item["entry"]["name"]): item
        for item in items
    }
    tbl_id = "instance/shop-prod/databases/shop/tables/orders"
    view_id = "instance/shop-prod/databases/shop/views/orders"
    self.assertIn(tbl_id, by_id)
    self.assertIn(view_id, by_id)
    self.assertEqual(
        by_id[tbl_id]["entry"]["fullyQualifiedName"],
        "cassandra:shop-prod.shop.orders",
    )
    self.assertEqual(
        by_id[view_id]["entry"]["fullyQualifiedName"],
        "cassandra:shop-prod.shop.orders",
    )

  def test_custom_target_keys_and_scopes_sql_access_in_system_project(self):
    ks = model.SourceObject(
        database.DATABASE, "shop", "KEYSPACE", {}, urn="u:ks"
    )
    tbl = model.SourceObject(
        database.TABLE,
        "orders",
        "TABLE",
        {},
        urn="u:tbl",
        parent_urn="u:ks",
        schema=_SCHEMA,
        aspects={database.SQL_ACCESS_ASPECT: _SQL_ACCESS},
    )
    profile = _FakeDbProfile((ks, tbl), levels=self._LEVELS)

    items = _convert_and_build(profile, (ks, tbl), target=_CUSTOM_TARGET)

    sql_key = "custom-system-types.global.sql-access"
    self.assertIn(sql_key, items[-1]["aspectKeys"])
    self.assertEqual(
        import_items.aspect_type_names(
            database.MAPPING, _CUSTOM_TARGET, levels=self._LEVELS
        ),
        [
            (
                "projects/custom-connector-types/locations/global/"
                "aspectTypes/source-metadata"
            ),
            "projects/custom-system-types/locations/global/aspectTypes/schema",
            (
                "projects/custom-system-types/locations/global/"
                "aspectTypes/sql-access"
            ),
        ],
    )

  def test_scope_excludes_unused_schema_level(self):
    entry_prefix = (
        "projects/dataplex-connector-types/locations/global/entryTypes/"
    )
    self.assertEqual(
        import_items.entry_type_names(
            database.MAPPING, _TARGET, levels=self._LEVELS
        ),
        [
            entry_prefix + "database-instance",
            entry_prefix + "database-database",
            entry_prefix + "database-table",
            entry_prefix + "database-view",
        ],
    )

  def test_object_at_level_not_in_profile_levels_is_refused(self):
    ks = model.SourceObject(
        database.DATABASE, "shop", "KEYSPACE", {}, urn="u:ks"
    )
    sc = model.SourceObject(
        database.SCHEMA, "public", "SCHEMA", {}, urn="u:sc", parent_urn="u:ks"
    )
    profile = _FakeDbProfile((ks, sc), levels=self._LEVELS)

    with self.assertRaises(errors.RefusalError) as raised:
      _convert_and_build(profile, (ks, sc))
    self.assertIn(
        "not used by the fakedb profile", "\n".join(raised.exception.details)
    )

  def test_invalid_profile_levels_raises_during_convert(self):
    ks = model.SourceObject(
        database.DATABASE, "shop", "KEYSPACE", {}, urn="u:ks"
    )
    for bad_levels, pattern in (
        ((), "must include the top level"),
        ((database.DATABASE,), "must include the top level"),
        ((database.INSTANCE, "nonexistent"), "has no level"),
        ((database.INSTANCE, database.TABLE), "has no reachable parent"),
    ):
      with self.subTest(bad_levels=bad_levels):
        profile = _FakeDbProfile((ks,), levels=bad_levels)
        with self.assertRaisesRegex(ValueError, pattern):
          _convert_and_build(profile, (ks,))


class FourLevelDatabaseTest(unittest.TestCase):
  """Four-level SQL shape: instance -> database -> schema -> table/view."""

  def test_builds_tables_and_views_under_schema(self):
    db = model.SourceObject(
        database.DATABASE, "shop", "DATABASE", {}, urn="u:db"
    )
    sc = model.SourceObject(
        database.SCHEMA, "public", "SCHEMA", {}, urn="u:sc", parent_urn="u:db"
    )
    tbl = model.SourceObject(
        database.TABLE,
        "orders",
        "TABLE",
        {},
        urn="u:tbl",
        parent_urn="u:sc",
        schema=_SCHEMA,
        aspects={database.SQL_ACCESS_ASPECT: {"dialect": "PostgreSQL"}},
    )
    view = model.SourceObject(
        database.VIEW,
        "open_orders",
        "VIEW",
        {},
        urn="u:view",
        parent_urn="u:sc",
        schema=_SCHEMA,
        aspects={database.SQL_ACCESS_ASPECT: {"dialect": "PostgreSQL"}},
    )
    profile = _FakeDbProfile((db, sc, tbl, view), levels=None)

    items = _convert_and_build(profile, (db, sc, tbl, view))

    ids = [
        import_items.entry_id_from_name(item["entry"]["name"]) for item in items
    ]
    self.assertEqual(
        ids,
        [
            "instance/shop-prod",
            "instance/shop-prod/databases/shop",
            "instance/shop-prod/databases/shop/schemas/public",
            "instance/shop-prod/databases/shop/schemas/public/tables/orders",
            (
                "instance/shop-prod/databases/shop/schemas/public/views/"
                "open_orders"
            ),
        ],
    )
    self.assertEqual(
        items[-2]["entry"]["fullyQualifiedName"],
        "cassandra:shop-prod.shop.public.orders",
    )


class DatabaseResourcePathTest(unittest.TestCase):
  """Per-profile opt-in for project-prefixed database resource paths."""

  _SCHEMA_LEVELS = (
      database.INSTANCE,
      database.DATABASE,
      database.SCHEMA,
  )
  _THREE_LEVELS = (
      database.INSTANCE,
      database.DATABASE,
      database.TABLE,
      database.VIEW,
  )

  def test_default_database_profile_keeps_bare_resource_paths(self):
    self.assertFalse(database.MAPPING.resource_with_project)
    self.assertEqual(database.MAPPING.levels[0].resource_segment, "instances")
    ks = model.SourceObject(
        database.DATABASE, "shop", "KEYSPACE", {}, urn="u:ks"
    )
    tbl = model.SourceObject(
        database.TABLE,
        "orders",
        "TABLE",
        {},
        urn="u:tbl",
        parent_urn="u:ks",
        schema=_SCHEMA,
        aspects={database.SQL_ACCESS_ASPECT: _SQL_ACCESS},
    )
    view = model.SourceObject(
        database.VIEW,
        "orders_by_customer",
        "MATERIALIZED_VIEW",
        {},
        urn="u:view",
        parent_urn="u:ks",
        schema=_SCHEMA,
        aspects={database.SQL_ACCESS_ASPECT: _SQL_ACCESS},
    )
    target = import_items.Target(
        testing_support.PROJECT_NUMBER,
        "us-central1",
        "db-eg",
        project_id="my-project",
    )
    profile = _FakeDbProfile((ks, tbl, view), levels=self._THREE_LEVELS)

    items = _convert_and_build(profile, (ks, tbl, view), target=target)

    self.assertEqual(
        [item["entry"]["entrySource"]["resource"] for item in items],
        [
            "shop-prod",
            "shop-prod/shop",
            "shop-prod/shop/orders",
            "shop-prod/shop/orders_by_customer",
        ],
    )

  def test_profile_opt_in_formats_three_level_schema_database_resources(self):
    ns = model.SourceObject(
        database.DATABASE, "store", "NAMESPACE", {}, urn="u:ns"
    )
    set_obj = model.SourceObject(
        database.SCHEMA,
        "orders",
        "SET",
        {},
        urn="u:set",
        parent_urn="u:ns",
    )
    target = import_items.Target(
        testing_support.PROJECT_NUMBER,
        "us-central1",
        "db-eg",
        project_id="my-project",
    )
    profile = _FakeDbProfile(
        (ns, set_obj),
        levels=self._SCHEMA_LEVELS,
        resource_with_project=True,
    )

    items = _convert_and_build(profile, (ns, set_obj), target=target)

    self.assertEqual(
        [item["entry"]["entrySource"]["resource"] for item in items],
        [
            "projects/my-project/instances/shop-prod",
            "projects/my-project/instances/shop-prod/databases/store",
            (
                "projects/my-project/instances/shop-prod/databases/store/"
                "schemas/orders"
            ),
        ],
    )
    fallback_items = _convert_and_build(profile, (ns, set_obj), target=_TARGET)
    self.assertEqual(
        fallback_items[-1]["entry"]["entrySource"]["resource"],
        "projects/123456789012/instances/shop-prod/databases/store/schemas/"
        "orders",
    )

  def test_profile_opt_in_formats_three_level_database_resources(self):
    ks = model.SourceObject(
        database.DATABASE, "shop", "KEYSPACE", {}, urn="u:ks"
    )
    tbl = model.SourceObject(
        database.TABLE,
        "orders",
        "TABLE",
        {},
        urn="u:tbl",
        parent_urn="u:ks",
        schema=_SCHEMA,
        aspects={database.SQL_ACCESS_ASPECT: _SQL_ACCESS},
    )
    view = model.SourceObject(
        database.VIEW,
        "orders_by_customer",
        "MATERIALIZED_VIEW",
        {},
        urn="u:view",
        parent_urn="u:ks",
        schema=_SCHEMA,
        aspects={database.SQL_ACCESS_ASPECT: _SQL_ACCESS},
    )
    target = import_items.Target(
        testing_support.PROJECT_NUMBER,
        "us-central1",
        "db-eg",
        project_id="my-project",
    )
    profile = _FakeDbProfile(
        (ks, tbl, view),
        levels=self._THREE_LEVELS,
        resource_with_project=True,
    )

    items = _convert_and_build(profile, (ks, tbl, view), target=target)

    self.assertEqual(
        [item["entry"]["entrySource"]["resource"] for item in items],
        [
            "projects/my-project/instances/shop-prod",
            "projects/my-project/instances/shop-prod/databases/shop",
            (
                "projects/my-project/instances/shop-prod/databases/shop/"
                "tables/orders"
            ),
            (
                "projects/my-project/instances/shop-prod/databases/shop/"
                "views/orders_by_customer"
            ),
        ],
    )
    fallback_items = _convert_and_build(
        profile, (ks, tbl, view), target=_TARGET
    )
    self.assertEqual(
        fallback_items[-2]["entry"]["entrySource"]["resource"],
        "projects/123456789012/instances/shop-prod/databases/shop/tables/orders",
    )

  def test_profile_opt_in_formats_four_level_database_resources(self):
    db = model.SourceObject(
        database.DATABASE, "shop", "DATABASE", {}, urn="u:db"
    )
    sc = model.SourceObject(
        database.SCHEMA, "public", "SCHEMA", {}, urn="u:sc", parent_urn="u:db"
    )
    tbl = model.SourceObject(
        database.TABLE,
        "orders",
        "TABLE",
        {},
        urn="u:tbl",
        parent_urn="u:sc",
        schema=_SCHEMA,
        aspects={database.SQL_ACCESS_ASPECT: {"dialect": "PostgreSQL"}},
    )
    view = model.SourceObject(
        database.VIEW,
        "open_orders",
        "VIEW",
        {},
        urn="u:view",
        parent_urn="u:sc",
        schema=_SCHEMA,
        aspects={database.SQL_ACCESS_ASPECT: {"dialect": "PostgreSQL"}},
    )
    target = import_items.Target(
        testing_support.PROJECT_NUMBER,
        "us-central1",
        "db-eg",
        project_id="my-project",
    )
    profile = _FakeDbProfile(
        (db, sc, tbl, view), levels=None, resource_with_project=True
    )

    items = _convert_and_build(profile, (db, sc, tbl, view), target=target)

    self.assertEqual(
        [item["entry"]["entrySource"]["resource"] for item in items],
        [
            "projects/my-project/instances/shop-prod",
            "projects/my-project/instances/shop-prod/databases/shop",
            (
                "projects/my-project/instances/shop-prod/databases/shop/"
                "schemas/public"
            ),
            (
                "projects/my-project/instances/shop-prod/databases/shop/"
                "schemas/public/tables/orders"
            ),
            (
                "projects/my-project/instances/shop-prod/databases/shop/"
                "schemas/public/views/open_orders"
            ),
        ],
    )


class DatabaseRefusalsTest(unittest.TestCase):

  def test_table_or_view_without_schema_is_refused(self):
    ks = model.SourceObject(
        database.DATABASE, "shop", "KEYSPACE", {}, urn="u:ks"
    )
    for level in (database.TABLE, database.VIEW):
      with self.subTest(level=level):
        obj = model.SourceObject(
            level,
            "orders",
            level.upper(),
            {},
            urn="u:obj",
            parent_urn="u:ks",
            schema=None,
            aspects={database.SQL_ACCESS_ASPECT: _SQL_ACCESS},
        )
        profile = _FakeDbProfile((ks, obj))
        with self.assertRaisesRegex(
            errors.RefusalError,
            "without a schema or aspect that their level requires",
        ) as raised:
          _convert_and_build(profile, (ks, obj))
        self.assertIn(
            f"level {level!r} requires a schema",
            "\n".join(raised.exception.details),
        )

  def test_table_or_view_without_sql_access_is_refused(self):
    ks = model.SourceObject(
        database.DATABASE, "shop", "KEYSPACE", {}, urn="u:ks"
    )
    for level in (database.TABLE, database.VIEW):
      with self.subTest(level=level):
        obj = model.SourceObject(
            level,
            "orders",
            level.upper(),
            {},
            urn="u:obj",
            parent_urn="u:ks",
            schema=_SCHEMA,
            aspects={},
        )
        profile = _FakeDbProfile((ks, obj))
        with self.assertRaisesRegex(
            errors.RefusalError,
            "without a schema or aspect that their level requires",
        ) as raised:
          _convert_and_build(profile, (ks, obj))
        self.assertIn(
            f"level {level!r} requires aspect 'sql-access'",
            "\n".join(raised.exception.details),
        )

  def test_sql_access_on_non_table_or_view_level_is_refused(self):
    ks_with_sql = model.SourceObject(
        database.DATABASE,
        "shop",
        "KEYSPACE",
        {},
        urn="u:ks",
        aspects={database.SQL_ACCESS_ASPECT: _SQL_ACCESS},
    )
    with self.assertRaises(errors.RefusalError) as raised:
      _convert_and_build(_FakeDbProfile((ks_with_sql,)), (ks_with_sql,))
    self.assertIn("sql-access", "\n".join(raised.exception.details))

    ks = model.SourceObject(
        database.DATABASE, "shop", "KEYSPACE", {}, urn="u:ks"
    )
    sc_with_sql = model.SourceObject(
        database.SCHEMA,
        "public",
        "SCHEMA",
        {},
        urn="u:sc",
        parent_urn="u:ks",
        aspects={database.SQL_ACCESS_ASPECT: _SQL_ACCESS},
    )
    with self.assertRaises(errors.RefusalError) as raised:
      _convert_and_build(_FakeDbProfile((ks, sc_with_sql)), (ks, sc_with_sql))
    self.assertIn("sql-access", "\n".join(raised.exception.details))

    with self.assertRaises(errors.RefusalError) as raised:
      _convert_and_build(
          _FakeDbProfile(
              (ks,), top_aspects={database.SQL_ACCESS_ASPECT: _SQL_ACCESS}
          ),
          (ks,),
      )
    self.assertIn("sql-access", "\n".join(raised.exception.details))

  def test_column_scoped_sql_access_does_not_satisfy_required_aspect(self):
    ks = model.SourceObject(
        database.DATABASE, "shop", "KEYSPACE", {}, urn="u:ks"
    )
    tbl = model.SourceObject(
        database.TABLE,
        "orders",
        "TABLE",
        {},
        urn="u:tbl",
        parent_urn="u:ks",
        schema=_SCHEMA,
        aspects={f"{database.SQL_ACCESS_ASPECT}@Schema.id": _SQL_ACCESS},
    )
    profile = _FakeDbProfile((ks, tbl))
    with self.assertRaisesRegex(
        errors.RefusalError,
        "without a schema or aspect that their level requires",
    ) as raised:
      _convert_and_build(profile, (ks, tbl))
    self.assertIn(
        "level 'table' requires aspect 'sql-access'",
        "\n".join(raised.exception.details),
    )

  def test_top_level_schema_and_aspect_requirements_are_enforced(self):
    strict_category = model.CategoryMapping(
        name="strict",
        levels=(
            model.Level(
                "top",
                "strict-top",
                "top",
                aspects=("top-aspect",),
                required_aspects=("top-aspect",),
                schema_required=True,
            ),
            model.Level("child", "strict-child", "children", aspects=()),
        ),
        key_pattern=re.compile(r"[a-z-]+"),
        properties_aspect="source-metadata",
        schema_aspect="schema",
        extra_aspects=("top-aspect",),
    )

    class _StrictTopProfile(_FakeDbProfile):
      category = strict_category

      def __init__(
          self,
          objects: Sequence[model.SourceObject],
          *,
          top_schema: model.Schema | None = None,
          top_aspects: Mapping[str, Mapping[str, Any]] | None = None,
      ):
        super().__init__(objects, top_aspects=top_aspects)
        self._top_schema = top_schema

      def top_level(
          self, key: str, settings: Mapping[str, Any]
      ) -> model.SourceObject:
        del settings
        return model.SourceObject(
            level="top",
            name=key,
            native_type="CLUSTER",
            properties={},
            schema=self._top_schema,
            aspects=self._top_aspects,
        )

    child = model.SourceObject("child", "item", "ITEM", {}, urn="u:c")
    cases = {
        "missing schema": (
            dict(top_schema=None, top_aspects={"top-aspect": {}}),
            f"{_KEY}: level 'top' requires a schema",
        ),
        "missing required aspect": (
            dict(top_schema=_SCHEMA, top_aspects={}),
            f"{_KEY}: level 'top' requires aspect 'top-aspect'",
        ),
    }
    for name, (kwargs, expected_detail) in cases.items():
      with self.subTest(name=name):
        profile = _StrictTopProfile((child,), **kwargs)
        with self.assertRaisesRegex(
            errors.RefusalError,
            "without a schema or aspect that their level requires",
        ) as raised:
          _convert_and_build(profile, (child,))
        self.assertIn(expected_detail, "\n".join(raised.exception.details))

  def test_invalid_parent_for_table_or_view_is_refused(self):
    ks = model.SourceObject(
        database.DATABASE, "shop", "KEYSPACE", {}, urn="u:ks"
    )
    tbl = model.SourceObject(
        database.TABLE,
        "orders",
        "TABLE",
        {},
        urn="u:tbl",
        parent_urn="u:ks",
        schema=_SCHEMA,
        aspects={database.SQL_ACCESS_ASPECT: _SQL_ACCESS},
    )
    cases = {
        "table directly under instance": (
            "u:o: no parent is named",
            (
                model.SourceObject(
                    database.TABLE,
                    "orphan",
                    "TABLE",
                    {},
                    urn="u:o",
                    parent_urn=None,
                    schema=_SCHEMA,
                    aspects={database.SQL_ACCESS_ASPECT: _SQL_ACCESS},
                ),
            ),
        ),
        "view under table": (
            "u:v: parent u:tbl is not an allowed parent",
            (
                ks,
                tbl,
                model.SourceObject(
                    database.VIEW,
                    "v",
                    "VIEW",
                    {},
                    urn="u:v",
                    parent_urn="u:tbl",
                    schema=_SCHEMA,
                    aspects={database.SQL_ACCESS_ASPECT: _SQL_ACCESS},
                ),
            ),
        ),
    }
    for name, (expected_detail, objs) in cases.items():
      with self.subTest(name=name):
        with self.assertRaisesRegex(
            errors.RefusalError, "cannot be placed in the hierarchy"
        ) as raised:
          _convert_and_build(_FakeDbProfile(objs), objs)
        self.assertIn(expected_detail, "\n".join(raised.exception.details))


class SchemaKeysTest(unittest.TestCase):
  """The primary key and the foreign keys of a schema."""

  _FIELDS = (
      model.SchemaField("id", "bigint", "NUMBER", "REQUIRED", {}),
      model.SchemaField("sku", "text", "STRING", "REQUIRED", {}),
  )

  def _table(self, name: str, schema: model.Schema) -> model.SourceObject:
    return model.SourceObject(
        database.TABLE,
        name,
        "TABLE",
        {},
        urn=f"u:{name}",
        parent_urn="u:ks",
        schema=schema,
        aspects={database.SQL_ACCESS_ASPECT: _SQL_ACCESS},
    )

  def _schema_data(self, *tables: model.SourceObject) -> dict[str, Any]:
    """Builds the import items and returns the schema data by table name."""
    ks = model.SourceObject(
        database.DATABASE, "shop", "KEYSPACE", {}, urn="u:ks"
    )
    objects = (ks, *tables)
    levels = (database.INSTANCE, database.DATABASE, database.TABLE)
    items = _convert_and_build(_FakeDbProfile(objects, levels=levels), objects)
    return {
        item["entry"]["entrySource"]["displayName"]: item["entry"]["aspects"][
            "dataplex-types.global.schema"
        ]["data"]
        for item in items
        if "dataplex-types.global.schema" in item["entry"]["aspects"]
    }

  def _refusal_details(self, *tables: model.SourceObject) -> str:
    with self.assertRaisesRegex(
        errors.RefusalError,
        "primary key or a foreign key that names a column or a table that is"
        " not in the output",
    ) as raised:
      self._schema_data(*tables)
    return "\n".join(raised.exception.details)

  def test_schema_without_keys_has_no_member_for_them(self):
    data = self._schema_data(self._table("orders", model.Schema(self._FIELDS)))

    self.assertEqual(list(data["orders"]), ["fields"])

  def test_primary_key_is_written_in_the_order_of_the_profile(self):
    schema = model.Schema(self._FIELDS, primary_key=("sku", "id"))

    data = self._schema_data(self._table("orders", schema))

    self.assertEqual(data["orders"]["primaryKey"], {"fields": ["sku", "id"]})
    self.assertNotIn("foreignKeys", data["orders"])

  def test_foreign_key_names_the_entry_of_the_referenced_table(self):
    key = model.ForeignKey(
        "u:products", (("sku", "sku"), ("id", "id")), name="fk_orders_sku"
    )
    orders = self._table(
        "orders", model.Schema(self._FIELDS, foreign_keys=(key,))
    )
    products = self._table("products", model.Schema(self._FIELDS))

    data = self._schema_data(orders, products)

    self.assertEqual(
        data["orders"]["foreignKeys"],
        [{
            "name": "fk_orders_sku",
            "referencedTable": (
                f"projects/{testing_support.PROJECT_NUMBER}/locations"
                "/us-central1/entryGroups/db-eg/entries/instance/shop-prod"
                "/databases/shop/tables/products"
            ),
            "fieldMappings": [
                {"field": "sku", "referencedField": "sku"},
                {"field": "id", "referencedField": "id"},
            ],
        }],
    )
    self.assertNotIn("foreignKeys", data["products"])

  def test_foreign_key_without_a_name_has_no_name(self):
    key = model.ForeignKey("u:orders", (("sku", "id"),))
    orders = self._table(
        "orders", model.Schema(self._FIELDS, foreign_keys=(key,))
    )

    data = self._schema_data(orders)

    self.assertNotIn("name", data["orders"]["foreignKeys"][0])
    self.assertEqual(
        data["orders"]["foreignKeys"][0]["fieldMappings"],
        [{"field": "sku", "referencedField": "id"}],
    )

  def test_foreign_key_needs_columns(self):
    with self.assertRaisesRegex(ValueError, "at least one pair of columns"):
      model.ForeignKey("u:products", ())

  def test_primary_key_that_names_no_field_is_refused(self):
    schema = model.Schema(self._FIELDS, primary_key=("id", "gone"))

    details = self._refusal_details(self._table("orders", schema))

    self.assertEqual(
        details,
        "u:orders: the primary key names 'gone', which is not a field of the"
        " schema",
    )

  def test_primary_key_that_names_a_column_twice_is_refused(self):
    schema = model.Schema(self._FIELDS, primary_key=("id", "id"))

    details = self._refusal_details(self._table("orders", schema))

    self.assertEqual(
        details, "u:orders: the primary key names a column more than once"
    )

  def test_foreign_key_that_points_nowhere_is_refused(self):
    products = self._table("products", model.Schema(self._FIELDS))
    cases = {
        "the foreign key 'fk' refers to u:gone, which is not an object of the output with a schema": model.ForeignKey(
            "u:gone", (("sku", "sku"),), "fk"
        ),
        "a foreign key refers to u:ks, which is not an object of the output with a schema": model.ForeignKey(
            "u:ks", (("sku", "sku"),)
        ),
        "the foreign key 'fk' names 'code', which is not a field of the schema": model.ForeignKey(
            "u:products", (("code", "sku"),), "fk"
        ),
        "the foreign key 'fk' refers to the column 'code', which is not a field of u:products": model.ForeignKey(
            "u:products", (("sku", "code"),), "fk"
        ),
    }
    for message, key in cases.items():
      with self.subTest(message=message):
        orders = self._table(
            "orders", model.Schema(self._FIELDS, foreign_keys=(key,))
        )

        details = self._refusal_details(orders, products)

        self.assertEqual(details, f"u:orders: {message}")


class ExistingDatabaseProfilesScopeTest(unittest.TestCase):
  """MongoDB keeps its exact 3-level scope without sql-access."""

  def test_mongodb_scope_is_unchanged(self):
    entry_prefix = (
        "projects/dataplex-connector-types/locations/global/entryTypes/"
    )
    expected_entries = [
        entry_prefix + "database-instance",
        entry_prefix + "database-database",
        entry_prefix + "database-schema",
    ]
    expected_aspects = [
        (
            "projects/dataplex-connector-types/locations/global/aspectTypes/"
            "source-metadata"
        ),
        "projects/dataplex-types/locations/global/aspectTypes/schema",
    ]
    profile = mongodb.MongoDbProfile()
    self.assertEqual(
        import_items.entry_type_names(
            profile.category, _TARGET, levels=profile.levels
        ),
        expected_entries,
    )
    self.assertEqual(
        import_items.aspect_type_names(
            profile.category, _TARGET, levels=profile.levels
        ),
        expected_aspects,
    )

  def test_existing_entries_respects_profile_levels(self):
    listed = [
        testing_support.existing_entry(
            "instance/a", "database-instance", "MONGODB"
        ),
        testing_support.existing_entry(
            "instance/a/databases/d", "database-database", "MONGODB"
        ),
        testing_support.existing_entry(
            "instance/a/databases/d/schemas/c", "database-schema", "MONGODB"
        ),
        testing_support.existing_entry(
            "instance/a/databases/d/tables/t", "database-table", "CASSANDRA"
        ),
        testing_support.existing_entry(
            "instance/a/databases/d/views/v", "database-view", "CASSANDRA"
        ),
    ]
    mongo = mongodb.MongoDbProfile()
    kept = target_lib.existing_entries(
        listed, mongo.category, levels=mongo.levels
    )
    self.assertEqual(
        [entry.entry_id for entry in kept],
        [
            "instance/a",
            "instance/a/databases/d",
            "instance/a/databases/d/schemas/c",
        ],
    )


class EndToEndRunWithProfileLevelsTest(unittest.TestCase):
  """Verifies run.run() threads profile.levels to target and import scope."""

  def test_run_threads_profile_levels_to_target_and_import_job(self):
    ks_urn = "urn:li:container:shop"
    tbl_urn = "urn:li:dataset:(urn:li:dataPlatform:cassandra,shop.orders,PROD)"
    ks = model.SourceObject(
        database.DATABASE, "shop", "KEYSPACE", {}, urn=ks_urn
    )
    tbl = model.SourceObject(
        database.TABLE,
        "orders",
        "TABLE",
        {},
        urn=tbl_urn,
        parent_urn=ks_urn,
        schema=_SCHEMA,
        aspects={database.SQL_ACCESS_ASPECT: _SQL_ACCESS},
    )
    levels = (
        database.INSTANCE,
        database.DATABASE,
        database.TABLE,
        database.VIEW,
    )
    profile = _FakeDbProfile((ks, tbl), levels=levels)
    sys_meta = {"runId": "run-1", "lastObserved": 1700000000000}
    records = [
        {
            "entityType": "container",
            "entityUrn": ks_urn,
            "changeType": "UPSERT",
            "aspectName": "dataPlatformInstance",
            "aspect": {
                "json": {
                    "platform": model.platform_urn("cassandra"),
                    "instance": model.platform_instance_urn("cassandra", _KEY),
                }
            },
            "systemMetadata": sys_meta,
        },
        {
            "entityType": "dataset",
            "entityUrn": tbl_urn,
            "changeType": "UPSERT",
            "aspectName": "dataPlatformInstance",
            "aspect": {
                "json": {
                    "platform": model.platform_urn("cassandra"),
                    "instance": model.platform_instance_urn("cassandra", _KEY),
                }
            },
            "systemMetadata": sys_meta,
        },
    ]
    # A database-schema entry belongs to a level outside `profile.levels`, so
    # the target check ignores it (neither ownership nor deletion covers it).
    http = testing_support.google_cloud(
        entries=[
            testing_support.existing_entry(
                "instance/other/databases/d/schemas/c",
                "database-schema",
                "MONGODB",
            )
        ]
    )
    lines: list[str] = []
    recipe = {
        "source": {
            "type": profile.source_type,
            "config": {"platform_instance": _KEY},
        }
    }
    env = run_lib.Environment(
        load_recipe=lambda path: recipe,
        extract=testing_support.FakeDatahub(records),
        client=testing_support.client(http, lines),
        profiles={profile.source_type: profile},
        now=lambda: testing_support.STARTED,
        say=lines.append,
    )
    with tempfile.TemporaryDirectory() as folder:
      output_path = pathlib.Path(folder) / "kc_import.jsonl"
      run_lib.run(
          run_lib.Options(
              recipe=pathlib.Path("recipe.yaml"),
              entry_group=testing_support.ENTRY_GROUP,
              output=output_path,
              bucket="my-bucket",
              start_import=True,
          ),
          env,
      )
    jobs = [r for r in http.requests if "/metadataJobs?" in r[1]]
    self.assertEqual(len(jobs), 1)
    scope = json.loads(jobs[0][2])["importSpec"]["scope"]
    entry_prefix = (
        "projects/dataplex-connector-types/locations/global/entryTypes/"
    )
    self.assertEqual(
        scope["entryTypes"],
        [
            entry_prefix + "database-instance",
            entry_prefix + "database-database",
            entry_prefix + "database-table",
            entry_prefix + "database-view",
        ],
    )
    self.assertEqual(
        scope["aspectTypes"],
        [
            (
                "projects/dataplex-connector-types/locations/global/"
                "aspectTypes/source-metadata"
            ),
            "projects/dataplex-types/locations/global/aspectTypes/schema",
            "projects/dataplex-types/locations/global/aspectTypes/sql-access",
        ],
    )


class TwoLevelDatabaseTest(unittest.TestCase):
  """Tests 2-level `database` profiles placing `schema` under `instance`."""

  def test_converts_and_builds_instance_and_direct_schema_entries(self):
    urn = "urn:li:dataset:(urn:li:dataPlatform:two-level-db,search-prod.orders-v1,PROD)"
    entity = model.Entity(
        urn=urn,
        entity_type="dataset",
        aspects={
            "dataPlatformInstance": {
                "platform": "urn:li:dataPlatform:two-level-db",
                "instance": "urn:li:dataPlatformInstance:(urn:li:dataPlatform:two-level-db,search-prod)",
            }
        },
    )

    class _TwoLevelProfile(model.Profile):
      source_type = "two-level-db"
      platform = "two-level-db"
      category = database.MAPPING
      levels = (database.INSTANCE, database.SCHEMA)
      entry_source_system = "ELASTICSEARCH"
      properties_system = "ELASTICSEARCH"
      fqn_system = "elasticsearch"
      fqn_subtypes = {database.SCHEMA: "index"}
      key_setting = "platform_instance"
      recipe_settings = ("platform_instance",)
      printable_settings = ()
      recipe_rules = ()
      normal_warnings = ()
      aspects_read = frozenset({"schemaMetadata"})
      resource_with_project = True

      def top_level(self, key, settings):
        return model.SourceObject(
            level=database.INSTANCE,
            name=key,
            native_type="CLUSTER",
            properties={},
        )

      def convert(self, entities, settings):
        return model.Conversion(
            (
                model.SourceObject(
                    level=database.SCHEMA,
                    name="orders-v1",
                    native_type="INDEX",
                    properties={"schema_source": "DECLARED"},
                    urn=urn,
                    parent_urn=None,
                ),
            )
        )

    profile = _TwoLevelProfile()
    target = import_items.Target(
        project_number="123456789012",
        location="us-central1",
        entry_group="es-prod",
        project_id="my-project",
    )
    converted = convert.convert(
        profile,
        "search-prod",
        {"platform_instance": "search-prod"},
        entities.DatahubOutput(
            entities=(entity,),
            records=1,
            repeated_aspects=0,
            run_id="r1",
            last_observed_ms=1700000000000,
        ),
        allow_empty=False,
    )
    items = import_items.build(profile, converted, target)
    self.assertEqual(len(items), 2)
    inst, idx = items[0]["entry"], items[1]["entry"]
    self.assertTrue(inst["name"].endswith("/entries/instance/search-prod"))
    self.assertTrue(
        idx["name"].endswith("/entries/instance/search-prod/schemas/orders-v1")
    )
    self.assertEqual(idx["parentEntry"], inst["name"])
    self.assertEqual(idx["fullyQualifiedName"], "elasticsearch:index:search-prod.orders-v1")
    self.assertEqual(
        idx["entrySource"]["resource"],
        "projects/my-project/instances/search-prod/schemas/orders-v1",
    )


if __name__ == "__main__":
  unittest.main()
