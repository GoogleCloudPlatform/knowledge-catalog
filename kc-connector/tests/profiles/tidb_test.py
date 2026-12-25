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

"""Tests of the TiDB profile.

The golden test converts DataHub output that was recorded from a real TiDB
8.5.1 (one PD, one TiKV and one TiDB server; the databases `shop` and
`analytics` with seven tables and three views, among them a partitioned table,
a table with a foreign key, and a table and a column whose names need quoting)
with acryl-datahub 1.7.0.17 and compares the import file byte for byte. Every
table of the recording has a primary key, and two of the keys have two columns.

The other tests construct the entities. DataHub's TiDB source writes a table
or a view in the snapshot form, whose type classes are named
`com.linkedin.pegasus2avro.schema.NumberType`.
"""

from collections.abc import Mapping
import copy
import json
import pathlib
import tempfile
from typing import Any
import unittest

import yaml

import kc_connector
from kc_connector import profiles
from kc_connector.core import errors
from kc_connector.core import extraction
from kc_connector.core import gcp
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.core import run as run_lib
from kc_connector.profiles import tidb
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_TIDB_OUTPUT = testing_support.TESTDATA / "tidb" / "datahub_output.json"
_TIDB_GOLDEN = testing_support.TESTDATA / "tidb" / "kc_import.golden.jsonl"
_TIDB_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "tidb",
        "config": {
            "host_port": "tidb.example.com:4000",
            "username": "kc_reader",
            "password": "not-a-real-tidb-password",
            "platform_instance": "shop-prod",
            "env": "PROD",
            "include_tables": True,
            "include_views": True,
            "include_view_lineage": False,
            "include_usage_statistics": False,
            "profiling": {"enabled": False},
            "stateful_ingestion": {"enabled": False},
        },
    },
    "pipeline_name": "kc-tidb-shop-prod",
}

_PROFILE = tidb.TidbProfile()
_PROFILES = profiles.by_source_type()
_SETTINGS = {"platform_instance": "shop-prod"}
_ENTRY_GROUP = gcp.EntryGroup(
    testing_support.PROJECT, "us-central1", "tidb-shop-prod"
)
_ENTRIES = "instance/shop-prod"
_SHOP = f"{_ENTRIES}/databases/shop"
_PROPERTIES_KEY = "dataplex-connector-types.global.source-metadata"
_SCHEMA_KEY = "dataplex-types.global.schema"
_SQL_ACCESS_KEY = "dataplex-types.global.sql-access"

_DATABASE = "urn:li:container:0a1b"
_TABLE = "urn:li:dataset:(urn:li:dataPlatform:tidb,shop-prod.shop.orders,PROD)"
_VIEW = (
    "urn:li:dataset:(urn:li:dataPlatform:tidb,shop-prod.shop.recent_orders,"
    "PROD)"
)
_PRODUCTS_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:tidb,shop-prod.shop.products,PROD)"
)


def _tidb_recipe() -> dict[str, Any]:
  return copy.deepcopy(dict(_TIDB_RECIPE))


def _tidb_records() -> list[dict[str, Any]]:
  return testing_support.records_of(_TIDB_OUTPUT)


def _urn(record: dict[str, Any]) -> str:
  """Returns the URN of the entity of a record of the extractor's output."""
  if "proposedSnapshot" in record:
    ((snapshot,),) = (tuple(record["proposedSnapshot"].values()),)
    return snapshot["urn"]
  return record["entityUrn"]


def _column(
    name: str = "id",
    native_type: str = "BIGINT",
    type_class: str = "NumberType",
    nullable: bool = False,
    **facts: Any,
) -> dict[str, Any]:
  """Returns one column as the extractor writes it in the snapshot form."""
  column = {
      "fieldPath": name,
      "nullable": nullable,
      "type": {"type": {f"com.linkedin.pegasus2avro.schema.{type_class}": {}}},
      "nativeDataType": native_type,
      "recursive": False,
      "isPartOfKey": False,
  }
  column.update(facts)
  return column


