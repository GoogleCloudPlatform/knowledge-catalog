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

"""Tests of the Vertica profile.

They cover hierarchy mapping, entry resources, FQN generation, Vertica type
rules, system-schema skipping, view-SQL omission, recipe rules, secret
redaction, and end-to-end offline run behavior.
"""

from collections.abc import Mapping, Sequence
import json
import pathlib
import tempfile
from typing import Any
import copy
import unittest

import yaml

import kc_connector

from kc_connector import profiles
from kc_connector.categories import database
from kc_connector.core import convert as convert_lib
from kc_connector.core import entities as entities_lib
from kc_connector.core import errors
from kc_connector.core import extraction
from kc_connector.core import gcp
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.core import run as run_lib
from kc_connector.profiles import vertica
from tests import testing_support

_VERTICA_ENTRY_GROUP = gcp.EntryGroup(
    testing_support.PROJECT, "us-central1", "vertica-analytics-prod"
)
_VERTICA_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "vertica",
        "config": {
            "host_port": "vertica.example.com:5433",
            "scheme": "vertica+vertica_python",
            "database": "analytics",
            "username": "dh_ingest",
            "password": "not-a-real-vertica-password",
            "options": {
                "connect_args": {
                    "tlsmode": "verify-full",
                    "cafile": "/path/to/vertica-ca.pem",
                }
            },
            "platform_instance": "analytics-prod",
            "env": "PROD",
            "include_tables": True,
            "include_views": True,
            "schema_pattern": {
                "allow": [".*"],
                "deny": [
                    "^v_catalog$",
                    "^v_func$",
                    "^v_internal$",
                    "^v_monitor$",
                    "^v_txtindex$",
                ],
                "ignoreCase": False,
            },
            "include_projections": False,
            "include_models": False,
            "include_view_lineage": False,
            "include_projection_lineage": False,
            "convert_urns_to_lowercase": False,
            "profiling": {"enabled": False},
            "classification": {"enabled": False},
            "stateful_ingestion": {"enabled": False},
        },
    },
    "pipeline_name": "kc-vertica-analytics-prod",
}


def _vertica_recipe() -> dict[str, Any]:
  """Returns a copy of the Vertica recipe that a test may change."""
  return copy.deepcopy(dict(_VERTICA_RECIPE))


_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"

_PROFILE = vertica.VerticaProfile()
_PROFILES = profiles.by_source_type()
_KEY = "analytics-prod"
_SETTINGS = {"platform_instance": _KEY}
_DB_URN = "urn:li:container:db-analytics"
_SCHEMA_URN = "urn:li:container:schema-sales"
_TABLE_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:vertica,"
    "analytics-prod.analytics.sales.store_sales,PROD)"
)
_VIEW_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:vertica,"
    "analytics-prod.analytics.sales.stg_customer,PROD)"
)
_INSTANCE_ASPECT = testing_support.instance_aspect("vertica", _KEY)


def _column(
    name: str = "sale_id",
    native_type: str = "INTEGER",
    type_class: str = "NumberType",
    nullable: bool = False,
    **extra: Any,
) -> dict[str, Any]:
  col: dict[str, Any] = {
      "fieldPath": name,
      "nullable": nullable,
      "type": {"type": {f"com.linkedin.schema.{type_class}": {}}},
      "nativeDataType": native_type,
      "recursive": False,
      "isPartOfKey": False,
  }
  col.update(extra)
  return col


def _container(
    urn: str,
    name: str,
    sub_type: str,
    parent: str | None = None,
    **aspects: Any,
) -> model.Entity:
  aspects.setdefault("containerProperties", {"name": name})
  aspects.setdefault("subTypes", {"typeNames": [sub_type]})
  aspects.setdefault("dataPlatformInstance", _INSTANCE_ASPECT)
  if parent is not None:
    aspects.setdefault("container", {"container": parent})
  return model.Entity(urn, "container", aspects)


