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

"""Tests of the IBM Db2 profile.

They cover hierarchy mapping, entry resources, Db2 type rules,
system-schema skipping, refusals, recipe rules, secret redaction, import
scope, size limits, warning handling, golden output, and the recipe template.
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
from kc_connector.core import entities
from kc_connector.core import errors
from kc_connector.core import extraction
from kc_connector.core import gcp
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.core import run as run_lib
from kc_connector.core import schema_tree
from kc_connector.profiles import db2
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_DB2_OUTPUT = testing_support.TESTDATA / "db2" / "datahub_output.json"
_DB2_GOLDEN = testing_support.TESTDATA / "db2" / "kc_import.golden.jsonl"
_DB2_ENTRY_GROUP = gcp.EntryGroup(
    testing_support.PROJECT, "us-central1", "db2-sales-prod"
)
_DB2_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "db2",
        "config": {
            "host_port": "db2.example.com:50001",
            "scheme": "db2",
            "database": "SALES",
            "username": "kc_reader",
            "password": "not-a-real-db2-password",
            "uri_args": {
                "Security": "SSL",
                "SSLServerCertificate": "/etc/db2/ca.arm",
            },
            "platform_instance": "sales-prod",
            "env": "PROD",
            "include_tables": True,
            "include_views": True,
            "schema_pattern": {
                "allow": [".*"],
                "deny": ["^NULLID$", "^SQLJ$", "^SYS.*$", "^QSYS2$"],
                "ignoreCase": False,
            },
            "include_view_lineage": False,
            "include_stored_procedures": False,
            "convert_urns_to_lowercase": False,
            "profiling": {"enabled": False},
            "classification": {"enabled": False},
            "stateful_ingestion": {"enabled": False},
        },
    },
    "pipeline_name": "kc-db2-sales-prod",
}

_PROFILE = db2.Db2Profile()
_PROFILES = profiles.by_source_type()
_SETTINGS = {"platform_instance": "sales-prod"}
_KEY = "sales-prod"
_DB_URN = "urn:li:container:db-sales"
_SCHEMA_URN = "urn:li:container:schema-app"
_TABLE_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:db2,sales-prod.SALES.APP.ORDERS,PROD)"
)
_VIEW_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:db2,"
    "sales-prod.SALES.APP.OPEN_ORDERS,PROD)"
)
_INSTANCE_ASPECT = testing_support.instance_aspect("db2", _KEY)


def _db2_recipe() -> dict[str, Any]:
  """Returns a copy of the IBM Db2 recipe that a test may change."""
  return copy.deepcopy(dict(_DB2_RECIPE))


def _db2_records() -> list[dict[str, Any]]:
  """Returns the records of the recorded IBM Db2 DataHub output."""
  return testing_support.records_of(_DB2_OUTPUT)


def _record_urn(rec: Mapping[str, Any]) -> str:
  """Returns the entity URN of a recorded DataHub file-sink record."""
  if "entityUrn" in rec:
    return rec["entityUrn"]
  snap = rec.get("proposedSnapshot", {})
  for val in snap.values():
    if isinstance(val, Mapping) and "urn" in val:
      return val["urn"]
  return ""


def _column(
    name: str = "ID",
    native_type: str = "INT",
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
    name: str = "ORDERS",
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


def _resources(items: Sequence[Mapping[str, Any]]) -> dict[str, str]:
  """Returns the `entrySource.resource` of each import item by entry ID."""
  return {
      import_items.entry_id_from_name(item["entry"]["name"]): item["entry"][
          "entrySource"
      ]["resource"]
      for item in items
  }


class TopLevelTest(unittest.TestCase):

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

  def test_instance_ignores_extra_settings(self):
    top = _PROFILE.top_level(
        _KEY, {**_SETTINGS, "env": "PROD", "scheme": "db2", "database": "SALES"}
    )

    self.assertEqual(top.properties, {})

  def test_uses_project_prefixed_entry_source_resources(self):
    self.assertIs(_PROFILE.resource_with_project, True)


class ConvertTest(unittest.TestCase):

  def _hierarchy(
      self,
      *,
      table_name: str = "ORDERS",
      table_columns: Sequence[Mapping[str, Any]] | None = None,
      table_description: str | None = "Customer orders.",
  ) -> list[model.Entity]:
    props: dict[str, Any] = {"name": table_name}
    if table_description is not None:
      props["description"] = table_description
    return [
        _container(_DB_URN, "SALES", "Database"),
        _container(_SCHEMA_URN, "APP", "Schema", parent=_DB_URN),
        _dataset(
            _TABLE_URN,
            table_name,
            parent=_SCHEMA_URN,
            sub_type="Table",
            columns=table_columns,
            datasetProperties=props,
        ),
        _dataset(
            _VIEW_URN,
            "OPEN_ORDERS",
            parent=_SCHEMA_URN,
            sub_type="View",
            columns=[
                _column("ID", description="Order identifier."),
                _column(
                    "STATUS",
                    "VARCHAR(32)",
                    "StringType",
                    True,
                    description="Order status.",
                ),
            ],
        ),
    ]

  def test_four_level_hierarchy_and_sql_access(self):
    conversion = _PROFILE.convert(self._hierarchy(), _SETTINGS)

    self.assertEqual(conversion.problems, ())
    self.assertEqual(conversion.skipped, ())
    by_level = {obj.level: obj for obj in conversion.objects}
    self.assertEqual(
        [obj.level for obj in conversion.objects],
        [database.DATABASE, database.SCHEMA, database.TABLE, database.VIEW],
    )
    self.assertEqual(by_level[database.DATABASE].native_type, "DATABASE")
    self.assertEqual(by_level[database.SCHEMA].native_type, "SCHEMA")
    self.assertEqual(by_level[database.SCHEMA].parent_urn, _DB_URN)
    self.assertEqual(by_level[database.TABLE].native_type, "TABLE")
    self.assertEqual(by_level[database.TABLE].description, "Customer orders.")
    self.assertEqual(
        by_level[database.TABLE].aspects,
        {database.SQL_ACCESS_ASPECT: {"dialect": "IBM Db2"}},
    )
    self.assertEqual(by_level[database.VIEW].native_type, "VIEW")
    view_schema = by_level[database.VIEW].schema
    if view_schema is None:
      self.fail("expected view to have a schema")
    self.assertEqual(
        [f.description for f in view_schema.fields],
        ["Order identifier.", "Order status."],
    )
    self.assertEqual(
        by_level[database.VIEW].aspects,
        {database.SQL_ACCESS_ASPECT: {"dialect": "IBM Db2"}},
    )

  def test_db2_column_type_mappings(self):
    columns = [
        _column("C_INT", "INT", "NumberType", False, description="Row id."),
        _column("C_DEC", "DECIMAL(12, 2)", "NumberType", True),
        _column("C_BOOL", "BOOLEAN", "BooleanType", True),
        _column("C_VARCHAR", "VARCHAR(256)", "StringType", True),
        _column("C_GRAPHIC", "GRAPHIC(10)", "StringType", True),
        _column("C_VARGRAPHIC", "VARGRAPHIC(64)", "StringType", True),
        _column("C_DBCLOB", "DBCLOB(1M)", "StringType", True),
        _column("C_XML", "XML", "StringType", True),
        _column("C_BLOB", "BLOB(1M)", "BytesType", True),
        _column("C_DATE", "DATE", "DateType", True),
        _column("C_TIME", "TIME", "TimeType", True),
        _column("C_TS", "TIMESTAMP", "TimeType", False),
        _column("C_TS6", "TIMESTAMP(6)", "TimeType", True),
        # `ibm_db_sa` 0.4.4 emits `NullType` (`null`) for DECFLOAT, BINARY,
        # VARBINARY, LONG VARCHAR, and LONG VARGRAPHIC.
        _column("C_DECFLOAT", "null", "NullType", True),
        _column("C_LONG_VARGRAPHIC", "null", "NullType", True),
        _column("C_ARR", "ARRAY", "ArrayType", True),
    ]
    conversion = _PROFILE.convert(
        self._hierarchy(table_columns=columns), _SETTINGS
    )

    table = next(o for o in conversion.objects if o.level == database.TABLE)
    if table.schema is None:
      self.fail("expected table to have a schema")
    got = [
        (f.name, f.data_type, f.metadata_type, f.mode, f.description)
        for f in table.schema.fields
    ]
    self.assertEqual(
        got,
        [
            ("C_INT", "INT", "NUMBER", "REQUIRED", "Row id."),
            ("C_DEC", "DECIMAL(12, 2)", "NUMBER", "NULLABLE", None),
            ("C_BOOL", "BOOLEAN", "BOOLEAN", "NULLABLE", None),
            ("C_VARCHAR", "VARCHAR(256)", "STRING", "NULLABLE", None),
            ("C_GRAPHIC", "GRAPHIC(10)", "STRING", "NULLABLE", None),
            ("C_VARGRAPHIC", "VARGRAPHIC(64)", "STRING", "NULLABLE", None),
            ("C_DBCLOB", "DBCLOB(1M)", "STRING", "NULLABLE", None),
            ("C_XML", "XML", "STRING", "NULLABLE", None),
            ("C_BLOB", "BLOB(1M)", "STRING", "NULLABLE", None),
            ("C_DATE", "DATE", "DATETIME", "NULLABLE", None),
            ("C_TIME", "TIME", "DATETIME", "NULLABLE", None),
            ("C_TS", "TIMESTAMP", "DATETIME", "REQUIRED", None),
            ("C_TS6", "TIMESTAMP(6)", "DATETIME", "NULLABLE", None),
            ("C_DECFLOAT", "null", "OTHER", "NULLABLE", None),
            ("C_LONG_VARGRAPHIC", "null", "OTHER", "NULLABLE", None),
            ("C_ARR", "ARRAY", "OTHER", "REPEATED", None),
        ],
    )

  def test_dotted_and_rejected_column_names(self):
    columns = [
        _column("ORDER.DATE", "DATE", "DateType", False),
        _column("PRICE*USD", "DECIMAL(10, 2)", "NumberType", True),
        _column("EMAIL@HOME", "VARCHAR(100)", "StringType", True),
    ]
    conversion = _PROFILE.convert(
        self._hierarchy(table_columns=columns), _SETTINGS
    )

    table = next(o for o in conversion.objects if o.level == database.TABLE)
    if table.schema is None:
      self.fail("expected table to have a schema")
    self.assertEqual([f.name for f in table.schema.fields], ["ORDER.DATE"])
    self.assertEqual(table.schema.omitted_paths, ("PRICE*USD", "EMAIL@HOME"))

  def test_system_schemas_and_their_objects_are_skipped(self):
    for schema_name in sorted(db2._SYSTEM_SCHEMAS):
      with self.subTest(schema_name=schema_name):
        sys_schema_urn = f"urn:li:container:schema-{schema_name}"
        sys_table_urn = (
            "urn:li:dataset:(urn:li:dataPlatform:db2,"
            f"sales-prod.SALES.{schema_name}.T,PROD)"
        )
        conversion = _PROFILE.convert(
            [
                _container(_DB_URN, "SALES", "Database"),
                _container(
                    sys_schema_urn, schema_name, "Schema", parent=_DB_URN
                ),
                _dataset(sys_table_urn, "T", parent=sys_schema_urn),
            ],
            _SETTINGS,
        )

        self.assertEqual(conversion.problems, ())
        self.assertEqual([o.name for o in conversion.objects], ["SALES"])
        self.assertEqual(
            {(s.urn, s.rule) for s in conversion.skipped},
            {
                (sys_schema_urn, "system schema"),
                (sys_table_urn, "object in a system schema"),
            },
        )

  def test_schema_named_like_system_schema_in_other_case_is_mapped(self):
    for schema_name in ("nullid", "syscat", "qsys2"):
      with self.subTest(schema_name=schema_name):
        user_schema_urn = f"urn:li:container:schema-{schema_name}"
        user_table_urn = (
            "urn:li:dataset:(urn:li:dataPlatform:db2,"
            f"sales-prod.SALES.{schema_name}.T,PROD)"
        )
        conversion = _PROFILE.convert(
            [
                _container(_DB_URN, "SALES", "Database"),
                _container(
                    user_schema_urn, schema_name, "Schema", parent=_DB_URN
                ),
                _dataset(user_table_urn, "T", parent=user_schema_urn),
            ],
            _SETTINGS,
        )

        self.assertEqual(conversion.problems, ())
        self.assertEqual(conversion.skipped, ())
        self.assertEqual(
            [o.name for o in conversion.objects], ["SALES", schema_name, "T"]
        )

  def test_no_property_comes_from_the_extractor(self):
    conversion = _PROFILE.convert(
        [
            _container(
                _DB_URN,
                "SALES",
                "Database",
                containerProperties={
                    "name": "SALES",
                    "customProperties": {
                        "platform": "db2",
                        "database": "SALES",
                    },
                },
            ),
            _container(
                _SCHEMA_URN,
                "APP",
                "Schema",
                parent=_DB_URN,
                containerProperties={
                    "name": "APP",
                    "customProperties": {"schema": "APP"},
                },
            ),
            _dataset(
                _VIEW_URN,
                "OPEN_ORDERS",
                parent=_SCHEMA_URN,
                sub_type="View",
                datasetProperties={
                    "name": "OPEN_ORDERS",
                    "customProperties": {
                        "is_view": "True",
                        "view_definition": "SELECT * FROM APP.ORDERS",
                    },
                },
            ),
        ],
        _SETTINGS,
    )

    self.assertEqual(conversion.problems, ())
    for obj in conversion.objects:
      self.assertEqual(obj.properties, {})

  def test_primary_and_foreign_keys_are_converted(self):
    customers_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:db2,"
        "sales-prod.SALES.APP.CUSTOMERS,PROD)"
    )
    orders_fk = {
        "name": "FK_ORDERS_CUSTOMER",
        "foreignDataset": customers_urn,
        "sourceFields": [f"urn:li:schemaField:({_TABLE_URN},CUSTOMER_ID)"],
        "foreignFields": [f"urn:li:schemaField:({customers_urn},CUSTOMER_ID)"],
    }
    conversion = _PROFILE.convert(
        [
            _container(_DB_URN, "SALES", "Database"),
            _container(_SCHEMA_URN, "APP", "Schema", parent=_DB_URN),
            _dataset(
                customers_urn,
                "CUSTOMERS",
                parent=_SCHEMA_URN,
                columns=[_column("CUSTOMER_ID", isPartOfKey=True)],
            ),
            _dataset(
                _TABLE_URN,
                "ORDERS",
                parent=_SCHEMA_URN,
                schemaMetadata={
                    "fields": [
                        _column("ORDER_ID", isPartOfKey=True),
                        _column("CUSTOMER_ID"),
                    ],
                    "foreignKeys": [orders_fk],
                },
            ),
        ],
        _SETTINGS,
    )

    self.assertEqual(conversion.problems, ())
    by_name = {obj.name: obj for obj in conversion.objects}
    orders_schema = by_name["ORDERS"].schema
    if orders_schema is None:
      self.fail("expected ORDERS to have a schema")
    self.assertEqual(orders_schema.primary_key, ("ORDER_ID",))
    self.assertEqual(
        orders_schema.foreign_keys,
        (
            model.ForeignKey(
                referenced_urn=customers_urn,
                columns=(("CUSTOMER_ID", "CUSTOMER_ID"),),
                name="FK_ORDERS_CUSTOMER",
            ),
        ),
    )

  def test_omitted_key_columns_and_unimported_fk_targets_are_counted(self):
    missing_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:db2,"
        "sales-prod.SALES.APP.FILTERED_OUT,PROD)"
    )
    conversion = _PROFILE.convert(
        [
            _container(_DB_URN, "SALES", "Database"),
            _container(_SCHEMA_URN, "APP", "Schema", parent=_DB_URN),
            _dataset(
                _TABLE_URN,
                "ORDERS",
                parent=_SCHEMA_URN,
                schemaMetadata={
                    "fields": [
                        _column("PRICE*USD", isPartOfKey=True),
                        _column("CUSTOMER_ID"),
                    ],
                    "foreignKeys": [{
                        "name": "FK_MISSING_TARGET",
                        "foreignDataset": missing_urn,
                        "sourceFields": [
                            f"urn:li:schemaField:({_TABLE_URN},CUSTOMER_ID)"
                        ],
                        "foreignFields": [
                            f"urn:li:schemaField:({missing_urn},ID)"
                        ],
                    }],
                },
            ),
        ],
        _SETTINGS,
    )

    self.assertEqual(conversion.problems, ())
    orders = next(o for o in conversion.objects if o.name == "ORDERS")
    if orders.schema is None:
      self.fail("expected ORDERS to have a schema")
    self.assertEqual(orders.schema.primary_key, ())
    self.assertEqual(orders.schema.foreign_keys, ())
    self.assertEqual(
        orders.properties,
        {
            "primary_key_omitted": "true",
            "foreign_keys_omitted": "1 (FK_MISSING_TARGET)",
        },
    )

  def test_missing_schema_metadata_is_a_problem(self):
    table = _dataset()
    del table.aspects["schemaMetadata"]
    conversion = _PROFILE.convert(
        [
            _container(_DB_URN, "SALES", "Database"),
            _container(_SCHEMA_URN, "APP", "Schema", parent=_DB_URN),
            table,
        ],
        _SETTINGS,
    )

    self.assertEqual(len(conversion.problems), 1)
    self.assertIn("no schema", conversion.problems[0].message)

  def test_unknown_entity_types_are_problems(self):
    for entity_type in ("dataFlow", "dataJob", "query"):
      with self.subTest(entity_type=entity_type):
        urn = f"urn:li:{entity_type}:(db2,sales-prod.SALES.APP.SP)"
        entity = model.Entity(
            urn, entity_type, {"dataPlatformInstance": _INSTANCE_ASPECT}
        )
        conversion = _PROFILE.convert(
            [_container(_DB_URN, "SALES", "Database"), entity], _SETTINGS
        )

        self.assertEqual(len(conversion.problems), 1)
        self.assertIn(entity_type, conversion.problems[0].message)

  def test_unknown_sub_types_and_missing_parent_are_problems(self):
    bad_sub_type = _dataset(subTypes={"typeNames": ["MaterializedQueryTable"]})
    orphan = _dataset(
        urn=(
            "urn:li:dataset:(urn:li:dataPlatform:db2,sales-prod.SALES.X.T,PROD)"
        ),
        name="T",
        parent="urn:li:container:missing",
    )
    direct_under_db = _dataset(
        urn="urn:li:dataset:(urn:li:dataPlatform:db2,sales-prod.SALES.T2,PROD)",
        name="T2",
        parent=_DB_URN,
    )
    conversion = _PROFILE.convert(
        [
            _container(_DB_URN, "SALES", "Database"),
            _container(_SCHEMA_URN, "APP", "Schema", parent=_DB_URN),
            bad_sub_type,
            orphan,
            direct_under_db,
        ],
        _SETTINGS,
    )

    self.assertEqual(len(conversion.problems), 3)

  def test_recorded_output_maps_without_problems(self):
    output = entities.parse(_db2_records())

    conversion = _PROFILE.convert(output.entities, _SETTINGS)

    self.assertEqual(conversion.problems, ())
    self.assertEqual(conversion.skipped, ())
    self.assertEqual(len(conversion.objects), 13)


class RecipeAndRedactionTest(unittest.TestCase):

  def test_valid_recipe_passes(self):
    checked = recipe_lib.check(_db2_recipe(), _PROFILES)

    self.assertEqual(checked.key, _KEY)
    self.assertEqual(checked.settings, {"platform_instance": _KEY})

  def test_include_stored_procedures_must_be_false(self):
    recipe = _db2_recipe()
    del recipe["source"]["config"]["include_stored_procedures"]
    with self.assertRaisesRegex(
        errors.RefusalError, "source.config.include_stored_procedures"
    ):
      recipe_lib.check(recipe, _PROFILES)

    for bad in (True, "false", 0, 1, None):
      with self.subTest(bad=bad):
        recipe = _db2_recipe()
        recipe["source"]["config"]["include_stored_procedures"] = bad
        with self.assertRaisesRegex(
            errors.RefusalError, "source.config.include_stored_procedures"
        ):
          recipe_lib.check(recipe, _PROFILES)

  def test_sql_common_recipe_rules_are_enforced(self):
    cases = (
        ("include_view_lineage", True),
        ("convert_urns_to_lowercase", True),
        ("profiling", {"enabled": True}),
        ("classification", {"enabled": True}),
        ("domain", {"urn:li:domain:sales": {"allow": [".*"]}}),
    )
    for setting, bad in cases:
      with self.subTest(setting=setting):
        recipe = _db2_recipe()
        recipe["source"]["config"][setting] = bad
        with self.assertRaisesRegex(errors.RefusalError, setting):
          recipe_lib.check(recipe, _PROFILES)

  def test_include_tables_and_views_accept_only_booleans(self):
    for setting in ("include_tables", "include_views"):
      for good in (True, False):
        recipe = _db2_recipe()
        recipe["source"]["config"][setting] = good
        recipe_lib.check(recipe, _PROFILES)
      for bad in ("true", 1, 0, None):
        with self.subTest(setting=setting, bad=bad):
          recipe = _db2_recipe()
          recipe["source"]["config"][setting] = bad
          with self.assertRaisesRegex(errors.RefusalError, setting):
            recipe_lib.check(recipe, _PROFILES)

  def test_invalid_platform_instance_is_refused(self):
    for bad in ("Sales-Prod", "bad name", 12345, ""):
      with self.subTest(bad=bad):
        recipe = _db2_recipe()
        recipe["source"]["config"]["platform_instance"] = bad
        with self.assertRaisesRegex(errors.RefusalError, "platform_instance"):
          recipe_lib.check(recipe, _PROFILES)

  def test_connection_settings_are_redacted(self):
    recipe = _db2_recipe()
    recipe["source"]["config"]["uri_args"] = {
        "Security": "SSL",
        "SSLServerCertificate": "/etc/db2/server-ca.arm",
    }
    recipe["source"]["config"][
        "sqlalchemy_uri"
    ] = "db2://alt_user:super-secret-uri-pw@alt-db2.example.com:50000/SALES"
    recipe["source"]["config"]["options"] = {
        "connect_args": {"ssl_key": "/etc/db2/client.kdb"}
    }

    secrets = redaction.secret_texts(recipe, _PROFILE)

    for secret in (
        "db2.example.com:50001",
        "kc_reader",
        "not-a-real-db2-password",
        "/etc/db2/server-ca.arm",
        "super-secret-uri-pw",
        "alt_user:super-secret-uri-pw",
        "/etc/db2/client.kdb",
    ):
      with self.subTest(secret=secret):
        self.assertIn(secret, secrets)
    for printable in ("sales-prod", "PROD", "db2", "SALES"):
      with self.subTest(printable=printable):
        self.assertNotIn(printable, secrets)

  def test_password_in_sqlalchemy_uri_is_kept_secret(self):
    recipe = _db2_recipe()
    uri = "db2://alt_user:super-secret-uri-pw@alt-db2.example.com:50001/SALES"
    recipe["source"]["config"]["sqlalchemy_uri"] = uri

    redacted = redaction.redact(
        f"connection failed for {uri}", redaction.secret_texts(recipe, _PROFILE)
    )

    self.assertNotIn("super-secret-uri-pw", redacted)
    self.assertNotIn("alt_user", redacted)
    self.assertNotIn("alt-db2.example.com", redacted)

  def test_refusal_does_not_print_a_connection_setting(self):
    recipe = _db2_recipe()
    recipe["source"]["config"]["include_stored_procedures"] = True
    recipe["source"]["config"][
        "sqlalchemy_uri"
    ] = "db2://alt_user:super-secret-uri-pw@alt-db2.example.com:50001/SALES"
    lines: list[str] = []

    with tempfile.TemporaryDirectory() as folder:
      with self.assertRaises(errors.RefusalError) as ctx:
        run_lib.run(
            run_lib.Options(
                recipe=pathlib.Path("recipe.yaml"),
                entry_group=_DB2_ENTRY_GROUP,
                output=pathlib.Path(folder) / "kc_import.jsonl",
            ),
            testing_support.environment(
                recipe,
                testing_support.FakeDatahub(()),
                testing_support.google_cloud(),
                lines,
            ),
        )

    text = "\n".join([str(ctx.exception), *ctx.exception.details, *lines])
    for secret in (
        "db2.example.com:50001",
        "kc_reader",
        "not-a-real-db2-password",
        "/etc/db2/ca.arm",
        "super-secret-uri-pw",
        "alt-db2.example.com",
    ):
      with self.subTest(secret=secret):
        self.assertNotIn(secret, text)


class RunTest(unittest.TestCase):
  """End-to-end offline runs checking JSONL output, scope, limits, warnings."""

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.output = pathlib.Path(folder.name) / "kc_import.jsonl"
    self.lines: list[str] = []
    self.recipe = _db2_recipe()
    self.warnings: list[extraction.LogEntry] = []
    self.failures: list[extraction.LogEntry] = []

  def _run(
      self,
      records: Sequence[Mapping[str, Any]],
      entry_group: gcp.EntryGroup = _DB2_ENTRY_GROUP,
  ) -> list[dict[str, Any]]:
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=entry_group,
            output=self.output,
        ),
        testing_support.environment(
            self.recipe,
            testing_support.FakeDatahub(
                records, warnings=self.warnings, failures=self.failures
            ),
            testing_support.google_cloud(),
            self.lines,
        ),
    )
    return [
        json.loads(line)
        for line in self.output.read_text(encoding="utf-8").splitlines()
    ]

  def test_fqns_special_ids_and_zero_datahub_leaks(self):
    special_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:db2,"
        "sales-prod.SALES.APP.ORDERS.V2,PROD)"
    )
    utf8_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:db2,"
        "sales-prod.SALES.APP.CAFÉ,PROD)"
    )
    records = _records_for([
        _container(_DB_URN, "SALES", "Database"),
        _container(_SCHEMA_URN, "APP", "Schema", parent=_DB_URN),
        _dataset(
            special_urn, "ORDERS.V2", parent=_SCHEMA_URN, sub_type="Table"
        ),
        _dataset(utf8_urn, "CAFÉ", parent=_SCHEMA_URN, sub_type="View"),
    ])

    items = self._run(records)

    raw_text = self.output.read_text(encoding="utf-8")
    self.assertNotIn("datahub", raw_text.lower())
    self.assertNotIn("urn:li:", raw_text)
    ids = [
        import_items.entry_id_from_name(item["entry"]["name"]) for item in items
    ]
    fqns = [item["entry"]["fullyQualifiedName"] for item in items]
    self.assertEqual(
        ids,
        [
            "instance/sales-prod",
            "instance/sales-prod/databases/SALES",
            "instance/sales-prod/databases/SALES/schemas/APP",
            "instance/sales-prod/databases/SALES/schemas/APP/tables/ORDERS.V2",
            "instance/sales-prod/databases/SALES/schemas/APP/views/CAF~C3~89",
        ],
    )
    self.assertEqual(
        fqns,
        [
            "db2:sales-prod",
            "db2:sales-prod.SALES",
            "db2:sales-prod.SALES.APP",
            "db2:sales-prod.SALES.APP.`ORDERS.V2`",
            "db2:sales-prod.SALES.APP.CAFÉ",
        ],
    )

  def test_resources_name_the_project_and_the_unchanged_names(self):
    self.assertIs(_PROFILE.resource_with_project, True)
    dotted_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:db2,"
        "sales-prod.SALES.APP.ORDERS.V2,PROD)"
    )
    utf8_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:db2,"
        "sales-prod.SALES.APP.CAFÉ,PROD)"
    )
    records = _records_for([
        _container(_DB_URN, "SALES", "Database"),
        _container(_SCHEMA_URN, "APP", "Schema", parent=_DB_URN),
        _dataset(_TABLE_URN, "ORDERS", parent=_SCHEMA_URN),
        _dataset(dotted_urn, "ORDERS.V2", parent=_SCHEMA_URN),
        _dataset(_VIEW_URN, "OPEN_ORDERS", parent=_SCHEMA_URN, sub_type="View"),
        _dataset(utf8_urn, "CAFÉ", parent=_SCHEMA_URN, sub_type="View"),
    ])

    resources = _resources(self._run(records))

    app = "instance/sales-prod/databases/SALES/schemas/APP"
    self.assertEqual(
        resources,
        {
            "instance/sales-prod": (
                "projects/example-project/instances/sales-prod"
            ),
            "instance/sales-prod/databases/SALES": (
                "projects/example-project/instances/sales-prod/databases/SALES"
            ),
            app: (
                "projects/example-project/instances/sales-prod/databases/SALES/"
                "schemas/APP"
            ),
            f"{app}/tables/ORDERS": (
                "projects/example-project/instances/sales-prod/databases/SALES/"
                "schemas/APP/tables/ORDERS"
            ),
            f"{app}/tables/ORDERS.V2": (
                "projects/example-project/instances/sales-prod/databases/SALES/"
                "schemas/APP/tables/ORDERS.V2"
            ),
            f"{app}/views/OPEN_ORDERS": (
                "projects/example-project/instances/sales-prod/databases/SALES/"
                "schemas/APP/views/OPEN_ORDERS"
            ),
            f"{app}/views/CAF~C3~89": (
                "projects/example-project/instances/sales-prod/databases/SALES/"
                "schemas/APP/views/CAFÉ"
            ),
        },
    )

  def test_resources_name_the_project_by_number_when_the_group_does(self):
    records = _records_for([
        _container(_DB_URN, "SALES", "Database"),
        _container(_SCHEMA_URN, "APP", "Schema", parent=_DB_URN),
        _dataset(_TABLE_URN, "ORDERS", parent=_SCHEMA_URN),
    ])

    resources = _resources(
        self._run(
            records,
            entry_group=gcp.EntryGroup(
                testing_support.PROJECT_NUMBER, "us-central1", "db2-sales-prod"
            ),
        )
    )

    self.assertEqual(
        resources[
            "instance/sales-prod/databases/SALES/schemas/APP/tables/ORDERS"
        ],
        "projects/123456789012/instances/sales-prod/databases/SALES/schemas/"
        "APP/tables/ORDERS",
    )

  def test_view_definition_is_not_imported(self):
    secret_sql = "SELECT ORDER_ID FROM APP.ORDERS WHERE STATUS = 'VIP-42'"
    records = _records_for([
        _container(_DB_URN, "SALES", "Database"),
        _container(_SCHEMA_URN, "APP", "Schema", parent=_DB_URN),
        _dataset(
            _VIEW_URN,
            "OPEN_ORDERS",
            parent=_SCHEMA_URN,
            sub_type="View",
            datasetProperties={
                "name": "OPEN_ORDERS",
                "customProperties": {"view_definition": secret_sql},
            },
            viewProperties={
                "materialized": False,
                "viewLanguage": "SQL",
                "viewLogic": secret_sql,
            },
        ),
    ])

    self._run(records)

    raw_text = self.output.read_text(encoding="utf-8")
    self.assertNotIn("VIP-42", raw_text)
    self.assertNotIn("view_definition", raw_text)

  def test_primary_and_foreign_keys_are_imported(self):
    customers_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:db2,"
        "sales-prod.SALES.APP.CUSTOMERS,PROD)"
    )
    records = _records_for([
        _container(_DB_URN, "SALES", "Database"),
        _container(_SCHEMA_URN, "APP", "Schema", parent=_DB_URN),
        _dataset(
            customers_urn,
            "CUSTOMERS",
            parent=_SCHEMA_URN,
            columns=[_column("CUSTOMER_ID", isPartOfKey=True)],
        ),
        _dataset(
            _TABLE_URN,
            "ORDERS",
            parent=_SCHEMA_URN,
            schemaMetadata={
                "fields": [
                    _column("ORDER_ID", isPartOfKey=True),
                    _column("CUSTOMER_ID"),
                ],
                "foreignKeys": [{
                    "name": "FK_ORDERS_CUSTOMER",
                    "foreignDataset": customers_urn,
                    "sourceFields": [
                        f"urn:li:schemaField:({_TABLE_URN},CUSTOMER_ID)"
                    ],
                    "foreignFields": [
                        f"urn:li:schemaField:({customers_urn},CUSTOMER_ID)"
                    ],
                }],
            },
        ),
    ])

    items = self._run(records)

    orders = next(
        item["entry"]
        for item in items
        if item["entry"]["name"].endswith("/tables/ORDERS")
    )
    schema = orders["aspects"]["dataplex-types.global.schema"]["data"]
    self.assertEqual(schema["primaryKey"], {"fields": ["ORDER_ID"]})
    self.assertEqual(
        schema["foreignKeys"],
        [{
            "name": "FK_ORDERS_CUSTOMER",
            "referencedTable": (
                f"projects/{testing_support.PROJECT_NUMBER}/locations/"
                "us-central1/entryGroups/db2-sales-prod/entries/"
                "instance/sales-prod/databases/SALES/schemas/APP/tables/"
                "CUSTOMERS"
            ),
            "fieldMappings": [
                {"field": "CUSTOMER_ID", "referencedField": "CUSTOMER_ID"}
            ],
        }],
    )

  def test_primary_key_on_omitted_column_is_omitted_and_counted(self):
    records = _records_for([
        _container(_DB_URN, "SALES", "Database"),
        _container(_SCHEMA_URN, "APP", "Schema", parent=_DB_URN),
        _dataset(
            columns=[
                _column("ID"),
                _column("PRICE*USD", isPartOfKey=True),
            ]
        ),
    ])

    items = self._run(records)

    table = items[-1]["entry"]
    schema = table["aspects"]["dataplex-types.global.schema"]["data"]
    props = table["aspects"]["dataplex-connector-types.global.source-metadata"][
        "data"
    ]["properties"]
    self.assertNotIn("primaryKey", schema)
    self.assertEqual(props["primary_key_omitted"], "true")

  def test_foreign_key_on_omitted_column_is_omitted_and_counted(self):
    customers_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:db2,"
        "sales-prod.SALES.APP.CUSTOMERS,PROD)"
    )
    records = _records_for([
        _container(_DB_URN, "SALES", "Database"),
        _container(_SCHEMA_URN, "APP", "Schema", parent=_DB_URN),
        _dataset(
            customers_urn,
            "CUSTOMERS",
            parent=_SCHEMA_URN,
            columns=[_column("EMAIL@HOME", "VARCHAR(120)", "StringType")],
        ),
        _dataset(
            _TABLE_URN,
            "ORDERS",
            parent=_SCHEMA_URN,
            schemaMetadata={
                "fields": [
                    _column("ORDER_ID", isPartOfKey=True),
                    _column("EMAIL@HOME", "VARCHAR(120)", "StringType"),
                ],
                "foreignKeys": [{
                    "name": "FK_BAD_COL",
                    "foreignDataset": customers_urn,
                    "sourceFields": [
                        f"urn:li:schemaField:({_TABLE_URN},EMAIL@HOME)"
                    ],
                    "foreignFields": [
                        f"urn:li:schemaField:({customers_urn},EMAIL@HOME)"
                    ],
                }],
            },
        ),
    ])

    items = self._run(records)

    orders = next(
        item["entry"]
        for item in items
        if item["entry"]["name"].endswith("/tables/ORDERS")
    )
    schema = orders["aspects"]["dataplex-types.global.schema"]["data"]
    props = orders["aspects"][
        "dataplex-connector-types.global.source-metadata"
    ]["data"]["properties"]
    self.assertNotIn("foreignKeys", schema)
    self.assertEqual(props["foreign_keys_omitted"], "1 (FK_BAD_COL)")

  def test_import_scope_has_all_five_levels_and_three_aspects(self):
    target = import_items.Target(
        testing_support.PROJECT_NUMBER, "us-central1", "db2-sales-prod"
    )
    entry_types = (
        "projects/dataplex-connector-types/locations/global/entryTypes"
    )
    connector_aspects = (
        "projects/dataplex-connector-types/locations/global/aspectTypes"
    )
    system_aspects = "projects/dataplex-types/locations/global/aspectTypes"

    self.assertEqual(
        import_items.entry_type_names(
            _PROFILE.category, target, levels=_PROFILE.levels
        ),
        [
            f"{entry_types}/database-instance",
            f"{entry_types}/database-database",
            f"{entry_types}/database-schema",
            f"{entry_types}/database-table",
            f"{entry_types}/database-view",
        ],
    )
    self.assertEqual(
        import_items.aspect_type_names(
            _PROFILE.category, target, levels=_PROFILE.levels
        ),
        [
            f"{connector_aspects}/source-metadata",
            f"{system_aspects}/schema",
            f"{system_aspects}/sql-access",
        ],
    )

  def test_over_long_description_is_omitted_and_counted(self):
    over_limit = "x" * (import_items.MAX_DESCRIPTION_CHARS + 5)
    records = _records_for([
        _container(_DB_URN, "SALES", "Database"),
        _container(_SCHEMA_URN, "APP", "Schema", parent=_DB_URN),
        _dataset(
            datasetProperties={"name": "ORDERS", "description": over_limit}
        ),
    ])

    items = self._run(records)

    table = items[-1]["entry"]
    self.assertNotIn("description", table["entrySource"])
    props = table["aspects"]["dataplex-connector-types.global.source-metadata"][
        "data"
    ]["properties"]
    self.assertEqual(
        props["description_omitted_chars"],
        str(import_items.MAX_DESCRIPTION_CHARS + 5),
    )

  def test_over_long_table_name_is_refused(self):
    records = _records_for([
        _container(_DB_URN, "SALES", "Database"),
        _container(_SCHEMA_URN, "APP", "Schema", parent=_DB_URN),
        _dataset(name="T" * 505),
    ])

    with self.assertRaisesRegex(errors.RefusalError, "display name"):
      self._run(records)
    self.assertFalse(self.output.exists())

  def test_schema_aspect_over_two_mib_is_refused(self):
    big_columns = [
        _column(
            f"COL_{i:04d}",
            "VARCHAR(100)",
            "StringType",
            True,
            description="d" * 600,
        )
        for i in range(4000)
    ]
    records = _records_for([
        _container(_DB_URN, "SALES", "Database"),
        _container(_SCHEMA_URN, "APP", "Schema", parent=_DB_URN),
        _dataset(columns=big_columns),
    ])

    with self.assertRaisesRegex(errors.RefusalError, "schema aspect"):
      self._run(records)
    self.assertFalse(self.output.exists())

  def test_more_than_10000_columns_keeps_first_10000(self):
    columns = [_column(f"C_{i}") for i in range(schema_tree.MAX_FIELDS + 2)]
    records = _records_for([
        _container(_DB_URN, "SALES", "Database"),
        _container(_SCHEMA_URN, "APP", "Schema", parent=_DB_URN),
        _dataset(columns=columns),
    ])

    items = self._run(records)

    table = items[-1]["entry"]
    fields = table["aspects"]["dataplex-types.global.schema"]["data"]["fields"]
    self.assertEqual(len(fields), schema_tree.MAX_FIELDS)
    props = table["aspects"]["dataplex-connector-types.global.source-metadata"][
        "data"
    ]["properties"]
    self.assertIn("2 (", props["schema_fields_omitted"])

  def test_any_extractor_warning_is_refused(self):
    records = _records_for([
        _container(_DB_URN, "SALES", "Database"),
        _container(_SCHEMA_URN, "APP", "Schema", parent=_DB_URN),
        _dataset(),
    ])
    for warning in (
        extraction.LogEntry(
            title="Unable to get schema for a view",
            message="Unable to get schema for a view",
            contexts=("SALES.APP.BROKEN_VIEW",),
        ),
        extraction.LogEntry(
            title="Error processing table",
            message="Error processing table",
            contexts=("APP.ORDERS",),
        ),
    ):
      with self.subTest(message=warning.message):
        self.warnings = [warning]
        with self.assertRaisesRegex(errors.RefusalError, "warning"):
          self._run(records)
        self.assertFalse(self.output.exists())

  def test_error_quoting_host_and_password_is_redacted(self):
    records = _records_for([
        _container(_DB_URN, "SALES", "Database"),
        _container(_SCHEMA_URN, "APP", "Schema", parent=_DB_URN),
        _dataset(),
    ])
    entry = extraction.LogEntry(
        title="Failed to connect",
        message="Failed to connect to Db2",
        contexts=(
            (
                "db2://kc_reader:not-a-real-db2-password@"
                "db2.example.com:50001/SALES"
            ),
        ),
    )
    for kind in ("warning", "failure"):
      with self.subTest(kind=kind):
        self.lines.clear()
        self.warnings = [entry] if kind == "warning" else []
        self.failures = [entry] if kind == "failure" else []

        with self.assertRaisesRegex(errors.RefusalError, kind) as ctx:
          self._run(records)

        self.assertFalse(self.output.exists())
        text = "\n".join(
            [str(ctx.exception), *ctx.exception.details, *self.lines]
        )
        self.assertNotIn("db2.example.com:50001", text)
        self.assertNotIn("not-a-real-db2-password", text)
        self.assertNotIn("kc_reader", text)
        self.assertIn("(db2://***:***@***/SALES)", text)


class GoldenTest(unittest.TestCase):
  """Golden-file checks against the live Db2 LUW 12.1 recording."""

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.output = pathlib.Path(folder.name) / "kc_import.jsonl"
    self.lines: list[str] = []

  def _run(self, records: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=_DB2_ENTRY_GROUP,
            output=self.output,
        ),
        testing_support.environment(
            _db2_recipe(),
            testing_support.FakeDatahub(records),
            testing_support.google_cloud(),
            self.lines,
        ),
    )
    return [
        json.loads(line)
        for line in self.output.read_text(encoding="utf-8").splitlines()
    ]

  def test_import_file_equals_the_golden_file(self):
    self._run(_db2_records())

    golden = _DB2_GOLDEN.read_bytes()
    self.assertEqual(self.output.read_bytes(), golden)
    golden_text = golden.decode("utf-8")
    self.assertNotIn("urn:li:", golden_text)
    self.assertNotIn("datahub", golden_text.lower())
    self.assertIn(
        "extractor output not used: 13 x browsePathsV2, 13 x status,"
        " 2 x viewProperties",
        self.lines,
    )
    self.assertIn(
        "schema fields left out, because Knowledge Catalog rejects their"
        " names or takes no more than 10,000 fields in one schema: 2",
        self.lines,
    )

  def test_entries_of_the_recorded_server(self):
    items = self._run(_db2_records())
    analytics = "instance/sales-prod/databases/SALES/schemas/ANALYTICS"
    app = "instance/sales-prod/databases/SALES/schemas/APP"
    empty = "instance/sales-prod/databases/SALES/schemas/EMPTY_SCHEMA"

    got = [
        (
            import_items.entry_id_from_name(item["entry"]["name"]),
            item["entry"]["entryType"].rsplit("/", 1)[-1],
        )
        for item in items
    ]
    self.assertEqual(
        got,
        [
            ("instance/sales-prod", "database-instance"),
            ("instance/sales-prod/databases/SALES", "database-database"),
            (analytics, "database-schema"),
            (app, "database-schema"),
            (empty, "database-schema"),
            (f"{analytics}/tables/DAILY_SUMMARY", "database-table"),
            (f"{analytics}/tables/WIDE_TBL", "database-table"),
            (f"{app}/tables/ALL_TYPES", "database-table"),
            (f"{app}/tables/AWKWARD_COLS", "database-table"),
            (f"{app}/tables/CUSTOMERS", "database-table"),
            (f"{app}/tables/ORDERS", "database-table"),
            (f"{app}/tables/ORDERS.V2", "database-table"),
            (f"{analytics}/views/DAILY_SUMMARY_V", "database-view"),
            (f"{app}/views/OPEN_ORDERS", "database-view"),
        ],
    )

  def test_columns_of_recorded_views_preserve_nullability(self):
    items = self._run(_db2_records())
    by_id = {
        import_items.entry_id_from_name(item["entry"]["name"]): item["entry"]
        for item in items
    }
    analytics = "instance/sales-prod/databases/SALES/schemas/ANALYTICS"
    app = "instance/sales-prod/databases/SALES/schemas/APP"

    daily_v = by_id[f"{analytics}/views/DAILY_SUMMARY_V"]["aspects"][
        "dataplex-types.global.schema"
    ]["data"]["fields"]
    open_v = by_id[f"{app}/views/OPEN_ORDERS"]["aspects"][
        "dataplex-types.global.schema"
    ]["data"]["fields"]
    self.assertEqual(
        [(f["name"], f["mode"]) for f in daily_v],
        [
            ("SUMMARY_DATE", "REQUIRED"),
            ("ORDER_COUNT", "REQUIRED"),
            ("GROSS_REVENUE", "NULLABLE"),
        ],
    )
    self.assertEqual(
        [(f["name"], f["mode"]) for f in open_v],
        [
            ("ORDER_ID", "REQUIRED"),
            ("CUSTOMER_ID", "REQUIRED"),
            ("ORDER_DATE", "REQUIRED"),
            ("TOTAL_AMOUNT", "REQUIRED"),
        ],
    )

  def test_types_of_every_type_family(self):
    items = self._run(_db2_records())
    all_types = next(
        item["entry"]
        for item in items
        if item["entry"]["name"].endswith("/tables/ALL_TYPES")
    )
    fields = all_types["aspects"]["dataplex-types.global.schema"]["data"][
        "fields"
    ]
    got = [
        (f["name"], f["dataType"], f["metadataType"], f["mode"]) for f in fields
    ]
    self.assertEqual(
        got,
        [
            ("C_SMALLINT", "SMALLINT", "NUMBER", "REQUIRED"),
            ("C_INTEGER", "INT", "NUMBER", "NULLABLE"),
            ("C_BIGINT", "BIGINT", "NUMBER", "NULLABLE"),
            ("C_DECIMAL", "DECIMAL(12, 2)", "NUMBER", "NULLABLE"),
            ("C_DECFLOAT", "null", "OTHER", "NULLABLE"),
            ("C_REAL", "REAL", "NUMBER", "NULLABLE"),
            ("C_DOUBLE", "DOUBLE", "NUMBER", "NULLABLE"),
            ("C_BOOLEAN", "BOOLEAN", "BOOLEAN", "NULLABLE"),
            ("C_CHAR", "CHAR(10)", "STRING", "NULLABLE"),
            ("C_VARCHAR", "VARCHAR(100)", "STRING", "NULLABLE"),
            ("C_LONG_VARCHAR", "null", "OTHER", "NULLABLE"),
            ("C_CLOB", "CLOB", "STRING", "NULLABLE"),
            ("C_GRAPHIC", "GRAPHIC(10)", "STRING", "NULLABLE"),
            ("C_VARGRAPHIC", "VARGRAPHIC(64)", "STRING", "NULLABLE"),
            ("C_DBCLOB", "DBCLOB(1M)", "STRING", "NULLABLE"),
            ("C_CHAR_BIT", "CHAR(8)", "STRING", "NULLABLE"),
            ("C_VARCHAR_BIT", "VARCHAR(32)", "STRING", "NULLABLE"),
            ("C_BINARY", "null", "OTHER", "NULLABLE"),
            ("C_VARBINARY", "null", "OTHER", "NULLABLE"),
            ("C_BLOB", "BLOB(1M)", "STRING", "NULLABLE"),
            ("C_DATE", "DATE", "DATETIME", "NULLABLE"),
            ("C_TIME", "TIME", "DATETIME", "NULLABLE"),
            ("C_TIMESTAMP", "TIMESTAMP", "DATETIME", "NULLABLE"),
            ("C_TIMESTAMP6", "TIMESTAMP", "DATETIME", "NULLABLE"),
            ("C_XML", "XML", "STRING", "NULLABLE"),
            ("C_LONG_VARGRAPHIC", "null", "OTHER", "NULLABLE"),
        ],
    )

  def test_primary_keys_of_the_recorded_tables(self):
    items = self._run(_db2_records())
    analytics = "instance/sales-prod/databases/SALES/schemas/ANALYTICS"
    app = "instance/sales-prod/databases/SALES/schemas/APP"
    pks = {}
    for item in items:
      entry = item["entry"]
      schema = entry.get("aspects", {}).get("dataplex-types.global.schema")
      if schema and "primaryKey" in schema["data"]:
        pks[import_items.entry_id_from_name(entry["name"])] = schema["data"][
            "primaryKey"
        ]["fields"]

    self.assertEqual(
        pks,
        {
            f"{analytics}/tables/DAILY_SUMMARY": ["SUMMARY_DATE"],
            f"{analytics}/tables/WIDE_TBL": ["ID"],
            f"{app}/tables/AWKWARD_COLS": ["ID"],
            f"{app}/tables/CUSTOMERS": ["CUSTOMER_ID"],
            f"{app}/tables/ORDERS": ["ORDER_ID"],
            f"{app}/tables/ORDERS.V2": ["ID"],
        },
    )

  def test_foreign_keys_of_the_recorded_tables_name_the_referenced_entries(
      self,
  ):
    items = self._run(_db2_records())
    app = "instance/sales-prod/databases/SALES/schemas/APP"
    fks = {}
    for item in items:
      entry = item["entry"]
      schema = entry.get("aspects", {}).get("dataplex-types.global.schema")
      if schema and "foreignKeys" in schema["data"]:
        fks[import_items.entry_id_from_name(entry["name"])] = schema["data"][
            "foreignKeys"
        ]

    self.assertEqual(
        fks,
        {
            f"{app}/tables/ORDERS": [{
                "name": "SQL261210094022500",
                "referencedTable": (
                    f"projects/{testing_support.PROJECT_NUMBER}/locations/"
                    "us-central1/entryGroups/db2-sales-prod/entries/"
                    "instance/sales-prod/databases/SALES/schemas/APP/tables/"
                    "CUSTOMERS"
                ),
                "fieldMappings": [
                    {"field": "CUSTOMER_ID", "referencedField": "CUSTOMER_ID"}
                ],
            }]
        },
    )

  def test_foreign_key_to_a_filtered_out_table_is_omitted_and_counted(self):
    customers_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:db2,"
        "sales-prod.SALES.APP.CUSTOMERS,PROD)"
    )
    filtered_records = [
        rec for rec in _db2_records() if _record_urn(rec) != customers_urn
    ]

    items = self._run(filtered_records)

    orders = next(
        item["entry"]
        for item in items
        if item["entry"]["name"].endswith("/tables/ORDERS")
    )
    schema = orders["aspects"]["dataplex-types.global.schema"]["data"]
    props = orders["aspects"][
        "dataplex-connector-types.global.source-metadata"
    ]["data"]["properties"]
    self.assertNotIn("foreignKeys", schema)
    self.assertEqual(props["foreign_keys_omitted"], "1 (SQL261210094022500)")


class Db2RecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "db2.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_the_recipe_check(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertEqual(checked.key, "sales-prod")

  def test_template_sets_every_setting_the_profile_reads(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_sets_every_setting_that_a_rule_requires(self):
    rules = profiles.by_source_type()["db2"].recipe_rules
    required = [rule.setting for rule in rules if rule.required]

    self.assertCountEqual(
        required, ["include_stored_procedures", "include_view_lineage"]
    )
    for setting in required:
      with self.subTest(setting=setting):
        self.assertIs(self.config[setting], False)

  def test_template_sets_every_setting_that_a_rule_checks(self):
    self.assertIs(self.config["include_view_lineage"], False)
    self.assertIs(self.config["include_stored_procedures"], False)
    self.assertIs(self.config["convert_urns_to_lowercase"], False)
    self.assertIs(self.config["include_tables"], True)
    self.assertIs(self.config["include_views"], True)
    self.assertIs(self.config["profiling"]["enabled"], False)
    self.assertIs(self.config["classification"]["enabled"], False)
    self.assertIs(self.config["stateful_ingestion"]["enabled"], False)
    self.assertNotIn("domain", self.config)

  def test_template_has_no_sink_no_transformers_and_no_credential(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertEqual(self.config["host_port"], "${DB2_HOST}")
    self.assertEqual(self.config["username"], "${DB2_USER}")
    self.assertEqual(self.config["password"], "${DB2_PASSWORD}")
    self.assertEqual(
        self.config["uri_args"],
        {
            "Security": "SSL",
            "SSLServerCertificate": "/path/to/db2-ca.arm",
        },
    )
    self.assertEqual(self.config["scheme"], "db2")
    self.assertEqual(
        self.config["schema_pattern"]["deny"],
        ["^NULLID$", "^SQLJ$", "^SYS.*$", "^QSYS2$"],
    )
    self.assertIs(self.config["schema_pattern"]["ignoreCase"], False)
    self.assertEqual(
        self.config["table_pattern"], {"allow": [".*"], "deny": []}
    )
    self.assertEqual(self.config["view_pattern"], {"allow": [".*"], "deny": []})
    self.assertRegex(self.text, r"(?is)local testing.*HOST:50000")

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn(
        "A recipe tells the extractor how to reach IBM Db2", self.text
    )

  def test_fixture_recipe_matches_the_settings_of_the_template(self):
    fixture = _db2_recipe()["source"]["config"]

    for setting in (
        *profiles.by_source_type()["db2"].recipe_settings,
        "scheme",
        "database",
        "env",
        "include_tables",
        "include_views",
        "schema_pattern",
        "include_view_lineage",
        "include_stored_procedures",
        "convert_urns_to_lowercase",
        "profiling",
        "classification",
        "stateful_ingestion",
    ):
      with self.subTest(setting=setting):
        self.assertEqual(fixture[setting], self.config[setting])


if __name__ == "__main__":
  unittest.main()
