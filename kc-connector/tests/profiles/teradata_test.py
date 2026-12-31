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

"""Tests of the Teradata profile.

The golden test converts DataHub output recorded from a live Teradata Vantage
Express 20.00.31.88 system (databases `valumart_finance`, `valumart_sales`, and
`zz_edge` with tables, views, composite primary keys, Unicode and delimited
names, and full Teradata type coverage) with acryl-datahub 1.7.0.17 and
compares the import file byte for byte.

The unit tests construct entities to cover hierarchy mapping, entry resources,
FQN generation, Teradata type rules, system-database skipping, view-SQL
omission, recipe rules, secret redaction, recipe template validation, and
offline run warning gating.
"""

from collections.abc import Mapping, Sequence
import copy
import json
import pathlib
import tempfile
from typing import Any
import unittest

import yaml

import kc_connector
from kc_connector import profiles
from kc_connector.categories import database
from kc_connector.core import errors
from kc_connector.core import extraction
from kc_connector.core import gcp
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.core import run as run_lib
from kc_connector.profiles import teradata
from tests import testing_support

_PROFILE = teradata.TeradataProfile()
_PROFILES = profiles.by_source_type()
_KEY = "warehouse-prod"
_SETTINGS = {"platform_instance": _KEY}
_ENTRIES = f"instance/{_KEY}"
_PROPERTIES_KEY = "dataplex-connector-types.global.source-metadata"
_SCHEMA_KEY = "dataplex-types.global.schema"
_SQL_ACCESS_KEY = "dataplex-types.global.sql-access"

_TESTDATA = pathlib.Path(__file__).resolve().parent.parent / "testdata" / "teradata"
_TERADATA_OUTPUT = _TESTDATA / "datahub_output.json"
_TERADATA_GOLDEN = _TESTDATA / "kc_import.golden.jsonl"
_RECIPES = pathlib.Path(kc_connector.__path__[0]) / "recipes"
_ENTRY_GROUP = gcp.EntryGroup(
    testing_support.PROJECT, "us-central1", "teradata-warehouse-prod"
)

_TERADATA_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "teradata",
        "config": {
            "host_port": "teradata.example.com:1025",
            "username": "kc_reader",
            "password": "not-a-real-teradata-password",
            "options": {
                "connect_args": {
                    "sslmode": "verify-full",
                    "sslca": "/path/to/teradata-ca.pem",
                    "encryptdata": True,
                }
            },
            "platform_instance": "warehouse-prod",
            "env": "PROD",
            "include_tables": True,
            "include_views": True,
            "include_view_lineage": False,
            "include_view_column_lineage": False,
            "include_table_lineage": False,
            "include_usage_statistics": False,
            "extract_ownership": False,
            "profiling": {"enabled": False},
            "stateful_ingestion": {"enabled": False},
        },
    },
    "pipeline_name": "kc-teradata-warehouse-prod",
}

_DB_URN = "urn:li:container:db-sales"
_TABLE_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:teradata,"
    "warehouse-prod.sales.store_sales,PROD)"
)
_VIEW_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:teradata,"
    "warehouse-prod.sales.v_store_sales,PROD)"
)
_INSTANCE_ASPECT = testing_support.instance_aspect("teradata", _KEY)


def _teradata_recipe() -> dict[str, Any]:
  return copy.deepcopy(dict(_TERADATA_RECIPE))


def _column(
    name: str = "id",
    native_type: str = "BIGINT",
    type_class: str = "NumberType",
    nullable: bool = False,
    **extra: Any,
) -> dict[str, Any]:
  col: dict[str, Any] = {
      "fieldPath": name,
      "nullable": nullable,
      "type": {"type": {f"com.linkedin.pegasus2avro.schema.{type_class}": {}}},
      "nativeDataType": native_type,
      "recursive": False,
      "isPartOfKey": False,
  }
  col.update(extra)
  return col


def _database(name: str = "sales", urn: str = _DB_URN) -> model.Entity:
  return model.Entity(
      urn,
      "container",
      {
          "containerProperties": {"name": name},
          "subTypes": {"typeNames": ["Database"]},
          "dataPlatformInstance": _INSTANCE_ASPECT,
      },
  )


