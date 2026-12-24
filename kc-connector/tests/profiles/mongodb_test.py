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

"""Tests of the MongoDB profile.

They cover its mapping, the field tree it builds, the recipe checks and
redaction with its rules, and end-to-end resource paths.
"""

from collections.abc import Mapping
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
from kc_connector.core import gcp
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.core import run as run_lib
from kc_connector.core import schema_tree
from kc_connector.profiles import mongodb
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"

_PROFILE = mongodb.MongoDbProfile()
_PROFILES = profiles.by_source_type()
_SETTINGS = {
    "platform_instance": "shop-prod",
    "hostingEnvironment": "ATLAS",
    "enableSchemaInference": True,
    "schemaSamplingSize": 1000,
}
_CONTAINER = "urn:li:container:abc"
_DATASET = (
    "urn:li:dataset:(urn:li:dataPlatform:mongodb,shop-prod.shop.orders,PROD)"
)


def _container(**aspects) -> model.Entity:
  aspects.setdefault("containerProperties", {"name": "shop"})
  aspects.setdefault("subTypes", {"typeNames": ["Database"]})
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


def _convert(entity: model.Entity, settings=None) -> model.Conversion:
  return _PROFILE.convert([entity], _SETTINGS if settings is None else settings)


def _only_object(entity: model.Entity, settings=None) -> model.SourceObject:
  conversion = _convert(entity, settings)
  if conversion.problems or conversion.skipped:
    raise AssertionError(f"not mapped to an object: {conversion}")
  (obj,) = conversion.objects
  return obj


def _schema(*fields) -> model.Schema:
  return _only_object(_dataset(schemaMetadata={"fields": list(fields)})).schema


class TopLevelTest(unittest.TestCase):

  def test_instance_from_the_recipe(self):
    top = _PROFILE.top_level("shop-prod", _SETTINGS)

    self.assertEqual(
        top,
        model.SourceObject(
            level="instance",
            name="shop-prod",
            native_type="DEPLOYMENT",
            properties={"declared_hosting_environment": "ATLAS"},
        ),
    )

  def test_no_property_for_what_the_recipe_does_not_set(self):
    top = _PROFILE.top_level("shop-prod", {"platform_instance": "shop-prod"})

    self.assertEqual(top.properties, {})

  def test_instance_has_no_property_from_datahub_settings(self):
    settings = {**_SETTINGS, "env": "PROD", "platform": "mongodb"}

    top = _PROFILE.top_level("shop-prod", settings)

    self.assertEqual(top.properties, {"declared_hosting_environment": "ATLAS"})


