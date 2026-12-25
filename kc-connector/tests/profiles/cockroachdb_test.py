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

"""Tests of the CockroachDB profile.

They cover its mapping, the schema it builds, its recipe rules, the warnings
it accepts and the redaction with its settings.

The golden tests convert DataHub output that was recorded with acryl-datahub
1.7.0.17, sqlalchemy-cockroachdb 2.0.4 and SQLAlchemy 2.0.58 from a real
CockroachDB 25.4.21 cluster (three databases, five schemas, thirteen tables,
and two views including a materialized view, covering primary/foreign keys,
hidden columns, special characters, and every SQL type family). Every record in
the other tests is constructed by hand, in the form of the recorded ones.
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
from kc_connector.core import entities
from kc_connector.core import errors
from kc_connector.core import extraction
from kc_connector.core import gcp
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.core import run as run_lib
from kc_connector.profiles import cockroachdb
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_COCKROACHDB_OUTPUT = (
    testing_support.TESTDATA / "cockroachdb" / "datahub_output.json"
)
_COCKROACHDB_GOLDEN = (
    testing_support.TESTDATA / "cockroachdb" / "kc_import.golden.jsonl"
)
_COCKROACHDB_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "cockroachdb",
        "config": {
            "host_port": "cockroachdb.example.com:26257",
            "username": "reader",
            "password": "not-a-real-password",
            "platform_instance": "shop-prod",
            "env": "PROD",
            "database_pattern": {"allow": [".*"], "deny": ["^system$"]},
            "schema_pattern": {
                "allow": [".*"],
                "deny": ["^information_schema$", "^crdb_internal$"],
            },
            "include_stored_procedures": False,
            "include_view_lineage": False,
            "profiling": {"enabled": False},
            "stateful_ingestion": {"enabled": False},
        },
    },
    "pipeline_name": "kc-cockroachdb-shop-prod",
}


def _cockroachdb_recipe() -> dict[str, Any]:
  return copy.deepcopy(dict(_COCKROACHDB_RECIPE))


def _cockroachdb_records() -> list[dict[str, Any]]:
  return testing_support.records_of(_COCKROACHDB_OUTPUT)

_PROFILE = cockroachdb.CockroachDbProfile()
_PROFILES = profiles.by_source_type()
_KEY = "shop-prod"
_SETTINGS = {"platform_instance": _KEY}
_ENTRY_GROUP = gcp.EntryGroup(
    testing_support.PROJECT, "us-central1", "cockroachdb-shop-prod"
)
_INSTANCE = model.platform_instance_urn("cockroachdb", _KEY)
_ENTRY_TYPES = "projects/dataplex-connector-types/locations/global/entryTypes/"
_SOURCE_METADATA = "dataplex-connector-types.global.source-metadata"
_SCHEMA_ASPECT = "dataplex-types.global.schema"
_SQL_ACCESS = "dataplex-types.global.sql-access"
_SHOP_ID = "instance/shop-prod/databases/shop"
_SCHEMA_ID = f"{_SHOP_ID}/schemas/public"
_ORDERS_ID = f"{_SCHEMA_ID}/tables/orders"
_OPEN_ORDERS_ID = f"{_SCHEMA_ID}/views/open_orders"

# The extractor derives the URN of a container from a hash of its key. These
# are made up.
_SHOP = "urn:li:container:0a1b2c3d4e5f60718293a4b5c6d7e8f9"
_SHOP_PUBLIC = "urn:li:container:1b2c3d4e5f60718293a4b5c6d7e8f90a"
_SHOP_CATALOG = "urn:li:container:2c3d4e5f60718293a4b5c6d7e8f90a1b"
_DEFAULTDB = "urn:li:container:3d4e5f60718293a4b5c6d7e8f90a1b2c"
_DEFAULTDB_PUBLIC = "urn:li:container:4e5f60718293a4b5c6d7e8f90a1b2c3d"
_SYSTEM = "urn:li:container:5f60718293a4b5c6d7e8f90a1b2c3d4e"
_SYSTEM_PUBLIC = "urn:li:container:60718293a4b5c6d7e8f90a1b2c3d4e5f"
# What the extractor writes for the stored procedures of the schema `public`
# of `shop` with `include_stored_procedures: true`.
_PROCEDURES = (
    "urn:li:dataFlow:(cockroachdb,shop-prod.shop.public.stored_procedures,PROD)"
)
_PROCEDURE = f"urn:li:dataJob:({_PROCEDURES},archive_orders)"

_OPEN_ORDERS_SQL = (
    "SELECT id, total FROM shop.public.orders WHERE status = 'open'"
)


def _dataset_urn(database: str, schema: str, name: str) -> str:
  """Returns the URN that the extractor gives a table or a view."""
  return (
      "urn:li:dataset:(urn:li:dataPlatform:cockroachdb,"
      f"{_KEY}.{database}.{schema}.{name},PROD)"
  )


_ORDERS = _dataset_urn("shop", "public", "orders")
_OPEN_ORDERS = _dataset_urn("shop", "public", "open_orders")


def _browse_paths(*containers: str) -> Mapping[str, Any]:
  path = (_INSTANCE, *containers)
  return {"path": [{"id": urn, "urn": urn} for urn in path]}


def _container_records(
    urn: str,
    name: str,
    sub_type: str,
    key: Mapping[str, str],
    parents: Sequence[str],
) -> list[dict[str, Any]]:
  """Returns the records that the extractor writes for a container.

  Args:
    urn: URN of the container.
    name: Its name.
    sub_type: `Database` or `Schema`.
    key: The names in the container's key: its database, and its schema.
    parents: URNs of the containers that hold it, outermost first.
  """
  records = []
  if parents:
    records.append(
        testing_support.record(urn, "container", {"container": parents[-1]})
    )
  custom = {"platform": "cockroachdb", "instance": _KEY, "env": "PROD", **key}
  records += [
      testing_support.record(
          urn,
          "containerProperties",
          {"customProperties": custom, "name": name, "env": "PROD"},
      ),
      testing_support.record(urn, "status", {"removed": False}),
      testing_support.record(
          urn,
          "dataPlatformInstance",
          testing_support.instance_aspect("cockroachdb", _KEY),
      ),
      testing_support.record(urn, "subTypes", {"typeNames": [sub_type]}),
      testing_support.record(urn, "browsePathsV2", _browse_paths(*parents)),
  ]
  return records


def _database_records(urn: str, name: str) -> list[dict[str, Any]]:
  return _container_records(urn, name, "Database", {"database": name}, ())


def _schema_records(
    urn: str, name: str, database_urn: str, database_name: str
) -> list[dict[str, Any]]:
  return _container_records(
      urn,
      name,
      "Schema",
      {"database": database_name, "schema": name},
      (database_urn,),
  )


def _column(
    name: str,
    native_type: str,
    type_class: str,
    *,
    nullable: bool = True,
    comment: str | None = None,
    key: bool = False,
) -> dict[str, Any]:
  """Returns a column as the extractor writes it into a table's record."""
  column = {
      "fieldPath": name,
      "nullable": nullable,
      "type": {"type": {f"com.linkedin.pegasus2avro.schema.{type_class}": {}}},
      "nativeDataType": native_type,
      "recursive": False,
      "isPartOfKey": key,
  }
  if comment is not None:
    column["description"] = comment
  return column


