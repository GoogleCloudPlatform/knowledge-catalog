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

"""Tests of the MariaDB profile.

They cover its mapping, the schema it builds, its recipe rules, the warnings
it accepts and the redaction with its settings.

The golden tests convert DataHub output that was recorded with acryl-datahub
1.7.0.17 from a MariaDB 12.3.4 server, and compare the import file byte for byte.
The recording has every type family of MariaDB, names with a dot, a space,
upper case and letters outside ASCII, a comment of 2,048 characters, a view,
an empty database and foreign keys.

The other records are constructed by hand, for cases that the recording does
not cover, in the shapes that it shows:

  * a record for each aspect of a database: `containerProperties`, `status`,
    `dataPlatformInstance` and `subTypes`, then `browsePathsV2`;
  * for a table or a view, a record of its `container`, then a snapshot with
    its `status`, `datasetProperties` and `schemaMetadata`, then records of
    its `dataPlatformInstance`, its `subTypes`, a view's `viewProperties`,
    and `browsePathsV2`.

The native types and type classes of the constructed columns are those of
the recording. The extractor writes the definition of a view as the whole
`CREATE VIEW` statement; the constructed one is the query alone. Neither is
read.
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
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.core import run as run_lib
from kc_connector.profiles import mariadb
from kc_connector.profiles import sql_common
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_MARIADB_OUTPUT = testing_support.TESTDATA / "mariadb" / "datahub_output.json"
_MARIADB_GOLDEN = (
    testing_support.TESTDATA / "mariadb" / "kc_import.golden.jsonl"
)
_MARIADB_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "mariadb",
        "config": {
            "host_port": "mariadb.example.com:3306",
            "username": "kc_reader",
            "password": "not-a-real-password",
            "platform_instance": "shop-prod",
            "env": "PROD",
            "database_pattern": {
                "allow": [".*"],
                "deny": [
                    "^information_schema$",
                    "^mysql$",
                    "^performance_schema$",
                    "^sys$",
                ],
                "ignoreCase": False,
            },
            "include_tables": True,
            "include_views": True,
            "include_stored_procedures": False,
            "include_view_lineage": False,
            "include_usage_statistics": False,
            "profiling": {"enabled": False},
            "stateful_ingestion": {"enabled": False},
        },
    },
    "pipeline_name": "kc-mariadb-shop-prod",
}


def _mariadb_recipe() -> dict[str, Any]:
  return copy.deepcopy(dict(_MARIADB_RECIPE))


def _mariadb_records() -> list[dict[str, Any]]:
  return testing_support.records_of(_MARIADB_OUTPUT)

_PROFILE = mariadb.MariaDbProfile()
_PROFILES = profiles.by_source_type()
_KEY = "shop-prod"
_ENTRY_GROUP = gcp.EntryGroup(
    testing_support.PROJECT, "us-central1", "mariadb-shop-prod"
)
_INSTANCE = testing_support.instance_aspect("mariadb", _KEY)
_INSTANCE_URN = model.platform_instance_urn("mariadb", _KEY)
# The extractor names a database by the MD5 hash of its key: the platform
# `mariadb`, the instance `shop-prod` and the database's name.
_SHOP = "urn:li:container:43bd77d5ecfbdd15f03d5146abf45ce5"
_MYSQL = "urn:li:container:9182e8fc4d021e136eb5aa5e084b82cb"
_SYS = "urn:li:container:d70cec0e3448586559327fabc8fcb30d"
_INFORMATION_SCHEMA = "urn:li:container:dd2d9452e0584ac44d1006f9dcbed40c"
_PERFORMANCE_SCHEMA = "urn:li:container:cc2504aff3f8d1b5d70bf74903a2d5e7"
_UPPER_CASE_MYSQL = "urn:li:container:41767eb5bafe1d3c70518ab16a84ccde"
_ENTRIES = "instance/shop-prod/databases/shop"
_SQL_ACCESS_KEY = "dataplex-types.global.sql-access"
_SCHEMA_KEY = "dataplex-types.global.schema"
_PROPERTIES_KEY = "dataplex-connector-types.global.source-metadata"
_OPEN_ORDERS_SQL = (
    "select `shop`.`orders`.`id` AS `id`,`shop`.`orders`.`customer` AS"
    " `customer`,`shop`.`orders`.`total` AS `total` from `shop`.`orders` where"
    " `shop`.`orders`.`status` <> 'shipped'"
)


def _dataset_urn(database: str, name: str) -> str:
  return (
      f"urn:li:dataset:(urn:li:dataPlatform:mariadb,{_KEY}.{database}.{name},"
      "PROD)"
  )


_ORDERS = _dataset_urn("shop", "orders")
_EVENTS = _dataset_urn("shop", "events.v2")
_OPEN_ORDERS = _dataset_urn("shop", "open_orders")
# The extractor's names of the stored procedures of `shop` as a whole, and of
# one of them.
_PROCEDURES = "urn:li:dataFlow:(mariadb,shop-prod.shop.stored_procedures,PROD)"
_PROCEDURE = f"urn:li:dataJob:({_PROCEDURES},refresh_totals)"


def _browse_paths(*urns: str) -> dict[str, Any]:
  return {"path": [{"id": urn, "urn": urn} for urn in (_INSTANCE_URN, *urns)]}


def _database(urn: str, name: str) -> list[dict[str, Any]]:
  """Returns the records of a database."""
  return [
      testing_support.record(
          urn,
          "containerProperties",
          {
              "customProperties": {
                  "platform": "mariadb",
                  "instance": _KEY,
                  "env": "PROD",
                  "database": name,
              },
              "name": name,
              "env": "PROD",
          },
      ),
      testing_support.record(urn, "status", {"removed": False}),
      testing_support.record(urn, "dataPlatformInstance", _INSTANCE),
      testing_support.record(urn, "subTypes", {"typeNames": ["Database"]}),
      testing_support.record(urn, "browsePathsV2", _browse_paths()),
  ]


def _column(
    name: str,
    native_type: str,
    type_class: str,
    nullable: bool = True,
    comment: str | None = None,
    key: bool = False,
) -> dict[str, Any]:
  """Returns a column as the extractor writes it in a snapshot."""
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


def _snapshot(urn: str, aspects: list[dict[str, Any]]) -> dict[str, Any]:
  return {
      "proposedSnapshot": {
          "com.linkedin.pegasus2avro.metadata.snapshot.DatasetSnapshot": {
              "urn": urn,
              "aspects": aspects,
          }
      },
      "systemMetadata": {
          "lastObserved": 1793953256466,
          "runId": "run-1",
          "lastRunId": "no-run-id-provided",
      },
  }


def _dataset(
    database_urn: str,
    database_name: str,
    name: str,
    columns: list[dict[str, Any]] | None,
    *,
    view_definition: str | None = None,
    comment: str | None = None,
) -> list[dict[str, Any]]:
  """Returns the records of a table, or of a view if it has a definition.

  Args:
    database_urn: URN of the database that holds it.
    database_name: Name of that database.
    name: Its name.
    columns: Its columns. None: the extractor could not read them and wrote no
      schema.
    view_definition: The SQL of a view. None for a table.
    comment: Its comment. None if it has none.
  """
  urn = _dataset_urn(database_name, name)
  custom = (
      {}
      if view_definition is None
      else {"is_view": "True", "view_definition": view_definition}
  )
  properties = {"customProperties": custom, "name": name, "tags": []}
  if comment is not None:
    properties["description"] = comment
  aspects = [
      {"com.linkedin.pegasus2avro.common.Status": {"removed": False}},
      {"com.linkedin.pegasus2avro.dataset.DatasetProperties": properties},
  ]
  if columns is not None:
    aspects.append({
        "com.linkedin.pegasus2avro.schema.SchemaMetadata": {
            "schemaName": f"{database_name}.{name}",
            "platform": "urn:li:dataPlatform:mariadb",
            "version": 0,
            "created": {"time": 0, "actor": "urn:li:corpuser:unknown"},
            "lastModified": {"time": 0, "actor": "urn:li:corpuser:unknown"},
            "hash": "",
            "platformSchema": {
                "com.linkedin.pegasus2avro.schema.MySqlDDL": {"tableSchema": ""}
            },
            "fields": columns,
        }
    })
  sub_type = "Table" if view_definition is None else "View"
  records = [
      testing_support.record(urn, "container", {"container": database_urn}),
      _snapshot(urn, aspects),
      testing_support.record(urn, "dataPlatformInstance", _INSTANCE),
      testing_support.record(urn, "subTypes", {"typeNames": [sub_type]}),
  ]
  if view_definition is not None:
    records.append(
        testing_support.record(
            urn,
            "viewProperties",
            {
                "materialized": False,
                "viewLogic": view_definition,
                "viewLanguage": "SQL",
            },
        )
    )
  records.append(
      testing_support.record(urn, "browsePathsV2", _browse_paths(database_urn))
  )
  return records


# The columns of a table with a column of most of MariaDB's types, as the
# extractor reports them; see the module docstring.
_ORDERS_COLUMNS = [
    _column(
        "id",
        "INTEGER(11)",
        "NumberType",
        nullable=False,
        comment="Order number",
        key=True,
    ),
    _column("customer", "VARCHAR(100)", "StringType", nullable=False),
    _column("total", "DECIMAL(10, 2)", "NumberType"),
    # A BOOLEAN, which MariaDB stores as TINYINT(1).
    _column("paid", "TINYINT(1)", "NumberType", nullable=False),
    _column(
        "status", "ENUM('new','paid','shipped')", "EnumType", nullable=False
    ),
    _column("tags", "SET('gift','express')", "StringType"),
    _column("placed_at", "DATETIME", "TimeType", nullable=False),
    _column("updated_at", "TIMESTAMP", "TimeType", nullable=False),
    _column("ship_time", "TIME", "TimeType"),
    _column("ship_date", "DATE", "DateType"),
    # The extractor gives YEAR no type class.
    _column("fiscal_year", "YEAR(4)", "NullType"),
    _column("flags", "BIT(8)", "BytesType"),
    # A JSON column, which MariaDB stores as LONGTEXT.
    _column(
        "doc",
        "LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin",
        "StringType",
    ),
    _column("photo", "BLOB", "BytesType"),
    _column("token", "VARBINARY(16)", "BytesType"),
    # A POINT: the extractor's stand-in type for spatial types compiles as
    # BLOB and has no type class.
    _column("location", "BLOB", "NullType"),
    # A MULTILINESTRING and an INET6, which SQLAlchemy does not know.
    _column("route", "null", "NullType"),
    _column("ip", "null", "NullType"),
    _column("ref", "UUID", "StringType"),
    _column("price.eur", "DECIMAL(8, 2)", "NumberType"),
    _column("amount", "BIGINT(20) UNSIGNED", "NumberType"),
]
# The columns of a view, which the extractor reads with DESCRIBE: without
# comments, and all nullable, whatever the columns that they select.
_OPEN_ORDERS_COLUMNS = [
    _column("id", "INTEGER(11)", "NumberType"),
    _column("customer", "VARCHAR(100)", "StringType"),
    _column("total", "DECIMAL(10, 2)", "NumberType"),
]


def _records() -> list[dict[str, Any]]:
  """Returns the output of a run with the recipe of the tests.

  The database `shop` has the tables `orders` and `events.v2` and the view
  `open_orders`. The recipe leaves out the system databases.
  """
  return [
      *_database(_SHOP, "shop"),
      *_dataset(
          _SHOP, "shop", "orders", _ORDERS_COLUMNS, comment="Placed orders."
      ),
      *_dataset(
          _SHOP,
          "shop",
          "events.v2",
          [
              _column("id", "BIGINT(20)", "NumberType", nullable=False),
              _column("price@eur", "DECIMAL(8, 2)", "NumberType"),
          ],
      ),
      *_dataset(
          _SHOP,
          "shop",
          "open_orders",
          _OPEN_ORDERS_COLUMNS,
          view_definition=_OPEN_ORDERS_SQL,
      ),
  ]


def _system_records() -> list[dict[str, Any]]:
  """Returns what the extractor writes for the system databases.

  This is what a recipe gives that does not leave them out.
  """
  return [
      *_database(_INFORMATION_SCHEMA, "information_schema"),
      *_dataset(
          _INFORMATION_SCHEMA,
          "information_schema",
          "TABLES",
          [_column("TABLE_NAME", "VARCHAR(64)", "StringType", nullable=False)],
          view_definition="",
      ),
      *_database(_MYSQL, "mysql"),
      *_dataset(
          _MYSQL,
          "mysql",
          "user",
          [_column("User", "CHAR(128)", "StringType", nullable=False)],
      ),
      *_database(_PERFORMANCE_SCHEMA, "performance_schema"),
      *_dataset(
          _PERFORMANCE_SCHEMA,
          "performance_schema",
          "threads",
          [_column("THREAD_ID", "BIGINT(20) UNSIGNED", "NumberType")],
      ),
      *_database(_SYS, "sys"),
      # A view whose columns the extractor could not read.
      *_dataset(_SYS, "sys", "host_summary", None, view_definition=""),
  ]


def _stored_procedure_records() -> list[dict[str, Any]]:
  """Returns what the extractor writes for a stored procedure of `shop`."""
  return [
      testing_support.record(
          _PROCEDURES,
          "dataFlowInfo",
          {"customProperties": {}, "name": "shop.stored_procedures"},
      ),
      testing_support.record(
          _PROCEDURES, "subTypes", {"typeNames": ["Procedures Container"]}
      ),
      testing_support.record(_PROCEDURES, "dataPlatformInstance", _INSTANCE),
      testing_support.record(_PROCEDURES, "container", {"container": _SHOP}),
      testing_support.record(
          _PROCEDURE,
          "dataJobInfo",
          {
              "customProperties": {},
              "name": "refresh_totals",
              "type": {"string": "Stored Procedure"},
          },
      ),
      testing_support.record(
          _PROCEDURE, "subTypes", {"typeNames": ["Stored Procedure"]}
      ),
      testing_support.record(_PROCEDURE, "dataPlatformInstance", _INSTANCE),
      testing_support.record(_PROCEDURE, "container", {"container": _SHOP}),
  ]


def _entities(records: list[dict[str, Any]]) -> tuple[model.Entity, ...]:
  return entities.parse(records).entities


def _convert(records: list[dict[str, Any]]) -> model.Conversion:
  return _PROFILE.convert(_entities(records), {"platform_instance": _KEY})


def _types(schema: model.Schema) -> list[tuple[str, str, str, str | None]]:
  """Returns the fields as (name, data type, type class, mode)."""
  return [
      (field.name, field.data_type, field.metadata_type, field.mode)
      for field in schema.fields
  ]


class TopLevelTest(unittest.TestCase):

  def test_server_from_the_recipe(self):
    top = _PROFILE.top_level(_KEY, {"platform_instance": _KEY})

    self.assertEqual(
        top,
        model.SourceObject(
            level="instance", name=_KEY, native_type="SERVER", properties={}
        ),
    )


class ConvertTest(unittest.TestCase):

  def test_database_tables_and_view(self):
    conversion = _convert(_records())

    self.assertEqual((conversion.skipped, conversion.problems), ((), ()))
    self.assertEqual(
        [
            (o.level, o.name, o.native_type, o.urn, o.parent_urn)
            for o in conversion.objects
        ],
        [
            ("database", "shop", "DATABASE", _SHOP, None),
            ("table", "orders", "TABLE", _ORDERS, _SHOP),
            ("table", "events.v2", "TABLE", _EVENTS, _SHOP),
            ("view", "open_orders", "VIEW", _OPEN_ORDERS, _SHOP),
        ],
    )
    for obj in conversion.objects[1:]:
      with self.subTest(name=obj.name):
        self.assertEqual(obj.aspects, {"sql-access": {"dialect": "MariaDB"}})

  def test_table_comment_is_the_description(self):
    conversion = _convert(_records())

    self.assertEqual(
        [o.description for o in conversion.objects],
        [None, "Placed orders.", None, None],
    )

  def test_no_property_comes_from_the_extractor(self):
    conversion = _convert(_records())

    for obj in conversion.objects:
      with self.subTest(name=obj.name):
        self.assertEqual(obj.properties, {})
    # The view's definition is in its custom properties and its
    # viewProperties; neither is read.
    self.assertNotIn("`shop`.`orders`", repr(conversion))

  def test_system_databases_are_left_out_with_what_they_hold(self):
    conversion = _convert([*_records(), *_system_records()])

    self.assertEqual(conversion.problems, ())
    self.assertEqual(
        [o.name for o in conversion.objects],
        ["shop", "orders", "events.v2", "open_orders"],
    )
    self.assertEqual(
        [(s.urn, s.rule) for s in conversion.skipped],
        [
            (_INFORMATION_SCHEMA, "system database"),
            (
                _dataset_urn("information_schema", "TABLES"),
                "object in a system database",
            ),
            (_MYSQL, "system database"),
            (_dataset_urn("mysql", "user"), "object in a system database"),
            (_PERFORMANCE_SCHEMA, "system database"),
            (
                _dataset_urn("performance_schema", "threads"),
                "object in a system database",
            ),
            (_SYS, "system database"),
            (
                _dataset_urn("sys", "host_summary"),
                "object in a system database",
            ),
        ],
    )

  def test_database_named_like_a_system_database_in_other_case_is_mapped(self):
    records = [
        *_database(_UPPER_CASE_MYSQL, "MySQL"),
        *_dataset(_UPPER_CASE_MYSQL, "MySQL", "user", _OPEN_ORDERS_COLUMNS),
    ]

    conversion = _convert(records)

    self.assertEqual(conversion.skipped, ())
    self.assertEqual([o.name for o in conversion.objects], ["MySQL", "user"])

  def test_stored_procedures_are_problems(self):
    # What the extractor writes with `include_stored_procedures: true`, which
    # the recipe rules refuse.
    conversion = _convert([*_records(), *_stored_procedure_records()])

    self.assertEqual(
        [problem.message for problem in conversion.problems],
        [
            (
                "entities of type 'dataFlow' are not known to come from the"
                " extractor of this source"
            ),
            (
                "entities of type 'dataJob' are not known to come from the"
                " extractor of this source"
            ),
        ],
    )

  def test_queries_of_view_lineage_are_problems(self):
    # What the extractor writes with `include_view_lineage: true`, which the
    # recipe rules refuse.
    query = "urn:li:query:view_2a9f0c"
    records = [
        *_records(),
        testing_support.record(
            query,
            "queryProperties",
            {"statement": {"value": _OPEN_ORDERS_SQL, "language": "SQL"}},
        ),
        testing_support.record(
            query,
            "dataPlatformInstance",
            {"platform": model.platform_urn("mariadb")},
        ),
    ]

    conversion = _convert(records)

    self.assertEqual(
        [(p.urn, p.message) for p in conversion.problems],
        [(
            query,
            (
                "entities of type 'query' are not known to come from the"
                " extractor of this source"
            ),
        )],
    )

  def test_view_without_a_schema_is_a_problem(self):
    # What the extractor writes for a view whose columns it cannot read,
    # with the warning "Unable to get schema for a view".
    records = [
        *_database(_SHOP, "shop"),
        *_dataset(_SHOP, "shop", "open_orders", None, view_definition=""),
    ]

    conversion = _convert(records)

    self.assertEqual(
        conversion.problems,
        (
            model.Problem(
                _OPEN_ORDERS,
                "the view has no schema; the extractor writes none when it"
                " cannot read the columns",
            ),
        ),
    )

  def test_aspects_read(self):
    self.assertEqual(_PROFILE.aspects_read, sql_common.ASPECTS_READ)


class SchemaTest(unittest.TestCase):

  def test_types_of_the_columns(self):
    (orders,) = [o for o in _convert(_records()).objects if o.urn == _ORDERS]

    self.assertEqual(
        _types(orders.schema),
        [
            ("id", "INTEGER(11)", "NUMBER", "REQUIRED"),
            ("customer", "VARCHAR(100)", "STRING", "REQUIRED"),
            ("total", "DECIMAL(10, 2)", "NUMBER", "NULLABLE"),
            ("paid", "TINYINT(1)", "NUMBER", "REQUIRED"),
            ("status", "ENUM('new','paid','shipped')", "STRING", "REQUIRED"),
            ("tags", "SET('gift','express')", "STRING", "NULLABLE"),
            ("placed_at", "DATETIME", "DATETIME", "REQUIRED"),
            ("updated_at", "TIMESTAMP", "DATETIME", "REQUIRED"),
            ("ship_time", "TIME", "DATETIME", "NULLABLE"),
            ("ship_date", "DATE", "DATETIME", "NULLABLE"),
            ("fiscal_year", "YEAR(4)", "DATETIME", "NULLABLE"),
            ("flags", "BIT(8)", "NUMBER", "NULLABLE"),
            (
                "doc",
                "LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin",
                "STRING",
                "NULLABLE",
            ),
            ("photo", "BLOB", "STRING", "NULLABLE"),
            ("token", "VARBINARY(16)", "STRING", "NULLABLE"),
            ("location", "BLOB", "OTHER", "NULLABLE"),
            ("route", "null", "OTHER", "NULLABLE"),
            ("ip", "null", "OTHER", "NULLABLE"),
            ("ref", "UUID", "STRING", "NULLABLE"),
            ("price.eur", "DECIMAL(8, 2)", "NUMBER", "NULLABLE"),
            ("amount", "BIGINT(20) UNSIGNED", "NUMBER", "NULLABLE"),
        ],
    )
    self.assertEqual(orders.schema.omitted_paths, ())

  def test_every_date_and_time_type_is_datetime(self):
    # As in Knowledge Catalog's managed Cloud SQL and AlloyDB connectors. YEAR,
    # which has no type class, maps by its native type, and the others by
    # their type class, also with fractional seconds.
    records = [
        *_database(_SHOP, "shop"),
        *_dataset(
            _SHOP,
            "shop",
            "orders",
            [
                _column("placed_on", "DATE", "DateType"),
                _column("placed_at", "DATETIME(6)", "TimeType"),
                _column("updated_at", "TIMESTAMP(6)", "TimeType"),
                _column("ship_time", "TIME(3)", "TimeType"),
                _column("fiscal_year", "YEAR(4)", "NullType"),
            ],
        ),
    ]

    (orders,) = [o for o in _convert(records).objects if o.urn == _ORDERS]

    self.assertEqual(
        _types(orders.schema),
        [
            ("placed_on", "DATE", "DATETIME", "NULLABLE"),
            ("placed_at", "DATETIME(6)", "DATETIME", "NULLABLE"),
            ("updated_at", "TIMESTAMP(6)", "DATETIME", "NULLABLE"),
            ("ship_time", "TIME(3)", "DATETIME", "NULLABLE"),
            ("fiscal_year", "YEAR(4)", "DATETIME", "NULLABLE"),
        ],
    )

  def test_binary_types_are_strings_and_bit_is_a_number(self):
    # As in Knowledge Catalog's managed Cloud SQL and AlloyDB connectors. A
    # spatial column, which the extractor also reports as BLOB but without a
    # type class, stays OTHER.
    records = [
        *_database(_SHOP, "shop"),
        *_dataset(
            _SHOP,
            "shop",
            "orders",
            [
                _column("code", "BINARY(16)", "BytesType"),
                _column("token", "VARBINARY(16)", "BytesType"),
                _column("thumbnail", "TINYBLOB", "BytesType"),
                _column("photo", "BLOB", "BytesType"),
                _column("scan", "MEDIUMBLOB", "BytesType"),
                _column("video", "LONGBLOB", "BytesType"),
                _column("active", "BIT(1)", "BytesType"),
                _column("flags", "BIT(64)", "BytesType"),
                _column("location", "BLOB", "NullType"),
            ],
        ),
    ]

    (orders,) = [o for o in _convert(records).objects if o.urn == _ORDERS]

    self.assertEqual(
        [(f.data_type, f.metadata_type) for f in orders.schema.fields],
        [
            ("BINARY(16)", "STRING"),
            ("VARBINARY(16)", "STRING"),
            ("TINYBLOB", "STRING"),
            ("BLOB", "STRING"),
            ("MEDIUMBLOB", "STRING"),
            ("LONGBLOB", "STRING"),
            ("BIT(1)", "NUMBER"),
            ("BIT(64)", "NUMBER"),
            ("BLOB", "OTHER"),
        ],
    )

  def test_column_comment_is_the_description(self):
    (orders,) = [o for o in _convert(_records()).objects if o.urn == _ORDERS]

    self.assertEqual(
        [f.description for f in orders.schema.fields[:2]],
        ["Order number", None],
    )

  def test_name_that_knowledge_catalog_rejects_is_left_out(self):
    (events,) = [o for o in _convert(_records()).objects if o.urn == _EVENTS]

    self.assertEqual([f.name for f in events.schema.fields], ["id"])
    self.assertEqual(events.schema.omitted_paths, ("price@eur",))


class RecipeTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.recipe = _mariadb_recipe()
    self.config = self.recipe["source"]["config"]

  def assert_refused(self, message_pattern: str) -> errors.RefusalError:
    with self.assertRaisesRegex(errors.RefusalError, message_pattern) as raised:
      recipe_lib.check(self.recipe, _PROFILES)
    return raised.exception

  def test_recipe_of_the_tests_passes(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.profile.source_type, "mariadb")
    self.assertEqual(checked.key, _KEY)
    self.assertEqual(checked.settings, {"platform_instance": _KEY})

  def test_stored_procedures_must_be_off(self):
    self.config["include_stored_procedures"] = True

    self.assert_refused(
        r"source\.config\.include_stored_procedures is True \(the connector"
        r" imports no stored procedures, and with it on the extractor writes"
        r" them as jobs, which the connector cannot map\)\. Set it to one of:"
        r" False\."
    )

  def test_stored_procedures_must_be_switched_off_in_the_recipe(self):
    # The extractor reads them by default.
    del self.config["include_stored_procedures"]

    self.assert_refused(
        r"The recipe does not set source\.config\.include_stored_procedures"
    )

  def test_view_lineage_must_be_off(self):
    self.config["include_view_lineage"] = True

    self.assert_refused(
        r"source\.config\.include_view_lineage is True \(the connector"
        r" imports no lineage, and with it on the extractor also writes the"
        r" SQL of every view as a query, which the connector cannot map\)\."
        r" Set it to one of: False\."
    )

  def test_view_lineage_must_be_switched_off_in_the_recipe(self):
    # The extractor reads it by default.
    del self.config["include_view_lineage"]

    self.assert_refused(
        r"The recipe does not set source\.config\.include_view_lineage"
    )

  def test_settings_that_read_data_must_stay_off(self):
    cases = {
        "include_usage_statistics": {"include_usage_statistics": True},
        "profiling.enabled": {"profiling": {"enabled": True}},
        "classification.enabled": {"classification": {"enabled": True}},
    }
    for setting, values in cases.items():
      with self.subTest(setting=setting):
        recipe = _mariadb_recipe()
        recipe["source"]["config"].update(values)

        with self.assertRaisesRegex(
            errors.RefusalError,
            rf"source\.config\.{setting} is True .*Set it to one of: False\.",
        ):
          recipe_lib.check(recipe, _PROFILES)

  def test_settings_that_read_data_may_be_off(self):
    self.config.update(
        include_usage_statistics=False,
        profiling={"enabled": False},
        classification={"enabled": False},
    )

    recipe_lib.check(self.recipe, _PROFILES)

  def test_lowercase_urns_are_refused(self):
    self.config["convert_urns_to_lowercase"] = True

    self.assert_refused(
        r"source\.config\.convert_urns_to_lowercase is True \(two tables or"
        r" views whose names differ only in case would be read as one\)"
    )

  def test_domains_are_refused(self):
    self.config["domain"] = {"urn:li:domain:sales": {"allow": ["shop.*"]}}

    self.assert_refused(r"The recipe sets source\.config\.domain")

  def test_user_may_filter_and_leave_out_tables_or_views(self):
    self.config.update(
        database="shop",
        table_pattern={"allow": ["^shop\\.orders$"]},
        include_views=False,
    )

    recipe_lib.check(self.recipe, _PROFILES)

  def test_connection_settings_are_kept_secret(self):
    self.config["sqlalchemy_uri"] = (
        "mysql+pymysql://kc_reader:not-a-real-password@mariadb.example.com:3306"
    )
    self.config["options"] = {
        "connect_args": {"ssl": {"ca": "/etc/ssl/mariadb-ca.pem"}}
    }

    secrets = redaction.secret_texts(self.recipe, _PROFILE)

    for text in (
        "mariadb.example.com:3306",
        "kc_reader",
        "not-a-real-password",
        self.config["sqlalchemy_uri"],
        "kc_reader:not-a-real-password",
        "/etc/ssl/mariadb-ca.pem",
    ):
      with self.subTest(text=text):
        self.assertIn(text, secrets)
    for text in (_KEY, "PROD"):
      with self.subTest(text=text):
        self.assertNotIn(text, secrets)

  def test_refusal_does_not_print_a_connection_setting(self):
    self.config["include_stored_procedures"] = True

    refusal = self.assert_refused("include_stored_procedures")

    self.assertNotIn("not-a-real-password", str(refusal))
    self.assertNotIn("mariadb.example.com", str(refusal))


class RunTest(unittest.TestCase):
  """Whole runs on the constructed output, with fakes for what is outside."""

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.output = pathlib.Path(folder.name) / "kc_import.jsonl"
    self.lines: list[str] = []
    self.recipe = _mariadb_recipe()
    self.records = _records()
    self.warnings: list[extraction.LogEntry] = []
    self.failures: list[extraction.LogEntry] = []
    self.http = testing_support.google_cloud()

  def run_connector(
      self, entry_group: gcp.EntryGroup = _ENTRY_GROUP, **options: Any
  ) -> None:
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=entry_group,
            output=self.output,
            **options,
        ),
        testing_support.environment(
            self.recipe,
            testing_support.FakeDatahub(
                self.records, warnings=self.warnings, failures=self.failures
            ),
            self.http,
            self.lines,
        ),
    )

  def entries(self) -> dict[str, Any]:
    """Returns the entries of the import file by entry ID."""
    entries = {}
    for line in self.output.read_text(encoding="utf-8").splitlines():
      entry = json.loads(line)["entry"]
      entry_id = entry["name"].split("/entries/", 1)[1]
      entries[entry_id] = entry
    return entries

  def assert_refused(self, message_pattern: str) -> errors.RefusalError:
    with self.assertRaisesRegex(errors.RefusalError, message_pattern) as raised:
      self.run_connector()
    self.assertFalse(self.output.exists())
    return raised.exception

  def test_entries_of_the_server_its_database_tables_and_view(self):
    self.run_connector()

    entries = self.entries()
    self.assertEqual(
        {
            entry_id: entry["entryType"].rsplit("/", 1)[1]
            for entry_id, entry in entries.items()
        },
        {
            "instance/shop-prod": "database-instance",
            _ENTRIES: "database-database",
            f"{_ENTRIES}/tables/orders": "database-table",
            f"{_ENTRIES}/tables/events.v2": "database-table",
            f"{_ENTRIES}/views/open_orders": "database-view",
        },
    )
    self.assertEqual(
        {
            entry_id: entry["fullyQualifiedName"]
            for entry_id, entry in entries.items()
        },
        {
            "instance/shop-prod": "mariadb:shop-prod",
            _ENTRIES: "mariadb:shop-prod.shop",
            f"{_ENTRIES}/tables/orders": "mariadb:shop-prod.shop.orders",
            f"{_ENTRIES}/tables/events.v2": (
                "mariadb:shop-prod.shop.`events.v2`"
            ),
            f"{_ENTRIES}/views/open_orders": (
                "mariadb:shop-prod.shop.open_orders"
            ),
        },
    )

  def test_resources_name_the_project_and_the_unchanged_names(self):
    self.assertIs(_PROFILE.resource_with_project, True)
    self.run_connector()

    self.assertEqual(
        {
            entry_id: entry["entrySource"]["resource"]
            for entry_id, entry in self.entries().items()
        },
        {
            "instance/shop-prod": (
                "projects/example-project/instances/shop-prod"
            ),
            _ENTRIES: (
                "projects/example-project/instances/shop-prod/databases/shop"
            ),
            f"{_ENTRIES}/tables/orders": (
                "projects/example-project/instances/shop-prod/databases/shop/"
                "tables/orders"
            ),
            f"{_ENTRIES}/tables/events.v2": (
                "projects/example-project/instances/shop-prod/databases/shop/"
                "tables/events.v2"
            ),
            f"{_ENTRIES}/views/open_orders": (
                "projects/example-project/instances/shop-prod/databases/shop/"
                "views/open_orders"
            ),
        },
    )

  def test_resources_name_the_project_by_number_when_the_group_does(self):
    self.run_connector(
        entry_group=gcp.EntryGroup(
            testing_support.PROJECT_NUMBER, "us-central1", "mariadb-shop-prod"
        )
    )

    self.assertEqual(
        self.entries()[f"{_ENTRIES}/tables/orders"]["entrySource"]["resource"],
        "projects/123456789012/instances/shop-prod/databases/shop/tables/"
        "orders",
    )

  def test_table_entry(self):
    self.run_connector()

    table = self.entries()[f"{_ENTRIES}/tables/orders"]
    self.assertEqual(
        table["entrySource"],
        {
            "system": "MARIADB",
            "displayName": "orders",
            "resource": (
                "projects/example-project/instances/shop-prod/databases/shop/"
                "tables/orders"
            ),
            "description": "Placed orders.",
            "ancestors": table["entrySource"]["ancestors"],
        },
    )
    self.assertEqual(
        table["aspects"][_PROPERTIES_KEY],
        {
            "data": {
                "system": "MARIADB",
                "nativeType": "TABLE",
                "properties": {"schema_fields_omitted": "0"},
            }
        },
    )
    self.assertEqual(
        table["aspects"][_SQL_ACCESS_KEY], {"data": {"dialect": "MariaDB"}}
    )
    fields = table["aspects"][_SCHEMA_KEY]["data"]["fields"]
    self.assertEqual(len(fields), len(_ORDERS_COLUMNS))
    self.assertEqual(
        fields[0],
        {
            "name": "id",
            "dataType": "INTEGER(11)",
            "metadataType": "NUMBER",
            "mode": "REQUIRED",
            "description": "Order number",
        },
    )

  def test_view_entry(self):
    self.run_connector()

    view = self.entries()[f"{_ENTRIES}/views/open_orders"]
    self.assertEqual(
        view["aspects"][_PROPERTIES_KEY]["data"],
        {
            "system": "MARIADB",
            "nativeType": "VIEW",
            "properties": {"schema_fields_omitted": "0"},
        },
    )
    self.assertEqual(
        view["aspects"][_SQL_ACCESS_KEY], {"data": {"dialect": "MariaDB"}}
    )
    self.assertEqual(
        [f["name"] for f in view["aspects"][_SCHEMA_KEY]["data"]["fields"]],
        ["id", "customer", "total"],
    )

  def test_database_and_server_entries_have_no_sql_access_and_no_schema(self):
    self.run_connector()

    entries = self.entries()
    for entry_id in ("instance/shop-prod", _ENTRIES):
      with self.subTest(entry_id=entry_id):
        self.assertEqual(list(entries[entry_id]["aspects"]), [_PROPERTIES_KEY])

  def test_import_file_has_no_urn_no_name_of_the_extractor_and_no_view_sql(
      self,
  ):
    self.run_connector()

    text = self.output.read_text(encoding="utf-8")
    self.assertNotIn("urn:li:", text)
    self.assertNotIn("datahub", text.lower())
    self.assertNotIn("`shop`.`orders`", text)

  def test_extractor_output_that_is_not_used(self):
    self.run_connector()

    self.assertIn(
        "extractor output not used: 4 x browsePathsV2, 4 x status,"
        " 1 x viewProperties",
        self.lines,
    )

  def test_says_how_many_schema_fields_were_left_out(self):
    self.run_connector()

    self.assertIn(
        "schema fields left out, because Knowledge Catalog rejects their"
        " names or takes no more than 10,000 fields in one schema: 1",
        self.lines,
    )
    events = self.entries()[f"{_ENTRIES}/tables/events.v2"]
    self.assertEqual(
        events["aspects"][_PROPERTIES_KEY]["data"]["properties"],
        {"schema_fields_omitted": "1 (price@eur)"},
    )

  def test_table_comment_over_the_limit_is_left_out_and_counted(self):
    # MariaDB takes a table comment of up to 2,048 characters, and Knowledge
    # Catalog a description of up to 2,000.
    self.records = [
        *_database(_SHOP, "shop"),
        *_dataset(_SHOP, "shop", "orders", _ORDERS_COLUMNS, comment="c" * 2048),
    ]

    self.run_connector()

    table = self.entries()[f"{_ENTRIES}/tables/orders"]
    self.assertNotIn("description", table["entrySource"])
    self.assertEqual(
        table["aspects"][_PROPERTIES_KEY]["data"]["properties"],
        {"description_omitted_chars": "2048", "schema_fields_omitted": "0"},
    )

  def test_system_databases_in_the_output_are_left_out(self):
    # What a recipe gives that extracts the system databases.
    del self.recipe["source"]["config"]["database_pattern"]
    self.records = [*_records(), *_system_records()]

    self.run_connector()

    self.assertIn(
        "left out by a rule of the profile: 4 x object in a system database",
        self.lines,
    )
    self.assertIn(
        "left out by a rule of the profile: 4 x system database", self.lines
    )
    self.assertEqual(len(self.entries()), 5)

  def test_stored_procedures_in_the_output_are_refused(self):
    self.records = [*_records(), *_stored_procedure_records()]

    refusal = self.assert_refused(
        "2 entities that the mariadb profile cannot map"
    )

    self.assertEqual(
        refusal.details,
        (
            (
                f"{_PROCEDURES}: entities of type 'dataFlow' are not known to"
                " come from the extractor of this source"
            ),
            (
                f"{_PROCEDURE}: entities of type 'dataJob' are not known to"
                " come from the extractor of this source"
            ),
        ),
    )

  def test_view_without_a_schema_is_refused(self):
    # The extractor also warns "Unable to get schema for a view", which is
    # refused on its own; this run has no warning, to show the profile's
    # check.
    self.records = [
        *_database(_SHOP, "shop"),
        *_dataset(_SHOP, "shop", "open_orders", None, view_definition=""),
    ]

    refusal = self.assert_refused("1 entities that the mariadb profile")

    self.assertEqual(
        refusal.details,
        (
            (
                f"{_OPEN_ORDERS}: the view has no schema; the extractor writes"
                " none when it cannot read the columns"
            ),
        ),
    )

  def test_every_warning_of_the_extractor_is_refused(self):
    # Each one says that the extractor left out a table, a view or their
    # columns. The `missing column information` warning has its message and
    # its context swapped in the extractor's code.
    cases = {
        "a table that failed": extraction.LogEntry(
            None, "Error processing table", ("shop.orders",)
        ),
        "a view that failed": extraction.LogEntry(
            None, "Error processing view", ("shop.open_orders",)
        ),
        "a view without columns": extraction.LogEntry(
            None, "Unable to get schema for a view", ("shop.open_orders",)
        ),
        "a table without columns": extraction.LogEntry(
            None, "shop.orders", ("missing column information",)
        ),
        "columns that could not be read": extraction.LogEntry(
            None,
            "unable to get column information due to an error -> NullType()"
            " takes no arguments",
            ("shop.vectors",),
        ),
    }
    for what, warning in cases.items():
      with self.subTest(what=what):
        self.warnings = [warning]

        self.assert_refused("warning that is not known to be harmless")

  def test_failure_of_the_extractor_is_refused(self):
    self.failures = [
        extraction.LogEntry(None, "Error processing tables", ("shop",))
    ]

    self.assert_refused("failure")

  def test_warning_that_quotes_the_host_is_printed_without_it(self):
    self.warnings = [
        extraction.LogEntry(
            None,
            "Error processing table",
            (
                (
                    "shop.orders: Lost connection to server at"
                    " 'mariadb.example.com:3306'"
                ),
            ),
        )
    ]

    refusal = self.assert_refused("warning that is not known to be harmless")

    text = "\n".join([str(refusal), *refusal.details, *self.lines])
    self.assertNotIn("mariadb.example.com", text)
    self.assertIn("Lost connection to server at '***'", text)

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

  def run_connector(
      self, records: list[dict[str, Any]] | None = None
  ) -> dict[str, Any]:
    """Runs the connector on the recorded output.

    Args:
      records: Extractor records to use. Defaults to the recorded fixture.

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
            _mariadb_recipe(),
            testing_support.FakeDatahub(
                _mariadb_records()
                if records is None
                else records
            ),
            testing_support.google_cloud(),
            self.lines,
        ),
    )
    entries = {}
    for line in self.output.read_text(encoding="utf-8").splitlines():
      entry = json.loads(line)["entry"]
      entries[entry["name"].split("/entries/", 1)[1]] = entry
    return entries

  def test_import_file_equals_the_golden_file(self):
    self.run_connector()

    self.assertEqual(
        self.output.read_bytes(), _MARIADB_GOLDEN.read_bytes()
    )
    self.assertIn(
        "extractor output not used: 14 x browsePathsV2, 14 x status,"
        " 1 x viewProperties",
        self.lines,
    )

  def test_entries_of_the_recorded_server(self):
    entries = self.run_connector()

    self.assertEqual(
        {
            entry_id: entry["entryType"].rsplit("/", 1)[1]
            for entry_id, entry in entries.items()
        },
        {
            "instance/shop-prod": "database-instance",
            "instance/shop-prod/databases/Inventory": "database-database",
            "instance/shop-prod/databases/archive": "database-database",
            _ENTRIES: "database-database",
            "instance/shop-prod/databases/Inventory/tables/stock": (
                "database-table"
            ),
            f"{_ENTRIES}/tables/CustomerNotes": "database-table",
            f"{_ENTRIES}/tables/audit_log": "database-table",
            f"{_ENTRIES}/tables/caf~C3~A9": "database-table",
            f"{_ENTRIES}/tables/events.v2": "database-table",
            f"{_ENTRIES}/tables/order~20items": "database-table",
            f"{_ENTRIES}/tables/orders": "database-table",
            f"{_ENTRIES}/tables/products": "database-table",
            f"{_ENTRIES}/tables/refunds": "database-table",
            f"{_ENTRIES}/tables/type_samples": "database-table",
            f"{_ENTRIES}/views/open_orders": "database-view",
        },
    )
    self.assertEqual(
        entries[f"{_ENTRIES}/tables/order~20items"]["fullyQualifiedName"],
        "mariadb:shop-prod.shop.`order items`",
    )

  def test_comment_over_the_limit_is_left_out_and_counted(self):
    entries = self.run_connector()

    table = entries[f"{_ENTRIES}/tables/audit_log"]
    self.assertNotIn("description", table["entrySource"])
    self.assertEqual(
        table["aspects"][_PROPERTIES_KEY]["data"]["properties"],
        {"description_omitted_chars": "2048", "schema_fields_omitted": "0"},
    )
    self.assertIn(
        "descriptions left out, because Knowledge Catalog takes no more than"
        " 2,000 characters: 1",
        self.lines,
    )

  def test_columns_of_a_view_are_nullable(self):
    entries = self.run_connector()

    view = entries[f"{_ENTRIES}/views/open_orders"]
    fields = view["aspects"][_SCHEMA_KEY]["data"]["fields"]
    self.assertEqual(
        [(f["name"], f["mode"]) for f in fields],
        [("id", "NULLABLE"), ("customer", "NULLABLE"), ("total", "NULLABLE")],
    )

  def test_types_of_every_type_family(self):
    entries = self.run_connector()

    table = entries[f"{_ENTRIES}/tables/type_samples"]
    fields = table["aspects"][_SCHEMA_KEY]["data"]["fields"]
    self.assertEqual(
        [(f["name"], f["dataType"], f["metadataType"]) for f in fields],
        [
            ("id", "INTEGER(11)", "NUMBER"),
            ("c_tinyint", "TINYINT(4)", "NUMBER"),
            ("c_smallint", "SMALLINT(6)", "NUMBER"),
            ("c_mediumint", "MEDIUMINT(9)", "NUMBER"),
            ("c_int", "INTEGER(11)", "NUMBER"),
            ("c_bigint", "BIGINT(20)", "NUMBER"),
            ("c_int_unsigned", "INTEGER(10) UNSIGNED", "NUMBER"),
            ("c_decimal", "DECIMAL(12, 4)", "NUMBER"),
            ("c_numeric", "DECIMAL(6, 0)", "NUMBER"),
            ("c_float", "FLOAT", "NUMBER"),
            ("c_double", "DOUBLE", "NUMBER"),
            ("c_boolean", "TINYINT(1)", "NUMBER"),
            ("c_bit1", "BIT(1)", "NUMBER"),
            ("c_bit64", "BIT(64)", "NUMBER"),
            ("c_char", "CHAR(3)", "STRING"),
            ("c_varchar", "VARCHAR(255)", "STRING"),
            ("c_tinytext", "TINYTEXT", "STRING"),
            ("c_text", "TEXT", "STRING"),
            ("c_mediumtext", "MEDIUMTEXT", "STRING"),
            ("c_longtext", "LONGTEXT", "STRING"),
            ("c_binary", "BINARY(16)", "STRING"),
            ("c_varbinary", "VARBINARY(64)", "STRING"),
            ("c_tinyblob", "TINYBLOB", "STRING"),
            ("c_blob", "BLOB", "STRING"),
            ("c_mediumblob", "MEDIUMBLOB", "STRING"),
            ("c_longblob", "LONGBLOB", "STRING"),
            ("c_date", "DATE", "DATETIME"),
            ("c_time", "TIME(3)", "DATETIME"),
            ("c_datetime", "DATETIME(6)", "DATETIME"),
            ("c_timestamp", "TIMESTAMP(6)", "DATETIME"),
            ("c_year", "YEAR(4)", "DATETIME"),
            ("c_enum", "ENUM('a','b')", "STRING"),
            ("c_set", "SET('x','y')", "STRING"),
            (
                "c_json",
                "LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_bin",
                "STRING",
            ),
            ("c_geometry", "BLOB", "OTHER"),
            ("c_point", "BLOB", "OTHER"),
            ("c_linestring", "BLOB", "OTHER"),
            ("c_polygon", "BLOB", "OTHER"),
            ("c_multipoint", "null", "OTHER"),
            ("c_multilinestring", "null", "OTHER"),
            ("c_multipolygon", "null", "OTHER"),
            ("c_geometrycollection", "null", "OTHER"),
            ("c_inet4", "null", "OTHER"),
            ("c_inet6", "null", "OTHER"),
            ("c_uuid", "UUID", "STRING"),
        ],
    )

  def test_primary_keys_of_the_recorded_tables(self):
    entries = self.run_connector()

    keys = {
        entry_id: entry["aspects"][_SCHEMA_KEY]["data"].get("primaryKey")
        for entry_id, entry in entries.items()
        if _SCHEMA_KEY in entry["aspects"]
    }
    self.assertEqual(
        keys,
        {
            "instance/shop-prod/databases/Inventory/tables/stock": {
                "fields": ["warehouse", "sku"]
            },
            f"{_ENTRIES}/tables/CustomerNotes": {"fields": ["NoteId"]},
            f"{_ENTRIES}/tables/audit_log": {"fields": ["id"]},
            f"{_ENTRIES}/tables/caf~C3~A9": {"fields": ["id"]},
            f"{_ENTRIES}/tables/events.v2": {"fields": ["id"]},
            f"{_ENTRIES}/tables/order~20items": {
                "fields": ["order_id", "line_no"]
            },
            f"{_ENTRIES}/tables/orders": {"fields": ["id"]},
            f"{_ENTRIES}/tables/products": {"fields": ["sku"]},
            f"{_ENTRIES}/tables/refunds": None,
            f"{_ENTRIES}/tables/type_samples": {"fields": ["id"]},
            f"{_ENTRIES}/views/open_orders": None,
        },
    )

  def test_foreign_keys_of_the_recorded_tables_name_the_referenced_entries(
      self,
  ):
    entries = self.run_connector()
    entry_prefix = (
        f"projects/{testing_support.PROJECT_NUMBER}/locations/us-central1"
        f"/entryGroups/mariadb-shop-prod/entries/{_ENTRIES}/tables"
    )

    self.assertEqual(
        entries["instance/shop-prod/databases/Inventory/tables/stock"][
            "aspects"
        ][_SCHEMA_KEY]["data"]["foreignKeys"],
        [{
            "name": "fk_stock_product",
            "referencedTable": f"{entry_prefix}/products",
            "fieldMappings": [{"field": "sku", "referencedField": "sku"}],
        }],
    )
    self.assertEqual(
        entries[f"{_ENTRIES}/tables/order~20items"]["aspects"][_SCHEMA_KEY][
            "data"
        ]["foreignKeys"],
        [
            {
                "name": "fk_items_order",
                "referencedTable": f"{entry_prefix}/orders",
                "fieldMappings": [
                    {"field": "order_id", "referencedField": "id"}
                ],
            },
            {
                "name": "fk_items_product",
                "referencedTable": f"{entry_prefix}/products",
                "fieldMappings": [{"field": "sku", "referencedField": "sku"}],
            },
        ],
    )
    with_foreign_keys = sorted(
        entry_id
        for entry_id, entry in entries.items()
        if "foreignKeys" in entry["aspects"].get(_SCHEMA_KEY, {}).get(
            "data", {}
        )
    )
    self.assertEqual(
        with_foreign_keys,
        [
            "instance/shop-prod/databases/Inventory/tables/stock",
            f"{_ENTRIES}/tables/order~20items",
        ],
    )

  def test_foreign_key_to_a_filtered_out_table_is_omitted_and_counted(self):
    products_urn = _dataset_urn("shop", "products")

    def urn_of(record: dict[str, Any]) -> str | None:
      if "entityUrn" in record:
        return record["entityUrn"]
      snapshot = record.get("proposedSnapshot", {})
      for body in snapshot.values():
        if isinstance(body, dict) and "urn" in body:
          return body["urn"]
      return None

    filtered = [
        record
        for record in _mariadb_records()
        if urn_of(record) != products_urn
    ]

    entries = self.run_connector(filtered)

    stock = entries["instance/shop-prod/databases/Inventory/tables/stock"]
    self.assertNotIn("foreignKeys", stock["aspects"][_SCHEMA_KEY]["data"])
    self.assertEqual(
        stock["aspects"][_PROPERTIES_KEY]["data"]["properties"],
        {
            "foreign_keys_omitted": "1 (fk_stock_product)",
            "schema_fields_omitted": "0",
        },
    )
    items = entries[f"{_ENTRIES}/tables/order~20items"]
    self.assertEqual(
        [
            fk["name"]
            for fk in items["aspects"][_SCHEMA_KEY]["data"]["foreignKeys"]
        ],
        ["fk_items_order"],
    )
    self.assertEqual(
        items["aspects"][_PROPERTIES_KEY]["data"]["properties"],
        {
            "foreign_keys_omitted": "1 (fk_items_product)",
            "schema_fields_omitted": "0",
        },
    )



class MariaDbRecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "mariadb.yaml").read_text(encoding="utf-8")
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
    self.assertEqual(self.config["host_port"], "${MARIADB_HOST}:3306")
    self.assertEqual(self.config["username"], "${MARIADB_USER}")
    self.assertEqual(self.config["password"], "${MARIADB_PASSWORD}")
    # A connection URL would hold the password.
    self.assertNotIn("sqlalchemy_uri", self.config)

  def test_template_enables_tls_by_default(self):
    self.assertEqual(
        self.config["options"]["connect_args"],
        {"ssl": {"ca": "/path/to/ca.pem"}},
    )

  def test_template_switches_off_what_the_connector_does_not_import(self):
    self.assertIs(self.config["include_stored_procedures"], False)
    self.assertIs(self.config["include_view_lineage"], False)
    self.assertIs(self.config["include_usage_statistics"], False)
    self.assertIs(self.config["profiling"]["enabled"], False)
    self.assertIs(self.config["stateful_ingestion"]["enabled"], False)

  def test_template_keeps_the_extractor_out_of_the_system_databases(self):
    self.assertEqual(
        self.config["database_pattern"]["deny"],
        [
            "^information_schema$",
            "^mysql$",
            "^performance_schema$",
            "^sys$",
        ],
    )
    self.assertIs(self.config["database_pattern"]["ignoreCase"], False)

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn(
        "A recipe tells the extractor how to reach MariaDB", self.text
    )

  def test_golden_test_uses_the_settings_of_the_template(self):
    fixture = _mariadb_recipe()["source"]["config"]

    for setting in (
        *profiles.by_source_type()["mariadb"].recipe_settings,
        "env",
        "database_pattern",
        "include_tables",
        "include_views",
        "include_stored_procedures",
        "include_view_lineage",
        "include_usage_statistics",
        "profiling",
        "stateful_ingestion",
    ):
      with self.subTest(setting=setting):
        self.assertEqual(fixture[setting], self.config[setting])

if __name__ == "__main__":
  unittest.main()
