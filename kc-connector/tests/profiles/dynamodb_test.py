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

"""Tests of the Amazon DynamoDB source profile.

Covers 2-level hierarchy (`database-instance` -> `database-schema`), ARN parsing
and validation, FQN segments `(region, accountId)` without subtype,
`source-metadata.region` and properties, sampled schema type/mode/nesting rules,
ordered `primaryKey`, omitted paths (including all-omitted schemas), empty-table
schema omission, recipe rules, secret redaction, project-prefixed resource
paths, and byte-for-byte golden comparison against real extractor output.
"""

from collections.abc import Mapping
import copy
import json
import pathlib
import tempfile
import types
from typing import Any
import unittest

import yaml

import kc_connector
from kc_connector import profiles
from kc_connector.core import convert
from kc_connector.core import entities as entities_lib
from kc_connector.core import errors
from kc_connector.core import extraction
from kc_connector.core import gcp
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.core import run as run_lib
from kc_connector.core import schema_tree
from kc_connector.profiles import dynamodb
from tests import testing_support

_PROFILE = dynamodb.DynamoDbProfile()
_PROFILES = profiles.by_source_type()
_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_DYNAMODB_OUTPUT = testing_support.TESTDATA / "dynamodb" / "datahub_output.json"
_DYNAMODB_GOLDEN = (
    testing_support.TESTDATA / "dynamodb" / "kc_import.golden.jsonl"
)
_DYNAMODB_ENTRY_GROUP = gcp.EntryGroup(
    testing_support.PROJECT, "us-central1", "dynamodb-shop-prod"
)
_TARGET = import_items.Target(
    project_number=testing_support.PROJECT_NUMBER,
    location="us-central1",
    entry_group="dynamodb-shop-prod",
    project_id=testing_support.PROJECT,
)
_SETTINGS: Mapping[str, Any] = types.MappingProxyType({
    "platform_instance": "shop-prod",
    "aws_region": "us-east-1",
    "schema_sampling_size": 100,
})


def _field(
    path: str,
    native_type: str = "String",
    *,
    nullable: bool = True,
    type_class: str = "StringType",
) -> dict[str, Any]:
  return {
      "fieldPath": path,
      "nullable": nullable,
      "nativeDataType": native_type,
      "type": {"type": {f"com.linkedin.schema.{type_class}": {}}},
  }


def _table_entity(
    name: str = "orders",
    *,
    region: str = "us-east-1",
    account_id: str = "123456789012",
    instance: str = "shop-prod",
    arn: str | None = None,
    custom_properties: dict[str, str] | None = None,
    fields: list[dict[str, Any]] | None = None,
    primary_keys: list[Any] | None = None,
    include_schema: bool = True,
) -> model.Entity:
  """Builds a realistic DataHub DynamoDB dataset entity."""
  urn = (
      f"urn:li:dataset:(urn:li:dataPlatform:dynamodb,"
      f"{instance}.{region}.{name},PROD)"
  )
  custom: dict[str, str] = {
      "table.arn": (
          arn
          if arn is not None
          else f"arn:aws:dynamodb:{region}:{account_id}:table/{name}"
      ),
      "table.totalItems": "42",
  }
  if custom_properties is not None:
    custom.update(custom_properties)
  aspects: dict[str, Any] = {
      "datasetProperties": {
          "name": name,
          "tags": [],
          "customProperties": custom,
      },
      "dataPlatformInstance": {
          "platform": "urn:li:dataPlatform:dynamodb",
          "instance": (
              f"urn:li:dataPlatformInstance:"
              f"(urn:li:dataPlatform:dynamodb,{instance})"
          ),
      },
      "status": {"removed": False},
  }
  if include_schema:
    aspects["schemaMetadata"] = {
        "schemaName": name,
        "fields": (
            fields
            if fields is not None
            else [_field("order_id", "String", nullable=False)]
        ),
        "primaryKeys": (
            primary_keys if primary_keys is not None else ["order_id"]
        ),
    }
  return model.Entity(urn=urn, entity_type="dataset", aspects=aspects)


def _convert_one(
    entity: model.Entity, settings: Mapping[str, Any] | None = None
) -> model.Conversion:
  return _PROFILE.convert(
      [entity], _SETTINGS if settings is None else settings
  )


class RegistryAndTopLevelTest(unittest.TestCase):

  def test_registered_in_profiles_registry(self):
    self.assertIsInstance(
        profiles.by_source_type()["dynamodb"], dynamodb.DynamoDbProfile
    )

  def test_top_level_uses_region_and_omits_fqn_until_convert(self):
    top = _PROFILE.top_level("shop-prod", _SETTINGS)

    self.assertEqual(
        top,
        model.SourceObject(
            level="instance",
            name="shop-prod",
            native_type="ACCOUNT_REGION",
            properties={},
            region="us-east-1",
            omit_fqn=True,
        ),
    )

  def test_top_level_without_aws_region_sets_region_none(self):
    top = _PROFILE.top_level("shop-prod", {"platform_instance": "shop-prod"})

    self.assertIsNone(top.region)
    self.assertTrue(top.omit_fqn)
    self.assertEqual(top.properties, {})