def _database(name: str = "shop", urn: str = _DATABASE) -> model.Entity:
  return model.Entity(
      urn,
      "container",
      {
          "containerProperties": {"name": name},
          "subTypes": {"typeNames": ["Database"]},
      },
  )


def _dataset(
    urn: str = _TABLE,
    name: str = "orders",
    sub_type: str = "Table",
    container: str = _DATABASE,
    columns: list[dict[str, Any]] | None = None,
    **properties: Any,
) -> model.Entity:
  return model.Entity(
      urn,
      "dataset",
      {
          "datasetProperties": {"name": name, **properties},
          "subTypes": {"typeNames": [sub_type]},
          "container": {"container": container},
          "schemaMetadata": {
              "fields": [_column()] if columns is None else columns
          },
      },
  )


def _convert(*entities: model.Entity) -> model.Conversion:
  return _PROFILE.convert(list(entities), _SETTINGS)


def _field(column: dict[str, Any]) -> model.SchemaField:
  conversion = _convert(_database(), _dataset(columns=[column]))
  if conversion.problems or conversion.skipped:
    raise AssertionError(f"not mapped to objects: {conversion}")
  (field,) = conversion.objects[1].schema.fields
  return field


class TopLevelTest(unittest.TestCase):

  def test_server_from_the_recipe(self):
    top = _PROFILE.top_level("shop-prod", _SETTINGS)

    self.assertEqual(
        top,
        model.SourceObject(
            level="instance",
            name="shop-prod",
            native_type="SERVER",
            properties={},
        ),
    )

  def test_profile_uses_no_schema_level(self):
    self.assertEqual(_PROFILE.levels, ("instance", "database", "table", "view"))


class ConvertTest(unittest.TestCase):

  def test_container_becomes_a_database(self):
    conversion = _convert(_database())

    self.assertEqual(
        conversion.objects,
        (
            model.SourceObject(
                level="database",
                name="shop",
                native_type="DATABASE",
                properties={},
                urn=_DATABASE,
            ),
        ),
    )

  def test_table_and_view_are_in_their_database(self):
    conversion = _convert(
        _database(),
        _dataset(description="Customer orders"),
        _dataset(urn=_VIEW, name="recent_orders", sub_type="View"),
    )

    self.assertEqual(conversion.problems, ())
    self.assertEqual(conversion.skipped, ())
    _, table, view = conversion.objects
    self.assertEqual(
        (table.level, table.name, table.native_type, table.parent_urn),
        ("table", "orders", "TABLE", _DATABASE),
    )
    self.assertEqual(table.description, "Customer orders")
    self.assertEqual(table.aspects, {"sql-access": {"dialect": "TiDB"}})
    self.assertEqual(
        (view.level, view.name, view.native_type, view.parent_urn),
        ("view", "recent_orders", "VIEW", _DATABASE),
    )
    self.assertEqual(view.aspects, {"sql-access": {"dialect": "TiDB"}})

  def test_view_definition_is_not_a_property(self):
    conversion = _convert(
        _database(),
        _dataset(
            urn=_VIEW,
            name="recent_orders",
            sub_type="View",
            customProperties={
                "is_view": "True",
                "view_definition": "CREATE VIEW `recent_orders` AS SELECT 1",
            },
        ),
    )

    self.assertEqual(conversion.objects[1].properties, {})

  def test_system_database_is_left_out_with_what_is_in_it(self):
    for name in (
        "INFORMATION_SCHEMA",
        "METRICS_SCHEMA",
        "PERFORMANCE_SCHEMA",
        "information_schema",
        "mysql",
        "sys",
    ):
      with self.subTest(name=name):
        conversion = _convert(
            _database(name),
            _dataset(name="TABLES", sub_type="View"),
        )

        self.assertEqual(conversion.objects, ())
        self.assertEqual(conversion.problems, ())
        self.assertEqual(
            conversion.skipped,
            (
                model.Skipped(_DATABASE, "system database"),
                model.Skipped(_TABLE, "object in a system database"),
            ),
        )

  def test_database_of_a_user_is_not_a_system_database(self):
    for name in ("test", "mysql_backup", "system"):
      with self.subTest(name=name):
        conversion = _convert(_database(name))

        self.assertEqual(conversion.skipped, ())
        self.assertEqual(conversion.objects[0].name, name)

  def test_entity_that_cannot_be_mapped_is_a_problem(self):
    schema = model.Entity(
        "urn:li:container:2c3d",
        "container",
        {
            "containerProperties": {"name": "public"},
            "subTypes": {"typeNames": ["Schema"]},
            "container": {"container": _DATABASE},
        },
    )
    cases = {
        # TiDB has no schemas.
        r"sub-types \['Schema'\]": (_database(), schema),
        # With `include_view_lineage` on, the extractor writes queries.
        "entities of type 'query' are not known": (
            model.Entity("urn:li:query:view_1", "query", {}),
        ),
        "has no schema": (
            _database(),
            model.Entity(
                _VIEW,
                "dataset",
                {
                    "datasetProperties": {"name": "recent_orders"},
                    "subTypes": {"typeNames": ["View"]},
                    "container": {"container": _DATABASE},
                },
            ),
        ),
        "names no container": (
            model.Entity(
                _TABLE,
                "dataset",
                {
                    "datasetProperties": {"name": "orders"},
                    "subTypes": {"typeNames": ["Table"]},
                },
            ),
        ),
    }
    for message, entities in cases.items():
      with self.subTest(message=message):
        conversion = _convert(*entities)

        self.assertEqual(len(conversion.problems), 1)
        self.assertRegex(conversion.problems[0].message, message)