class ConvertTest(unittest.TestCase):

  def test_container_becomes_a_database(self):
    self.assertEqual(
        _only_object(_container()),
        model.SourceObject(
            level="database",
            name="shop",
            native_type="DATABASE",
            properties={},
            urn=_CONTAINER,
        ),
    )

  def test_dataset_becomes_a_collection_below_its_container(self):
    obj = _only_object(_dataset())

    self.assertEqual(obj.level, "schema")
    self.assertEqual(obj.name, "orders")
    self.assertEqual(obj.native_type, "COLLECTION")
    self.assertEqual(obj.parent_urn, _CONTAINER)
    self.assertIsNone(obj.schema)

  def test_collection_name_with_dots_is_kept_whole(self):
    obj = _only_object(_dataset(datasetProperties={"name": "a.b.c"}))

    self.assertEqual(obj.name, "a.b.c")

  def test_system_collection_is_skipped_by_rule(self):
    conversion = _convert(_dataset(datasetProperties={"name": "system.views"}))

    self.assertEqual(conversion.objects, ())
    self.assertEqual(
        conversion.skipped, (model.Skipped(_DATASET, "system collection"),)
    )

  def test_entity_that_cannot_be_mapped_is_a_problem(self):
    cases = {
        "not known to come from": model.Entity("urn:li:chart:x", "chart", {}),
        "sub-types None": _container(subTypes={}),
        r"sub-types \['Schema'\]": _container(
            subTypes={"typeNames": ["Schema"]}
        ),
        "container has no name": _container(containerProperties={}),
        "dataset has no name": _dataset(datasetProperties={}),
        "names no container": _dataset(container={}),
    }
    for message, entity in cases.items():
      with self.subTest(message=message):
        conversion = _convert(entity)
        self.assertEqual(conversion.objects, ())
        self.assertEqual(len(conversion.problems), 1)
        self.assertEqual(conversion.problems[0].urn, entity.urn)
        self.assertRegex(conversion.problems[0].message, message)

  def test_properties_of_a_collection_without_a_schema(self):
    obj = _only_object(_dataset())

    self.assertEqual(
        obj.properties,
        {
            "schema_inference_enabled": "True",
            "schema_sampling_size": "1000",
        },
    )

  def test_schema_inference_disabled_property(self):
    obj = _only_object(
        _dataset(),
        settings={**_SETTINGS, "enableSchemaInference": False},
    )

    self.assertEqual(obj.properties["schema_inference_enabled"], "False")

  def test_properties_of_a_collection_with_a_schema(self):
    obj = _only_object(_dataset(schemaMetadata={"fields": []}))

    self.assertEqual(
        obj.properties,
        {
            "schema_source": "SAMPLED",
            "schema_inference_enabled": "True",
            "schema_sampling_size": "1000",
        },
    )

  def test_custom_properties_of_another_form_are_not_read(self):
    obj = _only_object(
        _dataset(
            datasetProperties={"name": "orders", "customProperties": ["x"]},
            schemaMetadata={"fields": []},
        )
    )

    self.assertNotIn("schema_downsampled", obj.properties)

  def test_properties_of_a_downsampled_collection(self):
    obj = _only_object(
        _dataset(
            datasetProperties={
                "name": "orders",
                "customProperties": {
                    "schema.downsampled": "True",
                    "schema.totalFields": "450",
                },
            },
            schemaMetadata={"fields": []},
        )
    )

    self.assertEqual(
        obj.properties,
        {
            "schema_source": "SAMPLED",
            "schema_inference_enabled": "True",
            "schema_sampling_size": "1000",
            "schema_downsampled": "True",
            "schema_total_fields": "450",
        },
    )

  def test_schema_downsampled_values_are_passed_through_unchanged(self):
    for value in ("True", "False", "true"):
      with self.subTest(value=value):
        obj = _only_object(
            _dataset(
                datasetProperties={
                    "name": "orders",
                    "customProperties": {"schema.downsampled": value},
                },
                schemaMetadata={"fields": []},
            )
        )

        self.assertEqual(obj.properties["schema_downsampled"], value)

  def test_empty_and_non_string_schema_downsampled_values_are_omitted(self):
    for value in ("", None, True):
      with self.subTest(value=value):
        obj = _only_object(
            _dataset(
                datasetProperties={
                    "name": "orders",
                    "customProperties": {"schema.downsampled": value},
                },
                schemaMetadata={"fields": []},
            )
        )

        self.assertNotIn("schema_downsampled", obj.properties)

  def test_no_sampling_property_for_what_the_recipe_does_not_set(self):
    obj = _only_object(_dataset(), settings={})

    self.assertEqual(obj.properties, {})

  def test_sampling_size_without_a_limit(self):
    obj = _only_object(_dataset(), settings={"schemaSamplingSize": None})

    self.assertEqual(obj.properties["schema_sampling_size"], "all")

  def test_recorded_output_maps_without_problems(self):
    output = entities.parse(testing_support.mongodb_records())

    conversion = _PROFILE.convert(output.entities, _SETTINGS)

    self.assertEqual(conversion.problems, ())
    self.assertEqual(conversion.skipped, ())
    self.assertEqual(
        [obj.name for obj in conversion.objects],
        ["shop", "active_orders", "customers", "order_metrics_ts", "orders"],
    )


