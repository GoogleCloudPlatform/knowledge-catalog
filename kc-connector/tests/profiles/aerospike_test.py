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

"""Tests of the Aerospike profile.

They cover its mapping, the schema it builds, its recipe rules, the warnings it
accepts and the redaction with its settings.

The golden tests convert DataHub output that was recorded from a real
Aerospike with acryl-datahub 1.7.0.17 and compare the import file byte for
byte: all sets with `infer_schema_depth: 1`, and four of the sets with
`infer_schema_depth: 2`, at which the keys of maps are fields.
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
from kc_connector.profiles import aerospike
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_AEROSPIKE_OUTPUT = (
    testing_support.TESTDATA / "aerospike" / "datahub_output.json"
)
_AEROSPIKE_GOLDEN = (
    testing_support.TESTDATA / "aerospike" / "kc_import.golden.jsonl"
)
# Four sets of the same Aerospike, recorded with `infer_schema_depth: 2`.
_AEROSPIKE_DEPTH2_OUTPUT = (
    testing_support.TESTDATA / "aerospike" / "datahub_output_depth2.json"
)
_AEROSPIKE_DEPTH2_GOLDEN = (
    testing_support.TESTDATA / "aerospike" / "kc_import_depth2.golden.jsonl"
)
_AEROSPIKE_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "aerospike",
        "config": {
            "hosts": [["aerospike-node.example.com", 3000]],
            "platform_instance": "app-prod",
            "env": "PROD",
            "infer_schema_depth": 1,
            "schema_sampling_size": 1000,
            "max_schema_size": 300,
            "ignore_empty_sets": False,
            "include_xdr": False,
            "stateful_ingestion": {"enabled": False},
        },
    },
    "pipeline_name": "kc-aerospike-app-prod",
}
_PROFILE = aerospike.AerospikeProfile()
_PROFILES = profiles.by_source_type()
_SETTINGS = {
    "platform_instance": "app-prod",
    "infer_schema_depth": 1,
    "schema_sampling_size": 1000,
}
_CONTAINER = "urn:li:container:abc"
_DATASET = (
    "urn:li:dataset:(urn:li:dataPlatform:aerospike,app-prod.store.orders,PROD)"
)
_ENTRY_GROUP = gcp.EntryGroup(
    testing_support.PROJECT, "us-central1", "aerospike-app-prod"
)
# The two warnings of the run that was recorded at depth 1, as the extractor
# reported them. The depth warning has one context for each of the four sets
# that were cut: `customers`, `dup_path`, `map_keys` and `special_types`. Its
# "Schema Depth" is the number of the set's fields at every depth (11 for
# `customers`), and not a depth.
_DEPTH_WARNING = extraction.LogEntry(
    "Schema depth limit reached",
    "Truncating the collection schema because it has too many nested levels.",
    (
        "Schema Depth: 11, Configured threshold: 1",
        "Schema Depth: 4, Configured threshold: 1",
        "Schema Depth: 9, Configured threshold: 1",
        "Schema Depth: 11, Configured threshold: 1",
    ),
)
_SIZE_WARNING = extraction.LogEntry(
    "Too many schema fields",
    "Downsampling the collection schema because it has too many schema fields.",
    ("Schema Size: 322, Configured threshold: 300",),
)


def _aerospike_recipe() -> dict[str, Any]:
  return copy.deepcopy(dict(_AEROSPIKE_RECIPE))


def _aerospike_records() -> list[dict[str, Any]]:
  return testing_support.records_of(_AEROSPIKE_OUTPUT)


def _aerospike_depth2_records() -> list[dict[str, Any]]:
  return testing_support.records_of(_AEROSPIKE_DEPTH2_OUTPUT)


def _container(**aspects) -> model.Entity:
  aspects.setdefault("containerProperties", {"name": "store"})
  aspects.setdefault("subTypes", {"typeNames": ["Namespace"]})
  return model.Entity(_CONTAINER, "container", aspects)


def _dataset(**aspects) -> model.Entity:
  aspects.setdefault("datasetProperties", {"name": "orders"})
  aspects.setdefault("container", {"container": _CONTAINER})
  return model.Entity(_DATASET, "dataset", aspects)


def _field(path, native_type="string", nullable=False, type_class="StringType"):
  return {
      "fieldPath": path,
      "nullable": nullable,
      "nativeDataType": native_type,
      "type": {"type": {f"com.linkedin.schema.{type_class}": {}}},
  }


def _map(path):
  return _field(path, "map", type_class="RecordType")


def _convert(entity: model.Entity, settings=None) -> model.Conversion:
  return _PROFILE.convert([entity], _SETTINGS if settings is None else settings)


def _only_object(entity: model.Entity, settings=None) -> model.SourceObject:
  conversion = _convert(entity, settings)
  if conversion.problems or conversion.skipped:
    raise AssertionError(f"not mapped to an object: {conversion}")
  (obj,) = conversion.objects
  return obj


def _schema(*fields, depth=1) -> model.Schema:
  settings = {**_SETTINGS, "infer_schema_depth": depth}
  return _only_object(
      _dataset(schemaMetadata={"fields": list(fields)}), settings
  ).schema


def _names(fields) -> list[str]:
  return [field.name for field in fields]


def _tree(fields) -> list[tuple[Any, ...]]:
  """Returns fields as (name, type label, type class, mode, nested fields)."""
  return [
      (f.name, f.data_type, f.metadata_type, f.mode, _tree(f.fields))
      for f in fields
  ]


def _entries_by_id(output: pathlib.Path) -> dict[str, dict[str, Any]]:
  """Reads an import JSONL file and indexes entries by their entry ID."""
  entries: dict[str, dict[str, Any]] = {}
  for line in output.read_text(encoding="utf-8").splitlines():
    entry = json.loads(line)["entry"]
    entry_id = import_items.entry_id_from_name(entry["name"])
    if entry_id is None:
      raise AssertionError(f"unexpected entry name: {entry['name']!r}")
    entries[entry_id] = entry
  return entries


class TopLevelTest(unittest.TestCase):

  def test_cluster_from_the_recipe(self):
    top = _PROFILE.top_level("app-prod", _SETTINGS)

    self.assertEqual(
        top,
        model.SourceObject(
            level="instance",
            name="app-prod",
            native_type="CLUSTER",
            properties={},
        ),
    )


class ConvertTest(unittest.TestCase):

  def test_container_becomes_a_namespace(self):
    self.assertEqual(
        _only_object(_container()),
        model.SourceObject(
            level="database",
            name="store",
            native_type="NAMESPACE",
            properties={},
            urn=_CONTAINER,
        ),
    )

  def test_dataset_becomes_a_set_below_its_namespace(self):
    obj = _only_object(_dataset())

    self.assertEqual(obj.level, "schema")
    self.assertEqual(obj.name, "orders")
    self.assertEqual(obj.native_type, "SET")
    self.assertEqual(obj.parent_urn, _CONTAINER)
    self.assertIsNone(obj.schema)

  def test_set_name_with_dots_is_kept_whole(self):
    obj = _only_object(_dataset(datasetProperties={"name": "events.v2"}))

    self.assertEqual(obj.name, "events.v2")

  def test_set_without_a_sub_type_is_mapped(self):
    # The extractor writes no `subTypes` for a set.
    self.assertNotIn("subTypes", _dataset().aspects)

    self.assertEqual(_convert(_dataset()).problems, ())

  def test_entity_that_cannot_be_mapped_is_a_problem(self):
    cases = {
        "not known to come from": model.Entity("urn:li:chart:x", "chart", {}),
        "sub-types None": _container(subTypes={}),
        r"sub-types \['Database'\]": _container(
            subTypes={"typeNames": ["Database"]}
        ),
        "the namespace has no name": _container(containerProperties={}),
        "the set has no name": _dataset(datasetProperties={}),
        "names no namespace": _dataset(container={}),
    }
    for message, entity in cases.items():
      with self.subTest(message=message):
        conversion = _convert(entity)
        self.assertEqual(conversion.objects, ())
        self.assertEqual(len(conversion.problems), 1)
        self.assertEqual(conversion.problems[0].urn, entity.urn)
        self.assertRegex(conversion.problems[0].message, message)

  def test_name_that_the_extractor_did_not_keep_as_text_is_a_problem(self):
    # The extractor reads `2024` as a number and `true` as a boolean, and cuts
    # a name at `:` and `;`, which can leave nothing. With
    # `infer_schema_depth: 0` it reports no warning for such a set.
    cases = {
        "is 2024, which is not text": 2024,
        "is 7, which is not text": 7,
        "is True, which is not text": True,
        "is 1.5, which is not text": 1.5,
        "is empty": "",
    }
    for message, name in cases.items():
      for kind, entity in (
          ("namespace", _container(containerProperties={"name": name})),
          ("set", _dataset(datasetProperties={"name": name})),
      ):
        with self.subTest(name=name, kind=kind):
          conversion = _convert(entity, {"infer_schema_depth": 0})
          self.assertEqual(conversion.objects, ())
          self.assertEqual(len(conversion.problems), 1)
          self.assertRegex(
              conversion.problems[0].message,
              f"the name of the {kind} {message}",
          )

  def test_recorded_output_maps_without_problems(self):
    output = entities.parse(_aerospike_records())

    conversion = _PROFILE.convert(output.entities, _SETTINGS)

    self.assertEqual(conversion.problems, ())
    self.assertEqual(conversion.skipped, ())
    self.assertEqual(
        _names(conversion.objects),
        [
            "store",
            "café",
            "customers",
            "dol$",
            "dotted_bin",
            "dup_path",
            "empty_set",
            "events.v2",
            "map_keys",
            "mixed_types",
            "orders",
            "pct%",
            "pk_bin",
            "rejected_bins",
            "sl/ash",
            "special_types",
            "tilde~",
            "wide",
            "with space",
        ],
    )

  def test_output_recorded_at_depth_two_nests_the_keys_of_maps(self):
    # The expected fields are written by hand from the extractor's lists in
    # the recorded output, which for `customers` is: name, address.city,
    # address.geo, address, orders.id, orders.total, orders, tags, PK.
    output = entities.parse(_aerospike_depth2_records())

    conversion = _PROFILE.convert(
        output.entities, {**_SETTINGS, "infer_schema_depth": 2}
    )

    self.assertEqual(conversion.problems, ())
    self.assertEqual(conversion.skipped, ())
    namespace, *sets = conversion.objects
    self.assertEqual((namespace.level, namespace.name), ("database", "store"))
    schemas = {obj.name: obj.schema for obj in sets}
    self.assertEqual(
        list(schemas), ["customers", "dup_path", "map_keys", "special_types"]
    )
    key = ("PK", "mixed", "OTHER", "NULLABLE", [])
    self.assertEqual(
        _tree(schemas["customers"].fields),
        [
            key,
            (
                "address",
                "map",
                "STRUCT",
                "NULLABLE",
                [
                    ("city", "string", "STRING", "NULLABLE", []),
                    # The keys of `geo` are beyond the depth.
                    ("geo", "map", "STRUCT", "NULLABLE", []),
                ],
            ),
            ("name", "string", "STRING", "NULLABLE", []),
            (
                "orders",
                "list",
                "STRUCT",
                "REPEATED",
                [
                    ("id", "string", "STRING", "NULLABLE", []),
                    ("total", "double", "NUMBER", "NULLABLE", []),
                ],
            ),
            # A list of strings.
            ("tags", "list", "OTHER", "REPEATED", []),
        ],
    )
    # The set has the bin `a.b`, an integer, and the map bin `a`, whose key
    # `b` is a string. The extractor lists `a.b` once, as an integer, and the
    # map `a`: the key `b` of `a` gets the type of the bin.
    self.assertEqual(
        _tree(schemas["dup_path"].fields),
        [
            key,
            (
                "a",
                "map",
                "STRUCT",
                "NULLABLE",
                [("b", "integer", "NUMBER", "NULLABLE", [])],
            ),
        ],
    )
    # The map `m` has the keys 1, 2, ``, `*star`, `@at`, `a.b` and `plain`. The
    # extractor lists m.1, m.2, `m.`, m.*star, m.@at, m.a.b and m.plain. The
    # key `a.b` keeps its dot.
    self.assertEqual(
        _tree(schemas["map_keys"].fields),
        [
            key,
            (
                "m",
                "map",
                "STRUCT",
                "NULLABLE",
                [
                    ("1", "string", "STRING", "NULLABLE", []),
                    ("2", "string", "STRING", "NULLABLE", []),
                    ("a.b", "string", "STRING", "NULLABLE", []),
                    ("plain", "string", "STRING", "NULLABLE", []),
                ],
            ),
        ],
    )
    self.assertEqual(
        schemas["map_keys"].omitted_paths, ("m.", "m.*star", "m.@at")
    )
    self.assertEqual(
        _tree(schemas["special_types"].fields),
        [
            key,
            ("b_bytearray", "blob", "BYTES", "NULLABLE", []),
            ("b_bytes", "blob", "BYTES", "NULLABLE", []),
            ("flag", "boolean", "BOOLEAN", "NULLABLE", []),
            ("geo", "GeoJSON", "STRUCT", "NULLABLE", []),
            ("hll", "HyperLogLog", "BYTES", "NULLABLE", []),
            ("num", "integer", "NUMBER", "NULLABLE", []),
            (
                "ordered",
                "map",
                "STRUCT",
                "NULLABLE",
                [
                    ("k1", "integer", "NUMBER", "NULLABLE", []),
                    ("k2", "integer", "NUMBER", "NULLABLE", []),
                ],
            ),
            ("sometimes", "string", "STRING", "NULLABLE", []),
        ],
    )
    for name in ("customers", "dup_path", "special_types"):
      with self.subTest(name=name):
        self.assertEqual(schemas[name].omitted_paths, ())
    # Only `customers` has fields below the depth.
    self.assertEqual(
        {obj.name: obj.properties for obj in sets},
        {
            "customers": {
                "schema_source": "SAMPLED",
                "schema_sampling_size": "1000",
                "schema_inference_depth": "2",
                "schema_truncated": "True",
                "schema_total_depth": "3",
            },
            **{
                name: {
                    "schema_source": "SAMPLED",
                    "schema_sampling_size": "1000",
                    "schema_inference_depth": "2",
                }
                for name in ("dup_path", "map_keys", "special_types")
            },
        },
    )


class PropertiesTest(unittest.TestCase):

  def test_properties_of_a_set_without_a_schema(self):
    # What `infer_schema_depth: 0` gives.
    obj = _only_object(_dataset(), {**_SETTINGS, "infer_schema_depth": 0})

    self.assertEqual(
        obj.properties,
        {"schema_sampling_size": "1000", "schema_inference_depth": "0"},
    )

  def test_properties_of_a_set_with_a_schema(self):
    obj = _only_object(_dataset(schemaMetadata={"fields": []}))

    self.assertEqual(
        obj.properties,
        {
            "schema_source": "SAMPLED",
            "schema_sampling_size": "1000",
            "schema_inference_depth": "1",
        },
    )

  def test_properties_of_a_truncated_and_downsampled_set(self):
    obj = _only_object(
        _dataset(
            datasetProperties={
                "name": "orders",
                "customProperties": {
                    "schema.truncated": "True",
                    "schema.totalDepth": "3",
                    "schema.downsampled": "True",
                    "schema.totalFields": "322",
                },
            },
            schemaMetadata={"fields": []},
        )
    )

    self.assertEqual(
        obj.properties,
        {
            "schema_source": "SAMPLED",
            "schema_sampling_size": "1000",
            "schema_inference_depth": "1",
            "schema_truncated": "True",
            "schema_total_depth": "3",
            "schema_downsampled": "True",
            "schema_total_fields": "322",
        },
    )

  def test_schema_mark_values_are_passed_through_unchanged(self):
    for value in ("True", "False", "true"):
      with self.subTest(value=value):
        custom = {"schema.truncated": value, "schema.downsampled": value}
        obj = _only_object(
            _dataset(
                datasetProperties={
                    "name": "orders",
                    "customProperties": custom,
                },
                schemaMetadata={"fields": []},
            )
        )

        self.assertEqual(obj.properties["schema_truncated"], value)
        self.assertEqual(obj.properties["schema_downsampled"], value)

  def test_empty_and_non_string_schema_marks_are_omitted(self):
    for value in ("", None, True):
      with self.subTest(value=value):
        custom = {"schema.truncated": value, "schema.downsampled": value}
        obj = _only_object(
            _dataset(
                datasetProperties={
                    "name": "orders",
                    "customProperties": custom,
                },
                schemaMetadata={"fields": []},
            )
        )

        self.assertNotIn("schema_truncated", obj.properties)
        self.assertNotIn("schema_downsampled", obj.properties)

  def test_counts_of_one_node_are_not_properties(self):
    custom = {"record_count": "20", "data_used_bytes": "2560", "xdr_dcs": "dc"}
    obj = _only_object(
        _dataset(
            datasetProperties={"name": "orders", "customProperties": custom}
        ),
        settings={},
    )

    self.assertEqual(obj.properties, {})

  def test_custom_properties_of_another_form_are_not_read(self):
    obj = _only_object(
        _dataset(
            datasetProperties={"name": "orders", "customProperties": ["x"]},
            schemaMetadata={"fields": []},
        )
    )

    self.assertNotIn("schema_truncated", obj.properties)
    self.assertNotIn("schema_downsampled", obj.properties)

  def test_no_sampling_property_for_what_the_recipe_does_not_set(self):
    obj = _only_object(_dataset(), settings={})

    self.assertEqual(obj.properties, {})

  def test_sampling_size_without_a_limit(self):
    obj = _only_object(_dataset(), settings={"schema_sampling_size": None})

    self.assertEqual(obj.properties["schema_sampling_size"], "all")

  def test_namespace_has_no_properties(self):
    custom = {"namespace": "store", "env": "PROD"}
    obj = _only_object(
        _container(
            containerProperties={"name": "store", "customProperties": custom}
        )
    )

    self.assertEqual(obj.properties, {})


class SchemaTest(unittest.TestCase):

  def test_schema_of_an_empty_set(self):
    self.assertEqual(_schema(), model.Schema(()))

  def test_types(self):
    cases = {
        "string": "STRING",
        "integer": "NUMBER",
        "double": "NUMBER",
        "boolean": "BOOLEAN",
        "blob": "BYTES",
        "HyperLogLog": "BYTES",
        "map": "STRUCT",
        "GeoJSON": "STRUCT",
        "mixed": "OTHER",
        "null": "OTHER",
        "unknown": "OTHER",
        "a type of the future": "OTHER",
    }
    for native_type, metadata_type in cases.items():
      with self.subTest(native_type=native_type):
        (field,) = _schema(_field("f", native_type)).fields
        self.assertEqual(field.data_type, native_type)
        self.assertEqual(field.metadata_type, metadata_type)
        self.assertEqual(field.mode, "NULLABLE")
        self.assertEqual(field.annotations, {})

  def test_list_is_repeated_and_has_no_known_element_type(self):
    (tags,) = _schema(_field("tags", "list", type_class="ArrayType")).fields

    self.assertEqual((tags.metadata_type, tags.mode), ("OTHER", "REPEATED"))

  def test_key_field_is_never_required(self):
    # `nullable: false` only says that every sampled record had a stored key.
    for nullable in (False, True):
      with self.subTest(nullable=nullable):
        (key,) = _schema(_field("PK", nullable=nullable)).fields

        self.assertEqual((key.name, key.mode), ("PK", "NULLABLE"))

  def test_fields_are_in_the_order_of_their_names(self):
    schema = _schema(_field("n"), _field("PK"), _field("b"), _field("a"))

    self.assertEqual(_names(schema.fields), ["PK", "a", "b", "n"])

  def test_order_of_the_extractor_does_not_change_the_schema(self):
    # The fields of one set, as two runs on the same data listed them.
    start = ("b_bytes", "b_bytearray", "geo", "flag", "ordered", "num")
    one = (*start, "hll", "PK", "sometimes")
    other = (*start, "sometimes", "hll", "PK")

    schemas = [
        _schema(*(_field(path) for path in paths)) for paths in (one, other)
    ]

    self.assertEqual(schemas[0], schemas[1])
    self.assertEqual(_names(schemas[0].fields), sorted(one))

  def test_nested_fields_are_in_the_order_of_their_names(self):
    forward = (_map("m"), _field("m.a"), _field("m.b.c"), _field("m.b"))

    for fields in (forward, tuple(reversed(forward))):
      with self.subTest(first=fields[0]["fieldPath"]):
        (m,) = _schema(*fields, depth=2).fields

        self.assertEqual(_names(m.fields), ["a", "b", "b.c"])

  def test_bin_name_with_a_dot_is_kept_whole(self):
    (field,) = _schema(_field("a.b", "integer")).fields

    self.assertEqual(
        field,
        model.SchemaField(
            name="a.b",
            data_type="integer",
            metadata_type="NUMBER",
            mode="NULLABLE",
            annotations={},
        ),
    )

  def test_at_depth_one_a_bin_is_never_nested_below_a_map_bin(self):
    # The extractor lists bins only, so `a.b` is a bin and not the key `b` of
    # the map bin `a`. An absent setting is the extractor's default, 1.
    for settings in (_SETTINGS, {}):
      for parent_type in ("map", "list", "mixed"):
        with self.subTest(settings=settings, parent_type=parent_type):
          schema = _only_object(
              _dataset(
                  schemaMetadata={
                      "fields": [
                          _field("a.b", "integer"),
                          _field("a", parent_type),
                      ]
                  }
              ),
              settings,
          ).schema

          self.assertEqual(_names(schema.fields), ["a", "a.b"])
          self.assertEqual(schema.fields[0].fields, ())

  def test_at_depth_two_or_more_a_map_holds_its_keys(self):
    for depth in (2, 3, 10):
      with self.subTest(depth=depth):
        address, orders = _schema(
            _field("address.city"),
            _map("address"),
            _field("orders.id"),
            _field("orders", "list", type_class="ArrayType"),
            depth=depth,
        ).fields

        self.assertEqual(
            (address.name, address.metadata_type, address.mode),
            ("address", "STRUCT", "NULLABLE"),
        )
        self.assertEqual(_names(address.fields), ["city"])
        self.assertEqual(
            (orders.name, orders.metadata_type, orders.mode),
            ("orders", "STRUCT", "REPEATED"),
        )
        self.assertEqual(_names(orders.fields), ["id"])

  def test_at_depth_two_a_key_with_a_dot_keeps_its_name(self):
    (m,) = _schema(_map("m"), _field("m.a.b"), depth=2).fields

    self.assertEqual(_names(m.fields), ["a.b"])

  def test_at_depth_two_only_a_map_a_list_or_a_mixed_field_holds_fields(self):
    cases = {
        "map": True,
        "list": True,
        "mixed": True,
        "GeoJSON": False,
        "HyperLogLog": False,
        "blob": False,
        "string": False,
    }
    for native_type, holds_fields in cases.items():
      with self.subTest(native_type=native_type):
        schema = _schema(_field("a", native_type), _field("a.b"), depth=2)

        if holds_fields:
          (parent,) = schema.fields
          self.assertEqual(_names(parent.fields), ["b"])
          self.assertEqual(parent.metadata_type, "STRUCT")
        else:
          self.assertEqual(_names(schema.fields), ["a", "a.b"])
          self.assertEqual(schema.fields[0].fields, ())

  def test_fields_that_the_extractor_listed_at_depth_two(self):
    # As recorded with `infer_schema_depth: 2` for records with a map two
    # levels deep, a list of maps and a list of strings. The extractor lists a
    # field after the fields that it holds.
    schema = _schema(
        _field("name"),
        _field("address.city"),
        _map("address.geo"),
        _map("address"),
        _field("orders.id"),
        _field("orders.total", "double", type_class="NumberType"),
        _field("orders", "list", type_class="ArrayType"),
        _field("tags", "list", type_class="ArrayType"),
        _field("PK", "mixed", nullable=True, type_class="UnionType"),
        depth=2,
    )

    key, address, name, orders, tags = schema.fields
    self.assertEqual(
        [(f.name, f.metadata_type, f.mode) for f in schema.fields],
        [
            ("PK", "OTHER", "NULLABLE"),
            ("address", "STRUCT", "NULLABLE"),
            ("name", "STRING", "NULLABLE"),
            ("orders", "STRUCT", "REPEATED"),
            ("tags", "OTHER", "REPEATED"),
        ],
    )
    self.assertEqual(_names(address.fields), ["city", "geo"])
    # The fields of `geo` are beyond the depth.
    self.assertEqual(address.fields[1].metadata_type, "STRUCT")
    self.assertEqual(address.fields[1].fields, ())
    self.assertEqual(_names(orders.fields), ["id", "total"])
    self.assertEqual((key.fields, name.fields, tags.fields), ((), (), ()))
    self.assertEqual(schema.omitted_paths, ())

  def test_map_keys_that_the_extractor_listed_at_depth_two(self):
    # As recorded with `infer_schema_depth: 2` for a bin `m` that holds the
    # map {"p.q": 1, "r": {"s.t": 2}}.
    key, m = _schema(
        _field("m.p.q", "integer", type_class="NumberType"),
        _map("m.r"),
        _map("m"),
        _field("PK", "mixed", nullable=True, type_class="UnionType"),
        depth=2,
    ).fields

    self.assertEqual(key.name, "PK")
    self.assertEqual(_names(m.fields), ["p.q", "r"])
    self.assertEqual(m.fields[1].fields, ())

  def test_depth_that_is_no_whole_number_reads_bins_only(self):
    # The recipe check refuses such a depth; the profile nests nothing for it.
    for depth in ("2", True, None, 2.0):
      with self.subTest(depth=depth):
        schema = _schema(_map("a"), _field("a.b"), depth=depth)

        self.assertEqual(_names(schema.fields), ["a", "a.b"])

  def test_names_that_knowledge_catalog_rejects_are_left_out(self):
    schema = _schema(
        _field("good"), _field("@ver"), _field("*star"), _field("")
    )

    self.assertEqual(_names(schema.fields), ["good"])
    self.assertEqual(schema.omitted_paths, ("", "*star", "@ver"))

  def test_bin_name_that_ends_with_a_dot_is_kept(self):
    # As the recorded set `rejected_bins` has it.
    schema = _schema(_field("good"), _field("trail.", "integer"))

    self.assertEqual(_names(schema.fields), ["good", "trail."])
    self.assertEqual(schema.omitted_paths, ())

  def test_at_depth_two_names_that_the_extractor_does_not_tell_apart(self):
    # Each case is what the extractor was seen to list at depth 2. It lists a
    # path once, also if two fields of the set have that path.
    key = _field("PK", "mixed", nullable=True, type_class="UnionType")
    number = ("integer", "NUMBER", "NULLABLE", [])
    text = ("string", "STRING", "NULLABLE", [])

    def below(name, native_type, *fields):
      metadata_type = "STRUCT" if fields else "OTHER"
      return (name, native_type, metadata_type, "NULLABLE", list(fields))

    cases = {
        "the bin `a.b` next to the map bin `a` that has the key `c`": (
            (_field("a.c", "integer"), _map("a"), _field("a.b", "integer")),
            below("a", "map", ("b", *number), ("c", *number)),
        ),
        "the bins `a.b` and `a` with the key `b`, the bin `a.b` first": (
            (_field("a.b", "integer"), _map("a")),
            below("a", "map", ("b", *number)),
        ),
        "the bins `a.b` and `a` with the key `b`, the bin `a` first": (
            (_field("a.b", "string"), _map("a")),
            below("a", "map", ("b", *text)),
        ),
        "the keys `p.q` and `p`, a map, of the map bin `m`": (
            (_map("m.p"), _field("m.p.q", "integer"), _map("m")),
            below("m", "map", below("p", "map", ("q", *number))),
        ),
    }
    for what, (fields, expected) in cases.items():
      with self.subTest(what=what):
        schema = _schema(*fields, key, depth=2)

        self.assertEqual(_tree(schema.fields), [below("PK", "mixed"), expected])

  def test_at_depth_two_a_bin_named_like_a_field_of_the_key_is_nested(self):
    # Not recorded. `PK` is `mixed` if the records have no stored key, and a
    # `mixed` field can hold fields.
    key = _field("PK", "mixed", nullable=True, type_class="UnionType")

    for depth, expected in ((1, ["PK", "PK.x"]), (2, ["PK"])):
      with self.subTest(depth=depth):
        schema = _schema(_field("PK.x"), key, depth=depth)

        self.assertEqual(_names(schema.fields), expected)
    self.assertEqual(_names(schema.fields[0].fields), ["x"])

  def test_nothing_is_made_up_for_a_field_that_lacks_a_fact(self):
    good = _field("z")
    without_type = {k: v for k, v in _field("a").items() if k != "type"}
    cases = (
        ("no list of fields", {"fields": {"f": good}}),
        ("no list of fields", {}),
        ("field 2 .* is not a JSON object", {"fields": [good, "f"]}),
        ("field 2 .* has no fieldPath", {"fields": [good, {"fieldPath": 1}]}),
        # The position is the one in the extractor's list, in which `a` is
        # the second field, and not the one in the order of the names.
        ("field 2 .* has no type", {"fields": [good, without_type]}),
    )
    for message, schema_metadata in cases:
      with self.subTest(message=message, schema_metadata=schema_metadata):
        conversion = _convert(_dataset(schemaMetadata=schema_metadata))
        self.assertEqual(conversion.objects, ())
        self.assertEqual(len(conversion.problems), 1)
        self.assertRegex(conversion.problems[0].message, message)


class RecipeTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.recipe = _aerospike_recipe()
    self.config = self.recipe["source"]["config"]

  def assert_refused(self, message_pattern: str) -> errors.RefusalError:
    with self.assertRaisesRegex(errors.RefusalError, message_pattern) as raised:
      recipe_lib.check(self.recipe, _PROFILES)
    return raised.exception

  def test_recipe_of_the_golden_test_passes(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.profile.source_type, "aerospike")
    self.assertEqual(checked.key, "app-prod")

  def test_profile_gets_only_the_settings_it_names(self):
    self.config["username"] = "reader"
    self.config["password"] = "not-a-real-password"

    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(
        checked.settings,
        {
            "platform_instance": "app-prod",
            "infer_schema_depth": 1,
            "schema_sampling_size": 1000,
        },
    )

  def test_depth_of_zero_or_more_passes(self):
    for depth in (0, 1, 2, 50):
      with self.subTest(depth=depth):
        self.config["infer_schema_depth"] = depth

        checked = recipe_lib.check(self.recipe, _PROFILES)

        self.assertEqual(checked.settings["infer_schema_depth"], depth)

  def test_depth_that_the_recipe_does_not_set_passes(self):
    del self.config["infer_schema_depth"]

    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertNotIn("infer_schema_depth", checked.settings)

  def test_negative_depth_is_refused(self):
    for depth in (-1, -2, -100):
      with self.subTest(depth=depth):
        self.config["infer_schema_depth"] = depth

        self.assert_refused(
            rf"source\.config\.infer_schema_depth is {depth} \(the depth must"
            r" be a whole number of 0 or more: -1 lists nested fields without"
            r" a limit, and other negative values give empty schemas\)\. Set"
            r" it to a whole number that is 0 or more\."
        )

  def test_depth_that_is_no_whole_number_is_refused(self):
    for depth in (True, 1.5, None, "deep"):
      with self.subTest(depth=depth):
        self.config["infer_schema_depth"] = depth

        refusal = self.assert_refused(
            r"source\.config\.infer_schema_depth is .* \(the depth must be a"
            r" whole number of 0 or more: "
        )

        # The reason does not call such a value negative.
        self.assertNotIn("a negative depth", str(refusal))

  def test_depth_as_text_is_refused_with_a_hint(self):
    # What a depth filled in from an environment variable is read as.
    self.config["infer_schema_depth"] = "2"

    self.assert_refused(
        "source.config.infer_schema_depth is '2'.*The value is text, not a"
        " number"
    )

  def test_sampling_size_of_one_or_more_or_null_passes(self):
    for size in (1, 1000, 5_000_000, None):
      with self.subTest(size=size):
        self.config["schema_sampling_size"] = size

        checked = recipe_lib.check(self.recipe, _PROFILES)

        self.assertEqual(checked.settings["schema_sampling_size"], size)

  def test_sampling_size_that_the_recipe_does_not_set_passes(self):
    del self.config["schema_sampling_size"]

    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertNotIn("schema_sampling_size", checked.settings)

  def test_sampling_size_that_is_no_whole_number_of_one_or_more_is_refused(
      self,
  ):
    # The extractor refuses 0 and -5 itself. It takes `true` and `1000.0`,
    # which the property of a set would repeat as `True` and `1000.0`.
    for size in (0, -5, True, False, 1000.0, "all"):
      with self.subTest(size=size):
        self.config["schema_sampling_size"] = size

        self.assert_refused(
            rf"source\.config\.schema_sampling_size is {size!r} \(the number"
            r" of records to read must be a whole number of 1 or more; null,"
            r" written None in this message, reads every record\)\. Set it to"
            r" one of: None, or to a whole number that is 1 or more\."
        )

  def test_sampling_size_as_text_is_refused_with_a_hint(self):
    # What a size filled in from an environment variable is read as.
    self.config["schema_sampling_size"] = "1000"

    self.assert_refused(
        "source.config.schema_sampling_size is '1000'.*The value is text, not"
        " a number"
    )

  def test_other_name_of_a_setting_is_refused(self):
    cases = {
        "inferSchemaDepth": "infer_schema_depth",
        "schemaSamplingSize": "schema_sampling_size",
        "maxSchemaSize": "max_schema_size",
    }
    for alias, setting in cases.items():
      with self.subTest(alias=alias):
        recipe = _aerospike_recipe()
        config = recipe["source"]["config"]
        # Refused next to the snake_case name and without it.
        for with_setting in (True, False):
          if not with_setting:
            del config[setting]
          config[alias] = 1

          with self.assertRaisesRegex(
              errors.RefusalError,
              rf"The recipe sets source\.config\.{alias} \(use the name"
              rf" {setting}, which the recipe template uses\)\. Remove the"
              r" setting\.",
          ):
            recipe_lib.check(recipe, _PROFILES)

  def test_xdr_is_refused(self):
    self.config["include_xdr"] = True

    self.assert_refused(
        "source.config.include_xdr is True .*Set it to one of: False"
    )

  def test_xdr_setting_may_be_absent(self):
    del self.config["include_xdr"]

    recipe_lib.check(self.recipe, _PROFILES)

  def test_user_may_leave_out_empty_sets(self):
    self.config["ignore_empty_sets"] = True

    recipe_lib.check(self.recipe, _PROFILES)

  def test_connection_settings_are_kept_secret(self):
    self.config["username"] = "reader"
    self.config["password"] = "not-a-real-password"
    self.config["tls_enabled"] = True
    self.config["tls_cafile"] = "/etc/ssl/aerospike-ca.pem"
    self.config["tls_capath"] = "/etc/ssl/aerospike"

    secrets = redaction.secret_texts(self.recipe, _PROFILE)

    self.assertCountEqual(
        secrets,
        [
            "aerospike-node.example.com",
            "reader",
            "not-a-real-password",
            "/etc/ssl/aerospike-ca.pem",
            "/etc/ssl/aerospike",
        ],
    )

  def test_refusal_does_not_print_a_connection_setting(self):
    self.config["password"] = "not-a-real-password"
    self.config["include_xdr"] = True

    refusal = self.assert_refused("include_xdr")

    self.assertNotIn("not-a-real-password", str(refusal))
    self.assertNotIn("aerospike-node.example.com", str(refusal))


class RunTest(unittest.TestCase):
  """Whole runs on the recorded output, with stand-ins for what is outside."""

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.output = pathlib.Path(folder.name) / "kc_import.jsonl"
    self.lines: list[str] = []
    self.recipe = _aerospike_recipe()
    self.records = _aerospike_records()
    # See `_DEPTH_WARNING` for what the recorded run reported.
    self.warnings = [_DEPTH_WARNING, _SIZE_WARNING]

  def run_connector(
      self,
      entry_group: gcp.EntryGroup = _ENTRY_GROUP,
      *,
      allow_empty: bool = False,
  ) -> testing_support.FakeHttp:
    http = testing_support.google_cloud()
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=entry_group,
            output=self.output,
            allow_empty=allow_empty,
        ),
        testing_support.environment(
            self.recipe,
            testing_support.FakeDatahub(self.records, warnings=self.warnings),
            http,
            self.lines,
        ),
    )
    return http

  def assert_refused(self, message_pattern: str) -> errors.RefusalError:
    with self.assertRaisesRegex(errors.RefusalError, message_pattern) as raised:
      self.run_connector()
    self.assertFalse(self.output.exists())
    return raised.exception

  def test_entry_source_resources_use_project_prefixed_hierarchy_paths(self):
    self.run_connector()

    entries = _entries_by_id(self.output)
    prefix = "projects/example-project/instances/app-prod"
    self.assertIs(_PROFILE.resource_with_project, True)
    self.assertEqual(
        {
            entry_id: entry["entrySource"]["resource"]
            for entry_id, entry in entries.items()
        },
        {
            "instance/app-prod": prefix,
            "instance/app-prod/databases/store": f"{prefix}/databases/store",
            "instance/app-prod/databases/store/schemas/caf~C3~A9": (
                f"{prefix}/databases/store/schemas/café"
            ),
            "instance/app-prod/databases/store/schemas/customers": (
                f"{prefix}/databases/store/schemas/customers"
            ),
            "instance/app-prod/databases/store/schemas/dol~24": (
                f"{prefix}/databases/store/schemas/dol$"
            ),
            "instance/app-prod/databases/store/schemas/dotted_bin": (
                f"{prefix}/databases/store/schemas/dotted_bin"
            ),
            "instance/app-prod/databases/store/schemas/dup_path": (
                f"{prefix}/databases/store/schemas/dup_path"
            ),
            "instance/app-prod/databases/store/schemas/empty_set": (
                f"{prefix}/databases/store/schemas/empty_set"
            ),
            "instance/app-prod/databases/store/schemas/events.v2": (
                f"{prefix}/databases/store/schemas/events.v2"
            ),
            "instance/app-prod/databases/store/schemas/map_keys": (
                f"{prefix}/databases/store/schemas/map_keys"
            ),
            "instance/app-prod/databases/store/schemas/mixed_types": (
                f"{prefix}/databases/store/schemas/mixed_types"
            ),
            "instance/app-prod/databases/store/schemas/orders": (
                f"{prefix}/databases/store/schemas/orders"
            ),
            "instance/app-prod/databases/store/schemas/pct~25": (
                f"{prefix}/databases/store/schemas/pct%"
            ),
            "instance/app-prod/databases/store/schemas/pk_bin": (
                f"{prefix}/databases/store/schemas/pk_bin"
            ),
            "instance/app-prod/databases/store/schemas/rejected_bins": (
                f"{prefix}/databases/store/schemas/rejected_bins"
            ),
            "instance/app-prod/databases/store/schemas/sl~2Fash": (
                f"{prefix}/databases/store/schemas/sl/ash"
            ),
            "instance/app-prod/databases/store/schemas/special_types": (
                f"{prefix}/databases/store/schemas/special_types"
            ),
            "instance/app-prod/databases/store/schemas/tilde~7E": (
                f"{prefix}/databases/store/schemas/tilde~"
            ),
            "instance/app-prod/databases/store/schemas/wide": (
                f"{prefix}/databases/store/schemas/wide"
            ),
            "instance/app-prod/databases/store/schemas/with~20space": (
                f"{prefix}/databases/store/schemas/with space"
            ),
        },
    )
    self.assertEqual(
        entries["instance/app-prod/databases/store/schemas/orders"][
            "fullyQualifiedName"
        ],
        "aerospike:set:app-prod.store.orders",
    )

  def test_entry_source_resources_use_numeric_project_when_passed(self):
    numeric_group = gcp.EntryGroup(
        testing_support.PROJECT_NUMBER, "us-central1", "aerospike-app-prod"
    )
    http = self.run_connector(entry_group=numeric_group)

    self.assertEqual(http.sent("GET", "cloudresourcemanager"), [])
    entries = _entries_by_id(self.output)
    self.assertEqual(
        entries["instance/app-prod"]["entrySource"]["resource"],
        "projects/123456789012/instances/app-prod",
    )
    self.assertEqual(
        entries["instance/app-prod/databases/store"]["entrySource"]["resource"],
        "projects/123456789012/instances/app-prod/databases/store",
    )
    self.assertEqual(
        entries["instance/app-prod/databases/store/schemas/orders"][
            "entrySource"
        ]["resource"],
        "projects/123456789012/instances/app-prod/databases/store/schemas/"
        "orders",
    )

  def test_allow_empty_cluster_entry_uses_project_prefixed_resource(self):
    self.records = []
    self.warnings = []
    self.run_connector(allow_empty=True)

    entries = _entries_by_id(self.output)
    self.assertEqual(list(entries), ["instance/app-prod"])
    self.assertEqual(
        entries["instance/app-prod"]["entrySource"]["resource"],
        "projects/example-project/instances/app-prod",
    )

  def test_import_file_equals_the_golden_file(self):
    self.run_connector()

    self.assertEqual(
        self.output.read_bytes(), _AEROSPIKE_GOLDEN.read_bytes()
    )
    self.assertIn(
        "extractor output not used: 19 x browsePathsV2, 19 x status", self.lines
    )

  def test_other_field_order_gives_the_same_import_file(self):
    # The extractor does not list the fields of a set in the same order in
    # every run.
    for record in self.records:
      if record["aspectName"] == "schemaMetadata":
        record["aspect"]["json"]["fields"].reverse()

    self.run_connector()

    self.assertEqual(
        self.output.read_bytes(), _AEROSPIKE_GOLDEN.read_bytes()
    )

  def test_accepted_warnings_are_printed_with_what_they_mean(self):
    self.run_connector()

    printed = "\n".join(self.lines)
    self.assertIn(
        "extractor warning accepted as normal for this source: Schema depth"
        " limit reached: Truncating the collection schema because it has too"
        " many nested levels. (Schema Depth: 11, Configured threshold: 1). It"
        " means: a set has fields nested deeper than the recipe's"
        " infer_schema_depth",
        printed,
    )
    self.assertIn(
        "extractor warning accepted as normal for this source: Too many schema"
        " fields: Downsampling the collection schema because it has too many"
        " schema fields. (Schema Size: 322, Configured threshold: 300). It"
        " means: a set has more fields than the recipe's max_schema_size",
        printed,
    )

  def test_each_accepted_warning_is_accepted_on_its_own(self):
    for warning in (_DEPTH_WARNING, _SIZE_WARNING):
      with self.subTest(title=warning.title):
        self.warnings = [warning]

        self.run_connector()

        self.assertTrue(self.output.is_file())

  def test_any_other_warning_is_refused(self):
    cases = {
        "a set that the extractor dropped": extraction.LogEntry(
            None, "Failed to extract set", ("store.orders",)
        ),
        "a type that the extractor does not know": extraction.LogEntry(
            None, "unable to map type to metadata schema", ("store.orders",)
        ),
        "the depth message without its period": extraction.LogEntry(
            _DEPTH_WARNING.title, _DEPTH_WARNING.message.rstrip(".")
        ),
        "the size message without its period": extraction.LogEntry(
            _SIZE_WARNING.title, _SIZE_WARNING.message.rstrip(".")
        ),
        "the depth message without its title": extraction.LogEntry(
            None, _DEPTH_WARNING.message
        ),
        "replication settings that cannot be read": extraction.LogEntry(
            None, "Failed to retrieve XDR config from Aerospike"
        ),
    }
    for what, warning in cases.items():
      with self.subTest(what=what):
        self.warnings = [_DEPTH_WARNING, warning]

        self.assert_refused("warning that is not known to be harmless")

  def test_warning_that_quotes_the_host_is_printed_without_it(self):
    self.warnings = [
        extraction.LogEntry(
            None,
            "Failed to extract set",
            ("store.orders: timeout at aerospike-node.example.com:3000",),
        )
    ]

    refusal = self.assert_refused("warning that is not known to be harmless")

    text = "\n".join([str(refusal), *refusal.details, *self.lines])
    self.assertNotIn("aerospike-node.example.com", text)
    self.assertIn("timeout at ***:3000", text)

  def test_set_whose_name_reads_as_a_number_is_refused(self):
    # What the extractor wrote at `infer_schema_depth: 0` for a set named
    # `2024`: the set without its `datasetProperties`, and so without a name.
    # It also reported a failure, which the core refuses on its own; this run
    # has none, to show the profile's check.
    self.recipe["source"]["config"]["infer_schema_depth"] = 0
    self.warnings = []
    instance = testing_support.instance_aspect("aerospike", "app-prod")
    container = "urn:li:container:1a2b3c"
    dataset = (
        "urn:li:dataset:(urn:li:dataPlatform:aerospike,app-prod.t2.2024,PROD)"
    )
    self.records = [
        testing_support.record(
            container, "containerProperties", {"name": "t2"}
        ),
        testing_support.record(container, "dataPlatformInstance", instance),
        testing_support.record(
            container, "subTypes", {"typeNames": ["Namespace"]}
        ),
        testing_support.record(dataset, "dataPlatformInstance", instance),
        testing_support.record(dataset, "container", {"container": container}),
    ]

    refusal = self.assert_refused("that the aerospike profile cannot map")

    self.assertEqual(refusal.details, (f"{dataset}: the set has no name",))

  def test_empty_names_without_a_warning_are_refused(self):
    # What the extractor writes at `infer_schema_depth: 0` for a set whose
    # name has a `;`: a namespace and a set with empty names, and no warning.
    self.recipe["source"]["config"]["infer_schema_depth"] = 0
    self.warnings = []
    instance = testing_support.instance_aspect("aerospike", "app-prod")
    container = "urn:li:container:75f0f838dbbb81724ccbcd7140130adb"
    dataset = "urn:li:dataset:(urn:li:dataPlatform:aerospike,app-prod..,PROD)"
    self.records = [
        testing_support.record(container, "containerProperties", {"name": ""}),
        testing_support.record(container, "dataPlatformInstance", instance),
        testing_support.record(
            container, "subTypes", {"typeNames": ["Namespace"]}
        ),
        testing_support.record(dataset, "dataPlatformInstance", instance),
        testing_support.record(
            dataset,
            "datasetProperties",
            {"name": "", "customProperties": {"record_count": "0"}},
        ),
        testing_support.record(dataset, "container", {"container": container}),
    ]

    refusal = self.assert_refused("2 entities that the aerospike profile")

    self.assertEqual(
        refusal.details,
        (
            (
                f"{container}: the name of the namespace is empty; the"
                " extractor cuts a name at ':' and ';'"
            ),
            (
                f"{dataset}: the name of the set is empty; the extractor cuts a"
                " name at ':' and ';'"
            ),
        ),
    )

  def test_says_how_many_schema_fields_were_left_out(self):
    self.run_connector()

    self.assertIn(
        "schema fields left out, because Knowledge Catalog rejects their"
        " names or takes no more than 10,000 fields in one schema: 2",
        self.lines,
    )

  def test_without_a_schema_the_import_file_has_no_schema_aspect(self):
    # What `infer_schema_depth: 0` gives.
    self.recipe["source"]["config"]["infer_schema_depth"] = 0
    self.warnings = []
    self.records = [
        record
        for record in self.records
        if record["aspectName"] != "schemaMetadata"
    ]

    self.run_connector()

    text = self.output.read_text(encoding="utf-8")
    self.assertEqual(len(text.splitlines()), 20)
    self.assertNotIn("dataplex-types.global.schema", text)
    self.assertNotIn("schema_source", text)
    self.assertIn('"schema_inference_depth": "0"', text)


class DepthTwoRunTest(unittest.TestCase):
  """Whole runs on the output that was recorded at depth 2."""

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.output = pathlib.Path(folder.name) / "kc_import.jsonl"
    self.lines: list[str] = []
    self.recipe = _aerospike_recipe()
    self.recipe["source"]["config"]["infer_schema_depth"] = 2
    self.records = _aerospike_depth2_records()

  def run_connector(self) -> None:
    # The extractor cut the schema of `customers` at depth 2, which it
    # reports with the depth warning. The report of that run was not kept, so
    # the warning has no context here.
    warning = extraction.LogEntry(_DEPTH_WARNING.title, _DEPTH_WARNING.message)
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=_ENTRY_GROUP,
            output=self.output,
        ),
        testing_support.environment(
            self.recipe,
            testing_support.FakeDatahub(self.records, warnings=[warning]),
            testing_support.google_cloud(),
            self.lines,
        ),
    )

  def test_import_file_equals_the_golden_file(self):
    self.run_connector()

    self.assertEqual(
        self.output.read_bytes(),
        _AEROSPIKE_DEPTH2_GOLDEN.read_bytes(),
    )
    entries = _entries_by_id(self.output)
    prefix = "projects/example-project/instances/app-prod"
    self.assertEqual(
        {
            entry_id: entry["entrySource"]["resource"]
            for entry_id, entry in entries.items()
        },
        {
            "instance/app-prod": prefix,
            "instance/app-prod/databases/store": f"{prefix}/databases/store",
            "instance/app-prod/databases/store/schemas/customers": (
                f"{prefix}/databases/store/schemas/customers"
            ),
            "instance/app-prod/databases/store/schemas/dup_path": (
                f"{prefix}/databases/store/schemas/dup_path"
            ),
            "instance/app-prod/databases/store/schemas/map_keys": (
                f"{prefix}/databases/store/schemas/map_keys"
            ),
            "instance/app-prod/databases/store/schemas/special_types": (
                f"{prefix}/databases/store/schemas/special_types"
            ),
        },
    )
    self.assertIn(
        "extractor output not used: 5 x browsePathsV2, 5 x status", self.lines
    )
    # The keys ``, `*star` and `@at` of the map `m` in `map_keys`.
    self.assertIn(
        "schema fields left out, because Knowledge Catalog rejects their"
        " names or takes no more than 10,000 fields in one schema: 3",
        self.lines,
    )

  def test_other_field_order_gives_the_same_import_file(self):
    for record in self.records:
      if record["aspectName"] == "schemaMetadata":
        record["aspect"]["json"]["fields"].reverse()

    self.run_connector()

    self.assertEqual(
        self.output.read_bytes(),
        _AEROSPIKE_DEPTH2_GOLDEN.read_bytes(),
    )

  def test_golden_file_has_no_urn_and_no_name_of_the_extractor(self):
    # `convert_test.py` checks this for the file `kc_import.golden.jsonl` of
    # every source.
    text = _AEROSPIKE_DEPTH2_GOLDEN.read_text(encoding="utf-8")

    self.assertNotIn("datahub", text.lower())
    self.assertNotIn("urn:li:", text)


class AerospikeRecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "aerospike.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_the_recipe_check(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertEqual(checked.key, "app-prod")

  def test_template_sets_every_setting_the_profile_reads(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_sets_every_setting_that_a_rule_checks(self):
    for setting in (
        "infer_schema_depth",
        "schema_sampling_size",
        "include_xdr",
    ):
      with self.subTest(setting=setting):
        self.assertIn(setting, self.config)

  def test_template_sets_no_setting_under_a_name_that_a_rule_refuses(self):
    for alias in ("inferSchemaDepth", "schemaSamplingSize", "maxSchemaSize"):
      with self.subTest(alias=alias):
        self.assertNotIn(alias, self.config)

  def test_template_has_no_sink_no_transformers_and_no_credential(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertEqual(self.config["hosts"], [["${AEROSPIKE_HOST}", 4333]])
    self.assertEqual(self.config["username"], "${AEROSPIKE_USER}")
    self.assertEqual(self.config["password"], "${AEROSPIKE_PASSWORD}")
    self.assertIs(self.config["tls_enabled"], True)
    self.assertEqual(self.config["tls_cafile"], "/path/to/ca.pem")

  def test_template_sets_the_depth_as_a_number(self):
    # A depth that is text, as from an environment variable, is refused.
    self.assertIs(self.config["infer_schema_depth"], 1)

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn(
        "A recipe tells the extractor how to reach Aerospike", self.text
    )

  def test_golden_test_uses_the_settings_of_the_template(self):
    fixture = _aerospike_recipe()["source"]["config"]

    for setting in (
        *profiles.by_source_type()["aerospike"].recipe_settings,
        "env",
        "max_schema_size",
        "ignore_empty_sets",
        "include_xdr",
        "stateful_ingestion",
    ):
      with self.subTest(setting=setting):
        self.assertEqual(fixture[setting], self.config[setting])


class AerospikeScopeTest(unittest.TestCase):
  """Aerospike keeps its 3-level database scope without sql-access."""

  def test_aerospike_scope_uses_three_levels_without_sql_access(self):
    target = import_items.Target(
        testing_support.PROJECT_NUMBER, "us-central1", "db-eg"
    )
    entry_prefix = (
        "projects/dataplex-connector-types/locations/global/entryTypes/"
    )
    self.assertEqual(
        import_items.entry_type_names(
            _PROFILE.category, target, levels=_PROFILE.levels
        ),
        [
            entry_prefix + "database-instance",
            entry_prefix + "database-database",
            entry_prefix + "database-schema",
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
        ],
    )


if __name__ == "__main__":
  unittest.main()
