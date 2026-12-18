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

"""Tests of the module that maps the entities of DataHub's SQL sources.

The entities are constructed, not recorded: they have the forms that the SQL
sources of acryl-datahub 1.7.0.17 write, as read from its code. Containers
have the sub-type `Database` or `Schema`, and datasets the sub-type `Table` or
`View`, each naming the container that holds it. Columns have the type class
in the record form (`com.linkedin.schema.NumberType`) or in the snapshot form
(`com.linkedin.pegasus2avro.schema.NumberType`).
"""

from collections.abc import Mapping, Sequence
import dataclasses
import types
from typing import Any
import unittest

from kc_connector.categories import database
from kc_connector.core import convert as convert_lib
from kc_connector.core import entities as entities_lib
from kc_connector.core import errors
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import schema_tree
from kc_connector.profiles import sql_common
from tests import testing_support

_KEY = "shop-prod"
_PLATFORM = "fakesql"
_TARGET = import_items.Target(
    testing_support.PROJECT_NUMBER, "us-central1", "fakesql-shop-prod"
)
_SQL_ACCESS_KEY = "dataplex-types.global.sql-access"
_SCHEMA_KEY = "dataplex-types.global.schema"
_PROPERTIES_KEY = "dataplex-connector-types.global.source-metadata"

# A source without schemas, such as MariaDB.
_THREE_LEVELS = sql_common.Rules(
    dialect="FakeSQL",
    container_kinds={"Database": sql_common.DATABASE_KIND},
)
# A source with schemas, such as CockroachDB.
_FOUR_LEVELS = sql_common.Rules(
    dialect="FakeSQL",
    container_kinds={
        "Database": sql_common.DATABASE_KIND,
        "Schema": sql_common.SCHEMA_KIND,
    },
)
# A source whose profile asks for the keys of its tables.
_WITH_KEYS = dataclasses.replace(_THREE_LEVELS, keys=True)

_DATABASE = "urn:li:container:0a1b"
_SCHEMA = "urn:li:container:2c3d"
_TABLE = (
    "urn:li:dataset:(urn:li:dataPlatform:fakesql,shop-prod.shop.orders,PROD)"
)
_VIEW = (
    "urn:li:dataset:(urn:li:dataPlatform:fakesql,shop-prod.shop.open_orders,"
    "PROD)"
)


def _column(
    name: str = "id",
    native_type: str = "INTEGER(11)",
    type_class: str = "NumberType",
    nullable: bool = False,
    **facts: Any,
) -> dict[str, Any]:
  """Returns one column as the extractor writes it in the record form."""
  column = {
      "fieldPath": name,
      "nullable": nullable,
      "type": {"type": {f"com.linkedin.schema.{type_class}": {}}},
      "nativeDataType": native_type,
      "recursive": False,
      "isPartOfKey": False,
  }
  column.update(facts)
  return column


def _container(
    urn: str = _DATABASE,
    name: str = "shop",
    sub_type: str = "Database",
    parent: str | None = None,
    **aspects: Any,
) -> model.Entity:
  """Returns a container as the extractor writes it."""
  aspects.setdefault(
      "containerProperties",
      {"customProperties": {"platform": _PLATFORM}, "name": name},
  )
  aspects.setdefault("subTypes", {"typeNames": [sub_type]})
  aspects.setdefault(
      "dataPlatformInstance", testing_support.instance_aspect(_PLATFORM, _KEY)
  )
  if parent is not None:
    aspects.setdefault("container", {"container": parent})
  return model.Entity(urn, "container", aspects)


def _dataset(
    urn: str = _TABLE,
    name: str = "orders",
    parent: str = _DATABASE,
    sub_type: str = "Table",
    columns: Sequence[Mapping[str, Any]] | None = None,
    **aspects: Any,
) -> model.Entity:
  """Returns a table or a view as the extractor writes it."""
  aspects.setdefault(
      "datasetProperties", {"name": name, "customProperties": {}, "tags": []}
  )
  aspects.setdefault("subTypes", {"typeNames": [sub_type]})
  aspects.setdefault("container", {"container": parent})
  aspects.setdefault(
      "dataPlatformInstance", testing_support.instance_aspect(_PLATFORM, _KEY)
  )
  aspects.setdefault(
      "schemaMetadata",
      {
          "schemaName": f"shop.{name}",
          "platform": model.platform_urn(_PLATFORM),
          "version": 0,
          "hash": "",
          "fields": [_column()] if columns is None else list(columns),
      },
  )
  return model.Entity(urn, "dataset", aspects)


def _without(entity: model.Entity, aspect_name: str) -> model.Entity:
  """Returns the entity without one of its aspects."""
  aspects = {k: v for k, v in entity.aspects.items() if k != aspect_name}
  return model.Entity(entity.urn, entity.entity_type, aspects)


def _by_urn(conversion: model.Conversion) -> dict[str, Any]:
  """Returns what each entity became, by URN."""
  results: dict[str, Any] = {}
  for result in (
      *conversion.objects,
      *conversion.skipped,
      *conversion.problems,
  ):
    results[result.urn] = result
  return results


def _problem(
    entity_list: Sequence[model.Entity],
    urn: str,
    rules: sql_common.Rules = _THREE_LEVELS,
) -> str:
  """Returns the message of the problem of one entity."""
  result = _by_urn(sql_common.convert(entity_list, rules))[urn]
  if not isinstance(result, model.Problem):
    raise AssertionError(f"not a problem: {result}")
  return result.message


def _schema(*columns: Mapping[str, Any], rules=_THREE_LEVELS) -> model.Schema:
  return sql_common.build_schema(list(columns), rules)


def _types(schema: model.Schema) -> list[tuple[str, str, str, str | None]]:
  """Returns the fields as (name, data type, type class, mode)."""
  return [
      (field.name, field.data_type, field.metadata_type, field.mode)
      for field in schema.fields
  ]