class SchemaTest(unittest.TestCase):

  def test_metadata_types_of_the_types_that_the_extractor_reports(self):
    # Native type, DataHub's type class -> Knowledge Catalog type class. All
    # but the last are as recorded from TiDB 8.5.1; the last stands for a type
    # that DataHub does not know.
    cases = (
        ("TINYINT(1)", "NumberType", "NUMBER"),
        ("SMALLINT UNSIGNED", "NumberType", "NUMBER"),
        ("MEDIUMINT UNSIGNED", "NumberType", "NUMBER"),
        ("INTEGER", "NumberType", "NUMBER"),
        ("BIGINT UNSIGNED", "NumberType", "NUMBER"),
        ("DECIMAL(12, 2)", "NumberType", "NUMBER"),
        ("FLOAT", "NumberType", "NUMBER"),
        ("DOUBLE", "NumberType", "NUMBER"),
        ("YEAR(4)", "NullType", "NUMBER"),
        ("CHAR(12)", "StringType", "STRING"),
        ("VARCHAR(255)", "StringType", "STRING"),
        ("TINYTEXT", "StringType", "STRING"),
        ("LONGTEXT", "StringType", "STRING"),
        ("SET('vip','b2b','newsletter')", "StringType", "STRING"),
        ("ENUM('free','silver','gold')", "EnumType", "STRING"),
        ("BIT(8)", "BytesType", "BYTES"),
        ("BINARY(16)", "BytesType", "BYTES"),
        ("VARBINARY(64)", "BytesType", "BYTES"),
        ("LONGBLOB", "BytesType", "BYTES"),
        ("DATE", "DateType", "DATETIME"),
        ("TIME", "TimeType", "DATETIME"),
        ("DATETIME(6)", "TimeType", "DATETIME"),
        ("TIMESTAMP", "TimeType", "TIMESTAMP"),
        ("TIMESTAMP(6)", "TimeType", "TIMESTAMP"),
        ("JSON", "RecordType", "STRUCT"),
        ("UNKNOWNTYPE(3)", "NullType", "OTHER"),
    )
    for native_type, type_class, metadata_type in cases:
      with self.subTest(native_type=native_type):
        field = _field(_column("c", native_type, type_class))

        self.assertEqual(field.data_type, native_type)
        self.assertEqual(field.metadata_type, metadata_type)

  def test_mode_and_description_of_a_column(self):
    required = _field(_column("id", nullable=False, description="Order number"))
    nullable = _field(_column("note", "VARCHAR(500)", "StringType", True))

    self.assertEqual(required.mode, "REQUIRED")
    self.assertEqual(required.description, "Order number")
    self.assertEqual(nullable.mode, "NULLABLE")
    self.assertIsNone(nullable.description)

  def test_key_flag_of_a_column_marks_the_primary_key(self):
    conversion = _convert(
        _database(),
        _dataset(
            columns=[
                _column("id", isPartOfKey=True),
                _column("order_date", "DATE", "DateType", isPartOfKey=True),
                _column("note", "VARCHAR(500)", "StringType", True),
            ]
        ),
    )

    schema = conversion.objects[1].schema
    self.assertEqual(schema.primary_key, ("id", "order_date"))
    # The key is in the schema, not on the fields.
    self.assertEqual([field.annotations for field in schema.fields], [{}] * 3)


class RecipeTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.recipe = _tidb_recipe()
    self.config = self.recipe["source"]["config"]

  def assert_refused(self, message_pattern: str) -> errors.RefusalError:
    with self.assertRaisesRegex(errors.RefusalError, message_pattern) as raised:
      recipe_lib.check(self.recipe, _PROFILES)
    return raised.exception

  def test_recipe_of_the_golden_test_passes(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.profile.source_type, "tidb")
    self.assertEqual(checked.key, "shop-prod")

  def test_profile_gets_only_the_settings_it_names(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.settings, {"platform_instance": "shop-prod"})

  def test_recipe_must_switch_view_lineage_off(self):
    del self.config["include_view_lineage"]

    self.assert_refused(r"does not set source\.config\.include_view_lineage")

  def test_setting_with_which_the_extractor_writes_more_is_refused(self):
    for setting in (
        "include_view_lineage",
        "include_usage_statistics",
        "include_stored_procedures",
        "convert_urns_to_lowercase",
    ):
      with self.subTest(setting=setting):
        recipe = _tidb_recipe()
        recipe["source"]["config"][setting] = True

        with self.assertRaisesRegex(
            errors.RefusalError, rf"source\.config\.{setting} is True"
        ):
          recipe_lib.check(recipe, _PROFILES)

  def test_profiling_and_classification_are_refused(self):
    for block in ("profiling", "classification"):
      with self.subTest(block=block):
        recipe = _tidb_recipe()
        recipe["source"]["config"][block] = {"enabled": True}

        with self.assertRaisesRegex(
            errors.RefusalError, rf"source\.config\.{block}\.enabled is True"
        ):
          recipe_lib.check(recipe, _PROFILES)

  def test_domain_is_refused(self):
    self.config["domain"] = {"sales": {"allow": ["shop.*"]}}

    self.assert_refused(r"sets source\.config\.domain .*Remove the setting")

  def test_optional_settings_may_be_absent(self):
    for setting in ("include_usage_statistics", "profiling", "env"):
      del self.config[setting]

    recipe_lib.check(self.recipe, _PROFILES)

  def test_refusal_does_not_print_the_password(self):
    self.config["include_usage_statistics"] = True

    refusal = self.assert_refused("include_usage_statistics")

    self.assertNotIn("not-a-real-tidb-password", str(refusal))

  def test_profile_keeps_the_connection_settings_secret(self):
    secrets = redaction.secret_texts(self.recipe, _PROFILE)

    self.assertEqual(
        secrets,
        [
            "not-a-real-tidb-password",
            "tidb.example.com:4000",
            "tidb.example.com",
            "kc_reader",
            "4000",
        ],
    )


