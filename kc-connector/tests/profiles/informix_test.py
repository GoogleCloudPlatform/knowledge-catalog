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

"""Tests of the Informix profile.

They cover hierarchy mapping, table and view classification, SQL schema type
mapping, recipe checks, secret redaction, the recipe template, and end-to-end
runs against recorded DataHub output.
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
from kc_connector.core import entities
from kc_connector.core import errors
from kc_connector.core import extraction
from kc_connector.core import gcp
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.core import run as run_lib
from kc_connector.profiles import informix
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_INFORMIX_OUTPUT = testing_support.TESTDATA / "informix" / "datahub_output.json"
_INFORMIX_GOLDEN = (
    testing_support.TESTDATA / "informix" / "kc_import.golden.jsonl"
)
_INFORMIX_ENTRY_GROUP = gcp.EntryGroup(
    testing_support.PROJECT, "us-central1", "informix-sales-prod"
)
_INFORMIX_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "informix",
        "config": {
            "host_port": "informix.example.com:9089",
            "server": "ol_informix1410",
            "database": "stores",
            "username": "ifx_reader",
            "password": "not-a-real-informix-password",
            "extra_props": "SSLCONNECTION=true",
            "accept_ibm_jdbc_license": False,
            "platform_instance": "sales-prod",
            "env": "PROD",
            "include_tables": True,
            "include_views": True,
            "include_foreign_keys": True,
            "include_row_counts": False,
            "include_view_lineage": False,
            "include_ownership": False,
            "stateful_ingestion": {"enabled": False},
        },
    },
    "pipeline_name": "kc-informix-sales-prod",
}

_PROFILE = informix.InformixProfile()
_PROFILES = profiles.by_source_type()
_SETTINGS = {"platform_instance": "sales-prod"}
_DB_URN = "urn:li:container:db-stores"
_SCHEMA_URN = "urn:li:container:schema-informix"
_TABLE_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:informix,"
    "sales-prod.stores.informix.orders,PROD)"
)
_VIEW_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:informix,"
    "sales-prod.stores.informix.active_orders,PROD)"
)


def _informix_recipe() -> dict[str, Any]:
  """Returns a copy of the Informix recipe that a test may change."""
  return copy.deepcopy(dict(_INFORMIX_RECIPE))


def _informix_records() -> list[dict[str, Any]]:
  """Returns the records of the recorded Informix DataHub output."""
  return testing_support.records_of(_INFORMIX_OUTPUT)


def _db_container(**aspects) -> model.Entity:
  aspects.setdefault("containerProperties", {"name": "stores"})
  aspects.setdefault("subTypes", {"typeNames": ["Database"]})
  return model.Entity(_DB_URN, "container", aspects)


def _schema_container(**aspects) -> model.Entity:
  aspects.setdefault("containerProperties", {"name": "informix"})
  aspects.setdefault("subTypes", {"typeNames": ["Schema"]})
  aspects.setdefault("container", {"container": _DB_URN})
  return model.Entity(_SCHEMA_URN, "container", aspects)


def _field(
    path: str,
    native_type: str = "VARCHAR(50)",
    type_class: str = "StringType",
    nullable: bool = True,
    key: bool = False,
):
  return {
      "fieldPath": path,
      "nullable": nullable,
      "nativeDataType": native_type,
      "type": {"type": {f"com.linkedin.schema.{type_class}": {}}},
      "isPartOfKey": key,
  }


def _dataset(
    *,
    urn: str = _TABLE_URN,
    sub_type: str = "Table",
    name: str = "orders",
    fields=None,
    foreign_keys=(),
    **aspects,
) -> model.Entity:
  aspects.setdefault("datasetProperties", {"name": name})
  aspects.setdefault("subTypes", {"typeNames": [sub_type]})
  aspects.setdefault("container", {"container": _SCHEMA_URN})
  schema_meta = (
      {"fields": [_field("id", "SERIAL", "NumberType", nullable=False)]}
      if fields is None
      else {"fields": list(fields)}
  )
  if foreign_keys:
    schema_meta["foreignKeys"] = list(foreign_keys)
  aspects.setdefault("schemaMetadata", schema_meta)
  return model.Entity(urn, "dataset", aspects)


def _convert(*entity_list: model.Entity, settings=None) -> model.Conversion:
  return _PROFILE.convert(
      entity_list, _SETTINGS if settings is None else settings
  )


def _dataset_object(entity: model.Entity) -> model.SourceObject:
  conversion = _convert(_db_container(), _schema_container(), entity)
  if conversion.problems or conversion.skipped:
    raise AssertionError(f"not mapped to objects: {conversion}")
  return conversion.objects[-1]


def _schema(*fields) -> model.Schema:
  return _dataset_object(_dataset(fields=fields)).schema


class TopLevelTest(unittest.TestCase):

  def test_instance_from_the_recipe(self):
    top = _PROFILE.top_level("sales-prod", _SETTINGS)

    self.assertEqual(
        top,
        model.SourceObject(
            level="instance",
            name="sales-prod",
            native_type="SERVER",
            properties={},
        ),
    )

  def test_instance_ignores_extractor_only_settings(self):
    top = _PROFILE.top_level(
        "sales-prod",
        {
            "platform_instance": "sales-prod",
            "env": "PROD",
            "database": "stores",
        },
    )

    self.assertEqual(top.properties, {})

  def test_uses_project_prefixed_entry_source_resources(self):
    self.assertIs(_PROFILE.resource_with_project, True)


class ConvertTest(unittest.TestCase):

  def test_database_and_schema_containers_map_in_hierarchy(self):
    conversion = _convert(_db_container(), _schema_container())

    self.assertEqual(conversion.problems, ())
    self.assertEqual(conversion.skipped, ())
    self.assertEqual(
        conversion.objects,
        (
            model.SourceObject(
                level="database",
                name="stores",
                native_type="DATABASE",
                properties={},
                urn=_DB_URN,
            ),
            model.SourceObject(
                level="schema",
                name="informix",
                native_type="SCHEMA",
                properties={},
                urn=_SCHEMA_URN,
                parent_urn=_DB_URN,
            ),
        ),
    )

  def test_table_dataset_maps_with_sql_access_and_schema(self):
    obj = _dataset_object(_dataset())

    self.assertEqual(obj.level, "table")
    self.assertEqual(obj.name, "orders")
    self.assertEqual(obj.native_type, "TABLE")
    self.assertEqual(obj.parent_urn, _SCHEMA_URN)
    self.assertEqual(obj.properties, {})
    self.assertEqual(obj.aspects, {"sql-access": {"dialect": "Informix"}})
    self.assertIsNotNone(obj.schema)
    self.assertEqual([f.name for f in obj.schema.fields], ["id"])

  def test_view_dataset_maps_to_view_level_with_sql_access(self):
    obj = _dataset_object(
        _dataset(urn=_VIEW_URN, sub_type="View", name="active_orders")
    )

    self.assertEqual(obj.level, "view")
    self.assertEqual(obj.name, "active_orders")
    self.assertEqual(obj.native_type, "VIEW")
    self.assertEqual(obj.parent_urn, _SCHEMA_URN)
    self.assertEqual(obj.aspects, {"sql-access": {"dialect": "Informix"}})

  def test_table_name_with_dots_is_kept_whole(self):
    obj = _dataset_object(_dataset(name="events.v2"))

    self.assertEqual(obj.name, "events.v2")

  def test_entities_that_cannot_be_mapped_are_problems(self):
    no_schema = _dataset()
    no_schema = model.Entity(
        no_schema.urn,
        no_schema.entity_type,
        {k: v for k, v in no_schema.aspects.items() if k != "schemaMetadata"},
    )
    cases = (
        (
            "unknown entity type",
            (model.Entity("urn:li:corpuser:informix", "corpuser", {}),),
            "urn:li:corpuser:informix",
            "not known to come from",
        ),
        (
            "query entity type",
            (model.Entity("urn:li:query:q1", "query", {}),),
            "urn:li:query:q1",
            "entities of type 'query' are not known",
        ),
        (
            "database missing name",
            (_db_container(containerProperties={}),),
            _DB_URN,
            "database has no name",
        ),
        (
            "unknown container sub-type",
            (_db_container(subTypes={"typeNames": ["Namespace"]}),),
            _DB_URN,
            r"sub-types \['Namespace'\]",
        ),
        (
            "schema missing parent",
            (_db_container(), _schema_container(container={})),
            _SCHEMA_URN,
            "container aspect of the schema is empty",
        ),
        (
            "unknown dataset sub-type",
            (
                _db_container(),
                _schema_container(),
                _dataset(subTypes={"typeNames": ["Materialized View"]}),
            ),
            _TABLE_URN,
            r"sub-types \['Materialized View'\]",
        ),
        (
            "dataset missing name",
            (
                _db_container(),
                _schema_container(),
                _dataset(datasetProperties={}),
            ),
            _TABLE_URN,
            "table has no name",
        ),
        (
            "dataset missing schemaMetadata",
            (_db_container(), _schema_container(), no_schema),
            _TABLE_URN,
            "table has no schema",
        ),
        (
            "dataset parented directly under database",
            (_db_container(), _dataset(container={"container": _DB_URN})),
            _TABLE_URN,
            "puts every table in a schema",
        ),
    )
    for label, batch, bad_urn, pattern in cases:
      with self.subTest(label=label):
        conversion = _convert(*batch)
        self.assertEqual(len(conversion.problems), 1)
        self.assertEqual(conversion.problems[0].urn, bad_urn)
        self.assertRegex(conversion.problems[0].message, pattern)

  def test_no_object_copies_extractor_custom_properties_or_view_sql(self):
    view_sql = "SELECT id FROM stores:informix.orders WHERE status = 'open'"
    conversion = _convert(
        _db_container(
            containerProperties={
                "name": "stores",
                "customProperties": {"platform": "informix", "env": "PROD"},
            }
        ),
        _schema_container(
            containerProperties={
                "name": "informix",
                "customProperties": {"schema": "informix"},
            }
        ),
        _dataset(
            urn=_VIEW_URN,
            sub_type="View",
            name="active_orders",
            datasetProperties={
                "name": "active_orders",
                "customProperties": {
                    "is_view": "True",
                    "view_definition": view_sql,
                },
            },
            viewProperties={"viewLogic": view_sql, "viewLanguage": "SQL"},
        ),
    )

    self.assertEqual(conversion.problems, ())
    for obj in conversion.objects:
      self.assertEqual(obj.properties, {})
      self.assertNotIn("SELECT", str(obj))

  def test_recorded_output_maps_without_problems(self):
    output = entities.parse(_informix_records())

    conversion = _PROFILE.convert(output.entities, _SETTINGS)

    self.assertEqual(conversion.problems, ())
    self.assertEqual(conversion.skipped, ())
    self.assertEqual(
        {(obj.level, obj.name) for obj in conversion.objects},
        {
            ("database", "kc_ref"),
            ("schema", "informix"),
            ("schema", "sales"),
            ("table", "orders"),
            ("table", "products"),
            ("table", "order items"),
            ("table", "child_with_excluded_fk"),
            ("table", "CustomerNotes"),
            ("table", "refunds"),
            ("table", "omitted_pk_demo"),
            ("table", "type_samples"),
            ("view", "open_orders"),
            ("table", "events.v2"),
            ("table", "daily/café"),
            ("table", "daily_summary"),
        },
    )


class SchemaTest(unittest.TestCase):

  def test_empty_schema(self):
    self.assertEqual(_schema(), model.Schema(()))

  def test_all_informix_types(self):
    cases = (
        ("CHAR", "StringType", "STRING"),
        ("CHAR(10)", "StringType", "STRING"),
        ("VARCHAR", "StringType", "STRING"),
        ("VARCHAR(100)", "StringType", "STRING"),
        ("NCHAR(4)", "StringType", "STRING"),
        ("NVARCHAR(80)", "StringType", "STRING"),
        ("LVARCHAR(500)", "StringType", "STRING"),
        ("TEXT", "StringType", "STRING"),
        ("CLOB", "StringType", "STRING"),
        ("SMALLINT", "NumberType", "NUMBER"),
        ("INTEGER", "NumberType", "NUMBER"),
        ("INT8", "NumberType", "NUMBER"),
        ("BIGINT", "NumberType", "NUMBER"),
        ("SERIAL", "NumberType", "NUMBER"),
        ("SERIAL8", "NumberType", "NUMBER"),
        ("BIGSERIAL", "NumberType", "NUMBER"),
        ("FLOAT", "NumberType", "NUMBER"),
        ("SMALLFLOAT", "NumberType", "NUMBER"),
        ("DECIMAL", "NumberType", "NUMBER"),
        ("MONEY", "NumberType", "NUMBER"),
        ("BOOLEAN", "BooleanType", "BOOLEAN"),
        ("BYTE", "BytesType", "STRING"),
        ("BLOB", "BytesType", "STRING"),
        ("DATE", "DateType", "DATETIME"),
        ("DATETIME", "TimeType", "DATETIME"),
        ("INTERVAL", "TimeType", "DATETIME"),
        ("DURATION_T", "TimeType", "DATETIME"),
        ("SET", "RecordType", "OTHER"),
        ("MULTISET", "RecordType", "OTHER"),
        ("LIST", "RecordType", "OTHER"),
        ("ADDRESS_T", "RecordType", "OTHER"),
        ("USD_AMT", "NumberType", "NUMBER"),
        ("JSON", "NullType", "OTHER"),
        ("BSON", "NullType", "OTHER"),
        ("UNKNOWN(99)", "NullType", "OTHER"),
    )
    for native_type, type_class, metadata_type in cases:
      with self.subTest(native_type=native_type, type_class=type_class):
        (field,) = _schema(_field("c", native_type, type_class)).fields
        self.assertEqual(field.data_type, native_type)
        self.assertEqual(field.metadata_type, metadata_type)
        self.assertEqual(field.mode, "NULLABLE")
        self.assertEqual(field.annotations, {})

  def test_required_and_nullable_modes(self):
    pk, opt = _schema(
        _field("order_id", "SERIAL", "NumberType", nullable=False),
        _field("note", "VARCHAR(50)", "StringType", nullable=True),
    ).fields

    self.assertEqual(pk.mode, "REQUIRED")
    self.assertEqual(opt.mode, "NULLABLE")

  def test_dotted_and_rejected_column_names(self):
    schema = _schema(
        _field("ok"),
        _field("col.with.dot", "INTEGER", "NumberType"),
        _field("a."),
        _field(".a"),
        _field("@ver"),
        _field("bad*col"),
        _field(""),
    )

    self.assertEqual(
        [f.name for f in schema.fields], ["ok", "col.with.dot", "a.", ".a"]
    )
    self.assertEqual(schema.omitted_paths, ("@ver", "bad*col", ""))

  def test_malformed_schema_becomes_a_problem(self):
    conversion = _convert(
        _db_container(),
        _schema_container(),
        _dataset(schemaMetadata={"fields": ["not-a-dict"]}),
    )

    self.assertEqual(len(conversion.problems), 1)
    self.assertEqual(conversion.problems[0].urn, _TABLE_URN)
    self.assertRegex(conversion.problems[0].message, "not a JSON object")

  def test_primary_keys_single_composite_absent_and_view(self):
    single = _dataset_object(
        _dataset(
            fields=(
                _field("id", "SERIAL", "NumberType", nullable=False, key=True),
                _field("note", "VARCHAR(50)", "StringType"),
            )
        )
    )
    self.assertEqual(single.schema.primary_key, ("id",))

    composite = _dataset_object(
        _dataset(
            fields=(
                _field(
                    "order_id",
                    "INTEGER",
                    "NumberType",
                    nullable=False,
                    key=True,
                ),
                _field(
                    "line_no",
                    "SMALLINT",
                    "NumberType",
                    nullable=False,
                    key=True,
                ),
                _field("qty", "INTEGER", "NumberType", nullable=False),
            )
        )
    )
    self.assertEqual(composite.schema.primary_key, ("order_id", "line_no"))

    no_pk = _dataset_object(
        _dataset(fields=(_field("note", "VARCHAR(50)", "StringType"),))
    )
    self.assertEqual(no_pk.schema.primary_key, ())

    view = _dataset_object(
        _dataset(
            urn=_VIEW_URN,
            sub_type="View",
            name="active_orders",
            fields=(
                _field("id", "INTEGER", "NumberType", nullable=False),
            ),
        )
    )
    self.assertEqual(view.schema.primary_key, ())

  def test_primary_key_with_omitted_column_sets_primary_key_omitted(self):
    obj = _dataset_object(
        _dataset(
            fields=(
                _field("id", "INTEGER", "NumberType", nullable=False, key=True),
                _field(
                    "@bad", "INTEGER", "NumberType", nullable=False, key=True
                ),
            )
        )
    )

    self.assertEqual(obj.schema.primary_key, ())
    self.assertEqual(obj.properties, {"primary_key_omitted": "true"})

  def test_foreign_keys_in_scope_and_omitted_targets(self):
    items_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:informix,"
        "sales-prod.stores.informix.order_items,PROD)"
    )
    excluded_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:informix,"
        "sales-prod.stores.informix.filtered_products,PROD)"
    )
    orders = _dataset(
        urn=_TABLE_URN,
        name="orders",
        fields=(
            _field("id", "SERIAL", "NumberType", nullable=False, key=True),
            _field("@secret", "INTEGER", "NumberType", nullable=False),
        ),
    )
    items = _dataset(
        urn=items_urn,
        name="order_items",
        fields=(
            _field(
                "order_id", "INTEGER", "NumberType", nullable=False, key=True
            ),
            _field(
                "line_no", "SMALLINT", "NumberType", nullable=False, key=True
            ),
            _field("sku", "VARCHAR(20)", "StringType", nullable=False),
            _field("secret_ref", "INTEGER", "NumberType", nullable=False),
        ),
        foreign_keys=(
            {
                "name": "fk_items_order",
                "foreignDataset": _TABLE_URN,
                "sourceFields": [
                    f"urn:li:schemaField:({items_urn},order_id)"
                ],
                "foreignFields": [f"urn:li:schemaField:({_TABLE_URN},id)"],
            },
            {
                "name": "fk_items_filtered",
                "foreignDataset": excluded_urn,
                "sourceFields": [f"urn:li:schemaField:({items_urn},sku)"],
                "foreignFields": [f"urn:li:schemaField:({excluded_urn},sku)"],
            },
            {
                "name": "fk_items_omitted_col",
                "foreignDataset": _TABLE_URN,
                "sourceFields": [
                    f"urn:li:schemaField:({items_urn},secret_ref)"
                ],
                "foreignFields": [
                    f"urn:li:schemaField:({_TABLE_URN},@secret)"
                ],
            },
        ),
    )

    conversion = _convert(_db_container(), _schema_container(), orders, items)

    self.assertEqual(conversion.problems, ())
    by_urn = {obj.urn: obj for obj in conversion.objects}
    mapped_items = by_urn[items_urn]
    self.assertEqual(
        mapped_items.schema.foreign_keys,
        (
            model.ForeignKey(
                referenced_urn=_TABLE_URN,
                columns=(("order_id", "id"),),
                name="fk_items_order",
            ),
        ),
    )
    self.assertEqual(
        mapped_items.properties,
        {"foreign_keys_omitted": "2 (fk_items_filtered, fk_items_omitted_col)"},
    )

  def test_composite_foreign_key_is_left_out_and_counted(self):
    lines_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:informix,"
        "sales-prod.stores.informix.order_lines,PROD)"
    )
    shipments_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:informix,"
        "sales-prod.stores.informix.shipments,PROD)"
    )
    lines = _dataset(
        urn=lines_urn,
        name="order_lines",
        fields=(
            _field(
                "order_id", "INTEGER", "NumberType", nullable=False, key=True
            ),
            _field(
                "line_no", "SMALLINT", "NumberType", nullable=False, key=True
            ),
        ),
    )
    shipments = _dataset(
        urn=shipments_urn,
        name="shipments",
        fields=(
            _field("order_id", "INTEGER", "NumberType", nullable=False),
            _field("line_no", "SMALLINT", "NumberType", nullable=False),
        ),
        foreign_keys=(
            {
                "name": "fk_ship_line",
                "foreignDataset": lines_urn,
                "sourceFields": [
                    f"urn:li:schemaField:({shipments_urn},order_id)",
                    f"urn:li:schemaField:({shipments_urn},line_no)",
                ],
                "foreignFields": [
                    f"urn:li:schemaField:({lines_urn},order_id)",
                    f"urn:li:schemaField:({lines_urn},line_no)",
                ],
            },
            {
                "name": "fk_ship_order",
                "foreignDataset": _TABLE_URN,
                "sourceFields": [
                    f"urn:li:schemaField:({shipments_urn},order_id)"
                ],
                "foreignFields": [f"urn:li:schemaField:({_TABLE_URN},id)"],
            },
        ),
    )

    conversion = _convert(
        _db_container(), _schema_container(), _dataset(), lines, shipments
    )

    self.assertEqual(conversion.problems, ())
    mapped = {obj.urn: obj for obj in conversion.objects}[shipments_urn]
    self.assertEqual(
        mapped.schema.foreign_keys,
        (
            model.ForeignKey(
                referenced_urn=_TABLE_URN,
                columns=(("order_id", "id"),),
                name="fk_ship_order",
            ),
        ),
    )
    self.assertEqual(
        mapped.properties, {"foreign_keys_omitted": "1 (fk_ship_line)"}
    )


class RecipeTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.recipe = _informix_recipe()
    self.config = self.recipe["source"]["config"]

  def assert_refused(self, message_pattern: str) -> errors.RefusalError:
    with self.assertRaisesRegex(errors.RefusalError, message_pattern) as raised:
      recipe_lib.check(self.recipe, _PROFILES)
    return raised.exception

  def test_template_recipe_passes(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.profile.source_type, "informix")
    self.assertEqual(checked.key, "sales-prod")
    self.assertEqual(checked.settings, {"platform_instance": "sales-prod"})

  def test_disabled_default_on_flags_are_required_false(self):
    for setting in (
        "include_row_counts",
        "include_view_lineage",
        "include_ownership",
    ):
      with self.subTest(setting=setting, case="missing"):
        recipe = _informix_recipe()
        del recipe["source"]["config"][setting]
        with self.assertRaisesRegex(
            errors.RefusalError, rf"does not set source\.config\.{setting}"
        ):
          recipe_lib.check(recipe, _PROFILES)

      with self.subTest(setting=setting, case="true"):
        recipe = _informix_recipe()
        recipe["source"]["config"][setting] = True
        with self.assertRaisesRegex(
            errors.RefusalError, rf"source\.config\.{setting} is True"
        ):
          recipe_lib.check(recipe, _PROFILES)

  def test_profiling_and_classification_must_be_false_or_unset(self):
    for setting in ("profiling", "classification"):
      with self.subTest(setting=setting):
        recipe = _informix_recipe()
        recipe["source"]["config"][setting] = {"enabled": True}
        with self.assertRaisesRegex(
            errors.RefusalError, "Set it to one of: False"
        ):
          recipe_lib.check(recipe, _PROFILES)

        recipe["source"]["config"][setting] = {"enabled": False}
        recipe_lib.check(recipe, _PROFILES)

  def test_domain_and_lowercase_urns_are_refused(self):
    self.config["domain"] = {"sales": {"allow": [".*"]}}
    self.assert_refused(r"sets source\.config\.domain")

    del self.config["domain"]
    self.config["convert_urns_to_lowercase"] = True
    self.assert_refused(r"source\.config\.convert_urns_to_lowercase is True")

    self.config["convert_urns_to_lowercase"] = False
    recipe_lib.check(self.recipe, _PROFILES)

  def test_boolean_optional_flags_refuse_non_booleans(self):
    for setting in (
        "include_tables",
        "include_views",
        "include_foreign_keys",
        "accept_ibm_jdbc_license",
    ):
      with self.subTest(setting=setting):
        recipe = _informix_recipe()
        recipe["source"]["config"][setting] = "true"
        with self.assertRaisesRegex(
            errors.RefusalError, rf"source\.config\.{setting} is 'true'"
        ):
          recipe_lib.check(recipe, _PROFILES)

  def test_optional_flags_may_be_omitted(self):
    for setting in (
        "include_tables",
        "include_views",
        "include_foreign_keys",
        "accept_ibm_jdbc_license",
    ):
      del self.config[setting]

    recipe_lib.check(self.recipe, _PROFILES)

  def test_informix_profile_redacts_connection_and_driver_settings(self):
    self.config["extra_props"] = (
        "SSLCONNECTION=true;"
        "SSL_TRUSTSTORE=/etc/ssl/informix-truststore.jks;"
        "SSL_TRUSTSTORE_PASSWORD=not-a-real-truststore-password"
    )
    self.config["driver_jar_paths"] = ["/opt/informix/jdbc-4.50.10.jar"]
    self.config["driver_cache_dir"] = "/var/cache/informix-jars"
    profile = _PROFILES["informix"]

    secrets = redaction.secret_texts(self.recipe, profile)

    for expected_secret in (
        "informix.example.com:9089",
        "ol_informix1410",
        "ifx_reader",
        "not-a-real-informix-password",
        (
            "SSLCONNECTION=true;"
            "SSL_TRUSTSTORE=/etc/ssl/informix-truststore.jks;"
            "SSL_TRUSTSTORE_PASSWORD=not-a-real-truststore-password"
        ),
        "/etc/ssl/informix-truststore.jks",
        "not-a-real-truststore-password",
        "/opt/informix/jdbc-4.50.10.jar",
        "/var/cache/informix-jars",
    ):
      self.assertIn(expected_secret, secrets)
    for printable in ("sales-prod", "stores", "PROD"):
      self.assertNotIn(printable, secrets)

  def test_refusal_does_not_print_a_connection_setting(self):
    self.config["include_ownership"] = True

    refusal = self.assert_refused("include_ownership")

    self.assertNotIn("not-a-real-informix-password", str(refusal))
    self.assertNotIn("informix.example.com", str(refusal))


class RecordedOutputTest(unittest.TestCase):
  """Checks the live Informix 15.0 reference recording."""

  def test_recorded_kc_ref_maps_keys_omissions_and_types(self):
    grouped = entities.parse(_informix_records())
    conversion = _PROFILE.convert(grouped.entities, _SETTINGS)

    self.assertEqual(conversion.problems, ())
    self.assertEqual(conversion.skipped, ())
    by_name = {(obj.level, obj.name): obj for obj in conversion.objects}
    self.assertIn(("database", "kc_ref"), by_name)
    self.assertIn(("schema", "informix"), by_name)
    self.assertIn(("schema", "sales"), by_name)
    self.assertEqual(by_name[("table", "orders")].schema.primary_key, ("id",))
    self.assertEqual(
        by_name[("table", "order items")].schema.primary_key,
        ("order_id", "line_no"),
    )
    self.assertEqual(
        len(by_name[("table", "order items")].schema.foreign_keys), 2
    )
    self.assertEqual(
        by_name[("table", "daily_summary")].schema.primary_key,
        ("summary_date", "sku"),
    )
    self.assertEqual(
        len(by_name[("table", "daily_summary")].schema.foreign_keys), 1
    )
    self.assertEqual(by_name[("table", "refunds")].schema.primary_key, ())
    self.assertEqual(by_name[("view", "open_orders")].schema.primary_key, ())
    self.assertEqual(
        by_name[("table", "omitted_pk_demo")].properties,
        {"primary_key_omitted": "true"},
    )
    self.assertEqual(
        by_name[("table", "child_with_excluded_fk")].properties,
        {"foreign_keys_omitted": "1 (fk_child_excluded)"},
    )
    sample_types = {
        f.name: f.metadata_type
        for f in by_name[("table", "type_samples")].schema.fields
    }
    self.assertEqual(sample_types["c_byte"], "STRING")
    self.assertEqual(sample_types["c_blob"], "STRING")
    self.assertEqual(sample_types["c_interval"], "DATETIME")
    self.assertEqual(sample_types["c_duration"], "DATETIME")
    self.assertEqual(sample_types["c_json"], "OTHER")
    self.assertEqual(sample_types["c_bson"], "OTHER")


class RunTest(unittest.TestCase):
  """Whole runs on the recorded output, with fakes for what is outside."""

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.output = pathlib.Path(folder.name) / "kc_import.jsonl"

  def run_connector(
      self, entry_group: gcp.EntryGroup = _INFORMIX_ENTRY_GROUP
  ) -> dict[str, Any]:
    """Runs the connector on the recorded output.

    Args:
      entry_group: The entry group that the import file is for.

    Returns:
      The entries of the import file by entry ID.
    """
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=entry_group,
            output=self.output,
        ),
        testing_support.environment(
            _informix_recipe(),
            testing_support.FakeDatahub(_informix_records()),
            testing_support.google_cloud(),
            [],
        ),
    )
    entries = {}
    for line in self.output.read_text(encoding="utf-8").splitlines():
      entry = json.loads(line)["entry"]
      entries[import_items.entry_id_from_name(entry["name"])] = entry
    return entries

  def test_resources_name_the_project_and_the_unchanged_names(self):
    self.assertIs(_PROFILE.resource_with_project, True)

    entries = self.run_connector()

    kc_ref = "projects/example-project/instances/sales-prod/databases/kc_ref"
    informix_id = "instance/sales-prod/databases/kc_ref/schemas/informix"
    sales_id = "instance/sales-prod/databases/kc_ref/schemas/sales"
    self.assertEqual(
        {
            entry_id: entries[entry_id]["entrySource"]["resource"]
            for entry_id in (
                "instance/sales-prod",
                "instance/sales-prod/databases/kc_ref",
                informix_id,
                f"{informix_id}/tables/orders",
                f"{informix_id}/tables/order~20items",
                f"{informix_id}/tables/CustomerNotes",
                f"{informix_id}/views/open_orders",
                f"{sales_id}/tables/events.v2",
                f"{sales_id}/tables/daily~2Fcaf~C3~A9",
            )
        },
        {
            "instance/sales-prod": (
                "projects/example-project/instances/sales-prod"
            ),
            "instance/sales-prod/databases/kc_ref": kc_ref,
            informix_id: f"{kc_ref}/schemas/informix",
            f"{informix_id}/tables/orders": (
                f"{kc_ref}/schemas/informix/tables/orders"
            ),
            f"{informix_id}/tables/order~20items": (
                f"{kc_ref}/schemas/informix/tables/order items"
            ),
            f"{informix_id}/tables/CustomerNotes": (
                f"{kc_ref}/schemas/informix/tables/CustomerNotes"
            ),
            f"{informix_id}/views/open_orders": (
                f"{kc_ref}/schemas/informix/views/open_orders"
            ),
            f"{sales_id}/tables/events.v2": (
                f"{kc_ref}/schemas/sales/tables/events.v2"
            ),
            f"{sales_id}/tables/daily~2Fcaf~C3~A9": (
                f"{kc_ref}/schemas/sales/tables/daily/café"
            ),
        },
    )

  def test_resources_name_the_project_by_number_when_the_group_does(self):
    entries = self.run_connector(
        entry_group=gcp.EntryGroup(
            testing_support.PROJECT_NUMBER, "us-central1", "informix-sales-prod"
        )
    )

    orders = entries[
        "instance/sales-prod/databases/kc_ref/schemas/informix/tables/orders"
    ]
    self.assertEqual(
        orders["entrySource"]["resource"],
        "projects/123456789012/instances/sales-prod/databases/kc_ref/schemas/"
        "informix/tables/orders",
    )


class InformixRecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "informix.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_the_recipe_check(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertEqual(checked.key, "sales-prod")

  def test_template_sets_every_setting_the_profile_reads(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_sets_every_required_rule_setting(self):
    rules = profiles.by_source_type()["informix"].recipe_rules
    required = [rule.setting for rule in rules if rule.required]

    self.assertCountEqual(
        required,
        [
            "include_row_counts",
            "include_view_lineage",
            "include_ownership",
        ],
    )
    for setting in required:
      with self.subTest(setting=setting):
        self.assertIs(self.config[setting], False)
    self.assertIs(self.config["include_foreign_keys"], True)

  def test_template_has_no_sink_no_transformers_and_no_credential(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertEqual(self.config["host_port"], "${INFORMIX_HOST_PORT}")
    self.assertEqual(self.config["server"], "${INFORMIX_SERVER}")
    self.assertEqual(self.config["username"], "${INFORMIX_USER}")
    self.assertEqual(self.config["password"], "${INFORMIX_PASSWORD}")
    self.assertEqual(self.config["extra_props"], "SSLCONNECTION=true")
    self.assertNotIn("sslconnection=false", self.text.lower())
    self.assertIn("${INFORMIX_TRUSTSTORE_PASSWORD}", self.text)
    self.assertRegex(self.text, r"(?i)local testing.*non-TLS")
    self.assertNotIn("driver_jar_paths", self.config)
    self.assertRegex(self.text, r"(?m)^    # driver_jar_paths:")
    self.assertIs(self.config["accept_ibm_jdbc_license"], False)

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn(
        "A recipe tells the extractor how to reach Informix", self.text
    )

  def test_golden_test_uses_the_settings_of_the_template(self):
    fixture = _informix_recipe()["source"]["config"]

    for setting in (
        *profiles.by_source_type()["informix"].recipe_settings,
        "database",
        "env",
        "extra_props",
        "include_tables",
        "include_views",
        "include_row_counts",
        "include_foreign_keys",
        "include_view_lineage",
        "include_ownership",
        "accept_ibm_jdbc_license",
        "stateful_ingestion",
    ):
      with self.subTest(setting=setting):
        self.assertEqual(fixture[setting], self.config[setting])


class InformixRunTest(unittest.TestCase):
  """End-to-end runs of the Informix profile against recorded DataHub output."""

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.folder = pathlib.Path(folder.name)
    self.output = self.folder / "kc_import.jsonl"
    self.lines: list[str] = []
    self.recipe = _informix_recipe()
    self.datahub = testing_support.FakeDatahub(_informix_records())
    self.http = testing_support.google_cloud()

  def printed(self) -> str:
    return "\n".join(self.lines)

  def run_informix(self, **options) -> None:
    options.setdefault("output", self.output)
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("informix.yaml"),
            entry_group=_INFORMIX_ENTRY_GROUP,
            **options,
        ),
        testing_support.environment(
            self.recipe, self.datahub, self.http, self.lines
        ),
    )

  def test_import_file_equals_the_golden_file(self):
    self.run_informix()

    content = self.output.read_bytes()
    self.assertEqual(content, _INFORMIX_GOLDEN.read_bytes())
    self.assertNotIn(b"datahub", content.lower())
    self.assertIn(
        "extractor output not used: 15 x browsePathsV2, 15 x status, 1 x"
        " viewProperties",
        self.lines,
    )
    self.assertIn(
        "schema fields left out, because Knowledge Catalog rejects their"
        " names or takes no more than 10,000 fields in one schema: 3",
        self.lines,
    )

  def test_same_input_gives_the_same_bytes(self):
    self.run_informix()
    first = self.output.read_bytes()
    self.run_informix()

    self.assertEqual(self.output.read_bytes(), first)

  def test_bucket_uploads_and_starts_informix_import_job(self):
    self.run_informix(bucket="my-bucket")

    jobs = [r for r in self.http.requests if "/metadataJobs?" in r[1]]
    self.assertEqual(len(jobs), 1)
    self.assertIn(
        "metadataJobId=informix-sales-prod-20260102-030405", jobs[0][1]
    )
    entry_types_prefix = (
        "projects/dataplex-connector-types/locations/global/entryTypes/"
    )
    self.assertEqual(
        json.loads(jobs[0][2]),
        {
            "type": "IMPORT",
            "importSpec": {
                "sourceStorageUri": (
                    "gs://my-bucket/informix/sales-prod/20260102T030405Z/"
                ),
                "entrySyncMode": "FULL",
                "aspectSyncMode": "INCREMENTAL",
                "scope": {
                    "entryGroups": [
                        "projects/123456789012/locations/us-central1"
                        "/entryGroups/informix-sales-prod"
                    ],
                    "entryTypes": [
                        entry_types_prefix + "database-instance",
                        entry_types_prefix + "database-database",
                        entry_types_prefix + "database-schema",
                        entry_types_prefix + "database-table",
                        entry_types_prefix + "database-view",
                    ],
                    "aspectTypes": [
                        (
                            "projects/dataplex-connector-types/locations/global"
                            "/aspectTypes/source-metadata"
                        ),
                        (
                            "projects/dataplex-types/locations/global"
                            "/aspectTypes/schema"
                        ),
                        (
                            "projects/dataplex-types/locations/global"
                            "/aspectTypes/sql-access"
                        ),
                    ],
                },
            },
        },
    )

  def test_unmapped_column_type_warning_is_accepted_and_printed(self):
    self.datahub = testing_support.FakeDatahub(
        _informix_records(),
        warnings=[
            extraction.LogEntry(
                "Unmapped Informix column type",
                "Column type has no DataHub mapping; using NullType.",
                ("extra_json coltype=40 native=JSON",),
            )
        ],
    )

    self.run_informix()

    self.assertTrue(self.output.is_file())
    self.assertIn(
        "extractor warning accepted as normal for this source: Unmapped"
        " Informix column type: Column type has no DataHub mapping; using"
        " NullType. (extra_json coltype=40 native=JSON)",
        self.printed(),
    )

  def test_composite_foreign_key_warning_is_accepted_and_printed(self):
    self.datahub = testing_support.FakeDatahub(
        _informix_records(),
        warnings=[
            extraction.LogEntry(
                "Composite foreign key columns may be misaligned",
                "Informix's catalog does not guarantee child/parent column"
                " pairing order for composite keys; columns are paired"
                " best-effort.",
                ("sales.shipments fk=fk_ship_line",),
            )
        ],
    )

    self.run_informix()

    self.assertTrue(self.output.is_file())
    self.assertIn(
        "extractor warning accepted as normal for this source: Composite"
        " foreign key columns may be misaligned: Informix's catalog does not"
        " guarantee child/parent column pairing order for composite keys;"
        " columns are paired best-effort. (sales.shipments fk=fk_ship_line)."
        " It means: a foreign key has more than one column, which the"
        " extractor may pair wrongly; the key is left out and counted in"
        " foreign_keys_omitted.",
        self.printed(),
    )

  def test_failed_to_ingest_table_warning_is_refused(self):
    self.datahub = testing_support.FakeDatahub(
        _informix_records(),
        warnings=[
            extraction.LogEntry(
                "Failed to ingest table",
                "Skipping object due to an error during extraction.",
                ("informix.broken_table",),
            )
        ],
    )

    with self.assertRaisesRegex(
        errors.RefusalError, "warning that is not known to be harmless"
    ):
      self.run_informix()

    self.assertFalse(self.output.exists())

  def test_never_prints_informix_secrets_or_server_details(self):
    self.recipe["source"]["config"]["extra_props"] = (
        "SSLCONNECTION=true;"
        "SSL_TRUSTSTORE=/etc/ssl/informix-truststore.jks;"
        "SSL_TRUSTSTORE_PASSWORD=not-a-real-truststore-password"
    )
    self.recipe["source"]["config"]["driver_jar_paths"] = [
        "/opt/informix/jdbc-4.50.10.jar"
    ]
    self.datahub = testing_support.FakeDatahub(
        [],
        failures=[
            extraction.LogEntry(
                "Pipeline Error",
                "Connection failed",
                (
                    (
                        "host informix.example.com:9089 server ol_informix1410"
                        " user ifx_reader pass not-a-real-informix-password"
                        " truststore /etc/ssl/informix-truststore.jks"
                        " ts_pass not-a-real-truststore-password"
                        " jar /opt/informix/jdbc-4.50.10.jar db stores"
                        " instance sales-prod PROD"
                    ),
                ),
            )
        ],
    )

    with self.assertRaisesRegex(
        errors.RefusalError, "extractor reported a failure"
    ) as raised:
      self.run_informix()

    rendered = (
        str(raised.exception) + "\n" + "\n".join(raised.exception.details)
    )
    for secret in (
        "informix.example.com:9089",
        "ol_informix1410",
        "ifx_reader",
        "not-a-real-informix-password",
        "/etc/ssl/informix-truststore.jks",
        "not-a-real-truststore-password",
        "/opt/informix/jdbc-4.50.10.jar",
    ):
      self.assertNotIn(secret, rendered)
    self.assertIn("db stores instance sales-prod PROD", rendered)

  def test_warning_that_quotes_host_and_truststore_is_printed_without_them(
      self,
  ):
    self.recipe["source"]["config"]["extra_props"] = (
        "SSLCONNECTION=true;"
        "SSL_TRUSTSTORE=/etc/ssl/informix-truststore.jks;"
        "SSL_TRUSTSTORE_PASSWORD=not-a-real-truststore-password"
    )
    self.datahub = testing_support.FakeDatahub(
        _informix_records(),
        warnings=[
            extraction.LogEntry(
                "Failed to ingest table",
                "Connection reset",
                (
                    (
                        "stores.informix.orders on informix.example.com:9089"
                        " with /etc/ssl/informix-truststore.jks"
                    ),
                ),
            )
        ],
    )

    with self.assertRaisesRegex(
        errors.RefusalError, "warning that is not known to be harmless"
    ) as raised:
      self.run_informix()

    rendered = "\n".join(
        [str(raised.exception), *raised.exception.details, *self.lines]
    )
    self.assertNotIn("informix.example.com", rendered)
    self.assertNotIn("/etc/ssl/informix-truststore.jks", rendered)
    self.assertIn("stores.informix.orders on *** with ***", rendered)

  def test_database_with_no_tables_triggers_deletion_check(self):
    db_only = [
        r
        for r in _informix_records()
        if r["entityUrn"] == "urn:li:container:77733c99e795642e6eb664d563617cda"
    ]
    self.datahub = testing_support.FakeDatahub(db_only)
    prefix = (
        "projects/123456789012/locations/us-central1/entryGroups"
        "/informix-sales-prod/entries/"
    )
    existing = [
        {
            "name": prefix + entry_id,
            "entryType": (
                "projects/dataplex-connector-types/locations/global/entryTypes"
                f"/{entry_type}"
            ),
            "entrySource": {"system": "INFORMIX"},
        }
        for entry_id, entry_type in (
            ("instance/sales-prod", "database-instance"),
            ("instance/sales-prod/databases/kc_ref", "database-database"),
            (
                "instance/sales-prod/databases/kc_ref/schemas/informix",
                "database-schema",
            ),
            (
                "instance/sales-prod/databases/kc_ref/schemas/informix/"
                "tables/orders",
                "database-table",
            ),
        )
    ]
    self.http = testing_support.google_cloud(existing)

    with self.assertRaisesRegex(
        errors.RefusalError, r"will delete 2 of 4 existing entries \(50\.0%\)"
    ):
      self.run_informix()

    self.assertFalse(self.output.exists())

  def test_import_file_contains_no_view_sql_or_datahub_urns(self):
    self.run_informix()

    lowered = self.output.read_text(encoding="utf-8").lower()
    for forbidden in (
        "create view",
        "select ",
        "viewlogic",
        "view_definition",
        "urn:li:",
    ):
      self.assertNotIn(forbidden, lowered)


if __name__ == "__main__":
  unittest.main()