class RulesTest(unittest.TestCase):

  def test_defaults(self):
    self.assertEqual(
        dict(_THREE_LEVELS.dataset_kinds),
        {
            "Table": sql_common.Kind("table", "TABLE"),
            "View": sql_common.Kind("view", "VIEW"),
        },
    )
    self.assertEqual(dict(_THREE_LEVELS.metadata_types), {})
    self.assertEqual(dict(_THREE_LEVELS.native_metadata_types), {})
    self.assertEqual(dict(_THREE_LEVELS.system_containers), {})
    self.assertEqual(dict(_THREE_LEVELS.skipped_entity_types), {})
    self.assertFalse(_THREE_LEVELS.keys)
    self.assertIsNone(_THREE_LEVELS.max_foreign_key_columns)

  def test_names_of_system_containers_must_be_a_frozenset(self):
    for names in ("mysql", ("mysql",), ["mysql"], {"mysql"}):
      with self.subTest(names=names):
        with self.assertRaisesRegex(ValueError, "not a frozenset"):
          sql_common.Rules(
              dialect="FakeSQL",
              container_kinds={"Database": sql_common.DATABASE_KIND},
              system_containers={database.DATABASE: names},
          )

  def test_kinds_must_be_of_the_levels_of_their_mapping(self):
    cases = {
        "a container that is a table": {
            "container_kinds": {
                "Database": sql_common.DATABASE_KIND,
                "Table": sql_common.Kind(database.TABLE, "TABLE"),
            }
        },
        "a dataset that is a schema": {
            "container_kinds": {"Database": sql_common.DATABASE_KIND},
            "dataset_kinds": {"Schema": sql_common.SCHEMA_KIND},
        },
        "a container at the top level": {
            "container_kinds": {
                "Database": sql_common.DATABASE_KIND,
                "Instance": sql_common.Kind(database.INSTANCE, "SERVER"),
            }
        },
    }
    for what, kinds in cases.items():
      with self.subTest(what=what):
        with self.assertRaisesRegex(ValueError, "is at one of the levels"):
          sql_common.Rules(dialect="FakeSQL", **kinds)

  def test_there_must_be_kinds(self):
    with self.assertRaisesRegex(ValueError, "no container kinds"):
      sql_common.Rules(dialect="FakeSQL", container_kinds={})
    with self.assertRaisesRegex(ValueError, "no dataset kinds"):
      sql_common.Rules(
          dialect="FakeSQL",
          container_kinds={"Database": sql_common.DATABASE_KIND},
          dataset_kinds={},
      )

  def test_one_container_kind_must_be_a_database(self):
    with self.assertRaisesRegex(ValueError, "No container kind .* database"):
      sql_common.Rules(
          dialect="FakeSQL", container_kinds={"Schema": sql_common.SCHEMA_KIND}
      )

  def test_system_containers_must_be_of_a_level_of_the_kinds(self):
    with self.assertRaisesRegex(ValueError, "no container kind has"):
      sql_common.Rules(
          dialect="FakeSQL",
          container_kinds={"Database": sql_common.DATABASE_KIND},
          system_containers={database.SCHEMA: frozenset({"pg_catalog"})},
      )

  def test_type_classes_must_be_those_of_knowledge_catalog(self):
    for mappings in (
        {"metadata_types": {"TimeType": "TIME"}},
        {"native_metadata_types": {"YEAR": "INTEGER"}},
    ):
      with self.subTest(mappings=mappings):
        with self.assertRaisesRegex(
            ValueError, "not a Knowledge Catalog type class"
        ):
          sql_common.Rules(
              dialect="FakeSQL",
              container_kinds={"Database": sql_common.DATABASE_KIND},
              **mappings,
          )

  def test_native_types_must_be_one_word_in_upper_case(self):
    for key in ("year", "TIMESTAMP WITH TIME ZONE", "TIMESTAMP(6)", ""):
      with self.subTest(key=key):
        with self.assertRaisesRegex(ValueError, "not one word in upper case"):
          sql_common.Rules(
              dialect="FakeSQL",
              container_kinds={"Database": sql_common.DATABASE_KIND},
              native_metadata_types={key: "NUMBER"},
          )

  def test_containers_and_datasets_cannot_be_skipped_by_type(self):
    for entity_type in ("container", "dataset"):
      with self.subTest(entity_type=entity_type):
        with self.assertRaisesRegex(ValueError, "which the module maps"):
          sql_common.Rules(
              dialect="FakeSQL",
              container_kinds={"Database": sql_common.DATABASE_KIND},
              skipped_entity_types={entity_type: "everything"},
          )

  def test_foreign_keys_must_be_allowed_a_column(self):
    with self.assertRaisesRegex(ValueError, "so no key would be written"):
      dataclasses.replace(_WITH_KEYS, max_foreign_key_columns=0)

  def test_metadata_types_are_those_of_the_schema_aspect(self):
    self.assertEqual(
        sql_common.METADATA_TYPES,
        {
            "BOOLEAN",
            "NUMBER",
            "STRING",
            "BYTES",
            "DATETIME",
            "TIMESTAMP",
            "GEOSPATIAL",
            "STRUCT",
            "RANGE",
            "OTHER",
        },
    )
    self.assertLessEqual(
        set(sql_common.DEFAULT_METADATA_TYPES.values()),
        sql_common.METADATA_TYPES,
    )


class ThreeLevelTest(unittest.TestCase):
  """A source without schemas: tables and views are in databases."""

  def test_database_table_and_view(self):
    conversion = sql_common.convert(
        [
            _container(),
            _dataset(),
            _dataset(_VIEW, "open_orders", sub_type="View"),
        ],
        _THREE_LEVELS,
    )

    self.assertEqual((conversion.skipped, conversion.problems), ((), ()))
    db, table, view = conversion.objects
    self.assertEqual(
        db,
        model.SourceObject(
            level="database",
            name="shop",
            native_type="DATABASE",
            properties={},
            urn=_DATABASE,
        ),
    )
    expected_schema = model.Schema(
        fields=(
            model.SchemaField(
                name="id",
                data_type="INTEGER(11)",
                metadata_type="NUMBER",
                mode="REQUIRED",
                annotations={},
            ),
        )
    )
    self.assertEqual(
        table,
        model.SourceObject(
            level="table",
            name="orders",
            native_type="TABLE",
            properties={},
            urn=_TABLE,
            parent_urn=_DATABASE,
            schema=expected_schema,
            aspects={"sql-access": {"dialect": "FakeSQL"}},
        ),
    )
    self.assertEqual(
        (view.level, view.name, view.native_type, view.parent_urn),
        ("view", "open_orders", "VIEW", _DATABASE),
    )
    self.assertEqual(view.schema, expected_schema)
    self.assertEqual(view.aspects, {"sql-access": {"dialect": "FakeSQL"}})

  def test_names_come_from_the_properties_and_keep_their_case(self):
    # The extractor lowercases a dataset URN with `convert_urns_to_lowercase`.
    table = _dataset(
        (
            "urn:li:dataset:(urn:li:dataPlatform:fakesql,"
            "shop-prod.shop.orders,PROD)"
        ),
        "Orders",
    )

    conversion = sql_common.convert(
        [_container(name="Shop"), table], _THREE_LEVELS
    )

    self.assertEqual([o.name for o in conversion.objects], ["Shop", "Orders"])

  def test_name_with_dots_is_kept_whole(self):
    conversion = sql_common.convert(
        [_container(name="shop.eu"), _dataset(name="events.v2")],
        _THREE_LEVELS,
    )

    self.assertEqual(
        [o.name for o in conversion.objects], ["shop.eu", "events.v2"]
    )

  def test_descriptions(self):
    container = _container(
        containerProperties={"name": "shop", "description": "The shop."}
    )
    commented = _dataset(
        datasetProperties={"name": "orders", "description": "Placed orders."}
    )

    conversion = sql_common.convert([container, commented], _THREE_LEVELS)

    self.assertEqual(
        [o.description for o in conversion.objects],
        ["The shop.", "Placed orders."],
    )

  def test_no_text_is_no_description(self):
    for description in (None, "", 5, ["a"]):
      with self.subTest(description=description):
        table = _dataset(
            datasetProperties={"name": "orders", "description": description}
        )

        conversion = sql_common.convert([_container(), table], _THREE_LEVELS)

        self.assertIsNone(conversion.objects[1].description)

  def test_no_property_comes_from_the_extractor(self):
    view = _dataset(
        _VIEW,
        "open_orders",
        sub_type="View",
        datasetProperties={
            "name": "open_orders",
            "customProperties": {
                "is_view": "True",
                "view_definition": "SELECT * FROM orders WHERE open",
            },
        },
        viewProperties={
            "materialized": False,
            "viewLogic": "SELECT * FROM orders WHERE open",
            "viewLanguage": "SQL",
        },
    )

    conversion = sql_common.convert([_container(), view], _THREE_LEVELS)

    for obj in conversion.objects:
      self.assertEqual(obj.properties, {})
    self.assertNotIn("SELECT", repr(conversion))

  def test_aspects_read(self):
    self.assertEqual(
        sql_common.ASPECTS_READ,
        {
            "containerProperties",
            "subTypes",
            "container",
            "datasetProperties",
            "schemaMetadata",
        },
    )