class TableMappingAndArnValidationTest(unittest.TestCase):

  def test_maps_table_and_builds_project_resource_and_fqns(self):
    entity = _table_entity(
        "events.v2",
        custom_properties={"Partition Key": "event_id", "Sort Key": "ts"},
        fields=[
            _field("event_id", "String", nullable=False),
            _field("ts", "Numbers", nullable=False, type_class="NumberType"),
            _field("payload", "String"),
        ],
        primary_keys=["ts", "event_id"],
    )
    output = entities_lib.DatahubOutput(
        entities=(entity,),
        records=4,
        repeated_aspects=0,
        run_id="dynamodb-test",
        last_observed_ms=1700000000000,
    )
    converted = convert.convert(
        _PROFILE, "shop-prod", _SETTINGS, output, allow_empty=False
    )
    items = import_items.build(_PROFILE, converted, _TARGET)

    self.assertEqual(len(items), 2)
    top_entry = items[0]["entry"]
    table_entry = items[1]["entry"]

    self.assertEqual(
        top_entry["entryType"],
        "projects/dataplex-connector-types/locations/global/entryTypes/"
        "database-instance",
    )
    self.assertEqual(
        top_entry["fullyQualifiedName"], "dynamodb:us-east-1.123456789012"
    )
    self.assertEqual(
        top_entry["entrySource"]["resource"],
        "projects/example-project/instances/shop-prod",
    )
    self.assertEqual(
        top_entry["aspects"][
            "dataplex-connector-types.global.source-metadata"
        ]["data"],
        {
            "system": "DYNAMODB",
            "nativeType": "ACCOUNT_REGION",
            "region": "us-east-1",
        },
    )

    self.assertEqual(
        table_entry["entryType"],
        "projects/dataplex-connector-types/locations/global/entryTypes/"
        "database-schema",
    )
    self.assertTrue(
        table_entry["name"].endswith(
            "/entries/instance/shop-prod/schemas/events.v2"
        )
    )
    self.assertEqual(table_entry["parentEntry"], top_entry["name"])
    self.assertEqual(
        table_entry["fullyQualifiedName"],
        "dynamodb:us-east-1.123456789012.`events.v2`",
    )
    self.assertEqual(
        table_entry["entrySource"]["resource"],
        "projects/example-project/instances/shop-prod/schemas/events.v2",
    )
    self.assertEqual(
        table_entry["aspects"][
            "dataplex-connector-types.global.source-metadata"
        ]["data"],
        {
            "system": "DYNAMODB",
            "nativeType": "TABLE",
            "region": "us-east-1",
            "properties": {
                "partition_key": "event_id",
                "sort_key": "ts",
                "schema_source": "SAMPLED",
                "schema_sampling_size": "100",
                "schema_fields_omitted": "0",
            },
        },
    )
    schema_data = table_entry["aspects"]["dataplex-types.global.schema"]["data"]
    self.assertEqual(
        schema_data["primaryKey"], {"fields": ["event_id", "ts"]}
    )

  def test_omits_table_total_items_and_table_arn_from_properties(self):
    entity = _table_entity(
        "orders",
        custom_properties={"Partition Key": "order_id"},
    )
    conversion = _convert_one(entity)

    (obj,) = conversion.objects
    self.assertNotIn("table.totalItems", obj.properties)
    self.assertNotIn("total_items", obj.properties)
    self.assertNotIn("table.arn", obj.properties)
    self.assertNotIn("table_arn", obj.properties)

  def test_allows_govcloud_and_china_partitions(self):
    for partition, region in (
        ("aws-us-gov", "us-gov-west-1"),
        ("aws-cn", "cn-north-1"),
    ):
      with self.subTest(partition=partition):
        entity = _table_entity(
            "orders",
            region=region,
            arn=f"arn:{partition}:dynamodb:{region}:123456789012:table/orders",
        )
        conversion = _convert_one(
            entity, {"platform_instance": "shop-prod", "aws_region": region}
        )
        self.assertEqual(conversion.problems, ())
        self.assertEqual(conversion.top_fqn_segments, (region, "123456789012"))
        self.assertEqual(conversion.top_region, region)

  def test_works_without_aws_region_in_recipe(self):
    entity = _table_entity("orders", region="eu-west-1")
    conversion = _convert_one(entity, {"platform_instance": "shop-prod"})

    self.assertEqual(conversion.problems, ())
    self.assertEqual(
        conversion.top_fqn_segments, ("eu-west-1", "123456789012")
    )
    self.assertFalse(conversion.top_omit_fqn)
    self.assertEqual(conversion.top_region, "eu-west-1")
    self.assertEqual(conversion.objects[0].region, "eu-west-1")

  def test_refuses_table_missing_table_arn(self):
    entity = _table_entity("orders")
    del entity.aspects["datasetProperties"]["customProperties"]["table.arn"]

    conversion = _convert_one(entity)

    self.assertEqual(len(conversion.problems), 1)
    self.assertIn("table.arn", conversion.problems[0].message)

  def test_refuses_malformed_table_arn(self):
    for bad_arn in (
        "not-an-arn",
        "arn:aws:dynamodb:us-east-1:12345:table/orders",
        "arn:aws:s3:::my-bucket",
        "arn:aws:dynamodb:us-east-1:123456789012:table/ab",
    ):
      with self.subTest(bad_arn=bad_arn):
        entity = _table_entity("orders", arn=bad_arn)
        conversion = _convert_one(entity)
        self.assertEqual(len(conversion.problems), 1)
        self.assertIn("table.arn", conversion.problems[0].message)

  def test_refuses_arn_table_name_mismatch(self):
    entity = _table_entity(
        "orders",
        arn="arn:aws:dynamodb:us-east-1:123456789012:table/other_table",
    )
    conversion = _convert_one(entity)

    self.assertEqual(len(conversion.problems), 1)
    self.assertIn("does not match dataset name", conversion.problems[0].message)

  def test_refuses_arn_region_mismatch_with_recipe_aws_region(self):
    entity = _table_entity("orders", region="us-west-2")
    conversion = _convert_one(entity, _SETTINGS)

    self.assertEqual(len(conversion.problems), 1)
    self.assertIn("does not match aws_region", conversion.problems[0].message)

  def test_refuses_multiple_regions_or_accounts_in_one_run(self):
    t1 = _table_entity("orders", region="us-east-1", account_id="111111111111")
    t2 = _table_entity("items", region="us-west-2", account_id="111111111111")
    conv_regions = _PROFILE.convert(
        [t1, t2], {"platform_instance": "shop-prod"}
    )
    self.assertEqual(len(conv_regions.problems), 1)
    self.assertIn("more than one AWS region", conv_regions.problems[0].message)
    self.assertTrue(conv_regions.top_omit_fqn)
    self.assertIsNone(conv_regions.top_fqn_segments)

    t3 = _table_entity("items", region="us-east-1", account_id="222222222222")
    conv_accounts = _PROFILE.convert(
        [t1, t3], {"platform_instance": "shop-prod"}
    )
    self.assertEqual(len(conv_accounts.problems), 1)
    self.assertIn(
        "more than one AWS account", conv_accounts.problems[0].message
    )
    self.assertTrue(conv_accounts.top_omit_fqn)
    self.assertIsNone(conv_accounts.top_fqn_segments)

  def test_refuses_missing_dataset_properties_or_name(self):
    no_props = model.Entity("urn:li:dataset:x", "dataset", {})
    conv = _convert_one(no_props)
    self.assertEqual(len(conv.problems), 1)
    self.assertIn("no datasetProperties", conv.problems[0].message)

    no_name = _table_entity("orders")
    no_name.aspects["datasetProperties"]["name"] = ""
    conv_name = _convert_one(no_name)
    self.assertEqual(len(conv_name.problems), 1)
    self.assertIn("no name", conv_name.problems[0].message)

  def test_refuses_unknown_entity_type(self):
    tag_entity = model.Entity("urn:li:tag:env:prod", "tag", {"tagKey": {}})
    conversion = _convert_one(tag_entity)

    self.assertEqual(len(conversion.problems), 1)
    self.assertIn("entities of type 'tag'", conversion.problems[0].message)

  def test_allow_empty_omits_fqn_on_account_region_entry(self):
    output = entities_lib.DatahubOutput(
        entities=(),
        records=0,
        repeated_aspects=0,
        run_id=None,
        last_observed_ms=None,
    )
    converted = convert.convert(
        _PROFILE, "shop-prod", _SETTINGS, output, allow_empty=True
    )
    (item,) = import_items.build(_PROFILE, converted, _TARGET)

    self.assertNotIn("fullyQualifiedName", item["entry"])
    self.assertEqual(
        item["entry"]["aspects"][
            "dataplex-connector-types.global.source-metadata"
        ]["data"],
        {
            "system": "DYNAMODB",
            "nativeType": "ACCOUNT_REGION",
            "region": "us-east-1",
        },
    )


