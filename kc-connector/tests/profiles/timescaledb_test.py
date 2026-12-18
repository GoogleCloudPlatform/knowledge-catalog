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

"""Tests of the TimescaleDB profile.

The golden test converts DataHub output that was recorded from a real
TimescaleDB 2.32.2 on PostgreSQL 16.16 (the database `metrics` with the
schemas `public` and `analytics`: three tables, two hypertables, two views, a
materialized view and a continuous aggregate, among them a table and a column
whose names need quoting) with acryl-datahub 1.7.0.17 and compares the import
file byte for byte.

The other tests construct the entities. DataHub's TimescaleDB source writes a
table or a view in the snapshot form, whose type classes are named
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
from kc_connector.profiles import timescaledb
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_TIMESCALEDB_OUTPUT = (
    testing_support.TESTDATA / "timescaledb" / "datahub_output.json"
)
_TIMESCALEDB_GOLDEN = (
    testing_support.TESTDATA / "timescaledb" / "kc_import.golden.jsonl"
)
_TIMESCALEDB_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "timescaledb",
        "config": {
            "host_port": "timescaledb.example.com:5432",
            "username": "kc_reader",
            "password": "not-a-real-timescaledb-password",
            "platform_instance": "telemetry-prod",
            "env": "PROD",
            "database": "metrics",
            "include_tables": True,
            "include_views": True,
            "include_view_lineage": False,
            "include_stored_procedures": False,
            "include_background_jobs": False,
            "tag_hypertables": False,
            "tag_continuous_aggregates": False,
            "include_usage_statistics": False,
            "profiling": {"enabled": False},
            "stateful_ingestion": {"enabled": False},
        },
    },
    "pipeline_name": "kc-timescaledb-telemetry-prod",
}

_PROFILE = timescaledb.TimescaleDbProfile()
_PROFILES = profiles.by_source_type()
_SETTINGS = {"platform_instance": "telemetry-prod"}
_ENTRY_GROUP = gcp.EntryGroup(
    testing_support.PROJECT, "us-central1", "timescaledb-telemetry-prod"
)
_ENTRIES = "instance/telemetry-prod"
_METRICS = f"{_ENTRIES}/databases/metrics"
_PUBLIC = f"{_METRICS}/schemas/public"
_ANALYTICS = f"{_METRICS}/schemas/analytics"
_PROPERTIES_KEY = "dataplex-connector-types.global.source-metadata"
_SCHEMA_KEY = "dataplex-types.global.schema"
_SQL_ACCESS_KEY = "dataplex-types.global.sql-access"

_DATABASE = "urn:li:container:0a1b"
_SCHEMA = "urn:li:container:2c3d"
_TABLE = (
    "urn:li:dataset:(urn:li:dataPlatform:timescaledb,"
    "telemetry-prod.metrics.public.readings,PROD)"
)
_VIEW = (
    "urn:li:dataset:(urn:li:dataPlatform:timescaledb,"
    "telemetry-prod.metrics.public.hourly_readings,PROD)"
)


def _timescaledb_recipe() -> dict[str, Any]:
  return copy.deepcopy(dict(_TIMESCALEDB_RECIPE))


def _timescaledb_records() -> list[dict[str, Any]]:
  return testing_support.records_of(_TIMESCALEDB_OUTPUT)


def _column(
    name: str = "time",
    native_type: str = "TIMESTAMP WITH TIME ZONE",
    type_class: str = "TimeType",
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


def _database(name: str = "metrics", urn: str = _DATABASE) -> model.Entity:
  return model.Entity(
      urn,
      "container",
      {
          "containerProperties": {"name": name},
          "subTypes": {"typeNames": ["Database"]},
      },
  )


def _schema(
    name: str = "public", urn: str = _SCHEMA, container: str = _DATABASE
) -> model.Entity:
  return model.Entity(
      urn,
      "container",
      {
          "containerProperties": {"name": name},
          "subTypes": {"typeNames": ["Schema"]},
          "container": {"container": container},
      },
  )


def _dataset(
    urn: str = _TABLE,
    name: str = "readings",
    sub_types: tuple[str, ...] = ("Table",),
    container: str = _SCHEMA,
    columns: list[dict[str, Any]] | None = None,
    **properties: Any,
) -> model.Entity:
  return model.Entity(
      urn,
      "dataset",
      {
          "datasetProperties": {"name": name, **properties},
          "subTypes": {"typeNames": list(sub_types)},
          "container": {"container": container},
          "schemaMetadata": {
              "fields": [_column()] if columns is None else columns
          },
      },
  )


def _convert(*entities: model.Entity) -> model.Conversion:
  return _PROFILE.convert(list(entities), _SETTINGS)


def _field(column: dict[str, Any]) -> model.SchemaField:
  conversion = _convert(_database(), _schema(), _dataset(columns=[column]))
  if conversion.problems or conversion.skipped:
    raise AssertionError(f"not mapped to objects: {conversion}")
  (field,) = conversion.objects[2].schema.fields
  return field


class TopLevelTest(unittest.TestCase):

  def test_server_from_the_recipe(self):
    top = _PROFILE.top_level("telemetry-prod", _SETTINGS)

    self.assertEqual(
        top,
        model.SourceObject(
            level="instance",
            name="telemetry-prod",
            native_type="SERVER",
            properties={},
        ),
    )

  def test_profile_uses_every_level_of_the_category(self):
    self.assertIsNone(_PROFILE.levels)


class ConvertTest(unittest.TestCase):

  def test_containers_become_a_database_and_a_schema(self):
    conversion = _convert(_database(), _schema())

    self.assertEqual(
        conversion.objects,
        (
            model.SourceObject(
                level="database",
                name="metrics",
                native_type="DATABASE",
                properties={},
                urn=_DATABASE,
            ),
            model.SourceObject(
                level="schema",
                name="public",
                native_type="SCHEMA",
                properties={},
                urn=_SCHEMA,
                parent_urn=_DATABASE,
            ),
        ),
    )

  def test_table_and_view_are_in_their_schema(self):
    conversion = _convert(
        _database(),
        _schema(),
        _dataset(name="devices", description="One row per device"),
        _dataset(urn=_VIEW, name="active_devices", sub_types=("View",)),
    )

    self.assertEqual(conversion.problems, ())
    self.assertEqual(conversion.skipped, ())
    _, _, table, view = conversion.objects
    self.assertEqual(
        (table.level, table.name, table.native_type, table.parent_urn),
        ("table", "devices", "TABLE", _SCHEMA),
    )
    self.assertEqual(table.description, "One row per device")
    self.assertEqual(table.properties, {})
    self.assertEqual(table.aspects, {"sql-access": {"dialect": "TimescaleDB"}})
    self.assertEqual(
        (view.level, view.name, view.native_type, view.parent_urn),
        ("view", "active_devices", "VIEW", _SCHEMA),
    )
    self.assertEqual(view.aspects, {"sql-access": {"dialect": "TimescaleDB"}})

  def test_hypertable_is_a_table_with_its_own_native_type_and_properties(self):
    conversion = _convert(
        _database(),
        _schema(),
        _dataset(
            sub_types=("Hypertable", "Table"),
            customProperties={
                "is_hypertable": "true",
                "num_dimensions": "2",
                "num_chunks": "6",
                "compression_enabled": "True",
                "dimension_0_column": "time",
                "dimension_0_type": "timestamp with time zone",
                "dimension_0_interval": "1 day",
                "dimension_1_column": "device_id",
                "dimension_1_type": "uuid",
                "retention_period": "90 days",
            },
        ),
    )

    self.assertEqual(conversion.problems, ())
    table = conversion.objects[2]
    self.assertEqual((table.level, table.native_type), ("table", "HYPERTABLE"))
    self.assertEqual(
        table.properties,
        {
            "compression_enabled": "true",
            "dimension_0_column_name": "time",
            "dimension_0_column_type": "timestamp with time zone",
            "dimension_0_time_interval": "1 day",
            "dimension_1_column_name": "device_id",
            "dimension_1_column_type": "uuid",
            "num_dimensions": "2",
            "retention_drop_after": "90 days",
        },
    )

  def test_number_of_chunks_is_not_a_property(self):
    conversion = _convert(
        _database(),
        _schema(),
        _dataset(
            sub_types=("Hypertable", "Table"),
            customProperties={"is_hypertable": "true", "num_chunks": "6"},
        ),
    )

    self.assertEqual(conversion.objects[2].properties, {})

  def test_continuous_aggregate_is_a_view_with_its_own_native_type(self):
    conversion = _convert(
        _database(),
        _schema(),
        _dataset(
            urn=_VIEW,
            name="hourly_readings",
            sub_types=("Continuous Aggregate", "View"),
            customProperties={
                "is_continuous_aggregate": "true",
                "materialized": "true",
                "continuous_aggregate": "true",
                "materialized_only": "False",
                "compression_enabled": "False",
                "source_hypertable": "public.readings",
                "refresh_interval": "00:30:00",
                "refresh_start_offset": "3 days",
                "refresh_end_offset": "01:00:00",
                "is_view": "True",
                "view_definition": "SELECT 1",
            },
        ),
    )

    self.assertEqual(conversion.problems, ())
    view = conversion.objects[2]
    self.assertEqual(
        (view.level, view.native_type), ("view", "CONTINUOUS_AGGREGATE")
    )
    self.assertEqual(
        view.properties,
        {
            "compression_enabled": "false",
            "materialized_only": "false",
            "refresh_end_offset": "01:00:00",
            "refresh_schedule_interval": "00:30:00",
            "refresh_start_offset": "3 days",
            "source_hypertable": "public.readings",
        },
    )

  def test_view_definition_is_not_a_property(self):
    conversion = _convert(
        _database(),
        _schema(),
        _dataset(
            urn=_VIEW,
            name="active_devices",
            sub_types=("View",),
            customProperties={
                "is_view": "True",
                "view_definition": "SELECT device_id FROM devices",
            },
        ),
    )

    self.assertEqual(conversion.objects[2].properties, {})

  def test_property_of_a_hypertable_on_a_plain_table_is_not_taken(self):
    conversion = _convert(
        _database(),
        _schema(),
        _dataset(customProperties={"compression_enabled": "True"}),
    )

    self.assertEqual(conversion.objects[2].native_type, "TABLE")
    self.assertEqual(conversion.objects[2].properties, {})

  def test_system_schema_is_left_out_with_what_is_in_it(self):
    for name in (
        "_timescaledb_cache",
        "_timescaledb_catalog",
        "_timescaledb_config",
        "_timescaledb_functions",
        "_timescaledb_internal",
        "information_schema",
        "timescaledb_experimental",
        "timescaledb_information",
        "toolkit_experimental",
    ):
      with self.subTest(name=name):
        conversion = _convert(
            _database(),
            _schema(name),
            _dataset(name="_hyper_1_1_chunk"),
        )

        self.assertEqual(len(conversion.objects), 1)
        self.assertEqual(conversion.problems, ())
        self.assertEqual(
            conversion.skipped,
            (
                model.Skipped(_SCHEMA, "system schema"),
                model.Skipped(_TABLE, "object in a system schema"),
            ),
        )

  def test_schema_of_a_user_is_not_a_system_schema(self):
    for name in ("public", "timescaledb", "_timescaledb", "Information_Schema"):
      with self.subTest(name=name):
        conversion = _convert(_database(), _schema(name))

        self.assertEqual(conversion.skipped, ())
        self.assertEqual(conversion.objects[1].name, name)

  def test_more_than_one_database_is_a_problem(self):
    other = "urn:li:container:4e5f"

    conversion = _convert(
        _database(),
        _database("inventory", other),
        _schema(),
        _dataset(),
    )

    self.assertEqual(
        [problem.urn for problem in conversion.problems], [_DATABASE, other]
    )
    self.assertRegex(
        conversion.problems[0].message,
        r"read 2 databases \(inventory, metrics\).*source\.config\.database",
    )
    self.assertEqual([obj.urn for obj in conversion.objects], [_SCHEMA, _TABLE])

  def test_entity_that_cannot_be_mapped_is_a_problem(self):
    cases = {
        # A table is in a schema, not in a database.
        "extractor puts every table in a schema": (
            _database(),
            _dataset(container=_DATABASE),
        ),
        # The two sub-types in another order are not what the extractor
        # writes.
        r"sub-types \['Table', 'Hypertable'\]": (
            _database(),
            _schema(),
            _dataset(sub_types=("Table", "Hypertable")),
        ),
        r"sub-types \['Hypertable', 'View'\]": (
            _database(),
            _schema(),
            _dataset(sub_types=("Hypertable", "View")),
        ),
        # With `include_stored_procedures` on, the extractor writes jobs.
        "entities of type 'dataJob' are not known": (
            model.Entity("urn:li:dataJob:(flow,proc)", "dataJob", {}),
        ),
        # With `tag_hypertables` on, the extractor writes its tag.
        "entities of type 'tag' are not known": (
            model.Entity("urn:li:tag:hypertable", "tag", {}),
        ),
        "has no schema": (
            _database(),
            _schema(),
            model.Entity(
                _VIEW,
                "dataset",
                {
                    "datasetProperties": {"name": "hourly_readings"},
                    "subTypes": {"typeNames": ["Continuous Aggregate", "View"]},
                    "container": {"container": _SCHEMA},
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
    # but the last are as recorded from TimescaleDB 2.32.2 on PostgreSQL
    # 16.16; the last stands for a type that DataHub does not know.
    cases = (
        ("SMALLINT", "NumberType", "NUMBER"),
        ("INTEGER", "NumberType", "NUMBER"),
        ("BIGINT", "NumberType", "NUMBER"),
        ("NUMERIC(10, 2)", "NumberType", "NUMBER"),
        ("REAL", "NumberType", "NUMBER"),
        ("DOUBLE PRECISION", "NumberType", "NUMBER"),
        ("BOOLEAN", "BooleanType", "BOOLEAN"),
        ("CHAR(8)", "StringType", "STRING"),
        ("VARCHAR(32)", "StringType", "STRING"),
        ("TEXT", "StringType", "STRING"),
        ("UUID", "StringType", "STRING"),
        ("INET", "StringType", "STRING"),
        ("MACADDR", "StringType", "STRING"),
        ("device_status", "EnumType", "STRING"),
        ("BYTEA", "BytesType", "BYTES"),
        ("POINT", "BytesType", "BYTES"),
        ("DATE", "DateType", "DATETIME"),
        ("TIME WITHOUT TIME ZONE", "TimeType", "DATETIME"),
        ("TIMESTAMP WITH TIME ZONE", "TimeType", "TIMESTAMP"),
        ("TIMESTAMP WITHOUT TIME ZONE", "TimeType", "TIMESTAMP"),
        ("INTERVAL", "TimeType", "OTHER"),
        ("JSON", "RecordType", "OTHER"),
        ("JSONB", "RecordType", "OTHER"),
        ("NULL", "NullType", "OTHER"),
    )
    for native_type, type_class, metadata_type in cases:
      with self.subTest(native_type=native_type):
        field = _field(_column("c", native_type, type_class))

        self.assertEqual(field.data_type, native_type)
        self.assertEqual(field.metadata_type, metadata_type)

  def test_array_column_is_repeated(self):
    field = _field(_column("tags", "TEXT[]", "ArrayType", True))

    self.assertEqual(
        (field.data_type, field.metadata_type, field.mode),
        ("TEXT[]", "OTHER", "REPEATED"),
    )

  def test_mode_and_description_of_a_column(self):
    required = _field(_column(nullable=False, description="Sample time"))
    nullable = _field(_column("note", "TEXT", "StringType", True))

    self.assertEqual(required.mode, "REQUIRED")
    self.assertEqual(required.description, "Sample time")
    self.assertEqual(nullable.mode, "NULLABLE")
    self.assertIsNone(nullable.description)

  def test_key_flag_of_a_column_is_not_an_annotation(self):
    field = _field(_column("id", "BIGINT", "NumberType", isPartOfKey=True))

    self.assertEqual(field.annotations, {})


class RecipeTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.recipe = _timescaledb_recipe()
    self.config = self.recipe["source"]["config"]

  def assert_refused(self, message_pattern: str) -> errors.RefusalError:
    with self.assertRaisesRegex(errors.RefusalError, message_pattern) as raised:
      recipe_lib.check(self.recipe, _PROFILES)
    return raised.exception

  def test_recipe_of_the_golden_test_passes(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.profile.source_type, "timescaledb")
    self.assertEqual(checked.key, "telemetry-prod")

  def test_profile_gets_only_the_settings_it_names(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.settings, {"platform_instance": "telemetry-prod"})

  def test_recipe_must_switch_off_what_the_extractor_writes_by_default(self):
    for setting in (
        "include_view_lineage",
        "include_stored_procedures",
        "tag_hypertables",
        "tag_continuous_aggregates",
    ):
      with self.subTest(setting=setting):
        recipe = _timescaledb_recipe()
        del recipe["source"]["config"][setting]

        with self.assertRaisesRegex(
            errors.RefusalError, rf"does not set source\.config\.{setting}"
        ):
          recipe_lib.check(recipe, _PROFILES)

  def test_setting_with_which_the_extractor_writes_more_is_refused(self):
    for setting in (
        "include_view_lineage",
        "include_stored_procedures",
        "include_background_jobs",
        "tag_hypertables",
        "tag_continuous_aggregates",
        "include_query_lineage",
        "include_usage_statistics",
        "convert_urns_to_lowercase",
    ):
      with self.subTest(setting=setting):
        recipe = _timescaledb_recipe()
        recipe["source"]["config"][setting] = True

        with self.assertRaisesRegex(
            errors.RefusalError, rf"source\.config\.{setting} is True"
        ):
          recipe_lib.check(recipe, _PROFILES)

  def test_recipe_must_not_switch_the_timescaledb_metadata_off(self):
    self.config["emit_timescaledb_metadata"] = False

    self.assert_refused(r"source\.config\.emit_timescaledb_metadata is False")

  def test_profiling_and_classification_are_refused(self):
    for block in ("profiling", "classification"):
      with self.subTest(block=block):
        recipe = _timescaledb_recipe()
        recipe["source"]["config"][block] = {"enabled": True}

        with self.assertRaisesRegex(
            errors.RefusalError, rf"source\.config\.{block}\.enabled is True"
        ):
          recipe_lib.check(recipe, _PROFILES)

  def test_domain_is_refused(self):
    self.config["domain"] = {"telemetry": {"allow": ["metrics.*"]}}

    self.assert_refused(r"sets source\.config\.domain .*Remove the setting")

  def test_optional_settings_may_be_absent(self):
    for setting in (
        "include_background_jobs",
        "include_usage_statistics",
        "profiling",
        "env",
    ):
      del self.config[setting]

    recipe_lib.check(self.recipe, _PROFILES)

  def test_refusal_does_not_print_the_password(self):
    self.config["include_usage_statistics"] = True

    refusal = self.assert_refused("include_usage_statistics")

    self.assertNotIn("not-a-real-timescaledb-password", str(refusal))

  def test_profile_keeps_the_connection_settings_secret(self):
    secrets = redaction.secret_texts(self.recipe, _PROFILE)

    self.assertIn("not-a-real-timescaledb-password", secrets)
    self.assertIn("timescaledb.example.com:5432", secrets)
    self.assertIn("kc_reader", secrets)
    self.assertNotIn("telemetry-prod", secrets)
    self.assertNotIn("PROD", secrets)


class RunTest(unittest.TestCase):
  """Whole runs on the recorded output, with stand-ins for what is outside."""

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.output = pathlib.Path(folder.name) / "kc_import.jsonl"
    self.lines: list[str] = []
    self.recipe = _timescaledb_recipe()
    self.records = _timescaledb_records()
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
        self.output.read_bytes(),
        _TIMESCALEDB_GOLDEN.read_bytes(),
    )
    self.assertIn(
        "extraction: 69 records for 12 entities, no failure", self.lines
    )
    self.assertIn(
        "extractor output not used: 12 x browsePathsV2, 12 x status, 4 x"
        " viewProperties",
        self.lines,
    )
    # The extractor writes the sub-types of a hypertable and of a continuous
    # aggregate twice: first as those of a table or a view.
    self.assertIn(
        "the extractor repeated 3 aspects; the last one of each was used",
        self.lines,
    )
    self.assertIn("conversion: 13 entries", self.lines)

  def test_golden_file_has_no_urn_and_no_name_of_the_extractor(self):
    text = _TIMESCALEDB_GOLDEN.read_text(encoding="utf-8")

    self.assertNotIn("datahub", text.lower())
    self.assertNotIn("urn:li:", text)
    # The definition of a view is not imported.
    self.assertNotIn("SELECT", text)
    self.assertNotIn("is_hypertable", text)

  def test_one_entry_for_each_object_of_the_database(self):
    entries = self.entries()

    self.assertEqual(
        {
            entry_id: entry["entryType"].rsplit("/", 1)[1]
            for entry_id, entry in entries.items()
        },
        {
            _ENTRIES: "database-instance",
            _METRICS: "database-database",
            _ANALYTICS: "database-schema",
            _PUBLIC: "database-schema",
            f"{_ANALYTICS}/tables/alerts": "database-table",
            f"{_ANALYTICS}/tables/sites": "database-table",
            f"{_PUBLIC}/tables/devices": "database-table",
            f"{_PUBLIC}/tables/events.v2": "database-table",
            f"{_PUBLIC}/tables/readings": "database-table",
            f"{_ANALYTICS}/views/open_alerts": "database-view",
            f"{_PUBLIC}/views/active_devices": "database-view",
            f"{_PUBLIC}/views/device_models": "database-view",
            f"{_PUBLIC}/views/hourly_readings": "database-view",
        },
    )

  def test_fully_qualified_names_have_no_subtype(self):
    entries = self.entries()

    self.assertEqual(
        entries[_ENTRIES]["fullyQualifiedName"],
        "timescaledb:telemetry-prod",
    )
    self.assertEqual(
        entries[_PUBLIC]["fullyQualifiedName"],
        "timescaledb:telemetry-prod.metrics.public",
    )
    self.assertEqual(
        entries[f"{_PUBLIC}/tables/readings"]["fullyQualifiedName"],
        "timescaledb:telemetry-prod.metrics.public.readings",
    )
    self.assertEqual(
        entries[f"{_PUBLIC}/views/hourly_readings"]["fullyQualifiedName"],
        "timescaledb:telemetry-prod.metrics.public.hourly_readings",
    )
    self.assertEqual(
        entries[f"{_PUBLIC}/tables/events.v2"]["fullyQualifiedName"],
        "timescaledb:telemetry-prod.metrics.public.`events.v2`",
    )

  def test_hypertable_entry(self):
    entry = self.entries()[f"{_PUBLIC}/tables/readings"]

    self.assertEqual(
        {k: v for k, v in entry["entrySource"].items() if k != "ancestors"},
        {
            "system": "TIMESCALEDB",
            "displayName": "readings",
            "resource": (
                "projects/example-project/instances/telemetry-prod/databases"
                "/metrics/schemas/public/tables/readings"
            ),
            "description": (
                "Sensor readings, one row per device and sample time"
            ),
        },
    )
    self.assertEqual(
        entry["aspects"][_PROPERTIES_KEY]["data"],
        {
            "system": "TIMESCALEDB",
            "nativeType": "HYPERTABLE",
            "properties": {
                "compression_enabled": "true",
                "dimension_0_column_name": "time",
                "dimension_0_column_type": "timestamp with time zone",
                "dimension_0_time_interval": "1 day",
                "num_dimensions": "1",
                "retention_drop_after": "90 days",
                # The core counts the left-out fields of every schema.
                "schema_fields_omitted": "0",
            },
        },
    )
    self.assertEqual(
        entry["aspects"][_SQL_ACCESS_KEY]["data"], {"dialect": "TimescaleDB"}
    )
    fields = entry["aspects"][_SCHEMA_KEY]["data"]["fields"]
    self.assertEqual(
        [f["name"] for f in fields],
        [
            "time",
            "device_id",
            "temperature",
            "humidity",
            "pressure_hpa",
            "battery_mv",
            "error_code",
        ],
    )
    self.assertEqual(
        fields[0],
        {
            "name": "time",
            "dataType": "TIMESTAMP WITH TIME ZONE",
            "metadataType": "TIMESTAMP",
            "mode": "REQUIRED",
            "description": "Sample time; partitioning column of the hypertable",
        },
    )

  def test_continuous_aggregate_entry_has_a_schema_and_no_definition(self):
    entry = self.entries()[f"{_PUBLIC}/views/hourly_readings"]

    self.assertEqual(
        entry["aspects"][_PROPERTIES_KEY]["data"],
        {
            "system": "TIMESCALEDB",
            "nativeType": "CONTINUOUS_AGGREGATE",
            "properties": {
                "compression_enabled": "false",
                "materialized_only": "true",
                "source_hypertable": "public.readings",
                "schema_fields_omitted": "0",
            },
        },
    )
    self.assertEqual(
        [
            (f["name"], f["metadataType"], f["mode"])
            for f in entry["aspects"][_SCHEMA_KEY]["data"]["fields"]
        ],
        [
            ("bucket", "TIMESTAMP", "NULLABLE"),
            ("device_id", "STRING", "NULLABLE"),
            ("avg_temperature", "NUMBER", "NULLABLE"),
            ("max_temperature", "NUMBER", "NULLABLE"),
            ("avg_humidity", "NUMBER", "NULLABLE"),
            ("sample_count", "NUMBER", "NULLABLE"),
        ],
    )
    self.assertEqual(
        entry["entrySource"]["description"],
        "Hourly average readings per device",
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
            "alerts": None,
            "sites": {"fields": ["site_code"]},
            "devices": {"fields": ["device_id"]},
            "events.v2": {"fields": ["event_id"]},
            # A hypertable without a primary key.
            "readings": None,
            # A view, a materialized view and a continuous aggregate have no
            # key.
            "open_alerts": None,
            "active_devices": None,
            "device_models": None,
            "hourly_readings": None,
        },
    )

  def test_foreign_key_of_the_hypertable_names_the_other_entry(self):
    entries = self.entries()

    self.assertEqual(
        entries[f"{_PUBLIC}/tables/readings"]["aspects"][_SCHEMA_KEY]["data"][
            "foreignKeys"
        ],
        [{
            "name": "readings_device_id_fkey",
            "referencedTable": entries[f"{_PUBLIC}/tables/devices"]["name"],
            "fieldMappings": [
                {"field": "device_id", "referencedField": "device_id"}
            ],
        }],
    )

  def test_materialized_view_is_a_view(self):
    entry = self.entries()[f"{_PUBLIC}/views/device_models"]

    self.assertEqual(
        entry["aspects"][_PROPERTIES_KEY]["data"],
        {
            "system": "TIMESCALEDB",
            "nativeType": "VIEW",
            "properties": {"schema_fields_omitted": "0"},
        },
    )

  def test_column_that_knowledge_catalog_rejects_is_left_out_and_counted(self):
    entry = self.entries()[f"{_PUBLIC}/tables/events.v2"]

    self.assertEqual(
        [f["name"] for f in entry["aspects"][_SCHEMA_KEY]["data"]["fields"]],
        ["event_id", "event type", "payload", "occurred_at"],
    )
    self.assertEqual(
        entry["aspects"][_PROPERTIES_KEY]["data"]["properties"],
        {"schema_fields_omitted": "1 (user@domain)"},
    )

  def test_types_of_the_recorded_columns(self):
    entry = self.entries()[f"{_PUBLIC}/tables/devices"]

    types = {
        f["name"]: (f["dataType"], f["metadataType"], f["mode"])
        for f in entry["aspects"][_SCHEMA_KEY]["data"]["fields"]
    }
    self.assertEqual(types["device_id"], ("UUID", "STRING", "REQUIRED"))
    self.assertEqual(types["status"], ("device_status", "STRING", "REQUIRED"))
    self.assertEqual(types["tags"], ("TEXT[]", "OTHER", "REPEATED"))
    self.assertEqual(types["attributes"], ("JSONB", "OTHER", "NULLABLE"))
    self.assertEqual(types["location"], ("POINT", "BYTES", "NULLABLE"))
    self.assertEqual(types["report_every"], ("INTERVAL", "OTHER", "NULLABLE"))
    self.assertEqual(
        types["daily_window"],
        ("TIME WITHOUT TIME ZONE", "DATETIME", "NULLABLE"),
    )
    self.assertEqual(
        types["local_seen_at"],
        ("TIMESTAMP WITHOUT TIME ZONE", "TIMESTAMP", "NULLABLE"),
    )

  def test_never_prints_the_connection_settings(self):
    self.run_connector()

    printed = "\n".join(self.lines)
    self.assertNotIn("not-a-real-timescaledb-password", printed)
    self.assertNotIn("kc_reader", printed)

  def test_warning_that_the_timescaledb_metadata_is_missing_stops_the_run(self):
    self.warnings = [
        extraction.LogEntry(
            "Permission denied for TimescaleDB metadata query",
            "User lacks permissions to query TimescaleDB metadata. Grant"
            " SELECT on timescaledb_information schema or disable TimescaleDB"
            " metadata extraction.",
            ("hypertables (schema: public)",),
        )
    ]

    self.assert_refused("warning that is not known to be harmless")

  def test_output_of_another_server_is_refused(self):
    self.recipe["source"]["config"]["platform_instance"] = "other-prod"

    self.assert_refused("12 entities that are not of platform")


class TimescaleDbRecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "timescaledb.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_the_recipe_check(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertEqual(checked.key, "telemetry-prod")

  def test_template_sets_every_setting_the_profile_reads(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_has_no_sink_no_transformers_and_no_credential(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertEqual(self.config["host_port"], "${TIMESCALEDB_HOST}:5432")
    self.assertEqual(self.config["username"], "${TIMESCALEDB_USERNAME}")
    self.assertEqual(self.config["password"], "${TIMESCALEDB_PASSWORD}")
    # A connection URL would hold the password.
    self.assertNotIn("sqlalchemy_uri", self.config)

  def test_template_enables_verified_tls_by_default(self):
    self.assertEqual(
        self.config["options"]["connect_args"],
        {"sslmode": "verify-full", "sslrootcert": "/path/to/ca.crt"},
    )

  def test_template_extracts_one_database(self):
    # The profile refuses a run that reads more than one database.
    self.assertEqual(self.config["database"], "metrics")
    self.assertNotIn("database_pattern", self.config)

  def test_template_switches_off_what_the_connector_does_not_import(self):
    for setting in (
        "include_view_lineage",
        "include_stored_procedures",
        "include_background_jobs",
        "tag_hypertables",
        "tag_continuous_aggregates",
        "include_usage_statistics",
    ):
      with self.subTest(setting=setting):
        self.assertIs(self.config[setting], False)
    self.assertIs(self.config["profiling"]["enabled"], False)
    self.assertIs(self.config["stateful_ingestion"]["enabled"], False)

  def test_template_keeps_the_extractor_out_of_the_system_schemas(self):
    self.assertEqual(
        self.config["schema_pattern"]["deny"],
        [
            "^information_schema$",
            "^_timescaledb_.*$",
            "^timescaledb_information$",
            "^timescaledb_experimental$",
            "^toolkit_experimental$",
        ],
    )

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn(
        "A recipe tells the extractor how to reach TimescaleDB", self.text
    )

  def test_golden_test_uses_the_settings_of_the_template(self):
    fixture = _timescaledb_recipe()["source"]["config"]

    for setting in (
        *profiles.by_source_type()["timescaledb"].recipe_settings,
        "env",
        "database",
        "include_tables",
        "include_views",
        "include_view_lineage",
        "include_stored_procedures",
        "include_background_jobs",
        "tag_hypertables",
        "tag_continuous_aggregates",
        "include_usage_statistics",
        "profiling",
        "stateful_ingestion",
    ):
      with self.subTest(setting=setting):
        self.assertEqual(fixture[setting], self.config[setting])


if __name__ == "__main__":
  unittest.main()