class FourLevelTest(unittest.TestCase):
  """A source with schemas: tables and views are in schemas."""

  def test_database_schema_table_and_view(self):
    conversion = sql_common.convert(
        [
            _container(),
            _container(_SCHEMA, "public", "Schema", parent=_DATABASE),
            _dataset(parent=_SCHEMA),
            _dataset(_VIEW, "open_orders", parent=_SCHEMA, sub_type="View"),
        ],
        _FOUR_LEVELS,
    )

    self.assertEqual((conversion.skipped, conversion.problems), ((), ()))
    self.assertEqual(
        [
            (o.level, o.name, o.native_type, o.parent_urn)
            for o in conversion.objects
        ],
        [
            ("database", "shop", "DATABASE", None),
            ("schema", "public", "SCHEMA", _DATABASE),
            ("table", "orders", "TABLE", _SCHEMA),
            ("view", "open_orders", "VIEW", _SCHEMA),
        ],
    )

  def test_table_straight_in_a_database_is_a_problem(self):
    message = _problem(
        [_container(), _dataset(parent=_DATABASE)], _TABLE, _FOUR_LEVELS
    )

    self.assertEqual(
        message,
        f"the table is in the database {_DATABASE}; the extractor puts every"
        " table in a schema",
    )

  def test_schema_that_names_no_container_is_a_problem(self):
    message = _problem(
        [_container(), _container(_SCHEMA, "public", "Schema")],
        _SCHEMA,
        _FOUR_LEVELS,
    )

    self.assertEqual(
        message,
        "the schema names no container; the extractor puts every schema in a"
        " database",
    )

  def test_schema_in_a_schema_is_a_problem(self):
    inner = "urn:li:container:4e5f"
    entity_list = [
        _container(),
        _container(_SCHEMA, "public", "Schema", parent=_DATABASE),
        _container(inner, "inner", "Schema", parent=_SCHEMA),
    ]

    message = _problem(entity_list, inner, _FOUR_LEVELS)

    self.assertEqual(
        message,
        f"the schema is in the schema {_SCHEMA}; the extractor puts every"
        " schema in a database",
    )

  def test_database_that_names_a_container_is_a_problem(self):
    for rules in (_THREE_LEVELS, _FOUR_LEVELS):
      with self.subTest(rules=rules):
        entity_list = [
            _container(),
            _container("urn:li:container:4e5f", "other", parent=_DATABASE),
        ]

        message = _problem(entity_list, "urn:li:container:4e5f", rules)

        self.assertEqual(
            message,
            f"the database names the container {_DATABASE}; the extractor"
            " puts no container above a database",
        )

  def test_what_is_in_a_container_that_cannot_be_mapped_is_a_problem(self):
    entity_list = [
        _container(subTypes={"typeNames": ["Catalog"]}),
        _container(_SCHEMA, "public", "Schema", parent=_DATABASE),
        _dataset(parent=_SCHEMA),
    ]

    results = _by_urn(sql_common.convert(entity_list, _FOUR_LEVELS))

    self.assertEqual(
        results[_SCHEMA].message,
        f"the schema is in the container {_DATABASE}, which cannot be mapped",
    )
    self.assertEqual(
        results[_TABLE].message,
        f"the dataset is in the container {_SCHEMA}, which cannot be mapped",
    )

  def test_schema_in_a_container_that_is_not_in_the_output_is_a_problem(self):
    message = _problem(
        [_container(_SCHEMA, "public", "Schema", parent=_DATABASE)],
        _SCHEMA,
        _FOUR_LEVELS,
    )

    self.assertEqual(
        message,
        f"the schema is in {_DATABASE}, which is not a container of the"
        " extractor's output",
    )


class ProblemTest(unittest.TestCase):

  def test_entity_of_another_type_is_a_problem(self):
    job = model.Entity(
        "urn:li:dataJob:(urn:li:dataFlow:(fakesql,shop.stored_procedures,PROD),"
        "refresh)",
        "dataJob",
        {"container": {"container": _DATABASE}},
    )

    message = _problem([_container(), job], job.urn)

    self.assertEqual(
        message,
        "entities of type 'dataJob' are not known to come from the extractor"
        " of this source",
    )

  def test_container_without_exactly_one_known_sub_type_is_a_problem(self):
    for sub_types in (None, [], ["Database", "Schema"], ["Catalog"], [1]):
      with self.subTest(sub_types=sub_types):
        container = _container(subTypes={"typeNames": sub_types})

        message = _problem([container], _DATABASE, _FOUR_LEVELS)

        self.assertEqual(
            message,
            f"the container has sub-types {sub_types!r}; the profile maps a"
            " container with exactly one of ['Database', 'Schema']",
        )

  def test_container_without_sub_types_is_a_problem(self):
    message = _problem([_without(_container(), "subTypes")], _DATABASE)

    self.assertEqual(
        message,
        "the container has sub-types None; the profile maps a container with"
        " exactly one of ['Database']",
    )

  def test_schema_container_in_a_source_without_schemas_is_a_problem(self):
    schema = _container(_SCHEMA, "public", "Schema", parent=_DATABASE)

    message = _problem([_container(), schema], _SCHEMA, _THREE_LEVELS)

    self.assertEqual(
        message,
        "the container has sub-types ['Schema']; the profile maps a container"
        " with exactly one of ['Database']",
    )

  def test_dataset_without_exactly_one_known_sub_type_is_a_problem(self):
    for sub_types in (None, [], ["Table", "View"], ["Stored Procedure"]):
      with self.subTest(sub_types=sub_types):
        table = _dataset(subTypes={"typeNames": sub_types})

        message = _problem([_container(), table], _TABLE)

        self.assertEqual(
            message,
            f"the dataset has sub-types {sub_types!r}; the profile maps a"
            " dataset with exactly one of ['Table', 'View']",
        )

  def test_object_without_a_usable_name_is_a_problem(self):
    cases = {
        None: "the {what} has no name",
        "": "the name of the {what} is empty",
        42: "the name of the {what} is 42, which is not text",
    }
    for name, message in cases.items():
      with self.subTest(name=name):
        table = _dataset(datasetProperties={"name": name})

        results = _by_urn(
            sql_common.convert(
                [_container(), table, _container("urn:li:container:9", name)],
                _THREE_LEVELS,
            )
        )

        self.assertEqual(results[_TABLE].message, message.format(what="table"))
        self.assertEqual(
            results["urn:li:container:9"].message,
            message.format(what="database"),
        )

  def test_object_without_properties_is_a_problem(self):
    results = _by_urn(
        sql_common.convert(
            [
                _without(_container(), "containerProperties"),
                _without(
                    _dataset(parent="urn:li:container:9"), "datasetProperties"
                ),
                _container("urn:li:container:9", "other"),
            ],
            _THREE_LEVELS,
        )
    )

    self.assertEqual(results[_DATABASE].message, "the database has no name")
    self.assertEqual(results[_TABLE].message, "the table has no name")

  def test_dataset_that_names_no_container_is_a_problem(self):
    for aspects in (
        {},
        {"container": {}},
        {"container": {"container": None}},
        {"container": {"container": ""}},
    ):
      with self.subTest(aspects=aspects):
        table = _without(_dataset(), "container")
        table = model.Entity(
            table.urn, table.entity_type, {**table.aspects, **aspects}
        )

        message = _problem([_container(), table], _TABLE)

        self.assertEqual(message, "the dataset names no container")

  def test_dataset_in_a_container_that_is_not_in_the_output_is_a_problem(self):
    message = _problem([_dataset()], _TABLE)

    self.assertEqual(
        message,
        f"the dataset is in {_DATABASE}, which is not a container of the"
        " extractor's output",
    )

  def test_dataset_in_a_dataset_is_a_problem(self):
    view = _dataset(_VIEW, "open_orders", parent=_TABLE, sub_type="View")

    message = _problem([_container(), _dataset(), view], _VIEW)

    self.assertEqual(
        message,
        f"the dataset is in {_TABLE}, which is not a container of the"
        " extractor's output",
    )

  def test_empty_container_aspect_of_a_container_is_a_problem(self):
    schema = _container(
        _SCHEMA, "public", "Schema", container={"container": None}
    )

    message = _problem([_container(), schema], _SCHEMA, _FOUR_LEVELS)

    self.assertEqual(message, "the container aspect of the schema is empty")

  def test_table_or_view_without_a_schema_is_a_problem(self):
    for sub_type, level in (("Table", "table"), ("View", "view")):
      with self.subTest(sub_type=sub_type):
        dataset = _without(_dataset(sub_type=sub_type), "schemaMetadata")

        message = _problem([_container(), dataset], _TABLE)

        self.assertEqual(
            message,
            f"the {level} has no schema; the extractor writes none when it"
            " cannot read the columns",
        )

  def test_malformed_column_is_a_problem(self):
    column = _column()
    del column["nativeDataType"]

    message = _problem([_container(), _dataset(columns=[column])], _TABLE)

    self.assertEqual(message, "column 1 of the schema has no nativeDataType")

  def test_every_entity_is_accounted_for_once(self):
    entity_list = [
        _container(),
        _container("urn:li:container:9", "mysql"),
        _dataset(),
        _dataset(_VIEW, "open_orders", parent="urn:li:container:9"),
        _without(_dataset("urn:li:dataset:x", "x"), "schemaMetadata"),
        model.Entity("urn:li:query:view_1", "query", {}),
    ]
    rules = sql_common.Rules(
        dialect="FakeSQL",
        container_kinds={"Database": sql_common.DATABASE_KIND},
        system_containers={database.DATABASE: frozenset({"mysql"})},
    )

    conversion = sql_common.convert(entity_list, rules)

    accounted = [
        result.urn
        for result in (
            *conversion.objects,
            *conversion.skipped,
            *conversion.problems,
        )
    ]
    self.assertCountEqual(accounted, [entity.urn for entity in entity_list])