def _dataset(
    urn: str = _TABLE_URN,
    name: str = "store_sales",
    parent: str = _SCHEMA_URN,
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


def _records_for(items: Sequence[model.Entity]) -> list[dict[str, Any]]:
  """Turns test entities into file-sink records for whole-run tests."""
  records = []
  for entity in items:
    for aspect_name, aspect in entity.aspects.items():
      records.append(testing_support.record(entity.urn, aspect_name, aspect))
  return records


class RegistrationAndTopLevelTest(unittest.TestCase):

  def test_registered_under_vertica(self):
    self.assertIsInstance(_PROFILES["vertica"], vertica.VerticaProfile)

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

  def test_resource_with_project_enabled(self):
    self.assertTrue(_PROFILE.resource_with_project)


class ConvertAndImportItemsTest(unittest.TestCase):

  def _hierarchy(self) -> list[model.Entity]:
    return [
        _container(
            _DB_URN,
            "analytics",
            "Database",
            containerProperties={
                "name": "analytics",
                "customProperties": {
                    "cluster_type": "Enterprise",
                    "cluster_size": "75 GB",
                },
            },
        ),
        _container(_SCHEMA_URN, "sales", "Schema", parent=_DB_URN),
        _dataset(
            _TABLE_URN,
            "store_sales",
            parent=_SCHEMA_URN,
            sub_type="Table",
            datasetProperties={
                "name": "store_sales",
                "description": "Retail store sales facts.",
            },
            columns=[
                _column("sale_id", "INTEGER", "NumberType", False, isPartOfKey=True),
                _column("amount", "NUMERIC(15, 2)", "NumberType", True),
                _column("is_return", "BOOLEAN", "BooleanType", False),
                _column("sku", "VARCHAR(64)", "StringType", True),
                _column("raw_payload", "BLOB", "BytesType", True),
                _column("sale_date", "DATE", "DateType", False),
                _column(
                    "created_at",
                    "TIMESTAMP WITH TIME ZONE",
                    "TimeType",
                    True,
                ),
            ],
            ownership={
                "owners": [{"owner": "urn:li:corpuser:dbadmin", "type": "DATAOWNER"}]
            },
        ),
        _dataset(
            _VIEW_URN,
            "stg_customer",
            parent=_SCHEMA_URN,
            sub_type="View",
            datasetProperties={
                "name": "stg_customer",
                "customProperties": {
                    "is_view": "True",
                    "view_definition": (
                        "SELECT SECRET_VIEW_SQL_TOKEN_DO_NOT_IMPORT FROM sales.store_sales"
                    ),
                },
            },
            viewProperties={
                "materialized": False,
                "viewLogic": (
                    "SELECT SECRET_VIEW_SQL_TOKEN_DO_NOT_IMPORT FROM sales.store_sales"
                ),
                "viewLanguage": "SQL",
            },
            columns=[
                _column("customer_id", "INTEGER", "NumberType", True),
            ],
        ),
    ]

  def test_converts_hierarchy_types_keys_and_omits_view_sql(self):
    converted = convert_lib.convert(
        _PROFILE,
        _KEY,
        _SETTINGS,
        entities_lib.DatahubOutput(tuple(self._hierarchy()), 0, 0, None, None),
        allow_empty=False,
    )
    items = import_items.build(
        _PROFILE,
        converted,
        import_items.Target(
            testing_support.PROJECT_NUMBER,
            "us-central1",
            "vertica-analytics-prod",
            project_id=testing_support.PROJECT,
        ),
    )
    by_id = {
        import_items.entry_id_from_name(item["entry"]["name"]): item["entry"]
        for item in items
    }
    self.assertEqual(
        set(by_id),
        {
            "instance/analytics-prod",
            "instance/analytics-prod/databases/analytics",
            "instance/analytics-prod/databases/analytics/schemas/sales",
            "instance/analytics-prod/databases/analytics/schemas/sales/tables/store_sales",
            "instance/analytics-prod/databases/analytics/schemas/sales/views/stg_customer",
        },
    )

    # Check project-prefixed entrySource.resource and FQNs across all levels.
    expected_resources = {
        "instance/analytics-prod": (
            f"projects/{testing_support.PROJECT}/instances/analytics-prod"
        ),
        "instance/analytics-prod/databases/analytics": (
            f"projects/{testing_support.PROJECT}/instances/analytics-prod"
            "/databases/analytics"
        ),
        "instance/analytics-prod/databases/analytics/schemas/sales": (
            f"projects/{testing_support.PROJECT}/instances/analytics-prod"
            "/databases/analytics/schemas/sales"
        ),
        "instance/analytics-prod/databases/analytics/schemas/sales/tables/store_sales": (
            f"projects/{testing_support.PROJECT}/instances/analytics-prod"
            "/databases/analytics/schemas/sales/tables/store_sales"
        ),
        "instance/analytics-prod/databases/analytics/schemas/sales/views/stg_customer": (
            f"projects/{testing_support.PROJECT}/instances/analytics-prod"
            "/databases/analytics/schemas/sales/views/stg_customer"
        ),
    }
    for entry_id, expected_res in expected_resources.items():
      entry = by_id[entry_id]
      self.assertEqual(entry["entrySource"]["resource"], expected_res)
      self.assertEqual(entry["entrySource"]["system"], "VERTICA")

    self.assertEqual(
        by_id["instance/analytics-prod"]["fullyQualifiedName"],
        "vertica:analytics-prod",
    )
    self.assertEqual(
        by_id["instance/analytics-prod/databases/analytics/schemas/sales/tables/store_sales"][
            "fullyQualifiedName"
        ],
        "vertica:analytics-prod.analytics.sales.store_sales",
    )
    self.assertEqual(
        by_id["instance/analytics-prod/databases/analytics/schemas/sales/views/stg_customer"][
            "fullyQualifiedName"
        ],
        "vertica:analytics-prod.analytics.sales.stg_customer",
    )

    # Check table schema types, PK, and sql-access dialect.
    table = by_id[
        "instance/analytics-prod/databases/analytics/schemas/sales/tables/store_sales"
    ]
    schema = table["aspects"]["dataplex-types.global.schema"]["data"]
    self.assertEqual(schema["primaryKey"], {"fields": ["sale_id"]})
    by_col = {f["name"]: f["metadataType"] for f in schema["fields"]}
    self.assertEqual(
        by_col,
        {
            "sale_id": "NUMBER",
            "amount": "NUMBER",
            "is_return": "BOOLEAN",
            "sku": "STRING",
            "raw_payload": "STRING",
            "sale_date": "DATETIME",
            "created_at": "DATETIME",
        },
    )
    sql_access = table["aspects"]["dataplex-types.global.sql-access"]["data"]
    self.assertEqual(sql_access, {"dialect": "Vertica"})

    # Zero view-SQL, urn:li:, or datahub leaks anywhere in serialized JSONL.
    serialized = "\n".join(json.dumps(item) for item in items)
    self.assertNotIn("SECRET_VIEW_SQL_TOKEN_DO_NOT_IMPORT", serialized)
    self.assertNotIn("urn:li:", serialized)
    self.assertNotIn("datahub", serialized.lower())

  def test_system_schemas_and_children_are_skipped_defensively(self):
    sys_schema_urn = "urn:li:container:schema-v_catalog"
    sys_table_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:vertica,"
        "analytics-prod.analytics.v_catalog.tables,PROD)"
    )
    entities = [
        _container(_DB_URN, "analytics", "Database"),
        _container(sys_schema_urn, "v_catalog", "Schema", parent=_DB_URN),
        _dataset(sys_table_urn, "tables", parent=sys_schema_urn),
        _container(_SCHEMA_URN, "public", "Schema", parent=_DB_URN),
    ]

    conversion = _PROFILE.convert(entities, _SETTINGS)

    self.assertEqual(conversion.problems, ())
    self.assertEqual(len(conversion.skipped), 2)
    self.assertEqual(
        [obj.name for obj in conversion.objects], ["analytics", "public"]
    )

  def test_projection_and_ml_model_datasets_are_reported_as_problems(self):
    proj_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:vertica,"
        "analytics-prod.analytics.sales.store_sales_super,PROD)"
    )
    entities = [
        _container(_DB_URN, "analytics", "Database"),
        _container(_SCHEMA_URN, "sales", "Schema", parent=_DB_URN),
        _dataset(proj_urn, "store_sales_super", sub_type="Projections"),
    ]

    conversion = _PROFILE.convert(entities, _SETTINGS)

    self.assertEqual(len(conversion.problems), 1)
    self.assertEqual(conversion.problems[0].urn, proj_urn)


