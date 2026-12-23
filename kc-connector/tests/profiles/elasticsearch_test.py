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

"""Unit tests for the Elasticsearch source profile."""

import json
import pathlib
from typing import Any
import unittest

import kc_connector
from kc_connector import profiles
from kc_connector.core import convert
from kc_connector.core import entities as entities_lib
from kc_connector.core import errors
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.profiles import elasticsearch
import yaml

_RECIPE_TEMPLATE = (
    pathlib.Path(kc_connector.__file__).parent
    / "recipes"
    / "elasticsearch.yaml"
)
_TESTDATA = (
    pathlib.Path(__file__).resolve().parent.parent / "testdata" / "elasticsearch"
)

_TARGET = import_items.Target(
    project_number="123456789012",
    location="us-central1",
    entry_group="elasticsearch-dev-poc",
    project_id="my-project",
)


def _es_entity(
    name: str,
    *,
    instance: str = "valumart-elasticsearch",
    sub_type: str = "Index",
    fields: list[dict[str, Any]] | None = None,
    raw_schema: dict[str, Any] | None = None,
    custom_properties: dict[str, str] | None = None,
) -> model.Entity:
  """Builds a realistic DataHub Elasticsearch dataset entity."""
  urn = f"urn:li:dataset:(urn:li:dataPlatform:elasticsearch,{instance}.{name},PROD)"
  if fields is None:
    fields = [
        {
            "fieldPath": "[version=2.0].[type=keyword].id",
            "nativeDataType": "keyword",
            "nullable": True,
            "type": {"type": {"com.linkedin.schema.StringType": {}}},
        },
    ]
  schema_aspect: dict[str, Any] = {
      "schemaName": name,
      "fields": fields,
  }
  if raw_schema is not None:
    schema_aspect["platformSchema"] = {
        "com.linkedin.schema.OtherSchema": {
            "rawSchema": json.dumps(raw_schema),
        }
    }
  aspects: dict[str, Any] = {
      "schemaMetadata": schema_aspect,
      "subTypes": {"typeNames": [sub_type]},
      "datasetProperties": {
          "customProperties": (
              custom_properties
              if custom_properties is not None
              else {"num_shards": "1", "num_replicas": "0"}
          )
      },
      "dataPlatformInstance": {
          "platform": "urn:li:dataPlatform:elasticsearch",
          "instance": (
              f"urn:li:dataPlatformInstance:(urn:li:dataPlatform:elasticsearch,{instance})"
          ),
      },
      "status": {"removed": False},
  }
  return model.Entity(urn=urn, entity_type="dataset", aspects=aspects)


class ElasticsearchProfileTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.profile = elasticsearch.ElasticsearchProfile()

  def test_registered_in_profiles_registry(self):
    self.assertIsInstance(
        profiles.by_source_type()["elasticsearch"],
        elasticsearch.ElasticsearchProfile,
    )

  def test_converts_index_with_raw_schema_enrichment_and_project_resource(self):
    raw_mapping = {
        "dynamic": "strict",
        "_meta": {
            "owner": "elena.xu.245@example.test",
            "description": "Product catalog search index.",
            "columns": {
                "item_sk": "Unique item surrogate key.",
                "embedding": "384-d unit vector.",
                "variants.sku": "Variant SKU code.",
            },
        },
        "properties": {
            "item_sk": {"type": "long"},
            "title": {
                "type": "text",
                "analyzer": "english",
                "fields": {"keyword": {"type": "keyword"}},
            },
            "price": {"type": "scaled_float", "scaling_factor": 100},
            "embedding": {
                "type": "dense_vector",
                "dims": 384,
                "index": True,
                "similarity": "cosine",
            },
            "variants": {
                "type": "nested",
                "properties": {
                    "sku": {"type": "keyword"},
                    "in_stock": {"type": "boolean"},
                },
            },
            "location": {"type": "geo_point"},
            "created_at": {"type": "date"},
        },
    }
    fields = [
        {
            "fieldPath": "[version=2.0].[type=long].item_sk",
            "nativeDataType": "long",
            "nullable": True,
            "type": {"type": {"com.linkedin.schema.NumberType": {}}},
        },
        {
            "fieldPath": "[version=2.0].[type=text].title",
            "nativeDataType": "text",
            "nullable": True,
            "type": {"type": {"com.linkedin.schema.StringType": {}}},
        },
        {
            "fieldPath": "[version=2.0].[type=scaled_float].price",
            "nativeDataType": "scaled_float",
            "nullable": True,
            "type": {"type": {"com.linkedin.schema.NumberType": {}}},
        },
        {
            "fieldPath": "[version=2.0].[type=dense_vector].embedding",
            "nativeDataType": "dense_vector",
            "nullable": True,
            "type": {"type": {"com.linkedin.schema.NullType": {}}},
        },
        {
            "fieldPath": "[version=2.0].[type=properties].variants",
            "nativeDataType": "properties",
            "nullable": True,
            "type": {"type": {"com.linkedin.schema.RecordType": {}}},
        },
        {
            "fieldPath": (
                "[version=2.0].[type=properties].variants.[type=keyword].sku"
            ),
            "nativeDataType": "keyword",
            "nullable": True,
            "type": {"type": {"com.linkedin.schema.StringType": {}}},
        },
        {
            "fieldPath": (
                "[version=2.0].[type=properties].variants"
                ".[type=boolean].in_stock"
            ),
            "nativeDataType": "boolean",
            "nullable": True,
            "type": {"type": {"com.linkedin.schema.BooleanType": {}}},
        },
        {
            "fieldPath": "[version=2.0].[type=geo_point].location",
            "nativeDataType": "geo_point",
            "nullable": True,
            "type": {"type": {"com.linkedin.schema.RecordType": {}}},
        },
        {
            "fieldPath": "[version=2.0].[type=date].created_at",
            "nativeDataType": "date",
            "nullable": True,
            "type": {"type": {"com.linkedin.schema.DateType": {}}},
        },
    ]
    entity = _es_entity(
        "products-v1",
        fields=fields,
        raw_schema=raw_mapping,
        custom_properties={
            "aliases": "products",
            "num_shards": "1",
            "num_replicas": "0",
            "ignored_internal_key": "should_not_leak",
        },
    )
    output = entities_lib.DatahubOutput(
        entities=(entity,),
        records=5,
        repeated_aspects=0,
        run_id="run-1",
        last_observed_ms=1700000000000,
    )
    converted = convert.convert(
        self.profile,
        "valumart-elasticsearch",
        {"platform_instance": "valumart-elasticsearch"},
        output,
        allow_empty=False,
    )
    items = import_items.build(self.profile, converted, _TARGET)
    self.assertEqual(len(items), 2)

    # Check instance entry
    inst = items[0]["entry"]
    self.assertTrue(
        inst["name"].endswith("/entries/instance/valumart-elasticsearch")
    )
    self.assertEqual(
        inst["entryType"],
        "projects/dataplex-connector-types/locations/global/entryTypes/database-instance",
    )
    self.assertEqual(
        inst["fullyQualifiedName"], "elasticsearch:valumart-elasticsearch"
    )
    self.assertEqual(
        inst["entrySource"]["resource"],
        "projects/my-project/instances/valumart-elasticsearch",
    )
    self.assertEqual(inst["entrySource"]["system"], "ELASTICSEARCH")
    inst_meta = inst["aspects"][
        "dataplex-connector-types.global.source-metadata"
    ]["data"]
    self.assertEqual(
        inst_meta, {"system": "ELASTICSEARCH", "nativeType": "CLUSTER"}
    )

    # Check index entry
    idx = items[1]["entry"]
    self.assertTrue(
        idx["name"].endswith(
            "/entries/instance/valumart-elasticsearch/schemas/products-v1"
        )
    )
    self.assertEqual(
        idx["entryType"],
        "projects/dataplex-connector-types/locations/global/entryTypes/database-schema",
    )
    self.assertEqual(idx["parentEntry"], inst["name"])
    self.assertEqual(
        idx["fullyQualifiedName"],
        "elasticsearch:index:valumart-elasticsearch.products-v1",
    )
    self.assertEqual(
        idx["entrySource"]["resource"],
        "projects/my-project/instances/valumart-elasticsearch/schemas/products-v1",
    )
    self.assertEqual(idx["entrySource"]["displayName"], "products-v1")
    self.assertEqual(
        idx["entrySource"]["description"], "Product catalog search index."
    )

    idx_meta = idx["aspects"][
        "dataplex-connector-types.global.source-metadata"
    ]["data"]
    self.assertEqual(idx_meta["system"], "ELASTICSEARCH")
    self.assertEqual(idx_meta["nativeType"], "INDEX")
    props = idx_meta["properties"]
    self.assertEqual(props["schema_source"], "DECLARED")
    self.assertEqual(props["aliases"], "products")
    self.assertEqual(props["num_shards"], "1")
    self.assertEqual(props["num_replicas"], "0")
    self.assertEqual(props["dynamic_mapping"], "strict")
    self.assertEqual(props["schema_fields_omitted"], "0")
    self.assertNotIn("owner", props)
    self.assertNotIn("ignored_internal_key", props)

    # Check schema fields
    schema_fields = {
        f["name"]: f
        for f in idx["aspects"]["dataplex-types.global.schema"]["data"][
            "fields"
        ]
    }
    self.assertEqual(schema_fields["item_sk"]["metadataType"], "NUMBER")
    self.assertEqual(schema_fields["item_sk"]["dataType"], "long")
    self.assertEqual(
        schema_fields["item_sk"]["description"], "Unique item surrogate key."
    )
    self.assertEqual(schema_fields["title"]["metadataType"], "STRING")
    self.assertEqual(
        schema_fields["title"]["annotations"],
        {"analyzer": "english", "sub_fields": "keyword"},
    )
    self.assertEqual(
        schema_fields["price"]["annotations"], {"scaling_factor": "100"}
    )
    self.assertEqual(schema_fields["embedding"]["metadataType"], "OTHER")
    self.assertEqual(schema_fields["embedding"]["dataType"], "dense_vector")
    self.assertEqual(
        schema_fields["embedding"]["annotations"],
        {"dims": "384", "similarity": "cosine", "index": "true"},
    )
    self.assertEqual(schema_fields["variants"]["metadataType"], "STRUCT")
    self.assertEqual(schema_fields["variants"]["dataType"], "nested")
    self.assertEqual(schema_fields["variants"]["mode"], "REPEATED")
    variant_children = {
        f["name"]: f for f in schema_fields["variants"]["fields"]
    }
    self.assertEqual(
        variant_children["sku"]["description"], "Variant SKU code."
    )
    self.assertEqual(variant_children["in_stock"]["metadataType"], "BOOLEAN")
    self.assertEqual(schema_fields["location"]["metadataType"], "GEOSPATIAL")
    self.assertEqual(schema_fields["created_at"]["metadataType"], "TIMESTAMP")

    # Zero datahub or urn:li: leaks anywhere in serialized JSONL
    serialized = "\n".join(json.dumps(item) for item in items).lower()
    self.assertNotIn("urn:li:", serialized)
    self.assertNotIn("datahub", serialized)

  def test_converts_datastream_and_utf8_names(self):
    ds = _es_entity(
        "iot-sensor-readings",
        sub_type="Datastream",
        custom_properties={"numPartitions": "3"},
    )
    utf8 = _es_entity("zz_edge_café_ventes")
    dotted = _es_entity("logs.app.v1")
    output = entities_lib.DatahubOutput(
        entities=(ds, utf8, dotted),
        records=15,
        repeated_aspects=1,
        run_id="run-2",
        last_observed_ms=1700000000000,
    )
    converted = convert.convert(
        self.profile,
        "valumart-elasticsearch",
        {"platform_instance": "valumart-elasticsearch"},
        output,
        allow_empty=False,
    )
    items = import_items.build(self.profile, converted, _TARGET)
    by_display = {
        item["entry"]["entrySource"]["displayName"]: item["entry"]
        for item in items
    }

    ds_entry = by_display["iot-sensor-readings"]
    ds_meta = ds_entry["aspects"][
        "dataplex-connector-types.global.source-metadata"
    ]["data"]
    self.assertEqual(ds_meta["nativeType"], "DATA_STREAM")
    self.assertEqual(ds_meta["properties"]["num_partitions"], "3")
    self.assertEqual(
        ds_entry["fullyQualifiedName"],
        "elasticsearch:index:valumart-elasticsearch.iot-sensor-readings",
    )

    utf8_entry = by_display["zz_edge_café_ventes"]
    self.assertTrue(
        utf8_entry["name"].endswith("/schemas/zz_edge_caf~C3~A9_ventes")
    )
    self.assertEqual(
        utf8_entry["entrySource"]["resource"],
        "projects/my-project/instances/valumart-elasticsearch/schemas/zz_edge_café_ventes",
    )

    dotted_entry = by_display["logs.app.v1"]
    self.assertEqual(
        dotted_entry["fullyQualifiedName"],
        "elasticsearch:index:valumart-elasticsearch.`logs.app.v1`",
    )

  def test_skips_system_indices(self):
    entities = (
        _es_entity("item"),
        _es_entity(".kibana_8.19"),
        _es_entity("_internal"),
        _es_entity("ilm-history-7-000001"),
    )
    conversion = self.profile.convert(entities, {})
    self.assertEqual(len(conversion.objects), 1)
    self.assertEqual(conversion.objects[0].name, "item")
    self.assertEqual(len(conversion.skipped), 3)
    self.assertTrue(all(s.rule == "system index" for s in conversion.skipped))

  def test_omits_invalid_schema_field_paths(self):
    entity = _es_entity(
        "special_fields",
        fields=[
            {
                "fieldPath": "[version=2.0].[type=keyword].good_field",
                "nativeDataType": "keyword",
                "nullable": True,
                "type": {"type": {"com.linkedin.schema.StringType": {}}},
            },
            {
                "fieldPath": "[version=2.0].[type=keyword].bad@field",
                "nativeDataType": "keyword",
                "nullable": True,
                "type": {"type": {"com.linkedin.schema.StringType": {}}},
            },
            {
                "fieldPath": "[version=2.0].[type=keyword].bad*field",
                "nativeDataType": "keyword",
                "nullable": True,
                "type": {"type": {"com.linkedin.schema.StringType": {}}},
            },
        ],
    )
    conversion = self.profile.convert((entity,), {})
    self.assertEqual(len(conversion.objects), 1)
    schema = conversion.objects[0].schema
    self.assertIsNotNone(schema)
    assert schema is not None
    self.assertEqual([f.name for f in schema.fields], ["good_field"])
    self.assertEqual(schema.omitted_paths, ("bad@field", "bad*field"))

  def test_recipe_template_and_rules(self):
    text = _RECIPE_TEMPLATE.read_text(encoding="utf-8")
    self.assertNotIn("datahub", text.lower())
    parsed = yaml.safe_load(text)
    checked = recipe_lib.check(parsed, profiles.by_source_type())
    self.assertEqual(checked.key, "search-prod")
    self.assertIs(parsed["source"]["config"]["use_ssl"], True)
    self.assertIs(parsed["source"]["config"]["verify_certs"], True)

    # Profiling enabled is refused
    bad_prof = yaml.safe_load(text)
    bad_prof["source"]["config"]["profiling"]["enabled"] = True
    with self.assertRaises(errors.RefusalError):
      recipe_lib.check(bad_prof, profiles.by_source_type())

    # Index templates enabled is refused
    bad_tpl = yaml.safe_load(text)
    bad_tpl["source"]["config"]["ingest_index_templates"] = True
    with self.assertRaises(errors.RefusalError):
      recipe_lib.check(bad_tpl, profiles.by_source_type())

  def test_rejects_unknown_subtype(self):
    entity = _es_entity("my-template", sub_type="Index Template")
    conversion = self.profile.convert((entity,), {})
    self.assertEqual(len(conversion.problems), 1)
    self.assertIn("Index Template", conversion.problems[0].message)

  def test_golden_fixture_matches_expected_jsonl(self):
    dh_out = entities_lib.read(_TESTDATA / "datahub_output.json")
    converted = convert.convert(
        self.profile,
        "search-prod",
        {"platform_instance": "search-prod"},
        dh_out,
        allow_empty=False,
    )
    target = import_items.Target(
        project_number="123456789012",
        location="us-central1",
        entry_group="elasticsearch-search-prod",
        project_id="my-project",
    )
    actual = (
        "\n".join(
            import_items.dumps(item)
            for item in import_items.build(self.profile, converted, target)
        )
        + "\n"
    )
    expected = (_TESTDATA / "kc_import.golden.jsonl").read_text(
        encoding="utf-8"
    )
    self.assertEqual(actual, expected)

  def test_empty_fields_omits_schema_aspect_and_schema_source(self):
    entity = _es_entity("empty_idx", fields=[])
    output = entities_lib.DatahubOutput(
        entities=(entity,),
        records=1,
        repeated_aspects=0,
        run_id="r1",
        last_observed_ms=1700000000000,
    )
    converted = convert.convert(
        self.profile,
        "valumart-elasticsearch",
        {"platform_instance": "valumart-elasticsearch"},
        output,
        allow_empty=False,
    )
    items = import_items.build(self.profile, converted, _TARGET)
    idx = items[1]["entry"]
    self.assertNotIn("dataplex-types.global.schema", idx["aspects"])
    props = idx["aspects"]["dataplex-connector-types.global.source-metadata"][
        "data"
    ]["properties"]
    self.assertNotIn("schema_source", props)

  def test_all_omitted_fields_omits_empty_schema_but_records_omitted_paths(
      self,
  ):
    entity = _es_entity(
        "only_at_fields",
        fields=[
            {
                "fieldPath": "[version=2.0].[type=date].@timestamp",
                "nativeDataType": "date",
                "nullable": True,
                "type": {"type": {"com.linkedin.schema.DateType": {}}},
            },
            {
                "fieldPath": "[version=2.0].[type=keyword].@version",
                "nativeDataType": "keyword",
                "nullable": True,
                "type": {"type": {"com.linkedin.schema.StringType": {}}},
            },
        ],
    )
    output = entities_lib.DatahubOutput(
        entities=(entity,),
        records=1,
        repeated_aspects=0,
        run_id="r1",
        last_observed_ms=1700000000000,
    )
    converted = convert.convert(
        self.profile,
        "valumart-elasticsearch",
        {"platform_instance": "valumart-elasticsearch"},
        output,
        allow_empty=False,
    )
    items = import_items.build(self.profile, converted, _TARGET)
    idx = items[1]["entry"]
    self.assertNotIn("dataplex-types.global.schema", idx["aspects"])
    props = idx["aspects"]["dataplex-connector-types.global.source-metadata"][
        "data"
    ]["properties"]
    self.assertNotIn("schema_source", props)
    self.assertIn("2", props["schema_fields_omitted"])
    self.assertIn("@timestamp", props["schema_fields_omitted"])

  def test_unparseable_v2_field_path_returns_problem(self):
    entity = _es_entity(
        "bad_v2_path",
        fields=[
            {
                "fieldPath": "[version=2.0].not_a_type_segment",
                "nativeDataType": "keyword",
                "nullable": True,
                "type": {"type": {"com.linkedin.schema.StringType": {}}},
            },
        ],
    )
    conversion = self.profile.convert((entity,), {})
    self.assertEqual(len(conversion.objects), 0)
    self.assertEqual(len(conversion.problems), 1)
    self.assertIn("unparseable v2 fieldPath", conversion.problems[0].message)

  def test_defensive_guards_and_description_precedence(self):
    bad_sub = model.Entity(
        "urn:li:dataset:(urn:li:dataPlatform:elasticsearch,c.bad1,PROD)",
        "dataset",
        {
            "subTypes": None,
            "schemaMetadata": {"schemaName": "bad1", "fields": []},
        },
    )
    bad_schema = model.Entity(
        "urn:li:dataset:(urn:li:dataPlatform:elasticsearch,c.bad2,PROD)",
        "dataset",
        {"subTypes": {"typeNames": ["Index"]}, "schemaMetadata": None},
    )
    conv = self.profile.convert((bad_sub, bad_schema), {})
    self.assertEqual(len(conv.problems), 2)

    entity = _es_entity("malformed_raw")
    entity.aspects["datasetProperties"] = None
    entity.aspects["schemaMetadata"]["platformSchema"] = {
        "com.linkedin.schema.OtherSchema": {"rawSchema": "{not-json"}
    }
    conv_ok = self.profile.convert((entity,), {})
    self.assertEqual(len(conv_ok.objects), 1)
    self.assertEqual(len(conv_ok.problems), 0)

    prec = _es_entity(
        "precedence_idx",
        fields=[
            {
                "fieldPath": "[version=2.0].[type=scaled_float].amount",
                "nativeDataType": "scaled_float",
                "description": "from datahub",
                "nullable": True,
                "type": {"type": {"com.linkedin.schema.NumberType": {}}},
            },
        ],
        raw_schema={
            "_meta": {"columns": {"amount": "from _meta.columns"}},
            "properties": {
                "amount": {
                    "type": "scaled_float",
                    "scaling_factor": float("nan"),
                    "meta": {"description": "from field meta"},
                }
            },
        },
    )
    (obj,) = self.profile.convert((prec,), {}).objects
    assert obj.schema is not None
    self.assertEqual(obj.schema.fields[0].description, "from field meta")
    self.assertEqual(obj.schema.fields[0].annotations, {})


if __name__ == "__main__":
  unittest.main()