class SkipTest(unittest.TestCase):

  _RULES = sql_common.Rules(
      dialect="FakeSQL",
      container_kinds={
          "Database": sql_common.DATABASE_KIND,
          "Schema": sql_common.SCHEMA_KIND,
      },
      system_containers={
          database.DATABASE: frozenset({"system"}),
          database.SCHEMA: frozenset({"information_schema", "pg_catalog"}),
      },
  )

  def test_system_database_and_everything_in_it_are_left_out(self):
    rules = sql_common.Rules(
        dialect="FakeSQL",
        container_kinds={"Database": sql_common.DATABASE_KIND},
        system_containers={
            database.DATABASE: frozenset({"mysql", "sys"}),
        },
    )
    sys_db = "urn:li:container:5a"
    entity_list = [
        _container(),
        _container(sys_db, "sys"),
        _dataset(),
        _dataset(_VIEW, "host_summary", parent=sys_db, sub_type="View"),
    ]

    conversion = sql_common.convert(entity_list, rules)

    self.assertEqual(conversion.problems, ())
    self.assertEqual([o.urn for o in conversion.objects], [_DATABASE, _TABLE])
    self.assertEqual(
        conversion.skipped,
        (
            model.Skipped(sys_db, "system database"),
            model.Skipped(_VIEW, "object in a system database"),
        ),
    )

  def test_system_database_leaves_out_its_schemas_and_their_tables(self):
    entity_list = [
        _container(name="system"),
        _container(_SCHEMA, "public", "Schema", parent=_DATABASE),
        _dataset(parent=_SCHEMA),
    ]

    conversion = sql_common.convert(entity_list, self._RULES)

    self.assertEqual((conversion.objects, conversion.problems), ((), ()))
    self.assertEqual(
        conversion.skipped,
        (
            model.Skipped(_DATABASE, "system database"),
            model.Skipped(_SCHEMA, "object in a system database"),
            model.Skipped(_TABLE, "object in a system database"),
        ),
    )

  def test_system_schema_in_a_system_database_follows_the_database(self):
    entity_list = [
        _container(name="system"),
        _container(_SCHEMA, "pg_catalog", "Schema", parent=_DATABASE),
    ]

    conversion = sql_common.convert(entity_list, self._RULES)

    self.assertEqual(
        conversion.skipped[1],
        model.Skipped(_SCHEMA, "object in a system database"),
    )

  def test_system_schema_and_its_tables_are_left_out(self):
    entity_list = [
        _container(),
        _container(_SCHEMA, "information_schema", "Schema", parent=_DATABASE),
        _dataset(parent=_SCHEMA),
    ]

    conversion = sql_common.convert(entity_list, self._RULES)

    self.assertEqual([o.urn for o in conversion.objects], [_DATABASE])
    self.assertEqual(
        conversion.skipped,
        (
            model.Skipped(_SCHEMA, "system schema"),
            model.Skipped(_TABLE, "object in a system schema"),
        ),
    )

  def test_system_names_match_in_the_same_case_only(self):
    for name in ("System", "SYSTEM", "system ", "systems"):
      with self.subTest(name=name):
        conversion = sql_common.convert([_container(name=name)], self._RULES)

        self.assertEqual(conversion.skipped, ())
        self.assertEqual([o.name for o in conversion.objects], [name])

  def test_what_is_in_a_system_database_is_left_out_whatever_its_form(self):
    job = model.Entity(
        "urn:li:dataJob:(urn:li:dataFlow:(fakesql,sys.stored_procedures,PROD),"
        "ps_setup)",
        "dataJob",
        {"container": {"container": _DATABASE}},
    )
    entity_list = [
        _container(name="system"),
        _without(_dataset(), "schemaMetadata"),
        _dataset(_VIEW, "v", sub_type="Stored Procedure"),
        job,
    ]

    conversion = sql_common.convert(entity_list, self._RULES)

    self.assertEqual(conversion.problems, ())
    self.assertEqual(
        [skipped.rule for skipped in conversion.skipped],
        ["system database"] + ["object in a system database"] * 3,
    )

  def test_entity_types_that_the_rules_skip(self):
    rules = sql_common.Rules(
        dialect="FakeSQL",
        container_kinds={"Database": sql_common.DATABASE_KIND},
        skipped_entity_types={
            "dataFlow": "stored procedures of a database",
            "dataJob": "stored procedure",
        },
    )
    flow = model.Entity(
        "urn:li:dataFlow:(fakesql,shop.stored_procedures,PROD)",
        "dataFlow",
        {"container": {"container": _DATABASE}},
    )
    job = model.Entity(
        "urn:li:dataJob:(urn:li:dataFlow:(fakesql,shop.stored_procedures,PROD),"
        "refresh)",
        "dataJob",
        {"container": {"container": _DATABASE}},
    )

    conversion = sql_common.convert([_container(), flow, job], rules)

    self.assertEqual(conversion.problems, ())
    self.assertEqual(
        conversion.skipped,
        (
            model.Skipped(flow.urn, "stored procedures of a database"),
            model.Skipped(job.urn, "stored procedure"),
        ),
    )