def _dataset(
    urn: str = _TABLE_URN,
    name: str = "store_sales",
    parent: str = _DB_URN,
    sub_type: str = "Table",
    columns: Sequence[Mapping[str, Any]] | None = None,
    **aspects: Any,
) -> model.Entity:
  aspects.setdefault("datasetProperties", {"name": name})
  aspects.setdefault("subTypes", {"typeNames": [sub_type]})
  aspects.setdefault("container", {"container": parent})
  aspects.setdefault("dataPlatformInstance", _INSTANCE_ASPECT)
  aspects.setdefault(
      "schemaMetadata",
      {"fields": [_column()] if columns is None else list(columns)},
  )
  return model.Entity(urn, "dataset", aspects)


class RegistrationAndTopLevelTest(unittest.TestCase):

  def test_registered_under_teradata(self):
    self.assertIsInstance(_PROFILES["teradata"], teradata.TeradataProfile)

  def test_instance_from_recipe(self):
    top = _PROFILE.top_level(_KEY, _SETTINGS)

    self.assertEqual(
        top,
        model.SourceObject(
            level=database.INSTANCE,
            name=_KEY,
            native_type="SERVER",
            properties={},
        ),
    )
    self.assertTrue(_PROFILE.resource_with_project)
    self.assertEqual(
        _PROFILE.levels,
        (
            database.INSTANCE,
            database.DATABASE,
            database.TABLE,
            database.VIEW,
        ),
    )


class TypeMappingAndSystemDatabasesTest(unittest.TestCase):

  def test_maps_teradata_native_types(self):
    table = _dataset(
        columns=[
            _column("c_ts", "TIMESTAMP(6) WITH TIME ZONE", "TimeType"),
            _column("c_time", "TIME(6)", "TimeType"),
            _column("c_interval", "INTERVAL DAY(2) TO SECOND(6)", "TimeType"),
            _column("c_period", "PERIOD(DATE) FORMAT 'YY/MM/DD'", "TimeType"),
            _column("c_json", "JSON(2000) INLINE LENGTH 2000", "BytesType"),
            _column("c_xml", "XML(2097088000) INLINE LENGTH 4046", "BytesType"),
            _column("c_geom", "ST_GEOMETRY(16776192)", "BytesType"),
            _column("c_mbr", "MBR", "BytesType"),
            _column("c_mbb", "MBB", "BytesType"),
            _column("c_blob", "BLOB(1048576)", "BytesType"),
            _column("c_dec", "DECIMAL(18, 2)", "NumberType"),
            _column("c_date", "DATE", "DateType"),
        ]
    )
    conversion = _PROFILE.convert([_database(), table], _SETTINGS)

    by_level = {obj.level: obj for obj in conversion.objects}
    fields = {
        f.name: f.metadata_type for f in by_level[database.TABLE].schema.fields
    }
    self.assertEqual(
        fields,
        {
            "c_ts": "TIMESTAMP",
            "c_time": "DATETIME",
            "c_interval": "OTHER",
            "c_period": "RANGE",
            "c_json": "STRUCT",
            "c_xml": "STRING",
            "c_geom": "GEOSPATIAL",
            "c_mbr": "GEOSPATIAL",
            "c_mbb": "GEOSPATIAL",
            "c_blob": "BYTES",
            "c_dec": "NUMBER",
            "c_date": "DATETIME",
        },
    )

  def test_skips_teradata_system_databases_and_their_children(self):
    dbc_urn = "urn:li:container:db-dbc"
    sys_cal_urn = "urn:li:container:db-syscal"
    dbc_table = _dataset(
        urn=(
            "urn:li:dataset:(urn:li:dataPlatform:teradata,"
            "warehouse-prod.DBC.TablesV,PROD)"
        ),
        name="TablesV",
        parent=dbc_urn,
    )
    sys_view = _dataset(
        urn=(
            "urn:li:dataset:(urn:li:dataPlatform:teradata,"
            "warehouse-prod.Sys_Calendar.Calendar,PROD)"
        ),
        name="Calendar",
        parent=sys_cal_urn,
        sub_type="View",
    )
    conversion = _PROFILE.convert(
        [
            _database("DBC", dbc_urn),
            _database("Sys_Calendar", sys_cal_urn),
            _database("sales", _DB_URN),
            dbc_table,
            sys_view,
            _dataset(),
        ],
        _SETTINGS,
    )

    self.assertEqual(
        [(o.level, o.name) for o in conversion.objects],
        [(database.DATABASE, "sales"), (database.TABLE, "store_sales")],
    )

  def test_omits_view_sql_and_sets_teradata_dialect(self):
    sentinel = "SECRET_VIEW_SQL_TOKEN_DO_NOT_IMPORT"
    view = _dataset(
        urn=_VIEW_URN,
        name="v_store_sales",
        sub_type="View",
        viewProperties={
            "materialized": False,
            "viewLanguage": "SQL",
            "viewLogic": (
                f"REPLACE VIEW sales.v_store_sales AS SELECT '{sentinel}'"
            ),
        },
    )
    conversion = _PROFILE.convert([_database(), view], _SETTINGS)

    view_obj = [o for o in conversion.objects if o.level == database.VIEW][0]
    self.assertEqual(view_obj.native_type, "VIEW")
    self.assertEqual(view_obj.aspects["sql-access"], {"dialect": "Teradata"})
    self.assertNotIn(sentinel, str(view_obj))


