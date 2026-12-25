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

"""Tests of the Cassandra profile.

They cover its mapping, CQL type table, description truncation, recipe rules,
redaction, warning refusal, and end-to-end golden output.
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
from kc_connector.profiles import cassandra
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_CASSANDRA_OUTPUT = (
    testing_support.TESTDATA / "cassandra" / "datahub_output.json"
)
_CASSANDRA_GOLDEN = (
    testing_support.TESTDATA / "cassandra" / "kc_import.golden.jsonl"
)
_CASSANDRA_ENTRY_GROUP = gcp.EntryGroup(
    testing_support.PROJECT, "us-central1", "cassandra-shop-prod"
)
_CASSANDRA_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "cassandra",
        "config": {
            "contact_point": "cassandra-node.example.com",
            "port": 9042,
            "username": "cassandra_reader",
            "password": "not-a-real-cassandra-password",
            "platform_instance": "shop-prod",
            "env": "PROD",
            "profiling": {"enabled": False},
            "stateful_ingestion": {"enabled": False},
        },
    },
    "pipeline_name": "kc-cassandra-shop-prod",
}
_PROFILE = cassandra.CassandraProfile()
_PROFILES = profiles.by_source_type()
_SETTINGS = {"platform_instance": "shop-prod"}
_KEYSPACE_URN = "urn:li:container:abc"
_TABLE_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:cassandra,shop-prod.shop.orders,PROD)"
)
_VIEW_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:cassandra,"
    "shop-prod.shop.orders_by_customer,PROD)"
)


def _cassandra_recipe() -> dict[str, Any]:
  return copy.deepcopy(dict(_CASSANDRA_RECIPE))


def _cassandra_records() -> list[dict[str, Any]]:
  return testing_support.records_of(_CASSANDRA_OUTPUT)


def _field(name: str, native_type: str = "text") -> dict[str, object]:
  return {
      "fieldPath": name,
      "nullable": True,
      "nativeDataType": native_type,
      "type": {"type": {"com.linkedin.schema.StringType": {}}},
  }


def _keyspace(**aspects) -> model.Entity:
  aspects.setdefault(
      "containerProperties",
      {
          "name": "shop",
          "customProperties": {
              "platform": "cassandra",
              "instance": "shop-prod",
              "env": "PROD",
              "keyspace": "shop",
              "durable_writes": "True",
              "replication": (
                  '{"class": "org.apache.cassandra.locator.SimpleStrategy",'
                  ' "replication_factor": "1"}'
              ),
          },
      },
  )
  aspects.setdefault("subTypes", {"typeNames": ["Keyspace"]})
  return model.Entity(_KEYSPACE_URN, "container", aspects)


def _table(**aspects) -> model.Entity:
  aspects.setdefault("datasetProperties", {"name": "orders"})
  aspects.setdefault("subTypes", {"typeNames": ["Table"]})
  aspects.setdefault("container", {"container": _KEYSPACE_URN})
  aspects.setdefault("schemaMetadata", {"fields": [_field("id", "uuid")]})
  return model.Entity(_TABLE_URN, "dataset", aspects)


def _view(**aspects) -> model.Entity:
  aspects.setdefault("datasetProperties", {"name": "orders_by_customer"})
  aspects.setdefault("subTypes", {"typeNames": ["View"]})
  aspects.setdefault("container", {"container": _KEYSPACE_URN})
  aspects.setdefault("schemaMetadata", {"fields": [_field("id", "uuid")]})
  return model.Entity(_VIEW_URN, "dataset", aspects)


def _convert(entity: model.Entity) -> model.Conversion:
  return _PROFILE.convert([entity], _SETTINGS)


def _only_object(entity: model.Entity) -> model.SourceObject:
  conversion = _convert(entity)
  if conversion.problems or conversion.skipped:
    raise AssertionError(f"not mapped to an object: {conversion}")
  (obj,) = conversion.objects
  return obj


def _schema(*fields) -> model.Schema:
  schema = _only_object(_table(schemaMetadata={"fields": list(fields)})).schema
  if schema is None:
    raise AssertionError("table mapped without a schema")
  return schema


class TopLevelTest(unittest.TestCase):

  def test_instance_from_the_recipe(self):
    top = _PROFILE.top_level("shop-prod", _SETTINGS)

    self.assertEqual(
        top,
        model.SourceObject(
            level=database.INSTANCE,
            name="shop-prod",
            native_type="CLUSTER",
            properties={},
        ),
    )

  def test_instance_has_no_property_from_extra_settings(self):
    top = _PROFILE.top_level(
        "shop-prod", {**_SETTINGS, "env": "PROD", "platform": "cassandra"}
    )

    self.assertEqual(top.properties, {})


class ConvertTest(unittest.TestCase):

  def test_container_becomes_a_keyspace_with_picked_properties_only(self):
    obj = _only_object(_keyspace())

    self.assertEqual(
        obj,
        model.SourceObject(
            level=database.DATABASE,
            name="shop",
            native_type="KEYSPACE",
            properties={
                "durable_writes": "True",
                "replication": (
                    '{"class": "org.apache.cassandra.locator.SimpleStrategy",'
                    ' "replication_factor": "1"}'
                ),
            },
            urn=_KEYSPACE_URN,
        ),
    )

  def test_keyspace_omits_none_and_empty_properties(self):
    obj = _only_object(
        _keyspace(
            containerProperties={
                "name": "shop",
                "customProperties": {
                    "durable_writes": "None",
                    "replication": "",
                },
            }
        )
    )

    self.assertEqual(obj.properties, {})

  def test_table_maps_with_sql_access_and_picked_properties(self):
    obj = _only_object(
        _table(
            datasetProperties={
                "name": "orders",
                "description": "Customer orders.",
                "customProperties": {
                    "default_time_to_live": "0",
                    "gc_grace_seconds": "864000",
                    "compaction": '{"class": "SizeTieredCompactionStrategy"}',
                    "compression": '{"class": "LZ4Compressor"}',
                    "caching": '{"keys": "ALL"}',
                    "speculative_retry": "99p",
                    # Not in the table allowlist:
                    "bloom_filter_fp_chance": "0.01",
                    "extensions": "{}",
                    "include_all_columns": "True",
                },
            }
        )
    )

    self.assertEqual(obj.level, database.TABLE)
    self.assertEqual(obj.name, "orders")
    self.assertEqual(obj.native_type, "TABLE")
    self.assertEqual(obj.parent_urn, _KEYSPACE_URN)
    self.assertEqual(obj.description, "Customer orders.")
    self.assertEqual(
        obj.aspects, {database.SQL_ACCESS_ASPECT: {"dialect": "Cassandra"}}
    )
    self.assertEqual(
        obj.properties,
        {
            "default_time_to_live": "0",
            "gc_grace_seconds": "864000",
            "compaction": '{"class": "SizeTieredCompactionStrategy"}',
            "compression": '{"class": "LZ4Compressor"}',
            "caching": '{"keys": "ALL"}',
            "speculative_retry": "99p",
        },
    )

  def test_view_maps_with_sql_access_and_include_all_columns(self):
    obj = _only_object(
        _view(
            datasetProperties={
                "name": "orders_by_customer",
                "customProperties": {
                    "default_time_to_live": "0",
                    "include_all_columns": "True",
                    "gc_grace_seconds": "None",
                    "extensions": "{}",
                },
            }
        )
    )

    self.assertEqual(obj.level, database.VIEW)
    self.assertEqual(obj.name, "orders_by_customer")
    self.assertEqual(obj.native_type, "MATERIALIZED_VIEW")
    self.assertEqual(obj.parent_urn, _KEYSPACE_URN)
    self.assertIsNone(obj.description)
    self.assertEqual(
        obj.aspects, {database.SQL_ACCESS_ASPECT: {"dialect": "Cassandra"}}
    )
    self.assertEqual(
        obj.properties,
        {
            "default_time_to_live": "0",
            "include_all_columns": "True",
        },
    )

  def test_boolean_properties_keep_extractor_casing(self):
    ks = _only_object(
        _keyspace(
            containerProperties={
                "name": "analytics",
                "customProperties": {"durable_writes": "False"},
            }
        )
    )
    view = _only_object(
        _view(
            datasetProperties={
                "name": "orders_summary",
                "customProperties": {"include_all_columns": "False"},
            }
        )
    )

    self.assertEqual(ks.properties, {"durable_writes": "False"})
    self.assertEqual(view.properties, {"include_all_columns": "False"})

  def test_non_mapping_custom_properties_are_ignored(self):
    obj = _only_object(
        _table(datasetProperties={"name": "orders", "customProperties": ["x"]})
    )

    self.assertEqual(obj.properties, {})

  def test_dataset_name_with_dots_is_kept_whole(self):
    obj = _only_object(_table(datasetProperties={"name": "a.b"}))

    self.assertEqual(obj.name, "a.b")

  def test_empty_or_absent_description_is_omitted(self):
    for raw in (None, ""):
      with self.subTest(raw=raw):
        props = {"name": "orders"}
        if raw is not None:
          props["description"] = raw
        obj = _only_object(_table(datasetProperties=props))
        self.assertIsNone(obj.description)
        self.assertNotIn("description_truncated", obj.properties)
        self.assertNotIn("description_original_chars", obj.properties)

  def test_description_is_passed_through_and_profile_opts_in_to_truncation(
      self,
  ):
    self.assertTrue(_PROFILE.truncate_long_description)
    comment = "x" * import_items.MAX_DESCRIPTION_CHARS + "tail"
    for builder in (_table, _view):
      with self.subTest(builder=builder.__name__):
        obj = _only_object(
            builder(
                datasetProperties={"name": "orders", "description": comment}
            )
        )
        self.assertEqual(obj.description, comment)
        self.assertNotIn("description_truncated", obj.properties)
        self.assertNotIn("description_original_chars", obj.properties)

  def test_entity_that_cannot_be_mapped_is_a_problem(self):
    cases = (
        (
            "unknown entity type",
            "not known to come from",
            model.Entity("urn:li:chart:x", "chart", {}),
        ),
        (
            "container missing subTypes",
            "container has sub-types None",
            _keyspace(subTypes={}),
        ),
        (
            "container wrong subTypes",
            r"container has sub-types \['Database'\]",
            _keyspace(subTypes={"typeNames": ["Database"]}),
        ),
        (
            "container missing name",
            "the container has no name",
            _keyspace(containerProperties={}),
        ),
        (
            "container empty name",
            "the container has no name",
            _keyspace(containerProperties={"name": ""}),
        ),
        (
            "container non-string name",
            "the container has no name",
            _keyspace(containerProperties={"name": 123}),
        ),
        (
            "dataset missing subTypes",
            "dataset has sub-types None",
            _table(subTypes={}),
        ),
        (
            "dataset wrong subTypes",
            r"dataset has sub-types \['Collection'\]",
            _table(subTypes={"typeNames": ["Collection"]}),
        ),
        (
            "table missing name",
            "the table has no name",
            _table(datasetProperties={}),
        ),
        (
            "table empty name",
            "the table has no name",
            _table(datasetProperties={"name": ""}),
        ),
        (
            "view missing name",
            "the materialized view has no name",
            _view(datasetProperties={}),
        ),
        (
            "table missing keyspace container",
            "the table names no keyspace",
            _table(container={}),
        ),
        (
            "table non-string keyspace container",
            "the table names no keyspace",
            _table(container={"container": 123}),
        ),
        (
            "view empty keyspace container",
            "the materialized view names no keyspace",
            _view(container={"container": ""}),
        ),
        (
            "table missing schemaMetadata",
            "the table has no schema",
            model.Entity(
                _TABLE_URN,
                "dataset",
                {
                    "datasetProperties": {"name": "orders"},
                    "subTypes": {"typeNames": ["Table"]},
                    "container": {"container": _KEYSPACE_URN},
                },
            ),
        ),
        (
            "view missing schemaMetadata",
            "the materialized view has no schema",
            model.Entity(
                _VIEW_URN,
                "dataset",
                {
                    "datasetProperties": {"name": "orders_by_customer"},
                    "subTypes": {"typeNames": ["View"]},
                    "container": {"container": _KEYSPACE_URN},
                },
            ),
        ),
        (
            "schema missing fields list",
            "the schema has no field list",
            _table(schemaMetadata={}),
        ),
        (
            "schema empty fields list",
            "the schema has no fields",
            _table(schemaMetadata={"fields": []}),
        ),
        (
            "schema field not a mapping",
            "schema field 0 is not an object",
            _table(schemaMetadata={"fields": ["bad"]}),
        ),
        (
            "schema field missing fieldPath",
            "schema field 0 has no fieldPath",
            _table(schemaMetadata={"fields": [{"nativeDataType": "int"}]}),
        ),
        (
            "schema field missing nativeDataType",
            "schema field 'id' has no nativeDataType",
            _table(schemaMetadata={"fields": [{"fieldPath": "id"}]}),
        ),
        (
            "schema field empty nativeDataType",
            "schema field 'id' has no nativeDataType",
            _table(
                schemaMetadata={
                    "fields": [{"fieldPath": "id", "nativeDataType": ""}]
                }
            ),
        ),
    )
    for label, pattern, entity in cases:
      with self.subTest(case=label):
        conversion = _convert(entity)
        self.assertEqual(conversion.objects, ())
        self.assertEqual(len(conversion.problems), 1)
        self.assertEqual(conversion.problems[0].urn, entity.urn)
        self.assertRegex(conversion.problems[0].message, pattern)

  def test_recorded_output_maps_without_problems(self):
    output = entities.parse(_cassandra_records())

    conversion = _PROFILE.convert(output.entities, _SETTINGS)

    self.assertEqual(conversion.problems, ())
    self.assertEqual(conversion.skipped, ())
    self.assertEqual(len(conversion.objects), 14)


class SchemaTest(unittest.TestCase):

  def test_cql_type_mapping(self):
    cases = {
        "text": "STRING",
        "varchar": "STRING",
        "ascii": "STRING",
        "inet": "STRING",
        "uuid": "STRING",
        "timeuuid": "STRING",
        "tinyint": "NUMBER",
        "smallint": "NUMBER",
        "int": "NUMBER",
        "bigint": "NUMBER",
        "varint": "NUMBER",
        "counter": "NUMBER",
        "float": "NUMBER",
        "double": "NUMBER",
        "decimal": "NUMBER",
        "boolean": "BOOLEAN",
        "blob": "BYTES",
        "date": "DATETIME",
        "timestamp": "TIMESTAMP",
        "time": "OTHER",
        "duration": "OTHER",
        "geo_point": "OTHER",
        "histogram": "OTHER",
        "list<text>": "OTHER",
        "set<int>": "OTHER",
        "map<text, int>": "OTHER",
        "frozen<tuple<int, text>>": "OTHER",
        "frozen<address_type>": "OTHER",
        "vector<float, 3>": "OTHER",
    }
    for native_type, metadata_type in cases.items():
      with self.subTest(native_type=native_type):
        (field,) = _schema(_field("col", native_type)).fields
        self.assertEqual(field.name, "col")
        self.assertEqual(field.data_type, native_type)
        self.assertEqual(field.metadata_type, metadata_type)
        self.assertEqual(field.mode, "NULLABLE")
        self.assertEqual(field.annotations, {})
        self.assertEqual(field.fields, ())

  def test_uppercase_cql_type_maps_case_insensitively_and_keeps_data_type(self):
    (field,) = _schema(_field("col", "TEXT")).fields

    self.assertEqual(field.data_type, "TEXT")
    self.assertEqual(field.metadata_type, "STRING")

  def test_column_name_with_dot_stays_flat(self):
    schema = _schema(_field("a.b", "text"), _field("id", "int"))

    self.assertEqual([field.name for field in schema.fields], ["a.b", "id"])
    self.assertEqual(schema.omitted_paths, ())

  def test_rejected_column_names_are_omitted(self):
    schema = _schema(
        _field("id", "int"),
        _field("col*star", "text"),
        _field("user@email", "text"),
        _field("", "text"),
    )

    self.assertEqual([field.name for field in schema.fields], ["id"])
    self.assertEqual(schema.omitted_paths, ("col*star", "user@email", ""))

  def test_table_whose_columns_are_all_rejected_has_empty_schema(self):
    schema = _schema(
        _field("col*star", "text"),
        _field("user@email", "text"),
    )

    self.assertEqual(schema.fields, ())
    self.assertEqual(schema.omitted_paths, ("col*star", "user@email"))

  def test_fields_beyond_max_fields_are_omitted(self):
    fields = [_field(f"c{i}", "int") for i in range(schema_tree.MAX_FIELDS + 2)]

    schema = _schema(*fields)

    self.assertEqual(len(schema.fields), schema_tree.MAX_FIELDS)
    self.assertEqual(
        schema.omitted_paths,
        (f"c{schema_tree.MAX_FIELDS}", f"c{schema_tree.MAX_FIELDS + 1}"),
    )


class RecipeAndRedactionTest(unittest.TestCase):

  def test_recipe_of_the_golden_test_passes(self):
    checked = recipe_lib.check(_cassandra_recipe(), _PROFILES)

    self.assertEqual(checked.key, "shop-prod")
    self.assertEqual(checked.settings, {"platform_instance": "shop-prod"})

  def test_profile_gets_only_the_settings_it_names(self):
    checked = recipe_lib.check(_cassandra_recipe(), _PROFILES)

    self.assertEqual(set(checked.settings), set(_PROFILE.recipe_settings))

  def test_profiling_rule(self):
    recipe = _cassandra_recipe()
    del recipe["source"]["config"]["profiling"]
    recipe_lib.check(recipe, _PROFILES)

    recipe["source"]["config"]["profiling"] = {"enabled": False}
    recipe_lib.check(recipe, _PROFILES)

    for bad in (True, "false", 0, 1):
      with self.subTest(bad=bad):
        recipe["source"]["config"]["profiling"] = {"enabled": bad}
        with self.assertRaisesRegex(
            errors.RefusalError, "source.config.profiling.enabled"
        ):
          recipe_lib.check(recipe, _PROFILES)

  def test_connection_settings_are_redacted(self):
    recipe = _cassandra_recipe()
    recipe["source"]["config"]["ssl_ca_certs"] = "/etc/cassandra/ca.pem"
    recipe["source"]["config"]["cloud_config"] = {
        "token": "AstraCS:secret-token-value",
        "secure_connect_bundle": "/etc/cassandra/bundle.zip",
    }

    secrets = redaction.secret_texts(recipe, _PROFILE)

    for secret in (
        "cassandra-node.example.com",
        "cassandra_reader",
        "not-a-real-cassandra-password",
        "/etc/cassandra/ca.pem",
        "AstraCS:secret-token-value",
        "/etc/cassandra/bundle.zip",
    ):
      with self.subTest(secret=secret):
        self.assertIn(secret, secrets)
    self.assertNotIn("shop-prod", secrets)
    self.assertNotIn("PROD", secrets)


class RunTest(unittest.TestCase):
  """Whole runs on the recorded output, with stand-ins for what is outside."""

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.output = pathlib.Path(folder.name) / "kc_import.jsonl"
    self.lines: list[str] = []
    self.recipe = _cassandra_recipe()
    self.records = _cassandra_records()
    self.warnings: list[extraction.LogEntry] = []
    self.failures: list[extraction.LogEntry] = []

  def run_connector(
      self,
      entry_group: gcp.EntryGroup = _CASSANDRA_ENTRY_GROUP,
  ) -> None:
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=entry_group,
            output=self.output,
        ),
        testing_support.environment(
            self.recipe,
            testing_support.FakeDatahub(
                self.records, warnings=self.warnings, failures=self.failures
            ),
            testing_support.google_cloud(),
            self.lines,
        ),
    )

  def test_entry_source_resources_use_project_prefixed_hierarchy_paths(self):
    self.assertTrue(_PROFILE.resource_with_project)
    self.run_connector()

    entries = {
        import_items.entry_id_from_name(item["entry"]["name"]): item["entry"]
        for item in (
            json.loads(line)
            for line in self.output.read_text(encoding="utf-8").splitlines()
        )
    }
    self.assertEqual(
        entries["instance/shop-prod"]["entrySource"]["resource"],
        "projects/example-project/instances/shop-prod",
    )
    self.assertEqual(
        entries["instance/shop-prod/databases/shop"]["entrySource"]["resource"],
        "projects/example-project/instances/shop-prod/databases/shop",
    )
    orders = entries["instance/shop-prod/databases/shop/tables/orders"]
    self.assertEqual(
        orders["entrySource"]["resource"],
        "projects/example-project/instances/shop-prod/databases/shop/tables/"
        "orders",
    )
    self.assertEqual(
        orders["fullyQualifiedName"], "cassandra:shop-prod.shop.orders"
    )
    view = entries["instance/shop-prod/databases/shop/views/orders_by_customer"]
    self.assertEqual(
        view["entrySource"]["resource"],
        "projects/example-project/instances/shop-prod/databases/shop/views/"
        "orders_by_customer",
    )
    self.assertEqual(
        view["fullyQualifiedName"],
        "cassandra:shop-prod.shop.orders_by_customer",
    )

  def test_entry_source_resources_use_numeric_project_when_passed(self):
    numeric_group = gcp.EntryGroup(
        testing_support.PROJECT_NUMBER, "us-central1", "cassandra-shop-prod"
    )
    self.run_connector(entry_group=numeric_group)

    entries = {
        import_items.entry_id_from_name(item["entry"]["name"]): item["entry"]
        for item in (
            json.loads(line)
            for line in self.output.read_text(encoding="utf-8").splitlines()
        )
    }
    self.assertEqual(
        entries["instance/shop-prod/databases/shop/tables/orders"][
            "entrySource"
        ]["resource"],
        "projects/123456789012/instances/shop-prod/databases/shop/tables/"
        "orders",
    )

  def test_import_file_equals_the_golden_file(self):
    self.run_connector()

    golden = _CASSANDRA_GOLDEN.read_bytes()
    self.assertEqual(self.output.read_bytes(), golden)
    self.assertNotIn(b"description_omitted_chars", golden)
    self.assertNotIn(b"description_truncated_from_chars", golden)
    self.assertIn(b'"description_truncated": "true"', golden)
    self.assertIn(b'"description_original_chars": "2148"', golden)
    golden_text = golden.decode("utf-8")
    self.assertNotIn("urn:li:", golden_text)
    self.assertNotIn("datahub", golden_text.lower())
    self.assertIn(
        "extractor output not used: 14 x browsePathsV2, 14 x status,"
        " 2 x upstreamLineage, 2 x viewProperties",
        self.lines,
    )
    self.assertIn(
        "schema fields left out, because Knowledge Catalog rejects their"
        " names or takes no more than 10,000 fields in one schema: 2",
        self.lines,
    )
    self.assertIn(
        "descriptions shortened, because Knowledge Catalog takes no more than"
        " 2,000 characters: 1",
        self.lines,
    )

  def test_table_without_schema_is_refused(self):
    self.records = [
        record
        for record in self.records
        if not (
            record["entityUrn"] == _TABLE_URN
            and record["aspectName"] == "schemaMetadata"
        )
    ]

    with self.assertRaisesRegex(
        errors.RefusalError, "1 entities that the cassandra profile cannot map"
    ) as ctx:
      self.run_connector()
    self.assertEqual(
        ctx.exception.details,
        (f"{_TABLE_URN}: the table has no schema",),
    )
    self.assertFalse(self.output.exists())

  def test_view_without_schema_is_refused(self):
    self.records = [
        record
        for record in self.records
        if not (
            record["entityUrn"] == _VIEW_URN
            and record["aspectName"] == "schemaMetadata"
        )
    ]

    with self.assertRaisesRegex(
        errors.RefusalError, "1 entities that the cassandra profile cannot map"
    ) as ctx:
      self.run_connector()
    self.assertEqual(
        ctx.exception.details,
        (f"{_VIEW_URN}: the materialized view has no schema",),
    )
    self.assertFalse(self.output.exists())

  def test_import_scope_excludes_database_schema_and_includes_sql_access(self):
    target = import_items.Target(
        testing_support.PROJECT_NUMBER, "us-central1", "cassandra-shop-prod"
    )

    self.assertEqual(
        import_items.entry_type_names(
            _PROFILE.category, target, levels=_PROFILE.levels
        ),
        [
            (
                "projects/dataplex-connector-types/locations/global/"
                "entryTypes/database-instance"
            ),
            (
                "projects/dataplex-connector-types/locations/global/"
                "entryTypes/database-database"
            ),
            (
                "projects/dataplex-connector-types/locations/global/"
                "entryTypes/database-table"
            ),
            (
                "projects/dataplex-connector-types/locations/global/"
                "entryTypes/database-view"
            ),
        ],
    )
    self.assertEqual(
        import_items.aspect_type_names(
            _PROFILE.category, target, levels=_PROFILE.levels
        ),
        [
            (
                "projects/dataplex-connector-types/locations/global/"
                "aspectTypes/source-metadata"
            ),
            "projects/dataplex-types/locations/global/aspectTypes/schema",
            "projects/dataplex-types/locations/global/aspectTypes/sql-access",
        ],
    )

  def test_any_extractor_warning_is_refused(self):
    cases = (
        extraction.LogEntry(
            title="Failed to fetch keyspaces",
            message="Failed to fetch keyspaces",
        ),
        extraction.LogEntry(
            title="Failed to fetch tables for keyspace",
            message="Failed to fetch tables for keyspace shop",
        ),
        extraction.LogEntry(
            title="Failed to fetch columns for table",
            message="Failed to fetch columns for table shop.orders",
        ),
        extraction.LogEntry(
            title="Table has no columns, skipping",
            message="Table shop.orders has no columns, skipping",
        ),
        extraction.LogEntry(
            title=None,
            message="Extension value is not valid UTF-8; base64-encoding it",
        ),
    )
    for warning in cases:
      with self.subTest(message=warning.message):
        self.warnings = [warning]
        with self.assertRaisesRegex(errors.RefusalError, "warning"):
          self.run_connector()
        self.assertFalse(self.output.exists())

  def test_warning_that_quotes_the_host_is_printed_without_it(self):
    entry = extraction.LogEntry(
        title="Failed to connect",
        message="Failed to connect to cluster",
        contexts=(
            "Unable to connect to cassandra-node.example.com:9042 (timeout)",
        ),
    )
    for kind in ("warning", "failure"):
      with self.subTest(kind=kind):
        self.lines.clear()
        self.warnings = [entry] if kind == "warning" else []
        self.failures = [entry] if kind == "failure" else []

        with self.assertRaisesRegex(errors.RefusalError, kind) as ctx:
          self.run_connector()

        self.assertFalse(self.output.exists())
        text = "\n".join(
            [str(ctx.exception), *ctx.exception.details, *self.lines]
        )
        self.assertNotIn("cassandra-node.example.com", text)
        self.assertIn("Unable to connect to ***:9042 (timeout)", text)


class CassandraRecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "cassandra.yaml").read_text(encoding="utf-8")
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
    self.assertEqual(self.config["contact_point"], "${CASSANDRA_HOST}")
    self.assertEqual(self.config["username"], "${CASSANDRA_USER}")
    self.assertEqual(self.config["password"], "${CASSANDRA_PASSWORD}")
    self.assertEqual(self.config["ssl_ca_certs"], "/path/to/ca.pem")
    self.assertEqual(self.config["ssl_version"], "TLS_CLIENT")
    self.assertIs(self.config["profiling"]["enabled"], False)
    # Optional mutual-TLS client certificate lines remain comments.
    for setting in ("ssl_certfile", "ssl_keyfile"):
      with self.subTest(setting=setting):
        self.assertNotIn(setting, self.config)
        self.assertRegex(self.text, rf"(?m)^    # {setting}: ")

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn(
        "A recipe tells the extractor how to reach Cassandra", self.text
    )

  def test_golden_test_uses_the_settings_of_the_template(self):
    fixture = _cassandra_recipe()["source"]["config"]

    for setting in (
        *profiles.by_source_type()["cassandra"].recipe_settings,
        "env",
        "port",
        "profiling",
        "stateful_ingestion",
    ):
      with self.subTest(setting=setting):
        self.assertEqual(fixture[setting], self.config[setting])


if __name__ == "__main__":
  unittest.main()