class SchemaMappingTest(unittest.TestCase):

  def test_maps_all_dynamodb_types_and_modes(self):
    entity = _table_entity(
        "all_types",
        custom_properties={"Partition Key": "pk", "Sort Key": "sk"},
        fields=[
            _field("pk", "String", nullable=False),
            _field("sk", "Numbers", nullable=False, type_class="NumberType"),
            _field("raw_bytes", "Bytes", type_class="BytesType"),
            _field("flag", "Boolean", type_class="BooleanType"),
            # DataHub reports Null with BooleanTypeClass; profile maps Null by
            # nativeDataType to OTHER.
            _field("empty_null", "Null", type_class="BooleanType"),
            _field("attrs", "Map", type_class="RecordType"),
            _field("items", "List", type_class="ArrayType"),
            _field("str_set", "String List", type_class="ArrayType"),
            _field("num_set", "Number List", type_class="ArrayType"),
            _field("bin_set", "Binary Set", type_class="ArrayType"),
            _field("poly", "mixed", type_class="UnionType"),
            _field("future_type", "FutureType", type_class="StringType"),
        ],
        primary_keys=["sk", "pk"],
    )

    (obj,) = _convert_one(entity).objects
    self.assertIsNotNone(obj.schema)
    schema = obj.schema
    self.assertEqual(schema.primary_key, ("pk", "sk"))
    got = {
        f.name: (f.data_type, f.metadata_type, f.mode)
        for f in schema.fields
    }
    self.assertEqual(
        got,
        {
            "pk": ("String", "STRING", "REQUIRED"),
            "sk": ("Numbers", "NUMBER", "REQUIRED"),
            "raw_bytes": ("Bytes", "BYTES", "NULLABLE"),
            "flag": ("Boolean", "BOOLEAN", "NULLABLE"),
            "empty_null": ("Null", "OTHER", "NULLABLE"),
            "attrs": ("Map", "STRUCT", "NULLABLE"),
            "items": ("List", "OTHER", "REPEATED"),
            "str_set": ("String List", "STRING", "REPEATED"),
            "num_set": ("Number List", "NUMBER", "REPEATED"),
            "bin_set": ("Binary Set", "BYTES", "REPEATED"),
            "poly": ("mixed", "OTHER", "NULLABLE"),
            "future_type": ("FutureType", "OTHER", "NULLABLE"),
        },
    )

  def test_parent_guided_nesting_preserves_literal_dotted_attributes(self):
    # Include non-parent prefixes (`col` String, `profile.ui` String, `items`
    # List) alongside dotted names sharing those prefixes so removing the
    # `_PARENT_TYPES` filter would fail this test.
    entity = _table_entity(
        "nested_and_dotted",
        custom_properties={"Partition Key": "id"},
        fields=[
            _field("id", "String", nullable=False),
            _field("col", "String"),
            _field("col.with.dot", "Numbers", type_class="NumberType"),
            _field("items", "List", type_class="ArrayType"),
            _field("items.name", "String"),
            _field("profile", "Map", type_class="RecordType"),
            _field("profile.address", "Map", type_class="RecordType"),
            _field("profile.address.city", "String"),
            _field("profile.ui", "String"),
            _field("profile.ui.theme", "String"),
            _field("poly", "mixed", type_class="UnionType"),
            _field("poly.k", "String"),
        ],
        primary_keys=["id"],
    )

    (obj,) = _convert_one(entity).objects
    self.assertIsNotNone(obj.schema)
    self.assertEqual(
        [
            (f.name, f.data_type, f.metadata_type, f.mode)
            for f in obj.schema.fields
        ],
        [
            ("id", "String", "STRING", "REQUIRED"),
            ("col", "String", "STRING", "NULLABLE"),
            ("col.with.dot", "Numbers", "NUMBER", "NULLABLE"),
            ("items", "List", "OTHER", "REPEATED"),
            ("items.name", "String", "STRING", "NULLABLE"),
            ("profile", "Map", "STRUCT", "NULLABLE"),
            ("poly", "mixed", "STRUCT", "NULLABLE"),
        ],
    )
    by_name = {f.name: f for f in obj.schema.fields}
    self.assertEqual(by_name["col"].fields, ())
    self.assertEqual(by_name["items"].fields, ())

    self.assertEqual(
        [
            (f.name, f.data_type, f.metadata_type, f.mode)
            for f in by_name["profile"].fields
        ],
        [
            ("address", "Map", "STRUCT", "NULLABLE"),
            ("ui", "String", "STRING", "NULLABLE"),
            ("ui.theme", "String", "STRING", "NULLABLE"),
        ],
    )
    profile_children = {f.name: f for f in by_name["profile"].fields}
    self.assertEqual(profile_children["ui"].fields, ())
    self.assertEqual(
        [
            (f.name, f.data_type, f.metadata_type, f.mode)
            for f in profile_children["address"].fields
        ],
        [("city", "String", "STRING", "NULLABLE")],
    )

    # `mixed` with children becomes STRUCT.
    self.assertEqual(
        [
            (f.name, f.data_type, f.metadata_type, f.mode)
            for f in by_name["poly"].fields
        ],
        [("k", "String", "STRING", "NULLABLE")],
    )

  def test_duplicate_field_path_keeps_first_higher_frequency_entry(self):
    # DataHub sorts fields by (-count, fieldPath); when top-level literal `a.b`
    # appears in 10 items and `a` (Map) -> `b` appears in 1 item, the extractor
    # emits two `a.b` entries. Keeping the first preserves the higher-frequency
    # listing (`String`), and if `a.b` was the partition key, nesting it under
    # `a` omits `schema.primaryKey` cleanly.
    entity = _table_entity(
        "dotted_collision",
        custom_properties={"Partition Key": "a.b"},
        fields=[
            _field("a.b", "String", nullable=False),
            _field("a", "Map", type_class="RecordType"),
            _field("a.b", "Numbers", type_class="NumberType", nullable=True),
        ],
        primary_keys=["a.b", "a.b"],
    )

    (obj,) = _convert_one(entity).objects
    self.assertIsNotNone(obj.schema)
    self.assertEqual(obj.schema.omitted_paths, ())
    self.assertEqual(obj.schema.primary_key, ())
    self.assertEqual(obj.properties["partition_key"], "a.b")
    (a_field,) = obj.schema.fields
    self.assertEqual((a_field.name, a_field.metadata_type), ("a", "STRUCT"))
    (b_child,) = a_field.fields
    self.assertEqual(
        (b_child.name, b_child.data_type, b_child.metadata_type, b_child.mode),
        ("b", "String", "STRING", "NULLABLE"),
    )

  def test_empty_table_omits_schema_aspect_and_schema_source(self):
    entity = _table_entity(
        "empty_tbl",
        custom_properties={
            "schema.downsampled": "True",
            "schema.totalFields": "350",
        },
        fields=[],
        primary_keys=[],
    )
    output = entities_lib.DatahubOutput(
        entities=(entity,),
        records=4,
        repeated_aspects=0,
        run_id="dynamodb-test",
        last_observed_ms=1700000000000,
    )
    converted = convert.convert(
        _PROFILE, "shop-prod", _SETTINGS, output, allow_empty=False
    )
    items = import_items.build(_PROFILE, converted, _TARGET)

    (obj,) = converted.objects
    self.assertIsNone(obj.schema)
    self.assertEqual(obj.omitted_schema_fields, ())
    self.assertNotIn("schema_source", obj.properties)
    self.assertNotIn("schema_downsampled", obj.properties)
    self.assertNotIn("schema_total_fields", obj.properties)
    self.assertNotIn("partition_key", obj.properties)
    self.assertEqual(obj.properties, {"schema_sampling_size": "100"})
    table_entry = items[1]["entry"]
    self.assertNotIn("dataplex-types.global.schema", table_entry["aspects"])
    props = table_entry["aspects"][
        "dataplex-connector-types.global.source-metadata"
    ]["data"]["properties"]
    self.assertNotIn("schema_fields_omitted", props)

  def test_all_omitted_fields_omits_schema_and_records_omitted_property(self):
    entity = _table_entity(
        "all_bad_fields",
        custom_properties={
            "Partition Key": "bad@pk",
            "table.totalItems": "42",
            "schema.downsampled": "True",
            "schema.totalFields": "350",
        },
        fields=[
            _field("bad@pk", "String", nullable=False),
            _field("bad*col", "String"),
        ],
        primary_keys=["bad@pk"],
    )
    output = entities_lib.DatahubOutput(
        entities=(entity,),
        records=4,
        repeated_aspects=0,
        run_id="dynamodb-test",
        last_observed_ms=1700000000000,
    )
    converted = convert.convert(
        _PROFILE, "shop-prod", _SETTINGS, output, allow_empty=False
    )
    items = import_items.build(_PROFILE, converted, _TARGET)

    (obj,) = converted.objects
    self.assertIsNone(obj.schema)
    self.assertEqual(obj.omitted_schema_fields, ("bad@pk", "bad*col"))
    self.assertNotIn("schema_source", obj.properties)
    self.assertNotIn("schema_downsampled", obj.properties)
    self.assertNotIn("schema_total_fields", obj.properties)
    self.assertNotIn("table.totalItems", obj.properties)
    self.assertNotIn("table.arn", obj.properties)
    table_entry = items[1]["entry"]
    self.assertNotIn("dataplex-types.global.schema", table_entry["aspects"])
    props = table_entry["aspects"][
        "dataplex-connector-types.global.source-metadata"
    ]["data"]["properties"]
    self.assertNotIn("schema_source", props)
    self.assertEqual(props["schema_fields_omitted"], "2 (bad@pk, bad*col)")
    self.assertEqual(props["partition_key"], "bad@pk")

  def test_omits_rejected_paths_and_drops_omitted_primary_key(self):
    entity = _table_entity(
        "bad_fields",
        custom_properties={"Partition Key": "bad@pk"},
        fields=[
            _field("bad@pk", "String", nullable=False),
            _field("good", "String"),
            _field("m", "Map", type_class="RecordType"),
            _field("m.", "String"),
            _field("m.bad*key", "String"),
        ],
        primary_keys=["bad@pk"],
    )
    output = entities_lib.DatahubOutput(
        entities=(entity,),
        records=4,
        repeated_aspects=0,
        run_id="dynamodb-test",
        last_observed_ms=1700000000000,
    )
    converted = convert.convert(
        _PROFILE, "shop-prod", _SETTINGS, output, allow_empty=False
    )
    items = import_items.build(_PROFILE, converted, _TARGET)

    (obj,) = converted.objects
    self.assertIsNotNone(obj.schema)
    self.assertEqual([f.name for f in obj.schema.fields], ["good", "m"])
    self.assertEqual(obj.schema.omitted_paths, ("bad@pk", "m.", "m.bad*key"))
    self.assertEqual(obj.omitted_schema_fields, ())
    # Primary key omitted from schema because `bad@pk` was omitted from fields,
    # while `partition_key` property still records the table's real key name.
    self.assertEqual(obj.schema.primary_key, ())
    self.assertEqual(obj.properties["partition_key"], "bad@pk")
    table_entry = items[1]["entry"]
    self.assertNotIn(
        "primaryKey",
        table_entry["aspects"]["dataplex-types.global.schema"]["data"],
    )

  def test_composite_key_with_omitted_sort_key_omits_primary_key(self):
    entity = _table_entity(
        "partial_bad_key",
        custom_properties={"Partition Key": "pk", "Sort Key": "bad@sk"},
        fields=[
            _field("pk", "String", nullable=False),
            _field("bad@sk", "String", nullable=False),
        ],
        primary_keys=["pk", "bad@sk"],
    )
    (obj,) = _convert_one(entity).objects
    self.assertIsNotNone(obj.schema)
    self.assertEqual(obj.schema.primary_key, ())
    self.assertEqual(obj.schema.fields[0].mode, "REQUIRED")
    self.assertEqual(obj.properties["partition_key"], "pk")
    self.assertEqual(obj.properties["sort_key"], "bad@sk")

  def test_bare_sort_key_without_partition_key_omits_primary_key(self):
    entity = _table_entity(
        "wide_sort_only",
        custom_properties={
            "Sort Key": "a_sk",
            "schema.downsampled": "True",
            "schema.totalFields": "350",
        },
        fields=[
            _field("a_sk", "String", nullable=False),
            _field("payload", "String"),
        ],
        primary_keys=["a_sk"],
    )
    (obj,) = _convert_one(entity).objects
    self.assertIsNotNone(obj.schema)
    self.assertEqual(obj.schema.primary_key, ())
    self.assertEqual(obj.properties["sort_key"], "a_sk")
    self.assertNotIn("partition_key", obj.properties)
    by_name = {f.name: f for f in obj.schema.fields}
    self.assertEqual(by_name["a_sk"].mode, "REQUIRED")
    self.assertEqual(by_name["payload"].mode, "NULLABLE")

  def test_omitted_partition_key_drops_primary_key_keeps_sk_required(self):
    entity = _table_entity(
        "omitted_pk_kept_sk",
        custom_properties={"Partition Key": "bad@pk", "Sort Key": "sk"},
        fields=[
            _field("bad@pk", "String", nullable=False),
            _field("sk", "Numbers", type_class="NumberType", nullable=False),
        ],
        primary_keys=["bad@pk", "sk"],
    )
    (obj,) = _convert_one(entity).objects
    self.assertIsNotNone(obj.schema)
    self.assertEqual(obj.schema.primary_key, ())
    self.assertEqual(obj.schema.omitted_paths, ("bad@pk",))
    self.assertEqual(
        [(f.name, f.mode) for f in obj.schema.fields],
        [("sk", "REQUIRED")],
    )
    self.assertEqual(obj.properties["partition_key"], "bad@pk")
    self.assertEqual(obj.properties["sort_key"], "sk")

  def test_primary_key_falls_back_to_schema_metadata_and_nested_stays_nullable(
      self,
  ):
    entity = _table_entity(
        "fallback_keys",
        fields=[
            _field("pk", "String", nullable=False),
            _field("sk", "String", nullable=False),
            _field("meta", "Map", type_class="RecordType"),
            _field("meta.pk", "String", nullable=False),
        ],
        primary_keys=["pk", "sk", "pk", 123, ""],
    )
    (obj,) = _convert_one(entity).objects
    self.assertIsNotNone(obj.schema)
    self.assertEqual(obj.schema.primary_key, ("pk", "sk"))
    by_name = {f.name: f for f in obj.schema.fields}
    self.assertEqual(by_name["pk"].mode, "REQUIRED")
    self.assertEqual(by_name["sk"].mode, "REQUIRED")
    self.assertEqual(by_name["meta"].fields[0].name, "pk")
    self.assertEqual(by_name["meta"].fields[0].mode, "NULLABLE")

  def test_non_list_or_missing_primary_keys_and_nullable_key_stay_nullable(
      self,
  ):
    non_list_entity = _table_entity(
        "bad_pk_list",
        fields=[_field("id", "String", nullable=False)],
    )
    non_list_entity.aspects["schemaMetadata"]["primaryKeys"] = "id"
    (obj_non_list,) = _convert_one(non_list_entity).objects
    self.assertIsNotNone(obj_non_list.schema)
    self.assertEqual(obj_non_list.schema.primary_key, ())
    self.assertEqual(obj_non_list.schema.fields[0].mode, "NULLABLE")

    missing_pk_entity = _table_entity(
        "missing_pk_list",
        fields=[_field("id", "String", nullable=False)],
    )
    missing_pk_entity.aspects["schemaMetadata"].pop("primaryKeys", None)
    (obj_missing,) = _convert_one(missing_pk_entity).objects
    self.assertIsNotNone(obj_missing.schema)
    self.assertEqual(obj_missing.schema.primary_key, ())
    self.assertEqual(obj_missing.schema.fields[0].mode, "NULLABLE")

    nullable_key_entity = _table_entity(
        "nullable_key",
        custom_properties={"Partition Key": "id"},
        fields=[_field("id", "String", nullable=True)],
        primary_keys=["id"],
    )
    (obj_nullable,) = _convert_one(nullable_key_entity).objects
    self.assertIsNotNone(obj_nullable.schema)
    self.assertEqual(obj_nullable.schema.primary_key, ("id",))
    self.assertEqual(obj_nullable.schema.fields[0].mode, "NULLABLE")

  def test_omitted_schema_sampling_size_not_written_to_properties(self):
    entity = _table_entity(
        "no_sampling_setting",
        custom_properties={"Partition Key": "id"},
        fields=[_field("id", "String", nullable=False)],
        primary_keys=["id"],
    )
    settings_without_sampling = {
        "platform_instance": "shop-prod",
        "aws_region": "us-east-1",
    }
    (obj,) = _convert_one(entity, settings=settings_without_sampling).objects
    self.assertNotIn("schema_sampling_size", obj.properties)
    self.assertEqual(obj.properties["schema_source"], "SAMPLED")

  def test_missing_schema_metadata_aspect_omits_schema_and_schema_source(self):
    entity = _table_entity(
        "no_schema_aspect",
        custom_properties={
            "schema.downsampled": "True",
            "schema.totalFields": "350",
        },
        include_schema=False,
    )
    (obj,) = _convert_one(entity).objects
    self.assertIsNone(obj.schema)
    self.assertEqual(obj.omitted_schema_fields, ())
    self.assertNotIn("schema_source", obj.properties)
    self.assertNotIn("schema_downsampled", obj.properties)
    self.assertNotIn("schema_total_fields", obj.properties)

  def test_omits_fields_exceeding_max_depth(self):
    fields = [_field("id", "String", nullable=False)]
    path_parts = []
    for i in range(schema_tree.MAX_DEPTH + 2):
      path_parts.append(f"l{i}")
      fields.append(
          _field(".".join(path_parts), "Map", type_class="RecordType")
      )
    entity = _table_entity(
        "deep_map",
        custom_properties={"Partition Key": "id"},
        fields=fields,
        primary_keys=["id"],
    )

    (obj,) = _convert_one(entity).objects
    self.assertIsNotNone(obj.schema)
    self.assertEqual(len(obj.schema.omitted_paths), 2)

  def test_downsampled_properties_preserved_verbatim(self):
    entity = _table_entity(
        "wide",
        custom_properties={
            "schema.downsampled": "True",
            "schema.totalFields": "351",
        },
        fields=[_field("f_0001", "Numbers", type_class="NumberType")],
        primary_keys=[],
    )

    (obj,) = _convert_one(entity).objects
    self.assertEqual(obj.properties["schema_downsampled"], "True")
    self.assertEqual(obj.properties["schema_total_fields"], "351")

  def test_malformed_schema_metadata_and_fields_return_problems(self):
    good = _field("a")
    cases = (
        ("not a JSON object", "not-a-dict"),
        ("no list of fields", {"fields": {"a": good}}),
        ("field 1 .* is not a JSON object", {"fields": ["not-a-dict"]}),
        ("has no fieldPath", {"fields": [{**good, "fieldPath": 123}]}),
        ("has no nativeDataType", {"fields": [{"fieldPath": "a"}]}),
        (
            "has no nullable flag",
            {"fields": [{**good, "nullable": "false"}]},
        ),
        ("has no type", {"fields": [{**good, "type": {"type": {}}}]}),
    )
    for pattern, schema_metadata in cases:
      with self.subTest(pattern=pattern):
        entity = _table_entity("bad_schema")
        entity.aspects["schemaMetadata"] = schema_metadata
        conversion = _convert_one(entity)
        self.assertEqual(len(conversion.problems), 1)
        self.assertRegex(conversion.problems[0].message, pattern)


class RecipeRulesAndRedactionTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "dynamodb.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)

  def test_shipped_template_passes_check_and_sets_all_profile_settings(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.key, "shop-prod")
    self.assertCountEqual(checked.settings, _PROFILE.recipe_settings)
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertNotIn("datahub", self.text.lower())
    cfg = self.recipe["source"]["config"]
    self.assertIs(cfg["extract_table_tags"], False)
    self.assertIs(cfg["classification"]["enabled"], False)
    self.assertIs(cfg["stateful_ingestion"]["enabled"], False)
    for secret_key in (
        "aws_access_key_id",
        "aws_secret_access_key",
        "aws_session_token",
        "aws_role",
        "aws_profile",
        "aws_endpoint_url",
    ):
      self.assertNotIn(secret_key, cfg)

  def test_optional_recipe_settings_may_be_omitted(self):
    minimal = copy.deepcopy(self.recipe)
    cfg = minimal["source"]["config"]
    for key in (
        "extract_table_tags",
        "classification",
        "schema_sampling_size",
        "max_schema_size",
    ):
      cfg.pop(key, None)
    checked = recipe_lib.check(minimal, _PROFILES)
    self.assertEqual(checked.key, "shop-prod")

  def test_refuses_missing_platform_instance(self):
    bad = copy.deepcopy(self.recipe)
    del bad["source"]["config"]["platform_instance"]
    with self.assertRaises(errors.RefusalError):
      recipe_lib.check(bad, _PROFILES)

  def test_refuses_extract_table_tags_true_or_string_boolean(self):
    for bad_value in (True, "false", "true", "${EXTRACT_TAGS}"):
      with self.subTest(bad_value=bad_value):
        bad = copy.deepcopy(self.recipe)
        bad["source"]["config"]["extract_table_tags"] = bad_value
        with self.assertRaises(errors.RefusalError):
          recipe_lib.check(bad, _PROFILES)

  def test_refuses_classification_enabled_true_or_string_boolean(self):
    for bad_value in (True, "false", "true", "${CLASSIFY}"):
      with self.subTest(bad_value=bad_value):
        bad = copy.deepcopy(self.recipe)
        bad["source"]["config"]["classification"] = {"enabled": bad_value}
        with self.assertRaises(errors.RefusalError):
          recipe_lib.check(bad, _PROFILES)

  def test_refuses_domain_setting(self):
    bad = copy.deepcopy(self.recipe)
    bad["source"]["config"]["domain"] = {"sales": {"allow": [".*"]}}
    with self.assertRaises(errors.RefusalError):
      recipe_lib.check(bad, _PROFILES)

  def test_refuses_invalid_sampling_or_max_schema_size(self):
    for setting in ("schema_sampling_size", "max_schema_size"):
      for bad_value in (0, -5, True, "100", None):
        with self.subTest(setting=setting, bad_value=bad_value):
          bad = copy.deepcopy(self.recipe)
          bad["source"]["config"][setting] = bad_value
          with self.assertRaises(errors.RefusalError):
            recipe_lib.check(bad, _PROFILES)

  def test_accepts_only_schema_size_too_large_warning(self):
    accepted = extraction.check(
        extraction.Extraction(
            warnings=(
                extraction.LogEntry(
                    title="Schema Size Too Large",
                    message=(
                        "Downsampling the table schema because max_schema_size"
                        " threshold was exceeded"
                    ),
                    contexts=(
                        "collection=urn:li:dataset:(urn:li:dataPlatform:"
                        "dynamodb,shop-prod.us-east-1.wide,PROD),"
                        " max_schema_size=300",
                    ),
                ),
            ),
            warning_total=1,
            records_written=4,
        ),
        _PROFILE.normal_warnings,
    )
    self.assertEqual(len(accepted), 1)

    with self.assertRaises(errors.RefusalError):
      extraction.check(
          extraction.Extraction(
              warnings=(
                  extraction.LogEntry(
                      title="DynamoDB Tags",
                      message="Failed to extract tags for table.",
                  ),
              ),
              warning_total=1,
              records_written=4,
          ),
          _PROFILE.normal_warnings,
      )

  def test_redacts_aws_credentials_profile_and_endpoint_url(self):
    endpoint = (
        "https://svcuser:svcpass-secret@private.internal.example:8443/ddb"
        "?token=tok123"
    )
    secret_recipe = copy.deepcopy(self.recipe)
    secret_recipe["source"]["config"].update({
        "aws_access_key_id": "AKIA" + "EXAMPLEKEY123456",
        "aws_secret_access_key": "super-" + "secret-aws-key-value",
        "aws_session_token": "IQoJb3Jp" + "fake-session-token",
        "aws_role": "arn:aws:iam::123456789012:role/secret-reader",
        "aws_profile": "prod-dynamodb-sso",
        "aws_endpoint_url": endpoint,
    })
    secrets = redaction.secret_texts(secret_recipe, _PROFILE)

    for value in (
        "AKIA" + "EXAMPLEKEY123456",
        "super-" + "secret-aws-key-value",
        "IQoJb3Jp" + "fake-session-token",
        "arn:aws:iam::123456789012:role/secret-reader",
        "prod-dynamodb-sso",
        endpoint,
        "svcpass-secret",
    ):
      with self.subTest(value=value):
        self.assertNotIn(value, redaction.redact(f"err: {value}", secrets))

    plain_endpoint = "https://vpce-private.internal.example:8443"
    plain_recipe = copy.deepcopy(self.recipe)
    plain_recipe["source"]["config"]["aws_endpoint_url"] = plain_endpoint
    plain_secrets = redaction.secret_texts(plain_recipe, _PROFILE)
    self.assertIn(plain_endpoint, plain_secrets)
    self.assertNotIn(
        plain_endpoint,
        redaction.redact(f"err: {plain_endpoint}", plain_secrets),
    )