class RecipeAndRedactionTest(unittest.TestCase):

  def test_rejects_forbidden_recipe_settings(self):
    for setting, bad_value in (
        ("include_view_lineage", True),
        ("include_view_column_lineage", True),
        ("include_table_lineage", True),
        ("include_historical_lineage", True),
        ("include_usage_statistics", True),
        ("extract_ownership", True),
        ("profiling", {"enabled": True}),
        ("stateful_ingestion", {"enabled": True}),
        ("convert_urns_to_lowercase", True),
    ):
      with self.subTest(setting=setting):
        recipe = _teradata_recipe()
        recipe["source"]["config"][setting] = bad_value
        with self.assertRaises(errors.RefusalError):
          recipe_lib.check(recipe, _PROFILES)

  def test_requires_include_view_lineage_explicitly_false(self):
    recipe = _teradata_recipe()
    del recipe["source"]["config"]["include_view_lineage"]
    with self.assertRaises(errors.RefusalError):
      recipe_lib.check(recipe, _PROFILES)

  def test_profile_keeps_the_connection_settings_secret(self):
    secrets = redaction.secret_texts(_teradata_recipe(), _PROFILE)
    self.assertIn("not-a-real-teradata-password", secrets)
    self.assertIn("teradata.example.com:1025", secrets)
    self.assertIn("teradata.example.com", secrets)
    self.assertIn("kc_reader", secrets)
    self.assertIn("/path/to/teradata-ca.pem", secrets)
    self.assertNotIn("true", secrets)
    self.assertNotIn(_KEY, secrets)
    self.assertNotIn("PROD", secrets)


class TeradataRecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "teradata.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_the_recipe_check(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)
    self.assertEqual(checked.key, "warehouse-prod")
    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_sets_every_setting_that_a_rule_requires(self):
    required = [rule.setting for rule in _PROFILE.recipe_rules if rule.required]
    self.assertCountEqual(required, ["include_view_lineage"])
    for setting in required:
      with self.subTest(setting=setting):
        self.assertIs(self.config[setting], False)

  def test_template_enables_tls_by_default(self):
    self.assertEqual(
        self.config["options"],
        {
            "connect_args": {
                "sslmode": "verify-full",
                "sslca": "/path/to/teradata-ca.pem",
                "encryptdata": True,
            }
        },
    )

  def test_template_has_no_sink_no_transformers_and_no_credential(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertNotIn("sqlalchemy_uri", self.config)
    self.assertEqual(self.config["host_port"], "${TERADATA_HOST}:1025")
    self.assertEqual(self.config["username"], "${TERADATA_USERNAME}")
    self.assertEqual(self.config["password"], "${TERADATA_PASSWORD}")
    self.assertIn("^DBC$", self.config["database_pattern"]["deny"])
    self.assertIn("^Default$", self.config["database_pattern"]["deny"])
    self.assertIn("^TD_OTFDB$", self.config["database_pattern"]["deny"])
    self.assertNotIn("datahub", self.text.lower())

  def test_fixture_recipe_matches_the_settings_of_the_template(self):
    fixture = _teradata_recipe()["source"]["config"]
    for setting in (
        *_PROFILE.recipe_settings,
        "options",
        "env",
        "include_tables",
        "include_views",
        "include_view_lineage",
        "include_view_column_lineage",
        "include_table_lineage",
        "include_usage_statistics",
        "extract_ownership",
        "profiling",
        "stateful_ingestion",
    ):
      with self.subTest(setting=setting):
        self.assertEqual(fixture[setting], self.config[setting])


class GoldenAndWholeRunTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.output = pathlib.Path(folder.name) / "kc_import.jsonl"
    self.lines: list[str] = []
    self.recipe = _teradata_recipe()
    self.records = testing_support.records_of(_TERADATA_OUTPUT)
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
    self.run_connector()
    result = {}
    for line in self.output.read_text(encoding="utf-8").splitlines():
      entry = json.loads(line)["entry"]
      entry_id = entry["name"].split("/entries/", 1)[1]
      result[entry_id] = entry
    return result

  def test_golden_import_file_matches_byte_for_byte(self):
    self.run_connector()

    actual = self.output.read_text(encoding="utf-8")
    expected = _TERADATA_GOLDEN.read_text(encoding="utf-8")
    self.assertEqual(actual, expected)
    self.assertNotIn("urn:li:", actual)
    self.assertNotIn("datahub", actual.lower())

  def test_entries_have_project_prefixed_resource_and_teradata_fqn(self):
    entries = self.entries()

    self.assertEqual(len(entries), 13)
    for entry in entries.values():
      self.assertEqual(entry["entrySource"]["system"], "TERADATA")
      self.assertTrue(
          entry["entrySource"]["resource"].startswith(
              f"projects/{testing_support.PROJECT}/instances/{_KEY}"
          ),
          entry["entrySource"]["resource"],
      )
      self.assertTrue(
          entry["fullyQualifiedName"].startswith(f"teradata:{_KEY}"),
          entry["fullyQualifiedName"],
      )

  def test_unicode_and_delimited_names_are_preserved(self):
    entry = self.entries()[
        f"{_ENTRIES}/databases/zz_edge/tables/caf~C3~A9_ventes"
    ]

    self.assertEqual(entry["entrySource"]["displayName"], "café_ventes")
    self.assertEqual(
        entry["fullyQualifiedName"],
        "teradata:warehouse-prod.zz_edge.café_ventes",
    )
    self.assertEqual(
        [f["name"] for f in entry["aspects"][_SCHEMA_KEY]["data"]["fields"]],
        ["id", "col with space", "col.with.dot", "日本_col"],
    )

  def test_composite_primary_keys_on_recorded_tables(self):
    entries = self.entries()

    self.assertEqual(
        entries[f"{_ENTRIES}/databases/valumart_sales/tables/store_sales"][
            "aspects"
        ][_SCHEMA_KEY]["data"]["primaryKey"],
        {"fields": ["ss_item_sk", "ss_ticket_number"]},
    )
    self.assertEqual(
        entries[f"{_ENTRIES}/databases/valumart_finance/tables/material_ledger"][
            "aspects"
        ][_SCHEMA_KEY]["data"]["primaryKey"],
        {"fields": ["item_sk", "store_sk", "period"]},
    )
    self.assertNotIn(
        "primaryKey",
        entries[
            f"{_ENTRIES}/databases/valumart_sales/views/v_store_sales_by_item"
        ]["aspects"][_SCHEMA_KEY]["data"],
    )

  def test_warning_stops_the_run(self):
    self.warnings = [
        extraction.LogEntry(
            None, "View processing error", ("sales.v_broken",)
        )
    ]
    with self.assertRaisesRegex(
        errors.RefusalError, "warning that is not known to be harmless"
    ):
      self.run_connector()
    self.assertFalse(self.output.exists())

  def test_never_prints_credentials(self):
    self.run_connector()
    printed = "\n".join(self.lines)
    self.assertNotIn("not-a-real-teradata-password", printed)
    self.assertNotIn("kc_reader", printed)
    self.assertNotIn("teradata.example.com", printed)


if __name__ == "__main__":
  unittest.main()