class RecipeRulesAndRedactionTest(unittest.TestCase):

  def test_required_flags_must_be_false(self):
    for setting in (
        "include_projections",
        "include_models",
        "include_view_lineage",
        "include_projection_lineage",
    ):
      with self.subTest(setting=setting):
        recipe = _vertica_recipe()
        recipe["source"]["config"][setting] = True
        with self.assertRaises(errors.RefusalError):
          recipe_lib.check(recipe, _PROFILES)

  def test_credentials_are_redacted(self):
    recipe = _vertica_recipe()
    secrets = redaction.secret_texts(recipe, _PROFILE)
    redacted = redaction.redact(
        "failed connecting dh_ingest:not-a-real-vertica-password@"
        "vertica.example.com:5433 for analytics-prod",
        secrets,
    )

    self.assertNotIn("not-a-real-vertica-password", redacted)
    self.assertNotIn("dh_ingest", redacted)
    self.assertNotIn("vertica.example.com", redacted)
    self.assertIn("analytics-prod", redacted)


class OfflineRunTest(unittest.TestCase):

  def test_dry_run_produces_jsonl_and_stops_on_warning(self):
    recipe = _vertica_recipe()
    records = _records_for([
        _container(_DB_URN, "analytics", "Database"),
        _container(_SCHEMA_URN, "sales", "Schema", parent=_DB_URN),
        _dataset(_TABLE_URN, "store_sales", parent=_SCHEMA_URN),
    ])
    lines: list[str] = []
    datahub = testing_support.FakeDatahub(records)
    env = testing_support.environment(
        recipe, datahub, testing_support.google_cloud(), lines
    )

    with tempfile.TemporaryDirectory() as tmp:
      out_file = pathlib.Path(tmp) / "out.jsonl"
      run_lib.run(
          run_lib.Options(
              recipe=pathlib.Path("recipe.yaml"),
              entry_group=_VERTICA_ENTRY_GROUP,
              output=out_file,
          ),
          env,
      )
      written = [
          json.loads(line)
          for line in out_file.read_text(encoding="utf-8").splitlines()
      ]
      self.assertEqual(len(written), 4)

    # Any extractor warning must refuse the run.
    warn_datahub = testing_support.FakeDatahub(
        records,
        warnings=(
            extraction.LogEntry(
                title="unable to get column information",
                message="unable to get column information due to an error -> 'GEOGRAPHY'",
                contexts=("analytics.sales.type_coverage",),
            ),
        ),
    )
    warn_env = testing_support.environment(
        recipe, warn_datahub, testing_support.google_cloud(), []
    )
    with tempfile.TemporaryDirectory() as tmp:
      out_file = pathlib.Path(tmp) / "warn.jsonl"
      with self.assertRaises(errors.RefusalError):
        run_lib.run(
            run_lib.Options(
                recipe=pathlib.Path("recipe.yaml"),
                entry_group=_VERTICA_ENTRY_GROUP,
                output=out_file,
            ),
            warn_env,
        )



class VerticaRecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "vertica.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_the_recipe_check(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertEqual(checked.key, "analytics-prod")

  def test_template_sets_every_setting_the_profile_reads(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_sets_every_setting_that_a_rule_requires(self):
    rules = profiles.by_source_type()["vertica"].recipe_rules
    required = [rule.setting for rule in rules if rule.required]

    self.assertCountEqual(
        required,
        [
            "include_projections",
            "include_models",
            "include_view_lineage",
            "include_projection_lineage",
        ],
    )
    for setting in required:
      with self.subTest(setting=setting):
        self.assertIs(self.config[setting], False)

  def test_template_has_no_sink_no_transformers_and_no_credential(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertEqual(self.config["host_port"], "${VERTICA_HOST}")
    self.assertEqual(self.config["username"], "${VERTICA_USER}")
    self.assertEqual(self.config["password"], "${VERTICA_PASSWORD}")
    self.assertEqual(
        self.config["options"],
        {
            "connect_args": {
                "tlsmode": "verify-full",
                "cafile": "/path/to/vertica-ca.pem",
            }
        },
    )
    self.assertEqual(self.config["scheme"], "vertica+vertica_python")
    self.assertEqual(
        self.config["schema_pattern"]["deny"],
        [
            "^v_catalog$",
            "^v_func$",
            "^v_internal$",
            "^v_monitor$",
            "^v_txtindex$",
        ],
    )
    self.assertIs(self.config["schema_pattern"]["ignoreCase"], False)

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn(
        "A recipe tells the extractor how to reach Vertica", self.text
    )

  def test_fixture_recipe_matches_the_settings_of_the_template(self):
    fixture = _vertica_recipe()["source"]["config"]

    for setting in (
        *profiles.by_source_type()["vertica"].recipe_settings,
        "scheme",
        "database",
        "env",
        "include_tables",
        "include_views",
        "schema_pattern",
        "include_projections",
        "include_models",
        "include_view_lineage",
        "include_projection_lineage",
        "convert_urns_to_lowercase",
        "profiling",
        "classification",
        "stateful_ingestion",
    ):
      with self.subTest(setting=setting):
        self.assertEqual(fixture[setting], self.config[setting])


if __name__ == "__main__":
  unittest.main()