def _dataset_records(
    database: str,
    schema: str,
    name: str,
    sub_type: str,
    parents: Sequence[str],
    columns: Sequence[Mapping[str, Any]] | None,
    *,
    comment: str | None = None,
    view_definition: str = "",
    foreign_keys: Sequence[Mapping[str, Any]] = (),
) -> list[dict[str, Any]]:
  """Returns the records that the extractor writes for a table or a view.

  The extractor writes a table's or a view's name, comment and columns in one
  record of the older form, which names each aspect by its class.

  Args:
    database: The name of the database.
    schema: The name of the schema.
    name: The name of the table or view.
    sub_type: `Table` or `View`.
    parents: URNs of the containers that hold it, outermost first.
    columns: The columns. None: the extractor could not read them and wrote no
      `schemaMetadata`.
    comment: The comment on the table or view. None if it has none.
    view_definition: The SQL of a view.
    foreign_keys: Foreign key definitions for `schemaMetadata.foreignKeys`.
  """
  urn = _dataset_urn(database, schema, name)
  custom = {}
  if sub_type == "View":
    custom = {"is_view": "True", "view_definition": view_definition}
  properties = {"customProperties": custom, "name": name, "tags": []}
  if comment is not None:
    properties["description"] = comment
  aspects = [
      {"com.linkedin.pegasus2avro.common.Status": {"removed": False}},
      {"com.linkedin.pegasus2avro.dataset.DatasetProperties": properties},
  ]
  if columns is not None:
    unknown = {"time": 0, "actor": "urn:li:corpuser:unknown"}
    ddl = {"com.linkedin.pegasus2avro.schema.MySqlDDL": {"tableSchema": ""}}
    schema_metadata: dict[str, Any] = {
        "schemaName": f"{database}.{schema}.{name}",
        "platform": "urn:li:dataPlatform:cockroachdb",
        "version": 0,
        "created": unknown,
        "lastModified": unknown,
        "hash": "",
        "platformSchema": ddl,
        "fields": list(columns),
    }
    if foreign_keys:
      schema_metadata["foreignKeys"] = list(foreign_keys)
    aspects.append(
        {"com.linkedin.pegasus2avro.schema.SchemaMetadata": schema_metadata}
    )
  snapshot = {
      "com.linkedin.pegasus2avro.metadata.snapshot.DatasetSnapshot": {
          "urn": urn,
          "aspects": aspects,
      }
  }
  records = [
      testing_support.record(urn, "container", {"container": parents[-1]}),
      {
          "proposedSnapshot": snapshot,
          "systemMetadata": {"runId": "run-1", "lastObserved": 1793953256466},
      },
      testing_support.record(
          urn,
          "dataPlatformInstance",
          testing_support.instance_aspect("cockroachdb", _KEY),
      ),
      testing_support.record(urn, "subTypes", {"typeNames": [sub_type]}),
  ]
  if sub_type == "View":
    view = {
        "materialized": False,
        "viewLogic": view_definition,
        "viewLanguage": "SQL",
    }
    records.append(testing_support.record(urn, "viewProperties", view))
  records.append(
      testing_support.record(urn, "browsePathsV2", _browse_paths(*parents))
  )
  return records


# A table with columns of several types, as the dialect names them.
_ORDERS_COLUMNS = (
    _column("id", "INTEGER", "NumberType", nullable=False, key=True),
    _column("customer", "VARCHAR(100)", "StringType", comment="Who ordered."),
    _column("total", "DECIMAL(10, 2)", "NumberType"),
    _column(
        "placed_at", "TIMESTAMP WITH TIME ZONE", "TimeType", nullable=False
    ),
    _column("tags", "VARCHAR[]", "ArrayType"),
    _column("details", "JSONB", "RecordType"),
    # An enum, which the dialect does not know.
    _column("status", "null", "NullType"),
)
_OPEN_ORDERS_COLUMNS = (
    _column("id", "INTEGER", "NumberType"),
    _column("total", "DECIMAL(10, 2)", "NumberType"),
)


def _shop_records(
    orders_comment: str | None = "Orders of the shop.",
    open_orders_columns: Sequence[Mapping[str, Any]] | None = (
        _OPEN_ORDERS_COLUMNS
    ),
) -> list[dict[str, Any]]:
  """Returns a constructed output: the database `shop` with a table and view.

  Args:
    orders_comment: The comment on the table `orders`.
    open_orders_columns: The columns of the view `open_orders`. None: the
      extractor could not read them.
  """
  return [
      *_database_records(_SHOP, "shop"),
      *_schema_records(_SHOP_PUBLIC, "public", _SHOP, "shop"),
      *_dataset_records(
          "shop",
          "public",
          "orders",
          "Table",
          (_SHOP, _SHOP_PUBLIC),
          _ORDERS_COLUMNS,
          comment=orders_comment,
      ),
      *_dataset_records(
          "shop",
          "public",
          "open_orders",
          "View",
          (_SHOP, _SHOP_PUBLIC),
          open_orders_columns,
          view_definition=_OPEN_ORDERS_SQL,
      ),
  ]


def _defaultdb_records() -> list[dict[str, Any]]:
  """Returns a constructed output: the empty database `defaultdb`."""
  return [
      *_database_records(_DEFAULTDB, "defaultdb"),
      *_schema_records(_DEFAULTDB_PUBLIC, "public", _DEFAULTDB, "defaultdb"),
  ]


def _system_records() -> list[dict[str, Any]]:
  """Returns constructed records of the database `system`.

  The extractor writes them when the recipe sets neither `database` nor a
  `database_pattern` that denies `system`, and its user may read `system`.
  """
  return [
      *_database_records(_SYSTEM, "system"),
      *_schema_records(_SYSTEM_PUBLIC, "public", _SYSTEM, "system"),
      *_dataset_records(
          "system",
          "public",
          "users",
          "Table",
          (_SYSTEM, _SYSTEM_PUBLIC),
          (_column("username", "VARCHAR", "StringType", nullable=False),),
      ),
  ]


def _crdb_internal_records() -> list[dict[str, Any]]:
  """Returns constructed records of the schema `crdb_internal` of `shop`.

  The extractor writes them when the recipe's own `schema_pattern` does not
  deny `crdb_internal`.
  """
  return [
      *_schema_records(_SHOP_CATALOG, "crdb_internal", _SHOP, "shop"),
      *_dataset_records(
          "shop",
          "crdb_internal",
          "jobs",
          "Table",
          (_SHOP, _SHOP_CATALOG),
          (_column("job_id", "INTEGER", "NumberType"),),
      ),
  ]


def _convert(records: Sequence[Mapping[str, Any]]) -> model.Conversion:
  output = entities.parse(list(records))
  return _PROFILE.convert(output.entities, _SETTINGS)


def _only_object(
    records: Sequence[Mapping[str, Any]], urn: str
) -> model.SourceObject:
  conversion = _convert(records)
  if conversion.problems or conversion.skipped:
    raise AssertionError(f"not mapped to objects only: {conversion}")
  (obj,) = (obj for obj in conversion.objects if obj.urn == urn)
  return obj


def _schema(*columns: Mapping[str, Any]) -> model.Schema:
  """Returns the schema that the profile builds for a table's columns."""
  records = [
      *_database_records(_SHOP, "shop"),
      *_schema_records(_SHOP_PUBLIC, "public", _SHOP, "shop"),
      *_dataset_records(
          "shop", "public", "orders", "Table", (_SHOP, _SHOP_PUBLIC), columns
      ),
  ]
  return _only_object(records, _ORDERS).schema


class TopLevelTest(unittest.TestCase):

  def test_cluster_from_the_recipe(self):
    top = _PROFILE.top_level(_KEY, _SETTINGS)

    self.assertEqual(
        top,
        model.SourceObject(
            level="instance",
            name=_KEY,
            native_type="CLUSTER",
            properties={},
        ),
    )