class SchemaTest(unittest.TestCase):

  def test_default_type_classes(self):
    cases = {
        "BooleanType": "BOOLEAN",
        "NumberType": "NUMBER",
        "StringType": "STRING",
        "BytesType": "BYTES",
        "FixedType": "BYTES",
        "DateType": "DATETIME",
        "TimeType": "DATETIME",
        "EnumType": "STRING",
        "NullType": "OTHER",
        "RecordType": "OTHER",
        "MapType": "OTHER",
        "UnionType": "OTHER",
        "SomeFutureType": "OTHER",
    }
    for type_class, metadata_type in cases.items():
      with self.subTest(type_class=type_class):
        schema = _schema(_column("c", "T", type_class))

        self.assertEqual(schema.fields[0].metadata_type, metadata_type)

  def test_type_class_of_the_snapshot_form(self):
    column = _column("c", "VARCHAR(10)")
    column["type"] = {
        "type": {"com.linkedin.pegasus2avro.schema.StringType": {}}
    }

    schema = _schema(column)

    self.assertEqual(schema.fields[0].metadata_type, "STRING")

  def test_rules_replace_a_default_type_class(self):
    rules = sql_common.Rules(
        dialect="FakeSQL",
        container_kinds={"Database": sql_common.DATABASE_KIND},
        metadata_types={"TimeType": "TIMESTAMP", "RecordType": "STRUCT"},
    )

    schema = _schema(
        _column("t", "TIMESTAMP", "TimeType"),
        _column("j", "JSON", "RecordType"),
        _column("d", "DATE", "DateType"),
        rules=rules,
    )

    self.assertEqual(
        [f.metadata_type for f in schema.fields],
        ["TIMESTAMP", "STRUCT", "DATETIME"],
    )

  def test_native_type_comes_before_the_type_class(self):
    rules = sql_common.Rules(
        dialect="FakeSQL",
        container_kinds={"Database": sql_common.DATABASE_KIND},
        native_metadata_types={
            "TIMESTAMP": "TIMESTAMP",
            "YEAR": "NUMBER",
            "GEOMETRY": "GEOSPATIAL",
        },
    )

    schema = _schema(
        _column("a", "TIMESTAMP(6) WITH TIME ZONE", "TimeType"),
        _column("b", "timestamp", "TimeType"),
        _column("c", "DATETIME(6)", "TimeType"),
        _column("d", "YEAR(4)", "NullType"),
        _column("e", "geometry(POINT,4326)", "NullType"),
        _column("f", "TIMESTAMPTZ", "TimeType"),
        rules=rules,
    )

    self.assertEqual(
        _types(schema),
        [
            ("a", "TIMESTAMP(6) WITH TIME ZONE", "TIMESTAMP", "REQUIRED"),
            ("b", "timestamp", "TIMESTAMP", "REQUIRED"),
            ("c", "DATETIME(6)", "DATETIME", "REQUIRED"),
            ("d", "YEAR(4)", "NUMBER", "REQUIRED"),
            ("e", "geometry(POINT,4326)", "GEOSPATIAL", "REQUIRED"),
            ("f", "TIMESTAMPTZ", "DATETIME", "REQUIRED"),
        ],
    )

  def test_native_type_that_starts_with_no_word_takes_the_type_class(self):
    rules = sql_common.Rules(
        dialect="FakeSQL",
        container_kinds={"Database": sql_common.DATABASE_KIND},
        native_metadata_types={"CHAR": "OTHER"},
    )

    schema = _schema(_column("c", '"char"', "StringType"), rules=rules)

    self.assertEqual(schema.fields[0].metadata_type, "STRING")

  def test_array_is_repeated_and_has_no_known_element_type(self):
    rules = sql_common.Rules(
        dialect="FakeSQL",
        container_kinds={"Database": sql_common.DATABASE_KIND},
        native_metadata_types={"INTEGER": "NUMBER"},
    )

    schema = _schema(
        _column("tags", "VARCHAR[]", "ArrayType", nullable=True),
        _column("ids", "INTEGER[]", "ArrayType"),
        rules=rules,
    )

    self.assertEqual(
        _types(schema),
        [
            ("tags", "VARCHAR[]", "OTHER", "REPEATED"),
            ("ids", "INTEGER[]", "OTHER", "REPEATED"),
        ],
    )

  def test_mode(self):
    schema = _schema(
        _column("id", nullable=False), _column("note", nullable=True)
    )

    self.assertEqual([f.mode for f in schema.fields], ["REQUIRED", "NULLABLE"])

  def test_column_comment_is_the_description(self):
    schema = _schema(
        _column("a", description="The key."),
        _column("b", description=""),
        _column("c", description=None),
        _column("d"),
    )

    self.assertEqual(
        [f.description for f in schema.fields], ["The key.", None, None, None]
    )

  def test_columns_keep_the_order_of_the_extractor(self):
    schema = _schema(_column("z"), _column("a"), _column("m"))

    self.assertEqual([f.name for f in schema.fields], ["z", "a", "m"])

  def test_column_name_with_a_dot_is_kept_whole(self):
    schema = _schema(_column("a"), _column("a.b"), _column(".c"))

    self.assertEqual([f.name for f in schema.fields], ["a", "a.b", ".c"])
    self.assertEqual([f.fields for f in schema.fields], [(), (), ()])

  def test_names_that_knowledge_catalog_rejects_are_left_out(self):
    schema = _schema(
        _column("id"), _column("price@eur"), _column("*"), _column("")
    )

    self.assertEqual([f.name for f in schema.fields], ["id"])
    self.assertEqual(schema.omitted_paths, ("price@eur", "*", ""))

  def test_columns_beyond_the_limit_are_left_out(self):
    columns = [_column(f"c{i}") for i in range(schema_tree.MAX_FIELDS + 2)]

    schema = sql_common.build_schema(columns, _THREE_LEVELS)

    self.assertEqual(len(schema.fields), schema_tree.MAX_FIELDS)
    self.assertEqual(
        schema.omitted_paths,
        (f"c{schema_tree.MAX_FIELDS}", f"c{schema_tree.MAX_FIELDS + 1}"),
    )

  def test_empty_list_of_columns(self):
    self.assertEqual(_schema(), model.Schema(fields=()))

  def test_columns_with_the_same_name_are_malformed(self):
    with self.assertRaisesRegex(
        sql_common.MalformedSchemaError,
        "^columns 1 and 3 of the schema have the same name$",
    ):
      _schema(_column("id"), _column("name"), _column("id"))

  def test_nothing_is_made_up_for_a_column_that_lacks_a_fact(self):
    cases = {
        "fieldPath": "has no fieldPath",
        "nativeDataType": "has no nativeDataType",
        "nullable": "has no nullable flag",
        "type": "has no type",
    }
    for fact, message in cases.items():
      for value in (None, "absent"):
        with self.subTest(fact=fact, value=value):
          column = _column("b")
          if value == "absent":
            del column[fact]
          else:
            column[fact] = value

          with self.assertRaisesRegex(
              sql_common.MalformedSchemaError,
              f"^column 2 of the schema {message}$",
          ):
            _schema(_column("a"), column)

  def test_facts_of_the_wrong_form_are_malformed(self):
    cases = {
        "an empty native type": ({"nativeDataType": ""}, "nativeDataType"),
        "a nullable flag as text": ({"nullable": "false"}, "nullable flag"),
        "a name that is no text": ({"fieldPath": 3}, "fieldPath"),
        "two type classes": (
            {
                "type": {
                    "type": {
                        "com.linkedin.schema.StringType": {},
                        "com.linkedin.schema.NumberType": {},
                    }
                }
            },
            "type",
        ),
        "a type without a class": ({"type": {"type": {}}}, "type"),
        "a type class without a name": ({"type": {"type": {"": {}}}}, "type"),
    }
    for what, (facts, missing) in cases.items():
      with self.subTest(what=what):
        with self.assertRaisesRegex(
            sql_common.MalformedSchemaError, f"has no {missing}$"
        ):
          _schema({**_column("a"), **facts})

  def test_schema_without_a_list_of_columns_is_malformed(self):
    for datahub_fields in (None, {}, "id"):
      with self.subTest(datahub_fields=datahub_fields):
        with self.assertRaisesRegex(
            sql_common.MalformedSchemaError, "has no list of columns"
        ):
          sql_common.build_schema(datahub_fields, _THREE_LEVELS)

  def test_column_that_is_no_object_is_malformed(self):
    with self.assertRaisesRegex(
        sql_common.MalformedSchemaError,
        "^column 1 of the schema is not a JSON object$",
    ):
      sql_common.build_schema(["id"], _THREE_LEVELS)


_PRODUCTS = (
    "urn:li:dataset:(urn:li:dataPlatform:fakesql,shop-prod.shop.products,PROD)"
)


def _foreign_key(
    name: str | None = "fk_orders_sku",
    own: Sequence[str] = ("sku",),
    referenced: Sequence[str] = ("sku",),
    source: str = _TABLE,
    target: str = _PRODUCTS,
) -> dict[str, Any]:
  """Returns a foreign key as the extractor writes it.

  Args:
    name: The name of the constraint. None: the extractor writes no name.
    own: The columns of the table, as the URN of a column has them.
    referenced: The columns that they refer to, written in the same way.
    source: URN of the dataset that has the key.
    target: URN of the dataset that the key refers to.
  """
  key: dict[str, Any] = {
      "foreignFields": [
          f"urn:li:schemaField:({target},{column})" for column in referenced
      ],
      "sourceFields": [
          f"urn:li:schemaField:({source},{column})" for column in own
      ],
      "foreignDataset": target,
  }
  if name is not None:
    key["name"] = name
  return key