class ResourcePathTest(unittest.TestCase):
  """End-to-end tests of DynamoDB `entrySource.resource` paths."""

  def test_entry_source_resources_use_numeric_project_when_passed(self):
    self.assertIs(_PROFILE.resource_with_project, True)
    numeric_group = gcp.EntryGroup(
        testing_support.PROJECT_NUMBER, "us-central1", "dynamodb-shop-prod"
    )
    recipe = yaml.safe_load(
        (_RECIPES / "dynamodb.yaml").read_text(encoding="utf-8")
    )
    records = json.loads(_DYNAMODB_OUTPUT.read_text(encoding="utf-8"))

    with tempfile.TemporaryDirectory() as tmpdir:
      out_path = pathlib.Path(tmpdir) / "kc_import.jsonl"
      run_lib.run(
          run_lib.Options(
              recipe=pathlib.Path("dynamodb.yaml"),
              entry_group=numeric_group,
              output=out_path,
          ),
          testing_support.environment(
              recipe,
              testing_support.FakeDatahub(records),
              testing_support.google_cloud(),
              [],
          ),
      )
      entries = {
          import_items.entry_id_from_name(json.loads(line)["entry"]["name"]): (
              json.loads(line)["entry"]
          )
          for line in out_path.read_text(encoding="utf-8").splitlines()
      }

    self.assertEqual(
        entries["instance/shop-prod"]["entrySource"]["resource"],
        "projects/123456789012/instances/shop-prod",
    )
    self.assertEqual(
        entries["instance/shop-prod/schemas/carts"]["entrySource"]["resource"],
        "projects/123456789012/instances/shop-prod/schemas/carts",
    )
    self.assertEqual(
        entries["instance/shop-prod/schemas/store_sales"]["entrySource"][
            "resource"
        ],
        "projects/123456789012/instances/shop-prod/schemas/store_sales",
    )