class RunTest(unittest.TestCase):
  """Whole runs on the recorded output, with stand-ins for what is outside."""

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.output = pathlib.Path(folder.name) / "kc_import.jsonl"
    self.lines: list[str] = []
    self.recipe = _tidb_recipe()
    self.records = _tidb_records()
    self.warnings: list[extraction.LogEntry] = []

  def run_connector(self) -> None:
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=_ENTRY_GROUP,
            output=self.output,
        ),
        testing_support.environment(
            self.recipe,
            testing_support.FakeDatahub(self.records, warnings=self.warnings),
            testing_support.google_cloud(),
            self.lines,
        ),
    )

  def entries(self) -> dict[str, dict[str, Any]]:
    """Runs the connector and returns the entries by entry ID."""
    self.run_connector()
    entries = {}
    for line in self.output.read_text(encoding="utf-8").splitlines():
      entry = json.loads(line)["entry"]
      entries[entry["name"].split("/entries/", 1)[1]] = entry
    return entries

  def assert_refused(self, message_pattern: str) -> errors.RefusalError:
    with self.assertRaisesRegex(errors.RefusalError, message_pattern) as raised:
      self.run_connector()
    self.assertFalse(self.output.exists())
    return raised.exception

  def test_import_file_equals_the_golden_file(self):
    self.run_connector()

    self.assertEqual(
        self.output.read_bytes(), _TIDB_GOLDEN.read_bytes()
    )
    self.assertIn(
        "extraction: 63 records for 12 entities, no failure", self.lines
    )
    self.assertIn(
        "extractor output not used: 12 x browsePathsV2, 12 x status, 3 x"
        " viewProperties",
        self.lines,
    )
    self.assertIn("conversion: 13 entries", self.lines)

  def test_golden_file_has_no_urn_and_no_name_of_the_extractor(self):
    text = _TIDB_GOLDEN.read_text(encoding="utf-8")

    self.assertNotIn("datahub", text.lower())
    self.assertNotIn("urn:li:", text)
    # The definition of a view names the user that created it.
    self.assertNotIn("DEFINER", text)

  def test_one_entry_for_each_object_of_the_server(self):
    entries = self.entries()

    self.assertEqual(
        {
            entry_id: entry["entryType"].rsplit("/", 1)[1]
            for entry_id, entry in entries.items()
        },
        {
            _ENTRIES: "database-instance",
            f"{_ENTRIES}/databases/analytics": "database-database",
            _SHOP: "database-database",
            f"{_ENTRIES}/databases/analytics/tables/daily_sales": (
                "database-table"
            ),
            f"{_SHOP}/tables/audit_log": "database-table",
            f"{_SHOP}/tables/customers": "database-table",
            f"{_SHOP}/tables/events.v2": "database-table",
            f"{_SHOP}/tables/order_items": "database-table",
            f"{_SHOP}/tables/orders": "database-table",
            f"{_SHOP}/tables/products": "database-table",
            f"{_ENTRIES}/databases/analytics/views/top_products": (
                "database-view"
            ),
            f"{_SHOP}/views/customer_totals": "database-view",
            f"{_SHOP}/views/recent_orders": "database-view",
        },
    )

  def test_fully_qualified_names_have_no_subtype(self):
    entries = self.entries()

    self.assertEqual(entries[_ENTRIES]["fullyQualifiedName"], "tidb:shop-prod")
    self.assertEqual(
        entries[_SHOP]["fullyQualifiedName"], "tidb:shop-prod.shop"
    )
    self.assertEqual(
        entries[f"{_SHOP}/tables/orders"]["fullyQualifiedName"],
        "tidb:shop-prod.shop.orders",
    )
    self.assertEqual(
        entries[f"{_SHOP}/views/recent_orders"]["fullyQualifiedName"],
        "tidb:shop-prod.shop.recent_orders",
    )
    self.assertEqual(
        entries[f"{_SHOP}/tables/events.v2"]["fullyQualifiedName"],
        "tidb:shop-prod.shop.`events.v2`",
    )

  def test_table_entry(self):
    entry = self.entries()[f"{_SHOP}/tables/orders"]

    self.assertEqual(
        {k: v for k, v in entry["entrySource"].items() if k != "ancestors"},
        {
            "system": "TIDB",
            "displayName": "orders",
            "resource": (
                "projects/example-project/instances/shop-prod/databases/shop"
                "/tables/orders"
            ),
            "description": "Customer orders, one row per order",
        },
    )
    self.assertEqual(
        entry["aspects"][_PROPERTIES_KEY]["data"],
        {
            "system": "TIDB",
            "nativeType": "TABLE",
            # The core counts the left-out fields of every schema.
            "properties": {"schema_fields_omitted": "0"},
        },
    )
    self.assertEqual(
        entry["aspects"][_SQL_ACCESS_KEY]["data"], {"dialect": "TiDB"}
    )
    fields = entry["aspects"][_SCHEMA_KEY]["data"]["fields"]
    self.assertEqual(
        [f["name"] for f in fields],
        [
            "id",
            "order_date",
            "customer_id",
            "status",
            "total",
            "placed_at",
            "shipping_window",
            "note",
        ],
    )
    self.assertEqual(
        fields[1],
        {
            "name": "order_date",
            "dataType": "DATE",
            "metadataType": "DATETIME",
            "mode": "REQUIRED",
            "description": "Calendar date of the order; partition key",
        },
    )

  def test_view_entry_has_a_schema_and_no_definition(self):
    entry = self.entries()[f"{_SHOP}/views/recent_orders"]

    self.assertEqual(
        entry["aspects"][_PROPERTIES_KEY]["data"],
        {
            "system": "TIDB",
            "nativeType": "VIEW",
            "properties": {"schema_fields_omitted": "0"},
        },
    )
    self.assertEqual(
        [
            (f["name"], f["metadataType"], f["mode"])
            for f in entry["aspects"][_SCHEMA_KEY]["data"]["fields"]
        ],
        [
            ("order_id", "NUMBER", "NULLABLE"),
            ("order_date", "DATETIME", "NULLABLE"),
            ("customer_email", "STRING", "NULLABLE"),
            ("status", "STRING", "NULLABLE"),
            ("total", "NUMBER", "NULLABLE"),
        ],
    )
    self.assertNotIn("description", entry["entrySource"])

  def test_column_that_knowledge_catalog_rejects_is_left_out_and_counted(self):
    entry = self.entries()[f"{_SHOP}/tables/events.v2"]

    self.assertEqual(
        [f["name"] for f in entry["aspects"][_SCHEMA_KEY]["data"]["fields"]],
        ["event_id", "event type", "payload", "occurred_at"],
    )
    self.assertEqual(
        entry["aspects"][_PROPERTIES_KEY]["data"]["properties"],
        {"schema_fields_omitted": "1 (user@domain)"},
    )

  def test_primary_keys_of_the_recorded_tables(self):
    entries = self.entries()

    keys = {
        entry_id.rsplit("/", 1)[1]: (
            entry["aspects"][_SCHEMA_KEY]["data"].get("primaryKey")
        )
        for entry_id, entry in entries.items()
        if _SCHEMA_KEY in entry["aspects"]
    }
    self.assertEqual(
        keys,
        {
            "daily_sales": {"fields": ["sales_date"]},
            "audit_log": {"fields": ["id"]},
            "customers": {"fields": ["id"]},
            # The column that is left out, `user@domain`, is not in the key.
            "events.v2": {"fields": ["event_id"]},
            "order_items": {"fields": ["order_id", "line_no"]},
            "orders": {"fields": ["id", "order_date"]},
            "products": {"fields": ["sku"]},
            # A view has no key.
            "top_products": None,
            "customer_totals": None,
            "recent_orders": None,
        },
    )

  def test_foreign_key_of_the_recorded_table_names_the_other_entry(self):
    entries = self.entries()

    self.assertEqual(
        entries[f"{_SHOP}/tables/order_items"]["aspects"][_SCHEMA_KEY]["data"][
            "foreignKeys"
        ],
        [{
            "name": "fk_order_items_sku",
            "referencedTable": (
                f"projects/{testing_support.PROJECT_NUMBER}/locations"
                f"/us-central1/entryGroups/tidb-shop-prod/entries/{_SHOP}"
                "/tables/products"
            ),
            "fieldMappings": [{"field": "sku", "referencedField": "sku"}],
        }],
    )
    with_foreign_keys = [
        entry_id
        for entry_id, entry in entries.items()
        if "foreignKeys" in entry["aspects"].get(_SCHEMA_KEY, {}).get(
            "data", {}
        )
    ]
    self.assertEqual(with_foreign_keys, [f"{_SHOP}/tables/order_items"])

  def test_foreign_key_to_a_table_that_the_recipe_filters_out(self):
    # As with `table_pattern.deny: ["^shop\\.products$"]`: the extractor then
    # writes no entity for `products`, and still the key that refers to it.
    self.records = [
        record for record in self.records if _urn(record) != _PRODUCTS_URN
    ]

    entry = self.entries()[f"{_SHOP}/tables/order_items"]

    self.assertNotIn("foreignKeys", entry["aspects"][_SCHEMA_KEY]["data"])
    self.assertEqual(
        entry["aspects"][_PROPERTIES_KEY]["data"]["properties"],
        {
            "foreign_keys_omitted": "1 (fk_order_items_sku)",
            "schema_fields_omitted": "0",
        },
    )

  def test_types_of_the_recorded_columns(self):
    entry = self.entries()[f"{_SHOP}/tables/products"]

    types = {
        f["name"]: (f["dataType"], f["metadataType"])
        for f in entry["aspects"][_SCHEMA_KEY]["data"]["fields"]
    }
    self.assertEqual(types["launch_year"], ("YEAR(4)", "NUMBER"))
    self.assertEqual(types["flags"], ("BIT(8)", "BYTES"))
    self.assertEqual(types["attributes"], ("JSON", "STRUCT"))
    self.assertEqual(types["price"], ("DECIMAL(12, 2)", "NUMBER"))

  def test_never_prints_the_connection_settings(self):
    self.run_connector()

    printed = "\n".join(self.lines)
    self.assertNotIn("not-a-real-tidb-password", printed)
    self.assertNotIn("kc_reader", printed)

  def test_warning_for_a_view_without_columns_stops_the_run(self):
    self.warnings = [
        extraction.LogEntry(
            None, "Unable to get schema for a view", ("shop.recent_orders",)
        )
    ]

    self.assert_refused("warning that is not known to be harmless")

  def test_output_of_another_server_is_refused(self):
    self.recipe["source"]["config"]["platform_instance"] = "other-prod"

    self.assert_refused("12 entities that are not of platform")


class TidbRecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "tidb.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_the_recipe_check(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertEqual(checked.key, "shop-prod")

  def test_template_sets_every_setting_the_profile_reads(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_has_no_sink_no_transformers_and_no_credential(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertEqual(self.config["host_port"], "${TIDB_HOST}:4000")
    self.assertEqual(self.config["username"], "${TIDB_USERNAME}")
    self.assertEqual(self.config["password"], "${TIDB_PASSWORD}")
    # A connection URL would hold the password.
    self.assertNotIn("sqlalchemy_uri", self.config)

  def test_template_enables_tls_by_default(self):
    self.assertEqual(
        self.config["options"]["connect_args"],
        {"ssl": {"ca": "/path/to/ca.pem"}},
    )

  def test_template_switches_off_what_the_connector_does_not_import(self):
    self.assertIs(self.config["include_view_lineage"], False)
    self.assertIs(self.config["include_usage_statistics"], False)
    self.assertIs(self.config["profiling"]["enabled"], False)
    self.assertIs(self.config["stateful_ingestion"]["enabled"], False)

  def test_template_keeps_the_extractor_out_of_the_system_databases(self):
    self.assertEqual(
        self.config["database_pattern"]["deny"],
        [
            "^INFORMATION_SCHEMA$",
            "^METRICS_SCHEMA$",
            "^PERFORMANCE_SCHEMA$",
            "^mysql$",
            "^sys$",
        ],
    )

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn("A recipe tells the extractor how to reach TiDB", self.text)

  def test_golden_test_uses_the_settings_of_the_template(self):
    fixture = _tidb_recipe()["source"]["config"]

    for setting in (
        *profiles.by_source_type()["tidb"].recipe_settings,
        "env",
        "include_tables",
        "include_views",
        "include_view_lineage",
        "include_usage_statistics",
        "profiling",
        "stateful_ingestion",
    ):
      with self.subTest(setting=setting):
        self.assertEqual(fixture[setting], self.config[setting])


if __name__ == "__main__":
  unittest.main()