def _orders(
    keys: Any, columns: Sequence[Mapping[str, Any]] | None = None
) -> model.Entity:
  """Returns the table `orders` with foreign keys."""
  if columns is None:
    columns = [_column("id", isPartOfKey=True), _column("sku", "CHAR(12)")]
  return _dataset(schemaMetadata={"fields": list(columns), "foreignKeys": keys})


def _products(*names: str) -> model.Entity:
  """Returns the table `products` with the columns of the given names."""
  columns = [_column(name, "CHAR(12)") for name in names or ("sku",)]
  return _dataset(_PRODUCTS, "products", columns=columns)


def _orders_object(*entities: model.Entity) -> model.SourceObject:
  """Converts the entities and returns the table `orders`."""
  conversion = sql_common.convert([_container(), *entities], _WITH_KEYS)
  if conversion.problems:
    raise AssertionError(f"problems: {conversion.problems}")
  return _by_urn(conversion)[_TABLE]


class PrimaryKeyTest(unittest.TestCase):

  def test_columns_that_the_extractor_marks_are_the_key_in_column_order(self):
    schema = _schema(
        _column("order_id", isPartOfKey=True),
        _column("note", "TEXT", "StringType", nullable=True),
        _column("line_no", isPartOfKey=True),
        rules=_WITH_KEYS,
    )

    self.assertEqual(schema.primary_key, ("order_id", "line_no"))

  def test_no_marked_column_gives_no_key(self):
    for column in (_column("id"), _without_key_flag(_column("id"))):
      with self.subTest(column=column):
        self.assertEqual(_schema(column, rules=_WITH_KEYS).primary_key, ())

  def test_key_with_a_column_that_is_left_out_is_not_written_in_part(self):
    conversion = sql_common.convert(
        [
            _container(),
            _dataset(
                columns=[
                    _column("tenant@id", isPartOfKey=True),
                    _column("id", isPartOfKey=True),
                ]
            ),
        ],
        _WITH_KEYS,
    )

    _, table = conversion.objects
    self.assertEqual(table.schema.primary_key, ())
    self.assertEqual(table.schema.omitted_paths, ("tenant@id",))
    self.assertEqual(table.properties, {"primary_key_omitted": "true"})

  def test_left_out_column_that_is_not_in_the_key_keeps_the_key(self):
    conversion = sql_common.convert(
        [
            _container(),
            _dataset(
                columns=[
                    _column("id", isPartOfKey=True),
                    _column("user@domain"),
                ]
            ),
        ],
        _WITH_KEYS,
    )

    _, table = conversion.objects
    self.assertEqual(table.schema.primary_key, ("id",))
    self.assertEqual(table.properties, {})

  def test_key_flag_that_is_not_a_boolean_is_a_problem(self):
    message = _problem(
        [_container(), _dataset(columns=[_column("id", isPartOfKey="yes")])],
        _TABLE,
        _WITH_KEYS,
    )

    self.assertEqual(
        message, "column 1 of the schema has a key flag that is not a boolean"
    )


def _without_key_flag(column: dict[str, Any]) -> dict[str, Any]:
  return {k: v for k, v in column.items() if k != "isPartOfKey"}