class ConvertTest(unittest.TestCase):

  def test_constructed_output_maps_to_databases_schemas_tables_and_views(self):
    conversion = _convert([*_shop_records(), *_defaultdb_records()])

    self.assertEqual(conversion.problems, ())
    self.assertEqual(conversion.skipped, ())
    self.assertEqual(
        [
            (obj.level, obj.name, obj.native_type, obj.urn, obj.parent_urn)
            for obj in conversion.objects
        ],
        [
            ("database", "shop", "DATABASE", _SHOP, None),
            ("schema", "public", "SCHEMA", _SHOP_PUBLIC, _SHOP),
            ("table", "orders", "TABLE", _ORDERS, _SHOP_PUBLIC),
            ("view", "open_orders", "VIEW", _OPEN_ORDERS, _SHOP_PUBLIC),
            ("database", "defaultdb", "DATABASE", _DEFAULTDB, None),
            ("schema", "public", "SCHEMA", _DEFAULTDB_PUBLIC, _DEFAULTDB),
        ],
    )

  def test_tables_and_views_have_the_dialect_of_cockroachdb(self):
    conversion = _convert(_shop_records())

    for obj in conversion.objects:
      with self.subTest(name=obj.name):
        if obj.level in ("table", "view"):
          self.assertEqual(
              obj.aspects, {"sql-access": {"dialect": "CockroachDB"}}
          )
        else:
          self.assertEqual(obj.aspects, {})

  def test_no_object_has_properties_from_the_extractor(self):
    # The `customProperties` of a view hold its SQL, which is never imported,
    # and those of a container repeat its key.
    conversion = _convert([*_shop_records(), *_defaultdb_records()])

    for obj in conversion.objects:
      with self.subTest(name=obj.name):
        self.assertEqual(obj.properties, {})

  def test_comments_are_descriptions(self):
    conversion = _convert(_shop_records())
    by_urn = {obj.urn: obj for obj in conversion.objects}

    self.assertEqual(by_urn[_ORDERS].description, "Orders of the shop.")
    self.assertIsNone(by_urn[_OPEN_ORDERS].description)
    self.assertIsNone(by_urn[_SHOP].description)
    self.assertEqual(
        by_urn[_ORDERS].schema.fields[1].description, "Who ordered."
    )

  def test_names_keep_their_case_and_their_dots(self):
    # CockroachDB keeps the case of a quoted name, and a quoted name may have
    # dots. The extractor's URN joins the names with dots.
    records = [
        *_database_records(_SHOP, "Shop"),
        *_schema_records(_SHOP_PUBLIC, "Sales.EU", _SHOP, "Shop"),
        *_dataset_records(
            "Shop",
            "Sales.EU",
            "Order.Items",
            "Table",
            (_SHOP, _SHOP_PUBLIC),
            (_column("id", "INTEGER", "NumberType"),),
        ),
    ]

    conversion = _convert(records)

    self.assertEqual(conversion.problems, ())
    self.assertEqual(
        [obj.name for obj in conversion.objects],
        ["Shop", "Sales.EU", "Order.Items"],
    )

  def test_database_system_is_left_out_with_everything_in_it(self):
    conversion = _convert(_system_records())

    self.assertEqual(conversion.objects, ())
    self.assertEqual(conversion.problems, ())
    self.assertEqual(
        [(skipped.urn, skipped.rule) for skipped in conversion.skipped],
        [
            (_SYSTEM, "system database"),
            (_SYSTEM_PUBLIC, "object in a system database"),
            (
                _dataset_urn("system", "public", "users"),
                "object in a system database",
            ),
        ],
    )

  def test_schemas_of_the_catalog_are_left_out_with_everything_in_them(self):
    for name in (
        "crdb_internal",
        "information_schema",
        "pg_catalog",
        "pg_extension",
    ):
      with self.subTest(name=name):
        records = [
            *_database_records(_SHOP, "shop"),
            *_schema_records(_SHOP_CATALOG, name, _SHOP, "shop"),
            *_dataset_records(
                "shop",
                name,
                "tables",
                "View",
                (_SHOP, _SHOP_CATALOG),
                (_column("table_name", "VARCHAR", "StringType"),),
            ),
        ]

        conversion = _convert(records)

        self.assertEqual(conversion.problems, ())
        self.assertEqual([obj.urn for obj in conversion.objects], [_SHOP])
        self.assertEqual(
            [skipped.rule for skipped in conversion.skipped],
            ["system schema", "object in a system schema"],
        )

  def test_schema_public_of_a_database_is_kept(self):
    # `public` is the default schema of every database, not a catalog.
    conversion = _convert(_defaultdb_records())

    self.assertEqual(
        [obj.name for obj in conversion.objects], ["defaultdb", "public"]
    )

  def test_entity_that_cannot_be_mapped_is_a_problem(self):
    cases = {
        # What the extractor writes with `include_stored_procedures: true`,
        # which the recipe check refuses.
        "the stored procedures of a schema": (
            [
                testing_support.record(
                    _PROCEDURES,
                    "subTypes",
                    {"typeNames": ["Procedures Container"]},
                ),
            ],
            _PROCEDURES,
            "entities of type 'dataFlow' are not known",
        ),
        "a stored procedure": (
            [
                testing_support.record(
                    _PROCEDURE, "subTypes", {"typeNames": ["Stored Procedure"]}
                ),
            ],
            _PROCEDURE,
            "entities of type 'dataJob' are not known",
        ),
        "a view whose columns the extractor could not read": (
            _dataset_records(
                "shop",
                "public",
                "open_orders",
                "View",
                (_SHOP, _SHOP_PUBLIC),
                None,
            ),
            _OPEN_ORDERS,
            "the view has no schema",
        ),
        "a table directly in a database": (
            _dataset_records(
                "shop",
                "public",
                "orders",
                "Table",
                (_SHOP,),
                (_column("id", "INTEGER", "NumberType"),),
            ),
            _ORDERS,
            "the table is in the database .*; the extractor puts every table",
        ),
        # A sub-type that the extractor does not write in 1.7.0.17.
        "a dataset of another sub-type": (
            _dataset_records(
                "shop",
                "public",
                "orders",
                "Materialized View",
                (_SHOP, _SHOP_PUBLIC),
                (),
            ),
            _ORDERS,
            r"the dataset has sub-types \['Materialized View'\]",
        ),
    }
    for what, (records, urn, message) in cases.items():
      with self.subTest(what=what):
        conversion = _convert([
            *_database_records(_SHOP, "shop"),
            *_schema_records(_SHOP_PUBLIC, "public", _SHOP, "shop"),
            *records,
        ])

        self.assertEqual(
            [problem.urn for problem in conversion.problems], [urn]
        )
        self.assertRegex(conversion.problems[0].message, message)