class SchemaTest(unittest.TestCase):

  def test_schema_without_fields(self):
    self.assertEqual(_schema(), model.Schema(()))

  def test_scalar_types(self):
    cases = {
        "string": "STRING",
        "integer": "NUMBER",
        "biginteger": "NUMBER",
        "float": "NUMBER",
        "numberDecimal": "NUMBER",
        "boolean": "BOOLEAN",
        "date": "TIMESTAMP",
        "timestamp": "TIMESTAMP",
        "oid": "STRING",
        "binary": "BYTES",
        "uuid": "STRING",
        "regex": "STRING",
        "javascript": "STRING",
        "dbref": "OTHER",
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

  def test_fields_have_no_annotations(self):
    scalar, document, dotted = _schema(
        _field("f", "oid", nullable=True, type_class="BytesType"),
        _field("doc", "OBJECT", type_class="RecordType"),
        _field("doc.name"),
        _field("dotted.name"),
    ).fields

    for field in (scalar, document, *document.fields, dotted):
      with self.subTest(field=field.name):
        self.assertEqual(field.annotations, {})

  def test_embedded_document_is_a_struct_with_its_fields(self):
    (customer,) = _schema(
        _field("customer", "OBJECT", type_class="RecordType"),
        _field("customer.name"),
        _field("customer.email"),
    ).fields

    self.assertEqual(customer.metadata_type, "STRUCT")
    self.assertEqual(customer.mode, "NULLABLE")
    self.assertEqual([f.name for f in customer.fields], ["name", "email"])

  def test_array_of_documents_is_a_repeated_struct(self):
    (items,) = _schema(
        _field("items", "ARRAY", type_class="ArrayType"), _field("items.sku")
    ).fields

    self.assertEqual(
        (items.data_type, items.metadata_type, items.mode),
        ("ARRAY", "STRUCT", "REPEATED"),
    )

  def test_array_of_scalars_has_no_known_element_type(self):
    (tags,) = _schema(_field("tags", "ARRAY", type_class="ArrayType")).fields

    self.assertEqual((tags.metadata_type, tags.mode), ("OTHER", "REPEATED"))

  def test_only_a_top_level_non_nullable_id_is_required(self):
    schema = _schema(
        _field("_id", "oid", nullable=False),
        _field("doc", "OBJECT"),
        _field("doc._id", "oid", nullable=False),
    )

    self.assertEqual(schema.fields[0].mode, "REQUIRED")
    self.assertEqual(schema.fields[1].fields[0].mode, "NULLABLE")

  def test_nullable_id_is_not_required(self):
    (field,) = _schema(_field("_id", "oid", nullable=True)).fields

    self.assertEqual(field.mode, "NULLABLE")

  def test_path_below_no_listed_field_is_one_field_with_the_whole_name(self):
    (field,) = _schema(_field("a.b")).fields

    self.assertEqual(
        field,
        model.SchemaField(
            name="a.b",
            data_type="string",
            metadata_type="STRING",
            mode="NULLABLE",
            annotations={},
        ),
    )

  def test_key_with_a_dot_in_an_embedded_document_keeps_its_name(self):
    # The order in which DataHub lists the two does not matter.
    (prefs,) = _schema(
        _field("prefs.ui.theme"), _field("prefs", "OBJECT")
    ).fields

    self.assertEqual((prefs.name, prefs.metadata_type), ("prefs", "STRUCT"))
    self.assertEqual([f.name for f in prefs.fields], ["ui.theme"])

  def test_field_that_is_a_document_in_some_documents_holds_its_fields(self):
    (address,) = _schema(
        _field("address", "mixed", type_class="UnionType"),
        _field("address.city"),
    ).fields

    self.assertEqual(
        (address.data_type, address.metadata_type), ("mixed", "STRUCT")
    )
    self.assertEqual([f.name for f in address.fields], ["city"])

  def test_scalar_holds_no_fields(self):
    # A string cannot hold `b`, so the dot is in the name of the second field.
    for native_type in ("string", "integer", "oid", "dbref", "unknown"):
      with self.subTest(native_type=native_type):
        scalar, dotted = _schema(
            _field("a", native_type), _field("a.b", "integer")
        ).fields

        self.assertEqual(
            (scalar.name, scalar.data_type, scalar.fields),
            ("a", native_type, ()),
        )
        self.assertEqual(
            (dotted.name, dotted.data_type, dotted.metadata_type),
            ("a.b", "integer", "NUMBER"),
        )

  def test_key_with_a_dot_next_to_a_document_of_the_same_path(self):
    # Every document has `a: {b: {c: 1}}`, and some also have the key `a.b`
    # with a string. DataHub then lists `a.b` twice, in an order that depends
    # on the sample.
    a = _field("a", "OBJECT", type_class="RecordType")
    document = _field("a.b", "OBJECT", type_class="RecordType")
    c = _field("a.b.c", "integer", type_class="NumberType")
    key = _field("a.b", "string")
    cases = {
        # The last of the two gives the type label.
        "string": (a, document, c, key),
        "OBJECT": (a, key, document, c),
    }
    for data_type, fields in cases.items():
      with self.subTest(fields=[field["fieldPath"] for field in fields]):
        (top,) = _schema(*fields).fields
        (b,) = top.fields

        self.assertEqual(top.name, "a")
        self.assertEqual(
            (b.name, b.data_type, b.metadata_type), ("b", data_type, "STRUCT")
        )
        self.assertEqual(
            [(f.name, f.data_type) for f in b.fields], [("c", "integer")]
        )

  def test_dotted_name_that_starts_with_id_is_not_required(self):
    (field,) = _schema(_field("_id.part", nullable=False)).fields

    self.assertEqual((field.name, field.mode), ("_id.part", "NULLABLE"))

  def test_fields_keep_the_order_of_datahub(self):
    schema = _schema(
        _field("z"), _field("a.c"), _field("m"), _field("a", "OBJECT")
    )

    self.assertEqual([f.name for f in schema.fields], ["z", "m", "a"])

  def test_paths_that_knowledge_catalog_rejects_are_left_out(self):
    schema = _schema(
        _field("ok"),
        _field("a."),
        _field(".a"),
        _field("a..b"),
        _field("."),
        _field("bad_empty", "OBJECT"),
        _field("@ver"),
        _field("bad_empty."),
        _field("prefs.*theme"),
        _field(""),
    )

    self.assertEqual(
        [f.name for f in schema.fields],
        ["ok", "a.", ".a", "a..b", ".", "bad_empty"],
    )
    self.assertEqual(
        schema.omitted_paths, ("@ver", "bad_empty.", "prefs.*theme", "")
    )

  def test_deeply_nested_paths_beyond_max_depth_are_omitted(self):
    depth = 420
    fields = []
    prefix = []
    for i in range(depth):
      prefix.append(f"n{i}")
      native_type = "OBJECT" if i < depth - 1 else "string"
      fields.append(_field(".".join(prefix), native_type))

    schema = _schema(*fields)

    self.assertEqual(len(schema.omitted_paths), depth - schema_tree.MAX_DEPTH)
    current = schema.fields[0]
    seen = 1
    while current.fields:
      (current,) = current.fields
      seen += 1
    self.assertEqual(seen, schema_tree.MAX_DEPTH)

  def test_nothing_is_made_up_for_a_field_that_lacks_a_fact(self):
    good = _field("f")
    without_type = {k: v for k, v in good.items() if k != "nativeDataType"}
    without_nullable = {k: v for k, v in good.items() if k != "nullable"}
    cases = (
        ("no list of fields", {"fields": {"f": good}}),
        ("no list of fields", {}),
        ("field 2 .* is not a JSON object", {"fields": [good, "f"]}),
        ("field 1 .* has no fieldPath", {"fields": [{**good, "fieldPath": 1}]}),
        ("field 1 .* has no nativeDataType", {"fields": [without_type]}),
        ("field 1 .* has no nullable flag", {"fields": [without_nullable]}),
        (
            "field 1 .* has no nullable flag",
            {"fields": [{**good, "nullable": "false"}]},
        ),
        ("field 1 .* has no type", {"fields": [{**good, "type": "string"}]}),
        (
            "field 1 .* has no type",
            {"fields": [{**good, "type": {"type": {}}}]},
        ),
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
    self.recipe = testing_support.mongodb_recipe()
    self.config = self.recipe["source"]["config"]

  def assert_refused(self, message_pattern: str) -> errors.RefusalError:
    with self.assertRaisesRegex(errors.RefusalError, message_pattern) as raised:
      recipe_lib.check(self.recipe, _PROFILES)
    return raised.exception

  def test_template_recipe_passes(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.profile.source_type, "mongodb")
    self.assertEqual(checked.key, "shop-prod")

  def test_profile_gets_only_the_settings_it_names(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(
        checked.settings,
        {
            "platform_instance": "shop-prod",
            "hostingEnvironment": "SELF_HOSTED",
            "enableSchemaInference": True,
            "schemaSamplingSize": 1000,
        },
    )

  def test_settings_leave_out_what_the_recipe_does_not_set(self):
    del self.config["hostingEnvironment"]
    del self.config["schemaSamplingSize"]

    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertNotIn("hostingEnvironment", checked.settings)
    self.assertNotIn("schemaSamplingSize", checked.settings)

  def test_top_level_key_that_does_not_match_the_pattern(self):
    for key in ("Shop-Prod", "shop prod", "-shop", "shop/prod", "s" * 64):
      with self.subTest(key=key):
        self.config["platform_instance"] = key
        self.assert_refused("does not match")

  def test_longest_valid_top_level_key(self):
    self.config["platform_instance"] = "s" * 63

    self.assertEqual(recipe_lib.check(self.recipe, _PROFILES).key, "s" * 63)

  def test_setting_with_a_value_that_a_rule_does_not_allow(self):
    self.config["hostingEnvironment"] = "ON_THE_MOON"

    self.assert_refused(
        "source.config.hostingEnvironment is 'ON_THE_MOON'.*'SELF_HOSTED',"
        " 'ATLAS', 'AWS_DOCUMENTDB'"
    )

  def test_schema_inference_setting_that_is_not_a_boolean(self):
    self.config["enableSchemaInference"] = "false"

    self.assert_refused("source.config.enableSchemaInference is 'false'")

  def test_other_platform(self):
    self.config["platform"] = "documentdb"

    self.assert_refused("source.config.platform is 'documentdb'")

  def test_optional_setting_may_be_absent(self):
    del self.config["hostingEnvironment"]
    del self.config["platform"]

    recipe_lib.check(self.recipe, _PROFILES)

  def test_refusal_does_not_print_the_connection_string(self):
    self.config["hostingEnvironment"] = "ON_THE_MOON"

    refusal = self.assert_refused("hostingEnvironment")

    self.assertNotIn("not-a-real-password", str(refusal))

  def test_mongodb_profile_keeps_the_connection_string_secret(self):
    recipe = testing_support.mongodb_recipe()
    profile = profiles.by_source_type()["mongodb"]

    secrets = redaction.secret_texts(recipe, profile)

    self.assertEqual(
        secrets,
        [
            "mongodb://reader:not-a-real-password@localhost",
            "reader:not-a-real-password",
            "not-a-real-password",
            "localhost",
        ],
    )


class ResourcePathTest(unittest.TestCase):
  """End-to-end tests of MongoDB `entrySource.resource` paths."""

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.output = pathlib.Path(folder.name) / "kc_import.jsonl"

  def run_connector(
      self,
      entry_group: gcp.EntryGroup = testing_support.ENTRY_GROUP,
  ) -> Mapping[str, Any]:
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=entry_group,
            output=self.output,
        ),
        testing_support.environment(
            testing_support.mongodb_recipe(),
            testing_support.FakeDatahub(testing_support.mongodb_records()),
            testing_support.google_cloud(),
            [],
        ),
    )
    entries: dict[str, Any] = {}
    for line in self.output.read_text(encoding="utf-8").splitlines():
      entry = json.loads(line)["entry"]
      entry_id = import_items.entry_id_from_name(entry["name"])
      self.assertIsNotNone(entry_id)
      entries[entry_id] = entry
    return entries

  def test_entry_source_resources_use_project_prefixed_hierarchy_paths(self):
    self.assertIs(_PROFILE.resource_with_project, True)

    entries = self.run_connector()
    self.assertEqual(len(entries), 6)

    deployment = entries["instance/shop-prod"]
    self.assertEqual(
        deployment["name"],
        testing_support.ENTRIES_PREFIX + "instance/shop-prod",
    )
    self.assertEqual(deployment["fullyQualifiedName"], "mongodb:shop-prod")
    self.assertEqual(
        deployment["entrySource"]["resource"],
        "projects/example-project/instances/shop-prod",
    )

    db = entries["instance/shop-prod/databases/shop"]
    self.assertEqual(
        db["name"],
        testing_support.ENTRIES_PREFIX + "instance/shop-prod/databases/shop",
    )
    self.assertEqual(db["fullyQualifiedName"], "mongodb:shop-prod.shop")
    self.assertEqual(
        db["entrySource"]["resource"],
        "projects/example-project/instances/shop-prod/databases/shop",
    )

    for collection in (
        "orders",
        "customers",
        "active_orders",
        "order_metrics_ts",
    ):
      with self.subTest(collection=collection):
        entry_id = f"instance/shop-prod/databases/shop/schemas/{collection}"
        entry = entries[entry_id]
        self.assertEqual(
            entry["name"], testing_support.ENTRIES_PREFIX + entry_id
        )
        self.assertEqual(
            entry["fullyQualifiedName"],
            f"mongodb:collection:shop-prod.shop.{collection}",
        )
        self.assertEqual(
            entry["entrySource"]["resource"],
            "projects/example-project/instances/shop-prod/databases/shop/"
            f"schemas/{collection}",
        )

  def test_entry_source_resources_use_numeric_project_when_passed(self):
    numeric_group = gcp.EntryGroup(
        testing_support.PROJECT_NUMBER, "us-central1", "mongodb-shop-prod"
    )

    entries = self.run_connector(entry_group=numeric_group)

    self.assertEqual(
        entries["instance/shop-prod"]["entrySource"]["resource"],
        "projects/123456789012/instances/shop-prod",
    )
    self.assertEqual(
        entries["instance/shop-prod/databases/shop"]["entrySource"]["resource"],
        "projects/123456789012/instances/shop-prod/databases/shop",
    )
    self.assertEqual(
        entries["instance/shop-prod/databases/shop/schemas/orders"][
            "entrySource"
        ]["resource"],
        "projects/123456789012/instances/shop-prod/databases/shop/schemas/"
        "orders",
    )


class MongoDbRecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "mongodb.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)

  def test_template_passes_the_recipe_check(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertEqual(checked.key, "shop-prod")

  def test_template_sets_every_setting_the_profile_reads(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_has_no_sink_no_transformers_and_no_credential(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertEqual(
        self.recipe["source"]["config"]["connect_uri"], "${MONGO_URI}"
    )
    self.assertIn("tls=true", self.text)

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn(
        "A recipe tells the extractor how to reach MongoDB", self.text
    )

  def test_golden_test_uses_the_settings_of_the_template(self):
    fixture = testing_support.mongodb_recipe()["source"]["config"]
    template = self.recipe["source"]["config"]

    for setting in profiles.by_source_type()["mongodb"].recipe_settings:
      with self.subTest(setting=setting):
        self.assertEqual(fixture[setting], template[setting])


if __name__ == "__main__":
  unittest.main()