class ForeignKeyTest(unittest.TestCase):

  def test_key_refers_to_the_object_of_the_other_table(self):
    orders = _orders_object(_orders([_foreign_key()]), _products())

    self.assertEqual(
        orders.schema.foreign_keys,
        (
            model.ForeignKey(
                referenced_urn=_PRODUCTS,
                columns=(("sku", "sku"),),
                name="fk_orders_sku",
            ),
        ),
    )
    self.assertEqual(orders.schema.primary_key, ("id",))
    self.assertEqual(orders.properties, {})

  def test_table_that_is_converted_before_the_table_it_refers_to(self):
    first = _orders_object(_orders([_foreign_key()]), _products())
    second = _orders_object(_products(), _orders([_foreign_key()]))

    self.assertEqual(first.schema.foreign_keys, second.schema.foreign_keys)

  def test_columns_are_paired_in_the_order_of_the_key(self):
    columns = [_column("b"), _column("a")]
    key = _foreign_key(own=("a", "b"), referenced=("x", "y"))

    orders = _orders_object(_orders([key], columns), _products("y", "x"))

    self.assertEqual(
        orders.schema.foreign_keys[0].columns, (("a", "x"), ("b", "y"))
    )

  def test_key_with_more_columns_than_the_rules_allow_is_left_out(self):
    rules = dataclasses.replace(_WITH_KEYS, max_foreign_key_columns=1)
    columns = [_column("id"), _column("sku"), _column("line_no")]
    keys = [
        _foreign_key("fk_line", ("sku", "line_no"), ("sku", "line_no")),
        _foreign_key(),
    ]

    conversion = sql_common.convert(
        [_container(), _orders(keys, columns), _products("sku", "line_no")],
        rules,
    )

    self.assertEqual(conversion.problems, ())
    orders = _by_urn(conversion)[_TABLE]
    self.assertEqual(
        [key.name for key in orders.schema.foreign_keys], ["fk_orders_sku"]
    )
    self.assertEqual(orders.properties, {"foreign_keys_omitted": "1 (fk_line)"})

  def test_key_without_a_name(self):
    orders = _orders_object(_orders([_foreign_key(name=None)]), _products())

    self.assertIsNone(orders.schema.foreign_keys[0].name)

  def test_key_of_a_table_that_refers_to_itself(self):
    key = _foreign_key("fk_parent", ("sku",), ("id",), target=_TABLE)

    orders = _orders_object(_orders([key]))

    self.assertEqual(
        orders.schema.foreign_keys,
        (model.ForeignKey(_TABLE, (("sku", "id"),), "fk_parent"),),
    )

  def test_table_without_keys_and_view_have_none(self):
    conversion = sql_common.convert(
        [
            _container(),
            _dataset(),
            _dataset(_VIEW, "open_orders", sub_type="View"),
            _orders_like_with_empty_keys(),
        ],
        _WITH_KEYS,
    )

    for obj in conversion.objects[1:]:
      with self.subTest(name=obj.name):
        self.assertEqual(obj.schema.foreign_keys, ())
        self.assertEqual(obj.properties, {})

  def test_key_to_a_table_that_is_not_in_the_output_is_left_out(self):
    # The recipe filters `products` out.
    orders = _orders_object(_orders([_foreign_key()]))

    self.assertEqual(orders.schema.foreign_keys, ())
    self.assertEqual(
        orders.properties, {"foreign_keys_omitted": "1 (fk_orders_sku)"}
    )

  def test_key_to_a_table_in_a_system_database_is_left_out(self):
    rules = sql_common.Rules(
        dialect="FakeSQL",
        container_kinds={"Database": sql_common.DATABASE_KIND},
        system_containers={database.DATABASE: frozenset({"mysql"})},
        keys=True,
    )
    system = "urn:li:container:9f9f"
    conversion = sql_common.convert(
        [
            _container(),
            _container(system, "mysql"),
            _orders([_foreign_key()]),
            _dataset(_PRODUCTS, "products", parent=system),
        ],
        rules,
    )

    orders = _by_urn(conversion)[_TABLE]
    self.assertEqual(orders.schema.foreign_keys, ())
    self.assertEqual(
        orders.properties, {"foreign_keys_omitted": "1 (fk_orders_sku)"}
    )

  def test_key_with_a_column_that_is_left_out_is_left_out(self):
    cases = {
        "own column": (
            _orders(
                [_foreign_key(own=("sku@v1",))],
                [_column("id"), _column("sku@v1")],
            ),
            _products(),
        ),
        "referenced column": (
            _orders([_foreign_key(referenced=("sku*",))]),
            _products("sku*", "name"),
        ),
        "column that the other table does not have": (
            _orders([_foreign_key(referenced=("code",))]),
            _products(),
        ),
    }
    for what, entities in cases.items():
      with self.subTest(what=what):
        orders = _orders_object(*entities)

        self.assertEqual(orders.schema.foreign_keys, ())
        self.assertEqual(
            orders.properties, {"foreign_keys_omitted": "1 (fk_orders_sku)"}
        )

  def test_kept_and_omitted_keys_of_one_table(self):
    columns = [_column("id"), _column("sku"), _column("customer_id")]
    customers = (
        "urn:li:dataset:(urn:li:dataPlatform:fakesql,shop-prod.crm.customers,"
        "PROD)"
    )
    keys = [
        _foreign_key(
            "fk_customer", ("customer_id",), ("id",), target=customers
        ),
        _foreign_key(),
        _foreign_key("fk_gone", ("id",), ("id",), target=customers),
    ]

    orders = _orders_object(_orders(keys, columns), _products())

    self.assertEqual(
        [key.name for key in orders.schema.foreign_keys], ["fk_orders_sku"]
    )
    self.assertEqual(
        orders.properties, {"foreign_keys_omitted": "2 (fk_customer, fk_gone)"}
    )

  def test_omitted_key_without_a_name_is_counted_only(self):
    keys = [_foreign_key(name=None), _foreign_key("fk_b")]

    orders = _orders_object(_orders(keys))

    self.assertEqual(orders.properties, {"foreign_keys_omitted": "2"})

  def test_column_name_with_a_character_that_the_extractor_encodes(self):
    # The extractor writes `,`, `(` and `)` of a column name in the URN of
    # the column as %2C, %28 and %29.
    columns = [_column("id"), _column("sku,(v2)")]
    key = _foreign_key(own=("sku%2C%28v2%29",), referenced=("sku",))

    orders = _orders_object(_orders([key], columns), _products())

    self.assertEqual(
        orders.schema.foreign_keys[0].columns, (("sku,(v2)", "sku"),)
    )

  def test_columns_that_the_extractor_writes_alike_are_not_guessed(self):
    columns = [_column("id"), _column("a,b"), _column("a%2Cb")]
    key = _foreign_key(own=("a%2Cb",), referenced=("sku",))

    orders = _orders_object(_orders([key], columns), _products())

    self.assertEqual(orders.schema.foreign_keys, ())
    self.assertEqual(
        orders.properties, {"foreign_keys_omitted": "1 (fk_orders_sku)"}
    )

  def test_keys_that_are_not_in_the_form_of_the_extractor_are_a_problem(self):
    other = _PRODUCTS.replace("products", "other")
    no_dataset = _foreign_key()
    del no_dataset["foreignDataset"]
    cases = {
        "the foreign keys of the schema are not a list": {"name": "fk"},
        "foreign key 1 of the schema is not a JSON object": ["fk"],
        "foreign key 1 of the schema names no dataset": [no_dataset],
        "foreign key 1 of the schema has no columns": [
            _foreign_key(own=(), referenced=())
        ],
        "foreign key 2 of the schema has 2 columns that refer to 1 columns": [
            _foreign_key(),
            _foreign_key(own=("id", "sku"), referenced=("sku",)),
        ],
        (
            "foreign key 1 of the schema names a column that is not a column"
            f" of {_TABLE}"
        ): [_foreign_key(source=other)],
        (
            "foreign key 1 of the schema names a column that is not a column"
            f" of {_PRODUCTS}"
        ): [{
            **_foreign_key(),
            "foreignFields": [f"urn:li:schemaField:({other},sku)"],
        }],
    }
    for message, keys in cases.items():
      with self.subTest(message=message):
        self.assertEqual(
            _problem(
                [_container(), _orders(keys), _products()], _TABLE, _WITH_KEYS
            ),
            message,
        )

  def test_keys_reach_the_import_file(self):
    items = _items_by_id(
        _KEYS_PROFILE,
        [_container(), _orders([_foreign_key()]), _products()],
    )
    entries = {entry_id: item["entry"] for entry_id, item in items.items()}

    self.assertEqual(
        entries["instance/shop-prod/databases/shop/tables/orders"]["aspects"][
            _SCHEMA_KEY
        ]["data"],
        {
            "fields": [
                {
                    "name": "id",
                    "dataType": "INTEGER(11)",
                    "metadataType": "NUMBER",
                    "mode": "REQUIRED",
                },
                {
                    "name": "sku",
                    "dataType": "CHAR(12)",
                    "metadataType": "NUMBER",
                    "mode": "REQUIRED",
                },
            ],
            "primaryKey": {"fields": ["id"]},
            "foreignKeys": [{
                "name": "fk_orders_sku",
                "referencedTable": (
                    f"projects/{testing_support.PROJECT_NUMBER}/locations"
                    "/us-central1/entryGroups/fakesql-shop-prod/entries"
                    "/instance/shop-prod/databases/shop/tables/products"
                ),
                "fieldMappings": [{"field": "sku", "referencedField": "sku"}],
            }],
        },
    )
    self.assertNotIn(
        "primaryKey",
        entries["instance/shop-prod/databases/shop/tables/products"]["aspects"][
            _SCHEMA_KEY
        ]["data"],
    )


def _orders_like_with_empty_keys() -> model.Entity:
  """Returns a table whose list of foreign keys is empty."""
  return _dataset(
      _PRODUCTS,
      "products",
      schemaMetadata={"fields": [_column()], "foreignKeys": []},
  )


class WithoutKeysTest(unittest.TestCase):
  """Rules that do not ask for keys: the default."""

  def test_keys_of_the_extractor_are_not_in_the_schema(self):
    conversion = sql_common.convert(
        [_container(), _orders([_foreign_key()]), _products()], _THREE_LEVELS
    )

    self.assertFalse(conversion.problems)
    orders = _by_urn(conversion)[_TABLE]
    self.assertEqual(orders.schema.primary_key, ())
    self.assertEqual(orders.schema.foreign_keys, ())
    self.assertEqual(orders.properties, {})

  def test_keys_that_cannot_be_written_leave_no_property(self):
    tables = {
        # With keys, this table has `primary_key_omitted`.
        "primary key": _dataset(
            columns=[_column("tenant@id", isPartOfKey=True), _column("id")]
        ),
        # With keys, this one has `foreign_keys_omitted`: `products` is absent.
        "foreign key": _orders([_foreign_key()]),
    }
    for what, table in tables.items():
      with self.subTest(what=what):
        conversion = sql_common.convert([_container(), table], _THREE_LEVELS)

        self.assertFalse(conversion.problems)
        self.assertEqual(_by_urn(conversion)[_TABLE].properties, {})

  def test_keys_in_another_form_are_not_read(self):
    columns = [_column("id", isPartOfKey="yes")]
    conversion = sql_common.convert(
        [_container(), _orders("not a list", columns)], _THREE_LEVELS
    )

    self.assertFalse(conversion.problems)