class SchemaTest(unittest.TestCase):

  def test_types(self):
    # CockroachDB type: (native type, the extractor's type class, type
    # class). The native type is what the dialect makes of the name that
    # CockroachDB gives in `information_schema.columns`.
    cases = {
        "BOOL": ("BOOLEAN", "BooleanType", "BOOLEAN"),
        "INT2, INT4, INT8": ("INTEGER", "NumberType", "NUMBER"),
        "FLOAT4, FLOAT8": ("FLOAT", "NumberType", "NUMBER"),
        "DECIMAL(10,2)": ("DECIMAL(10, 2)", "NumberType", "NUMBER"),
        "DECIMAL": ("DECIMAL", "NumberType", "NUMBER"),
        "STRING": ("VARCHAR", "StringType", "STRING"),
        "VARCHAR(100)": ("VARCHAR(100)", "StringType", "STRING"),
        "CHAR(2)": ("CHAR(2)", "StringType", "STRING"),
        "UUID": ("UUID", "StringType", "STRING"),
        "INET": ("INET", "StringType", "STRING"),
        "BYTES, BYTEA": ("BLOB", "BytesType", "STRING"),
        "DATE": ("DATE", "DateType", "DATETIME"),
        "TIME": ("TIME WITHOUT TIME ZONE", "TimeType", "DATETIME"),
        "TIMESTAMP": ("TIMESTAMP WITHOUT TIME ZONE", "TimeType", "DATETIME"),
        "TIMESTAMPTZ": ("TIMESTAMP WITH TIME ZONE", "TimeType", "DATETIME"),
        "INTERVAL": ("INTERVAL", "NullType", "DATETIME"),
        "JSONB": ("JSONB", "RecordType", "OTHER"),
        "an enum": ("null", "NullType", "OTHER"),
        "GEOMETRY, GEOGRAPHY": ("null", "NullType", "OTHER"),
        "TIMETZ": ("null", "NullType", "OTHER"),
        "BIT, VARBIT": ("null", "NullType", "OTHER"),
    }
    for cockroachdb_type, (native, type_class, expected) in cases.items():
      with self.subTest(cockroachdb_type=cockroachdb_type):
        (field,) = _schema(_column("c", native, type_class)).fields

        self.assertEqual(
            (field.data_type, field.metadata_type, field.mode),
            (native, expected, "NULLABLE"),
        )
        self.assertEqual(field.annotations, {})

  def test_array_is_repeated_and_has_no_known_element_type(self):
    # The dialect names the element type; the extractor's type class does
    # not, and the rule for the native type `INTERVAL` does not apply to an
    # array of intervals. `ARRAY` is what the extractor writes for an array of
    # a type that the dialect does not know, such as an enum.
    for native in (
        "INTEGER[]",
        "VARCHAR[]",
        "TIMESTAMP WITH TIME ZONE[]",
        "INTERVAL[]",
        "ARRAY",
    ):
      for nullable in (True, False):
        with self.subTest(native=native, nullable=nullable):
          (field,) = _schema(
              _column("c", native, "ArrayType", nullable=nullable)
          ).fields

          self.assertEqual(
              (field.data_type, field.metadata_type, field.mode),
              (native, "OTHER", "REPEATED"),
          )

  def test_mode_says_whether_the_column_takes_null(self):
    schema = _schema(
        _column("a", "INTEGER", "NumberType", nullable=False),
        _column("b", "INTEGER", "NumberType", nullable=True),
    )

    self.assertEqual([f.mode for f in schema.fields], ["REQUIRED", "NULLABLE"])

  def test_columns_of_the_constructed_table(self):
    schema = _only_object(_shop_records(), _ORDERS).schema

    self.assertEqual(
        [
            (f.name, f.data_type, f.metadata_type, f.mode, f.description)
            for f in schema.fields
        ],
        [
            ("id", "INTEGER", "NUMBER", "REQUIRED", None),
            ("customer", "VARCHAR(100)", "STRING", "NULLABLE", "Who ordered."),
            ("total", "DECIMAL(10, 2)", "NUMBER", "NULLABLE", None),
            (
                "placed_at",
                "TIMESTAMP WITH TIME ZONE",
                "DATETIME",
                "REQUIRED",
                None,
            ),
            ("tags", "VARCHAR[]", "OTHER", "REPEATED", None),
            ("details", "JSONB", "OTHER", "NULLABLE", None),
            ("status", "null", "OTHER", "NULLABLE", None),
        ],
    )
    self.assertEqual(schema.omitted_paths, ())

  def test_columns_keep_the_order_of_the_extractor(self):
    schema = _schema(
        _column("z", "INTEGER", "NumberType"),
        _column("a", "INTEGER", "NumberType"),
        _column("m", "INTEGER", "NumberType"),
    )

    self.assertEqual([f.name for f in schema.fields], ["z", "a", "m"])

  def test_column_name_with_a_dot_is_kept_whole(self):
    (field,) = _schema(_column("a.b", "INTEGER", "NumberType")).fields

    self.assertEqual((field.name, field.fields), ("a.b", ()))

  def test_names_that_knowledge_catalog_rejects_are_left_out(self):
    # CockroachDB takes any quoted name.
    schema = _schema(
        _column("good", "INTEGER", "NumberType"),
        _column("@at", "INTEGER", "NumberType"),
        _column("*star", "INTEGER", "NumberType"),
    )

    self.assertEqual([f.name for f in schema.fields], ["good"])
    self.assertCountEqual(schema.omitted_paths, ["@at", "*star"])

  def test_table_without_columns_has_an_empty_schema(self):
    # The extractor also warns about such a table, which stops the run.
    self.assertEqual(_schema(), model.Schema(()))


class RecipeTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.recipe = _cockroachdb_recipe()
    self.config = self.recipe["source"]["config"]

  def assert_refused(self, message_pattern: str) -> errors.RefusalError:
    with self.assertRaisesRegex(errors.RefusalError, message_pattern) as raised:
      recipe_lib.check(self.recipe, _PROFILES)
    return raised.exception

  def test_recipe_of_the_tests_passes(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.profile.source_type, "cockroachdb")
    self.assertEqual(checked.key, _KEY)

  def test_profile_gets_only_the_settings_it_names(self):
    self.config["database"] = "shop"

    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.settings, {"platform_instance": _KEY})

  def test_settings_whose_default_is_true_must_be_false(self):
    for setting in ("include_stored_procedures", "include_view_lineage"):
      with self.subTest(setting=setting):
        self.config[setting] = True

        self.assert_refused(
            rf"source\.config\.{setting} is True .*Set it to one of: False\."
        )
        self.config[setting] = False

  def test_settings_whose_default_is_true_must_be_set(self):
    for setting in ("include_stored_procedures", "include_view_lineage"):
      with self.subTest(setting=setting):
        recipe = _cockroachdb_recipe()
        del recipe["source"]["config"][setting]

        with self.assertRaisesRegex(
            errors.RefusalError,
            rf"The recipe does not set source\.config\.{setting} ",
        ):
          recipe_lib.check(recipe, _PROFILES)

  def test_settings_that_read_data_or_lineage_may_only_be_false(self):
    for setting, value in (
        ("profiling", {"enabled": True}),
        ("classification", {"enabled": True}),
        ("include_query_lineage", True),
        ("include_usage_statistics", True),
        ("convert_urns_to_lowercase", True),
    ):
      with self.subTest(setting=setting):
        recipe = _cockroachdb_recipe()
        recipe["source"]["config"][setting] = value

        with self.assertRaisesRegex(
            errors.RefusalError, "Set it to one of: False"
        ):
          recipe_lib.check(recipe, _PROFILES)

  def test_optional_settings_may_be_false_or_absent(self):
    self.config["include_query_lineage"] = False
    self.config["include_usage_statistics"] = False
    self.config["classification"] = {"enabled": False}
    self.config["convert_urns_to_lowercase"] = False
    del self.config["profiling"]

    recipe_lib.check(self.recipe, _PROFILES)

  def test_domain_is_refused(self):
    self.config["domain"] = {"urn:li:domain:sales": {"allow": [".*"]}}

    self.assert_refused(r"The recipe sets source\.config\.domain ")

  def test_filters_and_one_database_are_the_users_choice(self):
    self.config["database"] = "shop"
    self.config["initial_database"] = "defaultdb"
    self.config["table_pattern"] = {"allow": ["^shop\\.public\\."], "deny": []}
    self.config["view_pattern"] = {"allow": [".*"], "deny": ["^shop\\.tmp\\."]}
    self.config["include_views"] = True

    recipe_lib.check(self.recipe, _PROFILES)

  def test_views_cannot_be_switched_off(self):
    # The extractor would still write each view, as a table.
    self.config["include_views"] = False

    self.assert_refused(
        r"source\.config\.include_views is False \(the extractor lists a view"
        r" among the tables too, so without its pass over the views it writes"
        r" every view as a table\)\. Set it to one of: True\.$"
    )

  def test_connection_settings_are_kept_secret(self):
    self.config["database"] = "shop"
    self.config["initial_database"] = "defaultdb"
    self.config["options"] = {
        "connect_args": {
            "sslmode": "verify-full",
            "sslrootcert": "/etc/cockroach/ca.crt",
        }
    }

    secrets = redaction.secret_texts(self.recipe, _PROFILE)

    for text in (
        "cockroachdb.example.com:26257",
        "reader",
        "not-a-real-password",
        "/etc/cockroach/ca.crt",
    ):
      with self.subTest(text=text):
        self.assertIn(text, secrets)
    # Names that the extractor quotes, which are not secrets.
    for text in (_KEY, "PROD", "shop", "defaultdb"):
      with self.subTest(text=text):
        self.assertNotIn(text, secrets)

  def test_password_in_a_connection_url_is_kept_secret(self):
    del self.config["host_port"]
    self.config["sqlalchemy_uri"] = (
        "cockroachdb+psycopg2://reader:s3cret-pass@db.example.com:26257/shop"
    )

    secrets = redaction.secret_texts(self.recipe, _PROFILE)

    self.assertIn("s3cret-pass", secrets)

  def test_refusal_does_not_print_a_connection_setting(self):
    self.config["include_stored_procedures"] = True

    refusal = self.assert_refused("include_stored_procedures")

    self.assertNotIn("not-a-real-password", str(refusal))
    self.assertNotIn("cockroachdb.example.com", str(refusal))