class GoldenRunTest(unittest.TestCase):

  def test_recorded_output_matches_golden_import_file_byte_for_byte(self):
    records = json.loads(_DYNAMODB_OUTPUT.read_text(encoding="utf-8"))
    # Non-vacuous check: fixture actually contains omitted custom properties
    # and unused aspects (`status`, `dataPlatformInstance`) that must not leak
    # into golden output.
    self.assertTrue(
        any(
            "table.totalItems"
            in r.get("aspect", {}).get("json", {}).get("customProperties", {})
            and "table.arn"
            in r.get("aspect", {}).get("json", {}).get("customProperties", {})
            for r in records
            if r.get("aspectName") == "datasetProperties"
        )
    )
    self.assertTrue(any(r.get("aspectName") == "status" for r in records))
    self.assertTrue(
        any(r.get("aspectName") == "dataPlatformInstance" for r in records)
    )

    recipe = yaml.safe_load(
        (_RECIPES / "dynamodb.yaml").read_text(encoding="utf-8")
    )
    datahub = testing_support.FakeDatahub(
        records,
        warnings=(
            extraction.LogEntry(
                title="Schema Size Too Large",
                message=(
                    "Downsampling the table schema because max_schema_size"
                    " threshold was exceeded"
                ),
                contexts=(
                    "collection=urn:li:dataset:(urn:li:dataPlatform:dynamodb,"
                    "shop-prod.us-east-1.zz_edge_wide_350,PROD),"
                    " max_schema_size=300",
                ),
            ),
        ),
    )
    http = testing_support.google_cloud()
    lines: list[str] = []

    with tempfile.TemporaryDirectory() as tmpdir:
      out_path = pathlib.Path(tmpdir) / "kc_import.jsonl"
      run_lib.run(
          run_lib.Options(
              recipe=pathlib.Path("dynamodb.yaml"),
              entry_group=_DYNAMODB_ENTRY_GROUP,
              output=out_path,
          ),
          testing_support.environment(recipe, datahub, http, lines),
      )
      actual = out_path.read_text(encoding="utf-8")

    expected = _DYNAMODB_GOLDEN.read_text(encoding="utf-8")
    self.assertEqual(actual, expected)
    self.assertNotIn("table.totalItems", actual)
    self.assertNotIn("table.arn", actual)
    self.assertNotIn("urn:li:", actual.lower())
    self.assertNotIn("datahub", actual.lower())
    self.assertTrue(
        any("extractor warning accepted as normal" in line for line in lines)
    )


if __name__ == "__main__":
  unittest.main()