class _FakeSqlProfile(model.Profile):
  """A profile of a SQL source that maps its entities with the module."""

  source_type = "fakesql"
  platform = _PLATFORM
  category = database.MAPPING
  entry_source_system = "FAKESQL"
  properties_system = "FAKESQL"
  fqn_system = "fakesql"
  key_setting = "platform_instance"
  recipe_settings = ("platform_instance",)
  recipe_rules = sql_common.RECIPE_RULES
  normal_warnings = ()
  aspects_read = sql_common.ASPECTS_READ

  def __init__(self, rules: sql_common.Rules, levels: tuple[str, ...]):
    self._rules = rules
    self.levels = levels

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    return model.SourceObject(
        level=database.INSTANCE, name=key, native_type="SERVER", properties={}
    )

  def convert(
      self, entity_list: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    return sql_common.convert(entity_list, self._rules)


_THREE_LEVEL_PROFILE = _FakeSqlProfile(
    _THREE_LEVELS,
    (database.INSTANCE, database.DATABASE, database.TABLE, database.VIEW),
)
_FOUR_LEVEL_PROFILE = _FakeSqlProfile(_FOUR_LEVELS, None)
_KEYS_PROFILE = _FakeSqlProfile(_WITH_KEYS, _THREE_LEVEL_PROFILE.levels)


def _converted(
    profile: _FakeSqlProfile, entity_list: Sequence[model.Entity]
) -> convert_lib.Converted:
  output = entities_lib.DatahubOutput(
      entities=tuple(entity_list),
      records=len(entity_list),
      repeated_aspects=0,
      run_id=None,
      last_observed_ms=None,
  )
  return convert_lib.convert(profile, _KEY, {}, output, allow_empty=False)


def _items_by_id(
    profile: _FakeSqlProfile, entity_list: Sequence[model.Entity]
) -> dict[str, Any]:
  items = import_items.build(profile, _converted(profile, entity_list), _TARGET)
  return {
      import_items.entry_id_from_name(item["entry"]["name"]): item
      for item in items
  }


class CoreTest(unittest.TestCase):
  """The objects of the module pass the checks of the core."""

  def test_three_levels(self):
    by_id = _items_by_id(
        _THREE_LEVEL_PROFILE,
        [
            _container(),
            _dataset(
                datasetProperties={
                    "name": "orders",
                    "description": "Placed orders.",
                }
            ),
            _dataset(_VIEW, "open_orders", sub_type="View"),
        ],
    )

    self.assertEqual(
        list(by_id),
        [
            "instance/shop-prod",
            "instance/shop-prod/databases/shop",
            "instance/shop-prod/databases/shop/tables/orders",
            "instance/shop-prod/databases/shop/views/open_orders",
        ],
    )
    table = by_id["instance/shop-prod/databases/shop/tables/orders"]["entry"]
    self.assertEqual(
        table["entryType"],
        "projects/dataplex-connector-types/locations/global/entryTypes/"
        "database-table",
    )
    self.assertEqual(
        table["fullyQualifiedName"], "fakesql:shop-prod.shop.orders"
    )
    self.assertEqual(table["entrySource"]["description"], "Placed orders.")
    self.assertEqual(
        table["aspects"][_SQL_ACCESS_KEY], {"data": {"dialect": "FakeSQL"}}
    )
    self.assertEqual(
        table["aspects"][_SCHEMA_KEY],
        {
            "data": {
                "fields": [{
                    "name": "id",
                    "dataType": "INTEGER(11)",
                    "metadataType": "NUMBER",
                    "mode": "REQUIRED",
                }]
            }
        },
    )
    self.assertEqual(
        table["aspects"][_PROPERTIES_KEY],
        {
            "data": {
                "system": "FAKESQL",
                "nativeType": "TABLE",
                "properties": {"schema_fields_omitted": "0"},
            }
        },
    )
    view = by_id["instance/shop-prod/databases/shop/views/open_orders"]["entry"]
    self.assertEqual(
        view["fullyQualifiedName"], "fakesql:shop-prod.shop.open_orders"
    )
    self.assertIn(_SQL_ACCESS_KEY, view["aspects"])
    db = by_id["instance/shop-prod/databases/shop"]["entry"]
    self.assertNotIn(_SQL_ACCESS_KEY, db["aspects"])

  def test_four_levels(self):
    by_id = _items_by_id(
        _FOUR_LEVEL_PROFILE,
        [
            _container(),
            _container(_SCHEMA, "public", "Schema", parent=_DATABASE),
            _dataset(parent=_SCHEMA),
        ],
    )

    self.assertEqual(
        list(by_id),
        [
            "instance/shop-prod",
            "instance/shop-prod/databases/shop",
            "instance/shop-prod/databases/shop/schemas/public",
            "instance/shop-prod/databases/shop/schemas/public/tables/orders",
        ],
    )
    table = by_id[
        "instance/shop-prod/databases/shop/schemas/public/tables/orders"
    ]["entry"]
    self.assertEqual(
        table["fullyQualifiedName"], "fakesql:shop-prod.shop.public.orders"
    )
    self.assertIn(_SQL_ACCESS_KEY, table["aspects"])

  def test_skipped_entities_are_counted_by_rule(self):
    profile = _FakeSqlProfile(
        sql_common.Rules(
            dialect="FakeSQL",
            container_kinds={"Database": sql_common.DATABASE_KIND},
            system_containers={database.DATABASE: frozenset({"mysql"})},
        ),
        (database.INSTANCE, database.DATABASE, database.TABLE, database.VIEW),
    )
    mysql = "urn:li:container:5a"

    converted = _converted(
        profile,
        [
            _container(),
            _dataset(),
            _container(mysql, "mysql"),
            _dataset("urn:li:dataset:u", "user", parent=mysql),
            _dataset("urn:li:dataset:db", "db", parent=mysql),
        ],
    )

    self.assertEqual(
        dict(converted.skipped_by_rule),
        {"system database": 1, "object in a system database": 2},
    )

  def test_long_description_is_left_out_and_counted(self):
    # MariaDB takes table comments of up to 2,048 characters.
    comment = "x" * 2048

    by_id = _items_by_id(
        _THREE_LEVEL_PROFILE,
        [
            _container(),
            _dataset(
                datasetProperties={"name": "orders", "description": comment}
            ),
        ],
    )

    table = by_id["instance/shop-prod/databases/shop/tables/orders"]["entry"]
    self.assertNotIn("description", table["entrySource"])
    self.assertEqual(
        table["aspects"][_PROPERTIES_KEY]["data"]["properties"],
        {"description_omitted_chars": "2048", "schema_fields_omitted": "0"},
    )

  def test_problems_stop_the_run(self):
    with self.assertRaisesRegex(
        errors.RefusalError, "1 entities that the fakesql profile cannot map"
    ):
      _converted(
          _THREE_LEVEL_PROFILE,
          [_container(), _without(_dataset(), "schemaMetadata")],
      )


def _recipe(**settings: Any) -> dict[str, Any]:
  """Returns a recipe of the fake source that passes the shared rules."""
  config = {"platform_instance": _KEY, "include_view_lineage": False}
  config.update(settings)
  return {"source": {"type": "fakesql", "config": config}}


class RecipeRulesTest(unittest.TestCase):

  _PROFILES = types.MappingProxyType({"fakesql": _THREE_LEVEL_PROFILE})

  def assert_refused(self, recipe: Mapping[str, Any], pattern: str) -> None:
    with self.assertRaisesRegex(errors.RefusalError, pattern):
      recipe_lib.check(recipe, self._PROFILES)

  def test_recipe_without_lineage_passes(self):
    recipe_lib.check(_recipe(), self._PROFILES)

  def test_view_lineage_must_be_off(self):
    self.assert_refused(
        _recipe(include_view_lineage=True),
        r"source\.config\.include_view_lineage is True \(the connector"
        r" imports no lineage, .*\)\. Set it to one of: False\.",
    )

  def test_view_lineage_must_be_set(self):
    recipe = _recipe()
    del recipe["source"]["config"]["include_view_lineage"]

    self.assert_refused(
        recipe,
        r"The recipe does not set source\.config\.include_view_lineage",
    )

  def test_settings_that_must_stay_off(self):
    cases = {
        "profiling": {"profiling": {"enabled": True}},
        "classification": {"classification": {"enabled": True}},
        "convert_urns_to_lowercase": {"convert_urns_to_lowercase": True},
    }
    for setting, values in cases.items():
      with self.subTest(setting=setting):
        self.assert_refused(
            _recipe(**values), rf"source\.config\.{setting}.* is True"
        )

  def test_settings_that_are_off_pass(self):
    recipe = _recipe(
        profiling={"enabled": False},
        classification={"enabled": False},
        convert_urns_to_lowercase=False,
        include_view_column_lineage=False,
    )

    recipe_lib.check(recipe, self._PROFILES)

  def test_domain_is_refused(self):
    self.assert_refused(
        _recipe(domain={"urn:li:domain:sales": {"allow": [".*"]}}),
        r"The recipe sets source\.config\.domain \(domain assignments are not"
        r" imported to Knowledge Catalog\)\. Remove the setting\.",
    )


if __name__ == "__main__":
  unittest.main()