class RunTest(unittest.TestCase):
  """Whole runs on constructed output, with stand-ins for what is outside."""

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.output = pathlib.Path(folder.name) / "kc_import.jsonl"
    self.lines: list[str] = []
    self.recipe = _cockroachdb_recipe()
    self.records = [*_shop_records(), *_defaultdb_records()]
    self.warnings: list[extraction.LogEntry] = []
    self.http = testing_support.google_cloud()

  def run_connector(
      self, *, bucket: str | None = None, start_import: bool = True
  ) -> None:
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=_ENTRY_GROUP,
            bucket=bucket,
            start_import=start_import,
            output=self.output,
        ),
        testing_support.environment(
            self.recipe,
            testing_support.FakeDatahub(self.records, warnings=self.warnings),
            self.http,
            self.lines,
        ),
    )

  def entries(self) -> dict[str, Mapping[str, Any]]:
    """Returns the entries of the import file by entry ID."""
    by_id = {}
    for line in self.output.read_text(encoding="utf-8").splitlines():
      entry = json.loads(line)["entry"]
      by_id[import_items.entry_id_from_name(entry["name"])] = entry
    return by_id

  def assert_refused(self, message_pattern: str) -> errors.RefusalError:
    with self.assertRaisesRegex(errors.RefusalError, message_pattern) as raised:
      self.run_connector()
    self.assertFalse(self.output.exists())
    return raised.exception

  def test_entries_of_the_constructed_output(self):
    self.run_connector()

    instance = "instance/shop-prod"
    defaultdb = f"{instance}/databases/defaultdb"
    self.assertEqual(
        {
            entry_id: (
                entry["entryType"].removeprefix(_ENTRY_TYPES),
                entry["fullyQualifiedName"],
            )
            for entry_id, entry in self.entries().items()
        },
        {
            instance: ("database-instance", "cockroachdb:shop-prod"),
            f"{instance}/databases/shop": (
                "database-database",
                "cockroachdb:shop-prod.shop",
            ),
            _SCHEMA_ID: (
                "database-schema",
                "cockroachdb:shop-prod.shop.public",
            ),
            _ORDERS_ID: (
                "database-table",
                "cockroachdb:shop-prod.shop.public.orders",
            ),
            _OPEN_ORDERS_ID: (
                "database-view",
                "cockroachdb:shop-prod.shop.public.open_orders",
            ),
            defaultdb: ("database-database", "cockroachdb:shop-prod.defaultdb"),
            f"{defaultdb}/schemas/public": (
                "database-schema",
                "cockroachdb:shop-prod.defaultdb.public",
            ),
        },
    )
    self.assertIn(
        "extractor output not used: 6 x browsePathsV2, 6 x status, 1 x"
        " viewProperties",
        self.lines,
    )

  def test_aspects_of_a_table(self):
    self.run_connector()

    entry = self.entries()[_ORDERS_ID]
    self.assertEqual(entry["entrySource"]["description"], "Orders of the shop.")
    self.assertEqual(entry["entrySource"]["system"], "COCKROACHDB")
    self.assertEqual(
        entry["aspects"][_SOURCE_METADATA]["data"],
        {
            "system": "COCKROACHDB",
            "nativeType": "TABLE",
            "properties": {"schema_fields_omitted": "0"},
        },
    )
    self.assertEqual(
        entry["aspects"][_SQL_ACCESS]["data"], {"dialect": "CockroachDB"}
    )
    fields = entry["aspects"][_SCHEMA_ASPECT]["data"]["fields"]
    self.assertEqual(
        [
            (f["name"], f["dataType"], f["metadataType"], f["mode"])
            for f in fields
        ],
        [
            ("id", "INTEGER", "NUMBER", "REQUIRED"),
            ("customer", "VARCHAR(100)", "STRING", "NULLABLE"),
            ("total", "DECIMAL(10, 2)", "NUMBER", "NULLABLE"),
            ("placed_at", "TIMESTAMP WITH TIME ZONE", "DATETIME", "REQUIRED"),
            ("tags", "VARCHAR[]", "OTHER", "REPEATED"),
            ("details", "JSONB", "OTHER", "NULLABLE"),
            ("status", "null", "OTHER", "NULLABLE"),
        ],
    )
    self.assertEqual(fields[1]["description"], "Who ordered.")

  def test_view_definition_is_not_imported(self):
    self.run_connector()

    text = self.output.read_text(encoding="utf-8")
    self.assertNotIn("SELECT", text)
    self.assertNotIn("view_definition", text)
    entry = self.entries()[_OPEN_ORDERS_ID]
    self.assertEqual(
        entry["aspects"][_SOURCE_METADATA]["data"]["nativeType"], "VIEW"
    )

  def test_comment_over_the_limit_is_left_out_and_counted(self):
    # CockroachDB sets no limit on the length of a comment.
    length = import_items.MAX_DESCRIPTION_CHARS + 500
    self.records = _shop_records(orders_comment="x" * length)

    self.run_connector()

    entry = self.entries()[_ORDERS_ID]
    self.assertNotIn("description", entry["entrySource"])
    self.assertEqual(
        entry["aspects"][_SOURCE_METADATA]["data"]["properties"],
        {
            "description_omitted_chars": str(length),
            "schema_fields_omitted": "0",
        },
    )

  def test_catalog_of_cockroachdb_is_left_out_by_rules(self):
    self.records = [
        *self.records,
        *_crdb_internal_records(),
        *_system_records(),
    ]

    self.run_connector()

    self.assertEqual(len(self.entries()), 7)
    for line in (
        "left out by a rule of the profile: 2 x object in a system database",
        "left out by a rule of the profile: 1 x object in a system schema",
        "left out by a rule of the profile: 1 x system database",
        "left out by a rule of the profile: 1 x system schema",
    ):
      with self.subTest(line=line):
        self.assertIn(line, self.lines)

  def test_any_warning_is_refused(self):
    # Each says that something was not read.
    cases = {
        "a table without columns": extraction.LogEntry(
            None, "shop.public.empty", ("missing column information",)
        ),
        "a table that could not be read": extraction.LogEntry(
            None, "Error processing table", ("public.orders",)
        ),
        "a view that could not be read": extraction.LogEntry(
            None, "Error processing view", ("public.open_orders",)
        ),
        "the columns of a view": extraction.LogEntry(
            None, "Unable to get schema for a view", ("shop.public.v",)
        ),
        "the materialized views of a schema": extraction.LogEntry(
            "Failed to list materialized views",
            "Materialized views in this schema will not be ingested.",
            ("public",),
        ),
    }
    for what, warning in cases.items():
      with self.subTest(what=what):
        self.warnings = [warning]

        self.assert_refused("warning that is not known to be harmless")

  def test_warning_that_quotes_the_host_is_printed_without_it(self):
    self.warnings = [
        extraction.LogEntry(
            None,
            "Error processing table",
            ("public.orders: timeout at cockroachdb.example.com:26257",),
        )
    ]

    refusal = self.assert_refused("warning that is not known to be harmless")

    text = "\n".join([str(refusal), *refusal.details, *self.lines])
    self.assertNotIn("cockroachdb.example.com", text)

  def test_stored_procedures_in_the_output_are_refused(self):
    self.records.append(
        testing_support.record(
            _PROCEDURES, "subTypes", {"typeNames": ["Procedures Container"]}
        )
    )

    refusal = self.assert_refused("that the cockroachdb profile cannot map")

    self.assertEqual(len(refusal.details), 1)
    self.assertIn(
        "entities of type 'dataFlow' are not known", refusal.details[0]
    )

  def test_view_without_columns_is_refused(self):
    # The extractor also warns about such a view; this run has no warning,
    # to show the profile's check.
    self.records = _shop_records(open_orders_columns=None)

    refusal = self.assert_refused("that the cockroachdb profile cannot map")

    self.assertEqual(
        refusal.details,
        (
            (
                f"{_OPEN_ORDERS}: the view has no schema; the extractor writes"
                " none when it cannot read the columns"
            ),
        ),
    )

  def test_primary_and_foreign_keys_are_imported(self):
    items_urn = _dataset_urn("shop", "public", "order_items")
    self.records = [
        *self.records,
        *_dataset_records(
            "shop",
            "public",
            "order_items",
            "Table",
            (_SHOP, _SHOP_PUBLIC),
            (
                _column(
                    "order_id",
                    "INTEGER",
                    "NumberType",
                    nullable=False,
                    key=True,
                ),
                _column(
                    "line_no", "INTEGER", "NumberType", nullable=False, key=True
                ),
                _column("quantity", "INTEGER", "NumberType", nullable=False),
            ),
            foreign_keys=(
                {
                    "name": "fk_items_order",
                    "foreignDataset": _ORDERS,
                    "sourceFields": [
                        f"urn:li:schemaField:({items_urn},order_id)"
                    ],
                    "foreignFields": [f"urn:li:schemaField:({_ORDERS},id)"],
                },
            ),
        ),
    ]

    self.run_connector()

    entries = self.entries()
    self.assertEqual(
        entries[_ORDERS_ID]["aspects"][_SCHEMA_ASPECT]["data"]["primaryKey"],
        {"fields": ["id"]},
    )
    self.assertNotIn(
        "primaryKey",
        entries[_OPEN_ORDERS_ID]["aspects"][_SCHEMA_ASPECT]["data"],
    )
    items_schema = entries[f"{_SCHEMA_ID}/tables/order_items"]["aspects"][
        _SCHEMA_ASPECT
    ]["data"]
    self.assertEqual(
        items_schema["primaryKey"], {"fields": ["order_id", "line_no"]}
    )
    self.assertEqual(
        items_schema["foreignKeys"],
        [{
            "name": "fk_items_order",
            "referencedTable": (
                f"projects/{testing_support.PROJECT_NUMBER}/locations"
                "/us-central1/entryGroups/cockroachdb-shop-prod/entries"
                f"/{_ORDERS_ID}"
            ),
            "fieldMappings": [{"field": "order_id", "referencedField": "id"}],
        }],
    )

  def test_foreign_key_on_a_hidden_column_is_omitted_and_counted(self):
    items_urn = _dataset_urn("shop", "public", "order_items")
    self.records = [
        *self.records,
        *_dataset_records(
            "shop",
            "public",
            "order_items",
            "Table",
            (_SHOP, _SHOP_PUBLIC),
            (
                _column(
                    "id", "INTEGER", "NumberType", nullable=False, key=True
                ),
                _column("order_id", "INTEGER", "NumberType", nullable=False),
            ),
            foreign_keys=(
                {
                    "name": "fk_regional_order",
                    "foreignDataset": _ORDERS,
                    "sourceFields": [
                        f"urn:li:schemaField:({items_urn},crdb_region)",
                        f"urn:li:schemaField:({items_urn},order_id)",
                    ],
                    "foreignFields": [
                        f"urn:li:schemaField:({_ORDERS},crdb_region)",
                        f"urn:li:schemaField:({_ORDERS},id)",
                    ],
                },
            ),
        ),
    ]

    self.run_connector()

    entry = self.entries()[f"{_SCHEMA_ID}/tables/order_items"]
    schema = entry["aspects"][_SCHEMA_ASPECT]["data"]
    self.assertEqual(schema["primaryKey"], {"fields": ["id"]})
    self.assertNotIn("foreignKeys", schema)
    self.assertEqual(
        entry["aspects"][_SOURCE_METADATA]["data"]["properties"],
        {
            "foreign_keys_omitted": "1 (fk_regional_order)",
            "schema_fields_omitted": "0",
        },
    )

  def test_import_job_takes_the_levels_of_the_source_only(self):
    self.run_connector(bucket="my-bucket", start_import=True)

    jobs = [r for r in self.http.requests if "/metadataJobs?" in r[1]]
    self.assertEqual(len(jobs), 1)
    scope = json.loads(jobs[0][2])["importSpec"]["scope"]
    self.assertEqual(
        [name.rsplit("/", 1)[1] for name in scope["entryTypes"]],
        [
            "database-instance",
            "database-database",
            "database-schema",
            "database-table",
            "database-view",
        ],
    )
    self.assertEqual(
        [name.rsplit("/", 1)[1] for name in scope["aspectTypes"]],
        ["source-metadata", "schema", "sql-access"],
    )


class GoldenTest(unittest.TestCase):
  """Whole runs on the recorded output, with stand-ins for what is outside.

  The recorded run reported no warning and no failure.
  """

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.output = pathlib.Path(folder.name) / "kc_import.jsonl"
    self.lines: list[str] = []

  def run_connector(self) -> dict[str, Mapping[str, Any]]:
    """Runs the connector on the recorded output.

    Returns:
      The entries of the import file by entry ID.
    """
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=_ENTRY_GROUP,
            output=self.output,
        ),
        testing_support.environment(
            _cockroachdb_recipe(),
            testing_support.FakeDatahub(_cockroachdb_records()),
            testing_support.google_cloud(),
            self.lines,
        ),
    )
    by_id = {}
    for line in self.output.read_text(encoding="utf-8").splitlines():
      entry = json.loads(line)["entry"]
      by_id[import_items.entry_id_from_name(entry["name"])] = entry
    return by_id

  def test_import_file_equals_the_golden_file(self):
    self.run_connector()

    self.assertEqual(
        self.output.read_bytes(),
        _COCKROACHDB_GOLDEN.read_bytes(),
    )
    self.assertIn(
        "extractor output not used: 23 x browsePathsV2, 23 x status,"
        " 2 x viewProperties",
        self.lines,
    )

  def test_entries_of_the_recorded_cluster(self):
    entries = self.run_connector()

    inventory = "instance/shop-prod/databases/Inventory"
    archive = "instance/shop-prod/databases/archive"
    analytics = f"{_SHOP_ID}/schemas/analytics"
    self.assertEqual(
        {
            entry_id: entry["entryType"].removeprefix(_ENTRY_TYPES)
            for entry_id, entry in entries.items()
        },
        {
            "instance/shop-prod": "database-instance",
            inventory: "database-database",
            archive: "database-database",
            _SHOP_ID: "database-database",
            f"{inventory}/schemas/public": "database-schema",
            f"{archive}/schemas/public": "database-schema",
            analytics: "database-schema",
            f"{_SHOP_ID}/schemas/empty_schema": "database-schema",
            _SCHEMA_ID: "database-schema",
            f"{inventory}/schemas/public/tables/stock": "database-table",
            f"{analytics}/tables/daily_summary": "database-table",
            f"{_SCHEMA_ID}/tables/CustomerNotes": "database-table",
            f"{_SCHEMA_ID}/tables/audit_log": "database-table",
            f"{_SCHEMA_ID}/tables/caf~C3~A9": "database-table",
            f"{_SCHEMA_ID}/tables/events.v2": "database-table",
            f"{_SCHEMA_ID}/tables/hidden_fk_child": "database-table",
            f"{_SCHEMA_ID}/tables/hidden_fk_parent": "database-table",
            f"{_SCHEMA_ID}/tables/order~20items": "database-table",
            _ORDERS_ID: "database-table",
            f"{_SCHEMA_ID}/tables/products": "database-table",
            f"{_SCHEMA_ID}/tables/refunds": "database-table",
            f"{_SCHEMA_ID}/tables/type_samples": "database-table",
            f"{analytics}/views/order_totals_mv": "database-view",
            _OPEN_ORDERS_ID: "database-view",
        },
    )
    self.assertEqual(
        entries[f"{_SCHEMA_ID}/tables/order~20items"]["fullyQualifiedName"],
        "cockroachdb:shop-prod.shop.public.`order items`",
    )

  def test_entry_source_resources_use_project_prefixed_hierarchy_paths(self):
    entries = self.run_connector()

    prefix = "projects/example-project/instances/shop-prod"
    analytics = f"{_SHOP_ID}/schemas/analytics"
    self.assertIs(_PROFILE.resource_with_project, True)
    self.assertEqual(
        {
            entry_id: entries[entry_id]["entrySource"]["resource"]
            for entry_id in (
                "instance/shop-prod",
                "instance/shop-prod/databases/Inventory",
                _SCHEMA_ID,
                f"{_SCHEMA_ID}/tables/order~20items",
                f"{_SCHEMA_ID}/tables/caf~C3~A9",
                f"{_SCHEMA_ID}/tables/events.v2",
                _OPEN_ORDERS_ID,
                f"{analytics}/views/order_totals_mv",
            )
        },
        {
            "instance/shop-prod": prefix,
            "instance/shop-prod/databases/Inventory": (
                f"{prefix}/databases/Inventory"
            ),
            _SCHEMA_ID: f"{prefix}/databases/shop/schemas/public",
            f"{_SCHEMA_ID}/tables/order~20items": (
                f"{prefix}/databases/shop/schemas/public/tables/order items"
            ),
            f"{_SCHEMA_ID}/tables/caf~C3~A9": (
                f"{prefix}/databases/shop/schemas/public/tables/café"
            ),
            f"{_SCHEMA_ID}/tables/events.v2": (
                f"{prefix}/databases/shop/schemas/public/tables/events.v2"
            ),
            _OPEN_ORDERS_ID: (
                f"{prefix}/databases/shop/schemas/public/views/open_orders"
            ),
            f"{analytics}/views/order_totals_mv": (
                f"{prefix}/databases/shop/schemas/analytics/views"
                "/order_totals_mv"
            ),
        },
    )

  def test_view_that_the_extractor_also_writes_as_a_table_is_a_view(self):
    # The dialect lists a view and a materialized view among the tables too.
    # The extractor writes each one as a table first and as a view after it.
    entries = self.run_connector()

    self.assertIn(
        "the extractor repeated 12 aspects; the last one of each was used",
        self.lines,
    )
    for view_id in (
        _OPEN_ORDERS_ID,
        f"{_SHOP_ID}/schemas/analytics/views/order_totals_mv",
    ):
      with self.subTest(view=view_id):
        self.assertEqual(
            entries[view_id]["aspects"][_SOURCE_METADATA]["data"],
            {
                "system": "COCKROACHDB",
                "nativeType": "VIEW",
                "properties": {"schema_fields_omitted": "0"},
            },
        )
        self.assertNotIn(view_id.replace("/views/", "/tables/"), entries)

  def test_comments_of_databases_and_schemas_are_not_extracted(self):
    # The fixture has a comment on the database `shop` and one on its schema
    # `analytics`. The extractor reports neither.
    entries = self.run_connector()

    self.assertNotIn("description", entries[_SHOP_ID]["entrySource"])
    self.assertNotIn(
        "description",
        entries[f"{_SHOP_ID}/schemas/analytics"]["entrySource"],
    )
    self.assertEqual(
        entries[_ORDERS_ID]["entrySource"]["description"],
        "Placed customer orders.",
    )
    fields = entries[_ORDERS_ID]["aspects"][_SCHEMA_ASPECT]["data"]["fields"]
    self.assertEqual(fields[0]["description"], "Order number")

  def test_comment_over_the_limit_is_left_out_and_counted(self):
    entries = self.run_connector()

    table = entries[f"{_SCHEMA_ID}/tables/audit_log"]
    self.assertNotIn("description", table["entrySource"])
    self.assertEqual(
        table["aspects"][_SOURCE_METADATA]["data"]["properties"],
        {"description_omitted_chars": "2048", "schema_fields_omitted": "0"},
    )
    self.assertIn(
        "descriptions left out, because Knowledge Catalog takes no more than"
        " 2,000 characters: 1",
        self.lines,
    )

  def test_column_names_that_knowledge_catalog_rejects_are_left_out(self):
    entries = self.run_connector()

    table = entries[f"{_SCHEMA_ID}/tables/events.v2"]
    self.assertEqual(
        [f["name"] for f in table["aspects"][_SCHEMA_ASPECT]["data"]["fields"]],
        ["id"],
    )
    self.assertEqual(
        table["aspects"][_SOURCE_METADATA]["data"]["properties"],
        {"schema_fields_omitted": "2 (price@eur, tag*flag)"},
    )

  def test_hidden_columns_are_not_in_the_schema(self):
    # `hidden_key` is NOT VISIBLE, and `refunds` has only the hidden primary
    # key `rowid` that CockroachDB adds.
    entries = self.run_connector()

    parent = entries[f"{_SCHEMA_ID}/tables/hidden_fk_parent"]
    self.assertEqual(
        [
            f["name"]
            for f in parent["aspects"][_SCHEMA_ASPECT]["data"]["fields"]
        ],
        ["id"],
    )
    refunds = entries[f"{_SCHEMA_ID}/tables/refunds"]
    self.assertEqual(
        [
            f["name"]
            for f in refunds["aspects"][_SCHEMA_ASPECT]["data"]["fields"]
        ],
        ["order_id", "reason"],
    )
    self.assertNotIn("primaryKey", refunds["aspects"][_SCHEMA_ASPECT]["data"])

  def test_columns_of_a_view_are_nullable(self):
    entries = self.run_connector()

    fields = entries[_OPEN_ORDERS_ID]["aspects"][_SCHEMA_ASPECT]["data"][
        "fields"
    ]
    self.assertEqual(
        [(f["name"], f["mode"]) for f in fields],
        [("id", "NULLABLE"), ("customer", "NULLABLE"), ("total", "NULLABLE")],
    )

  def test_types_of_every_type_family(self):
    entries = self.run_connector()

    table = entries[f"{_SCHEMA_ID}/tables/type_samples"]
    fields = table["aspects"][_SCHEMA_ASPECT]["data"]["fields"]
    self.assertEqual(
        [
            (f["name"], f["dataType"], f["metadataType"], f["mode"])
            for f in fields
        ],
        [
            ("id", "INTEGER", "NUMBER", "REQUIRED"),
            ("c_bool", "BOOLEAN", "BOOLEAN", "NULLABLE"),
            ("c_int2", "INTEGER", "NUMBER", "NULLABLE"),
            ("c_int4", "INTEGER", "NUMBER", "NULLABLE"),
            ("c_int8", "INTEGER", "NUMBER", "NULLABLE"),
            ("c_float4", "FLOAT", "NUMBER", "NULLABLE"),
            ("c_float8", "FLOAT", "NUMBER", "NULLABLE"),
            ("c_decimal", "DECIMAL(12, 4)", "NUMBER", "NULLABLE"),
            ("c_numeric", "DECIMAL(6, 0)", "NUMBER", "NULLABLE"),
            ("c_char", "CHAR(3)", "STRING", "NULLABLE"),
            ("c_varchar", "VARCHAR(255)", "STRING", "NULLABLE"),
            ("c_text", "VARCHAR", "STRING", "NULLABLE"),
            ("c_string", "VARCHAR", "STRING", "NULLABLE"),
            ("c_uuid", "UUID", "STRING", "NULLABLE"),
            ("c_inet", "INET", "STRING", "NULLABLE"),
            ("c_bytes", "BLOB", "STRING", "NULLABLE"),
            ("c_bit", "null", "OTHER", "NULLABLE"),
            ("c_varbit", "null", "OTHER", "NULLABLE"),
            ("c_date", "DATE", "DATETIME", "NULLABLE"),
            ("c_time", "TIME WITHOUT TIME ZONE", "DATETIME", "NULLABLE"),
            ("c_timetz", "null", "OTHER", "NULLABLE"),
            (
                "c_timestamp",
                "TIMESTAMP WITHOUT TIME ZONE",
                "DATETIME",
                "NULLABLE",
            ),
            (
                "c_timestamptz",
                "TIMESTAMP WITH TIME ZONE",
                "DATETIME",
                "NULLABLE",
            ),
            ("c_interval", "INTERVAL", "DATETIME", "NULLABLE"),
            ("c_jsonb", "JSONB", "OTHER", "NULLABLE"),
            ("c_enum", "null", "OTHER", "NULLABLE"),
            ("c_geometry", "null", "OTHER", "NULLABLE"),
            ("c_geography", "null", "OTHER", "NULLABLE"),
            ("c_int_arr", "INTEGER[]", "OTHER", "REPEATED"),
            ("c_str_arr", "VARCHAR[]", "OTHER", "REPEATED"),
        ],
    )

  def test_primary_keys_of_the_recorded_tables(self):
    entries = self.run_connector()

    keys = {
        entry_id: entry["aspects"][_SCHEMA_ASPECT]["data"].get("primaryKey")
        for entry_id, entry in entries.items()
        if _SCHEMA_ASPECT in entry["aspects"]
    }
    analytics = f"{_SHOP_ID}/schemas/analytics"
    self.assertEqual(
        keys,
        {
            # Declared as PRIMARY KEY (sku, warehouse); the key is in the
            # order of the table's columns.
            "instance/shop-prod/databases/Inventory/schemas/public/tables/stock": {
                "fields": ["warehouse", "sku"]
            },
            f"{analytics}/tables/daily_summary": {
                "fields": ["summary_date", "sku"]
            },
            f"{_SCHEMA_ID}/tables/CustomerNotes": {"fields": ["NoteId"]},
            f"{_SCHEMA_ID}/tables/audit_log": {"fields": ["id"]},
            f"{_SCHEMA_ID}/tables/caf~C3~A9": {"fields": ["id"]},
            f"{_SCHEMA_ID}/tables/events.v2": {"fields": ["id"]},
            f"{_SCHEMA_ID}/tables/hidden_fk_child": {"fields": ["id"]},
            f"{_SCHEMA_ID}/tables/hidden_fk_parent": {"fields": ["id"]},
            f"{_SCHEMA_ID}/tables/order~20items": {
                "fields": ["order_id", "line_no"]
            },
            _ORDERS_ID: {"fields": ["id"]},
            f"{_SCHEMA_ID}/tables/products": {"fields": ["sku"]},
            f"{_SCHEMA_ID}/tables/refunds": None,
            f"{_SCHEMA_ID}/tables/type_samples": {"fields": ["id"]},
            f"{analytics}/views/order_totals_mv": None,
            _OPEN_ORDERS_ID: None,
        },
    )

  def test_foreign_keys_of_the_recorded_tables_name_the_referenced_entries(
      self,
  ):
    entries = self.run_connector()
    tables = (
        f"projects/{testing_support.PROJECT_NUMBER}/locations/us-central1"
        f"/entryGroups/cockroachdb-shop-prod/entries/{_SCHEMA_ID}/tables"
    )

    self.assertEqual(
        entries[f"{_SCHEMA_ID}/tables/order~20items"]["aspects"][
            _SCHEMA_ASPECT
        ]["data"]["foreignKeys"],
        [
            {
                "name": "fk_items_order",
                "referencedTable": f"{tables}/orders",
                "fieldMappings": [
                    {"field": "order_id", "referencedField": "id"}
                ],
            },
            {
                "name": "fk_items_product",
                "referencedTable": f"{tables}/products",
                "fieldMappings": [{"field": "sku", "referencedField": "sku"}],
            },
        ],
    )
    with_foreign_keys = sorted(
        entry_id
        for entry_id, entry in entries.items()
        if "foreignKeys" in entry["aspects"].get(_SCHEMA_ASPECT, {}).get(
            "data", {}
        )
    )
    self.assertEqual(
        with_foreign_keys,
        [
            f"{_SCHEMA_ID}/tables/hidden_fk_child",
            f"{_SCHEMA_ID}/tables/order~20items",
        ],
    )

  def test_foreign_key_on_a_hidden_column_is_omitted_and_counted(self):
    entries = self.run_connector()

    child = entries[f"{_SCHEMA_ID}/tables/hidden_fk_child"]
    self.assertEqual(
        [
            fk["name"]
            for fk in child["aspects"][_SCHEMA_ASPECT]["data"]["foreignKeys"]
        ],
        ["fk_visible_parent"],
    )
    self.assertEqual(
        child["aspects"][_SOURCE_METADATA]["data"]["properties"],
        {
            "foreign_keys_omitted": "1 (fk_hidden_parent)",
            "schema_fields_omitted": "0",
        },
    )

  def test_foreign_key_to_a_table_of_schema_public_is_omitted_and_counted(
      self,
  ):
    # `analytics.daily_summary` refers to `public.products`. The dialect does
    # not report the schema of a referenced table that is on the search path,
    # and the extractor then names `analytics.products`, which does not exist.
    entries = self.run_connector()

    summary = entries[f"{_SHOP_ID}/schemas/analytics/tables/daily_summary"]
    self.assertNotIn("foreignKeys", summary["aspects"][_SCHEMA_ASPECT]["data"])
    self.assertEqual(
        summary["aspects"][_SOURCE_METADATA]["data"]["properties"],
        {
            "foreign_keys_omitted": "1 (fk_summary_product)",
            "schema_fields_omitted": "0",
        },
    )


class RecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "cockroachdb.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_the_recipe_check(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertEqual(checked.key, "shop-prod")

  def test_template_sets_every_setting_the_profile_reads(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_sets_every_setting_that_a_rule_requires(self):
    profile = profiles.by_source_type()["cockroachdb"]

    required = [rule.setting for rule in profile.recipe_rules if rule.required]

    self.assertCountEqual(
        required, ["include_stored_procedures", "include_view_lineage"]
    )
    for setting in required:
      with self.subTest(setting=setting):
        self.assertIs(self.config[setting], False)

  def test_template_has_no_sink_no_transformers_and_no_credential(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertEqual(self.config["host_port"], "${COCKROACHDB_HOST}:26257")
    self.assertEqual(self.config["username"], "${COCKROACHDB_USER}")
    self.assertEqual(self.config["password"], "${COCKROACHDB_PASSWORD}")
    self.assertEqual(
        self.config["options"],
        {
            "connect_args": {
                "sslmode": "verify-full",
                "sslrootcert": "/path/to/ca.crt",
            }
        },
    )
    # The lines for a single database remain comments.
    for setting in ("database", "initial_database"):
      with self.subTest(setting=setting):
        self.assertNotIn(setting, self.config)
        self.assertRegex(self.text, rf"(?m)^    # {setting}:")

  def test_template_keeps_the_catalog_of_cockroachdb_out(self):
    self.assertEqual(self.config["database_pattern"]["deny"], ["^system$"])
    self.assertEqual(
        self.config["schema_pattern"]["deny"],
        ["^information_schema$", "^crdb_internal$"],
    )

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn(
        "A recipe tells the extractor how to reach CockroachDB", self.text
    )

  def test_tests_use_the_settings_of_the_template(self):
    fixture = _cockroachdb_recipe()["source"]["config"]

    for setting in (
        *profiles.by_source_type()["cockroachdb"].recipe_settings,
        "env",
        "database_pattern",
        "schema_pattern",
        "include_stored_procedures",
        "include_view_lineage",
        "profiling",
        "stateful_ingestion",
    ):
      with self.subTest(setting=setting):
        self.assertEqual(fixture[setting], self.config[setting])


if __name__ == "__main__":
  unittest.main()
