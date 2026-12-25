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

"""Tests of the Kafka profile.

They cover cluster/topic mapping, unified topic-config aspects, Avro, Protobuf
and JSON Schema parsing, key/value schema split, business tags, bootstrap FQN
derivation, recipe checks, and secret redaction.

They also check the recipe template, and the golden tests run the connector
on recorded extractor output and compare the import file byte for byte.
"""

from collections.abc import Mapping
import copy
import json
import pathlib
import tempfile
import time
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
from kc_connector.core import schema_tree
from kc_connector.profiles import kafka
from kc_connector.profiles import streaming_schema
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_KAFKA_OUTPUT = testing_support.TESTDATA / "kafka" / "datahub_output.json"
_KAFKA_GOLDEN = (
    testing_support.TESTDATA / "kafka" / "kc_import.golden.jsonl"
)
_KAFKA_ENTRY_GROUP = gcp.EntryGroup(
    testing_support.PROJECT, "us-central1", "kafka-shop-events"
)
_KAFKA_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "kafka",
        "config": {
            "connection": {
                "bootstrap": "broker1.example.com:9092",
                "schema_registry_url": (
                    "https://schema-registry.example.com:8081"
                ),
                "consumer_config": {
                    "security.protocol": "SASL_SSL",
                    "sasl.mechanism": "SCRAM-SHA-512",
                    "sasl.username": "dh_reader",
                    "sasl.password": "not-a-real-kafka-password",
                },
            },
            "platform_instance": "shop-events",
            "env": "PROD",
            "disable_topic_record_naming_strategy": True,
            "schema_resolution": {"enabled": False},
            "profiling": {"enabled": False},
            "ingest_schemas_as_entities": False,
            "confluent_catalog": {"enabled": False},
            "stateful_ingestion": {"enabled": False},
        },
    },
    "pipeline_name": "kc-kafka-shop-events",
}

_PROFILE = kafka.KafkaProfile()
_PROFILES = profiles.by_source_type()
_SETTINGS = {
    "platform_instance": "shop-events",
    "connection.bootstrap": "broker1.example.com:9092",
}
_TOPIC_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:kafka,shop-events.shop.orders,PROD)"
)


def _kafka_recipe() -> dict[str, Any]:
  """Returns a copy of the Kafka recipe that a test may change."""
  return copy.deepcopy(dict(_KAFKA_RECIPE))


def _kafka_records() -> list[dict[str, Any]]:
  """Returns the records of the recorded Kafka DataHub output."""
  return testing_support.records_of(_KAFKA_OUTPUT)


def _topic(**aspects) -> model.Entity:
  aspects.setdefault("subTypes", {"typeNames": ["Topic"]})
  aspects.setdefault("datasetProperties", {"name": "shop.orders"})
  return model.Entity(_TOPIC_URN, "dataset", aspects)


def _field(
    path: str,
    native_type: str = "string",
    type_class: str = "StringType",
    *,
    is_part_of_key: bool = False,
    json_props: str | None = None,
    description: str | None = None,
) -> dict[str, object]:
  item: dict[str, object] = {
      "fieldPath": path,
      "nullable": False,
      "nativeDataType": native_type,
      "isPartOfKey": is_part_of_key,
      "type": {"type": {f"com.linkedin.schema.{type_class}": {}}},
  }
  if json_props is not None:
    item["jsonProps"] = json_props
  if description is not None:
    item["description"] = description
  return item


def _convert(entity: model.Entity, settings=None) -> model.Conversion:
  return _PROFILE.convert([entity], _SETTINGS if settings is None else settings)


def _only_object(entity: model.Entity, settings=None) -> model.SourceObject:
  conversion = _convert(entity, settings)
  if conversion.problems or conversion.skipped:
    raise AssertionError(f"not mapped to an object: {conversion}")
  (obj,) = conversion.objects
  return obj


class TopLevelTest(unittest.TestCase):

  def test_cluster_with_non_loopback_bootstrap(self):
    top = _PROFILE.top_level(
        "shop-events",
        {
            "platform_instance": "shop-events",
            "connection.bootstrap": (
                "broker1.example.com:9092,broker2.example.com:9092"
            ),
        },
    )

    self.assertEqual(top.level, "cluster")
    self.assertEqual(top.name, "shop-events")
    self.assertEqual(top.native_type, "CLUSTER")
    self.assertEqual(top.fqn_name, "broker1.example.com:9092")
    self.assertFalse(top.omit_fqn)

  def test_cluster_strips_protocol_prefix_from_bootstrap(self):
    top = _PROFILE.top_level(
        "shop-events",
        {"connection.bootstrap": "SASL_SSL://broker1.example.com:9093"},
    )

    self.assertEqual(top.fqn_name, "broker1.example.com:9093")
    self.assertFalse(top.omit_fqn)

  def test_loopback_bootstrap_preserves_fqn(self):
    cases = (
        ("localhost:9092", "localhost:9092"),
        ("LOCALHOST:9092", "LOCALHOST:9092"),
        ("127.0.0.1:9092", "127.0.0.1:9092"),
        ("127.0.1.1:9092", "127.0.1.1:9092"),
        ("[::1]:9092", "[::1]:9092"),
        ("::1", "[::1]"),
        ("PLAINTEXT://localhost:9092", "localhost:9092"),
    )
    for bootstrap, expected in cases:
      with self.subTest(bootstrap=bootstrap):
        top = _PROFILE.top_level(
            "shop-events", {"connection.bootstrap": bootstrap}
        )
        self.assertEqual(top.fqn_name, expected)
        self.assertFalse(top.omit_fqn)

  def test_bootstrap_never_puts_user_info_path_or_query_into_fqn(self):
    cases = (
        ("SASL_SSL://dh_reader:s3cret@broker1.example.com:9093",
         "broker1.example.com:9093"),
        ("dh_reader:s3cret@broker1.example.com:9093",
         "broker1.example.com:9093"),
        ("SASL_SSL://dh_reader@[2001:db8::1]:9093", "[2001:db8::1]:9093"),
        ("broker1.example.com", "broker1.example.com"),
    )
    for bootstrap, expected in cases:
      with self.subTest(bootstrap=bootstrap):
        top = _PROFILE.top_level(
            "shop-events", {"connection.bootstrap": bootstrap}
        )
        self.assertEqual(top.fqn_name, expected)
        self.assertNotIn("s3cret", top.fqn_name)
        self.assertNotIn("dh_reader", top.fqn_name)

  def test_bootstrap_skips_addresses_with_a_bad_port_or_a_path(self):
    cases = (
        "broker1.example.com:99999",
        "broker1.example.com:notaport",
        "broker1.example.com:9092/path",
        "broker1.example.com:9092?query=1",
        "broker1.example.com:9092#fragment",
        "[2001:db8::1",
    )
    for bad in cases:
      with self.subTest(bootstrap=bad):
        top = _PROFILE.top_level(
            "shop-events",
            {"connection.bootstrap": f"{bad},broker2.example.com:9092"},
        )
        self.assertEqual(top.fqn_name, "broker2.example.com:9092")
        alone = _PROFILE.top_level("shop-events", {"connection.bootstrap": bad})
        self.assertIsNone(alone.fqn_name)

  def test_profile_uses_only_cluster_and_topic_levels(self):
    self.assertEqual(_PROFILE.levels, ("cluster", "topic"))

  def test_entry_source_system_is_upper_case(self):
    self.assertEqual(_PROFILE.entry_source_system, "KAFKA")

  def test_missing_bootstrap_omits_fqn(self):
    for bootstrap in ("", None):
      with self.subTest(bootstrap=bootstrap):
        settings = (
            {"connection.bootstrap": bootstrap} if bootstrap is not None else {}
        )
        top = _PROFILE.top_level("shop-events", settings)
        self.assertIsNone(top.fqn_name)
        self.assertTrue(top.omit_fqn)


class ConvertTest(unittest.TestCase):

  def test_tag_entity_is_skipped(self):
    entity = model.Entity(
        "urn:li:tag:orders", "tag", {"tagKey": {"name": "orders"}}
    )

    conversion = _convert(entity)

    self.assertEqual(conversion.objects, ())
    self.assertEqual(
        conversion.skipped, (model.Skipped("urn:li:tag:orders", "tag entity"),)
    )
    self.assertEqual(conversion.problems, ())

  def test_schemaless_topic_with_configs(self):
    entity = _topic(
        datasetProperties={
            "name": "shop.payments",
            "customProperties": {
                "Partitions": "3",
                "Replication Factor": "2",
                "retention.ms": "604800000",
                "retention.bytes": "-1",
                "cleanup.policy": "compact,delete",
                "min.insync.replicas": "2",
                "max.message.bytes": "1048588",
                "unclean.leader.election.enable": "true",
            },
        }
    )

    obj = _only_object(entity)

    self.assertEqual(obj.level, "topic")
    self.assertEqual(obj.name, "shop.payments")
    self.assertEqual(obj.native_type, "TOPIC")
    self.assertIsNone(obj.parent_urn)
    self.assertIsNone(obj.schema)
    self.assertEqual(
        obj.aspects,
        {
            "topic-config": {
                "partitionCount": 3,
                "replicationFactor": 2,
                "retentionMs": 604800000,
                "retentionBytes": -1,
                "cleanupPolicy": "COMPACT_DELETE",
                "nativeCleanupPolicy": "compact,delete",
                "minInSyncReplicas": 2,
                "maxMessageBytes": 1048588,
                "uncleanLeaderElection": True,
            },
        },
    )

  def test_partial_topic_config_without_describe_configs_succeeds(self):
    entity = _topic(
        datasetProperties={
            "name": "shop.partial",
            "customProperties": {"Partitions": "4", "Replication Factor": "3"},
        }
    )

    obj = _only_object(entity)

    self.assertEqual(
        obj.aspects,
        {"topic-config": {"partitionCount": 4, "replicationFactor": 3}},
    )

  def test_cleanup_policy_variants(self):
    cases = {
        "delete": "DELETE",
        "compact": "COMPACT",
        "compact,delete": "COMPACT_DELETE",
        "delete, compact": "COMPACT_DELETE",
        "custom_policy": "OTHER",
    }
    for raw, expected in cases.items():
      with self.subTest(raw=raw):
        obj = _only_object(
            _topic(
                datasetProperties={
                    "name": "t",
                    "customProperties": {"cleanup.policy": raw},
                }
            )
        )
        self.assertEqual(obj.aspects["topic-config"]["cleanupPolicy"], expected)
        self.assertEqual(
            obj.aspects["topic-config"]["nativeCleanupPolicy"], raw
        )

  def test_missing_configs_leaves_out_topic_config_aspect(self):
    obj = _only_object(_topic(datasetProperties={"name": "t"}))

    self.assertEqual(obj.aspects, {})

  def test_external_url_preserved_when_non_empty(self):
    obj = _only_object(
        _topic(
            datasetProperties={
                "name": "shop.orders",
                "externalUrl": (
                    " https://console.example.com/topics/shop.orders "
                ),
            }
        )
    )

    self.assertEqual(
        obj.properties,
        {"externalUrl": "https://console.example.com/topics/shop.orders"},
    )

    blank_obj = _only_object(
        _topic(datasetProperties={"name": "shop.orders", "externalUrl": "   "})
    )
    self.assertNotIn("externalUrl", blank_obj.properties)

  def test_external_url_strips_credentials_and_drops_unsafe_schemes(self):
    with_creds = _only_object(
        _topic(
            datasetProperties={
                "name": "shop.orders",
                "externalUrl": (
                    "https://reader:secret@console.example.com:8443/topics/shop.orders"
                ),
            }
        )
    )
    self.assertEqual(
        with_creds.properties,
        {"externalUrl": "https://console.example.com:8443/topics/shop.orders"},
    )

    for unsafe in (
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "file:///etc/passwd",
        "//evil.example/topics/shop.orders",
    ):
      with self.subTest(unsafe=unsafe):
        obj = _only_object(
            _topic(
                datasetProperties={
                    "name": "shop.orders",
                    "externalUrl": unsafe,
                }
            )
        )
        self.assertNotIn("externalUrl", obj.properties)

  def test_json_schema_top_level_description_fallback(self):
    entity = _topic(
        datasetProperties={"name": "shop.customers"},
        schemaMetadata={
            "hash": "abc",
            "platformSchema": {
                "com.linkedin.schema.KafkaSchema": {
                    "documentSchemaType": "JSON",
                    "documentSchema": (
                        '{"type": "object", "description": "Customer profile."}'
                    ),
                }
            },
            "fields": [{
                "fieldPath": "[version=2.0].[type=string].customer_id",
                "nativeDataType": "string",
                "type": {"type": {"com.linkedin.schema.StringType": {}}},
            }],
        },
    )

    obj = _only_object(entity)

    self.assertEqual(obj.description, "Customer profile.")
    self.assertEqual(obj.aspects["topic-config"]["valueFormat"], "JSON")

  def test_tags_become_business_tags_without_labels(self):
    entity = _topic(
        globalTags={
            "tags": [
                {"tag": "urn:li:tag:orders"},
                {"tag": "urn:li:tag:orders"},
                {"tag": "urn:li:tag:Invalid Label!"},
                {"tag": "urn:li:tag:tier-1_prod"},
            ]
        }
    )

    obj = _only_object(entity)

    self.assertEqual(
        obj.aspects["business-tags"],
        {
            "tags": [
                {"tagKey": "orders", "tagValue": ""},
                {"tagKey": "Invalid Label!", "tagValue": ""},
                {"tagKey": "tier-1_prod", "tagValue": ""},
            ]
        },
    )
    self.assertEqual(obj.labels, {})

  def test_entity_that_cannot_be_mapped_is_a_problem(self):
    cases = {
        "not known to come from": model.Entity("urn:li:chart:x", "chart", {}),
        "sub-types None": _topic(subTypes={}),
        r"sub-types \['Table'\]": _topic(subTypes={"typeNames": ["Table"]}),
        "dataset has no name": _topic(datasetProperties={}),
        "not an integer": _topic(
            datasetProperties={
                "name": "t",
                "customProperties": {"Partitions": "many"},
            }
        ),
        "not a boolean": _topic(
            datasetProperties={
                "name": "t",
                "customProperties": {"unclean.leader.election.enable": "maybe"},
            }
        ),
        "no list of fields": _topic(schemaMetadata={"fields": {}}),
        "has no type": _topic(
            schemaMetadata={"fields": [{"fieldPath": "a", "type": {}}]}
        ),
    }
    for message, entity in cases.items():
      with self.subTest(message=message):
        conversion = _convert(entity)
        self.assertEqual(conversion.objects, ())
        self.assertEqual(len(conversion.problems), 1)
        self.assertRegex(conversion.problems[0].message, message)

  def test_recorded_output_maps_without_problems(self):
    output = entities.parse(_kafka_records())

    conversion = _PROFILE.convert(output.entities, _SETTINGS)

    self.assertEqual(conversion.problems, ())
    self.assertEqual(len(conversion.skipped), 2)
    self.assertEqual(len(conversion.objects), 9)


class SchemaTest(unittest.TestCase):

  def test_empty_fields_leaves_out_schema_config(self):
    obj = _only_object(
        _topic(
            datasetProperties={
                "name": "t",
                "customProperties": {"Schema Name": "t-value"},
            },
            schemaMetadata={"fields": []},
        )
    )

    self.assertIsNone(obj.schema)
    self.assertNotIn("topic-config", obj.aspects)

  def test_avro_key_and_value_schema_with_logical_types_defaults_enums_and_tags(
      self,
  ):
    avro_doc = (
        '{"type":"record","name":"Order","namespace":"com.example.shop",'
        '"fields":['
        '{"name":"order_id","type":"string"},'
        '{"name":"status","type":{"type":"enum","name":"OrderStatus",'
        '"symbols":["OPEN","SHIPPED","CANCELLED"]}},'
        '{"name":"attrs","type":{"type":"map","values":"string"},"default":{}}'
        "]}"
    )
    entity = _topic(
        datasetProperties={
            "name": "shop.orders",
            "description": "Order events.",
            "customProperties": {"Schema Name": "shop.orders-value"},
        },
        schemaMetadata={
            "hash": "abc123",
            "platformSchema": {
                "com.linkedin.schema.KafkaSchema": {
                    "documentSchema": avro_doc,
                    "documentSchemaType": "AVRO",
                    "keySchema": '{"type":"record","name":"OrderKey"}',
                    "keySchemaType": "AVRO",
                }
            },
            "fields": [
                _field(
                    "[version=2.0].[key=True].[type=OrderKey].[type=string].order_id",
                    native_type="order_id",
                    type_class="StringType",
                    is_part_of_key=True,
                ),
                {
                    **_field(
                        "[version=2.0].[type=Order].[type=string].order_id",
                        native_type="order_id",
                        type_class="StringType",
                        description="Order ID.",
                    ),
                    "globalTags": {"tags": [{"tag": "urn:li:tag:pii"}]},
                },
                _field(
                    "[version=2.0].[type=Order].[type=enum].status",
                    native_type="status",
                    type_class="EnumType",
                    description="Order state.",
                ),
                _field(
                    "[version=2.0].[type=Order].[type=string].uuid",
                    native_type="uuid",
                    type_class="StringType",
                    json_props='{"logicalType": "uuid"}',
                ),
                _field(
                    "[version=2.0].[type=Order].[type=bytes].price",
                    native_type="price",
                    type_class="NumberType",
                    json_props=(
                        '{"logicalType": "decimal", "precision": 10,'
                        ' "scale": 2}'
                    ),
                ),
                _field(
                    "[version=2.0].[type=Order].[type=long].ts",
                    native_type="ts",
                    type_class="TimeType",
                    json_props='{"logicalType": "timestamp-millis"}',
                ),
                _field(
                    "[version=2.0].[type=Order].[type=map].[type=string].attrs",
                    native_type="attrs",
                    type_class="MapType",
                    description="\nField default value: {}",
                ),
            ],
        },
    )

    obj = _only_object(entity)

    self.assertEqual(obj.description, "Order events.")
    self.assertEqual(obj.properties["schema_namespace"], "com.example.shop")
    self.assertEqual(
        obj.aspects["topic-config"],
        {
            "schemaRegistry": "CONFLUENT_SCHEMA_REGISTRY",
            "valueSubject": "shop.orders-value",
            "valueFormat": "AVRO",
            "keyFormat": "AVRO",
            "keyFields": [{
                "name": "order_id",
                "dataType": "string",
                "metadataType": "STRING",
                "mode": "NULLABLE",
            }],
        },
    )
    fields = {f.name: f for f in obj.schema.fields}
    self.assertEqual(
        (
            fields["order_id"].data_type,
            fields["order_id"].description,
            dict(fields["order_id"].annotations),
        ),
        ("string", "Order ID.", {}),
    )
    self.assertEqual(
        obj.aspects["business-tags@Schema.order_id"],
        {"tags": [{"tagKey": "pii", "tagValue": ""}]},
    )
    self.assertEqual(
        dict(fields["status"].annotations),
        {"enum_values": "OPEN, SHIPPED, CANCELLED"},
    )
    self.assertEqual(fields["uuid"].data_type, "string (uuid)")
    self.assertEqual(
        (fields["price"].data_type, fields["price"].metadata_type),
        ("bytes (decimal(10,2))", "NUMBER"),
    )
    self.assertEqual(
        (fields["ts"].data_type, fields["ts"].metadata_type),
        ("long (timestamp-millis)", "TIMESTAMP"),
    )
    self.assertEqual(
        (
            fields["attrs"].data_type,
            fields["attrs"].description,
            fields["attrs"].default_value,
        ),
        ("map<string,string>", None, "{}"),
    )

  def test_nested_field_tags_emit_column_business_tags_and_skip_omitted_fields(
      self,
  ):
    entity = _topic(
        schemaMetadata={
            "fields": [
                {
                    **_field(
                        "[version=2.0].[type=Order].[type=Customer].customer.[type=string].email",
                        native_type="email",
                        type_class="StringType",
                    ),
                    "globalTags": {
                        "tags": [
                            {"tag": "urn:li:tag:pii"},
                            {"tag": "urn:li:tag:contact"},
                        ]
                    },
                },
                {
                    **_field(
                        "[version=2.0].[type=Order].[type=string].bad@col",
                        native_type="bad@col",
                        type_class="StringType",
                    ),
                    "globalTags": {"tags": [{"tag": "urn:li:tag:pii"}]},
                },
            ]
        }
    )

    obj = _only_object(entity)

    self.assertEqual(
        obj.aspects["business-tags@Schema.customer.email"],
        {
            "tags": [
                {"tagKey": "pii", "tagValue": ""},
                {"tagKey": "contact", "tagValue": ""},
            ]
        },
    )
    self.assertNotIn("business-tags@Schema.bad@col", obj.aspects)
    self.assertEqual(obj.schema.omitted_paths, ("bad@col",))

  def test_protobuf_package_and_enum_annotations(self):
    proto_doc = (
        'syntax = "proto3";\n'
        "package shop.fulfillment;\n"
        "message Shipment {\n"
        "  Carrier carrier = 1;\n"
        "  enum Carrier {\n"
        "    CARRIER_UNSPECIFIED = 0;\n"
        "    UPS = 1;\n"
        "    FEDEX = 2;\n"
        "  }\n"
        "}\n"
    )
    entity = _topic(
        schemaMetadata={
            "platformSchema": {
                "com.linkedin.schema.KafkaSchema": {
                    "documentSchema": proto_doc,
                    "documentSchemaType": "PROTOBUF",
                }
            },
            "fields": [
                _field(
                    "[version=2.0].[type=shop.fulfillment.Shipment.Carrier]"
                    ".carrier",
                    native_type="shop.fulfillment.Shipment.Carrier",
                    type_class="EnumType",
                )
            ],
        }
    )

    obj = _only_object(entity)

    self.assertEqual(obj.properties["schema_namespace"], "shop.fulfillment")
    self.assertEqual(
        dict(obj.schema.fields[0].annotations),
        {"enum_values": "CARRIER_UNSPECIFIED, UPS, FEDEX"},
    )

  def test_fqn_bootstrap_uses_first_broker_even_when_loopback(self):
    top = _PROFILE.top_level(
        "shop-events",
        {"connection.bootstrap": "localhost:9092,broker2.example.com:9092"},
    )
    self.assertEqual(top.fqn_name, "localhost:9092")
    self.assertFalse(top.omit_fqn)

  def test_empty_string_default_is_preserved(self):
    avro_doc = (
        '{"type":"record","name":"Note","fields":['
        '{"name":"memo","type":"string","default":""}]}'
    )
    entity = _topic(
        schemaMetadata={
            "platformSchema": {
                "com.linkedin.schema.KafkaSchema": {
                    "documentSchema": avro_doc,
                    "documentSchemaType": "AVRO",
                }
            },
            "fields": [
                _field(
                    "[version=2.0].[type=Note].[type=string].memo",
                    native_type="memo",
                    type_class="StringType",
                    description="Free-form memo.",
                )
            ],
        }
    )

    obj = _only_object(entity)

    self.assertEqual(obj.schema.fields[0].default_value, "")

  def test_protobuf_colliding_enum_short_names_use_enclosing_scope(self):
    proto_doc = (
        'syntax = "proto3";\n'
        "package shop.orders;\n"
        "message Order {\n"
        "  enum Status { OPEN = 0; CLOSED = 1; }\n"
        "  Status order_status = 1;\n"
        "}\n"
        "message Item {\n"
        "  enum Status { IN_STOCK = 0; BACKORDER = 1; }\n"
        "  Status item_status = 1;\n"
        "}\n"
    )
    entity = _topic(
        schemaMetadata={
            "platformSchema": {
                "com.linkedin.schema.KafkaSchema": {
                    "documentSchema": proto_doc,
                    "documentSchemaType": "PROTOBUF",
                }
            },
            "fields": [
                _field(
                    "[version=2.0].[type=shop.orders.Order.Status].order_status",
                    native_type="shop.orders.Order.Status",
                    type_class="EnumType",
                ),
                _field(
                    "[version=2.0].[type=shop.orders.Item.Status].item_status",
                    native_type="shop.orders.Item.Status",
                    type_class="EnumType",
                ),
                _field(
                    "[version=2.0].[type=Status].ambiguous_status",
                    native_type="Status",
                    type_class="EnumType",
                ),
            ],
        }
    )

    obj = _only_object(entity)
    by_name = {f.name: dict(f.annotations) for f in obj.schema.fields}

    self.assertEqual(by_name["order_status"], {"enum_values": "OPEN, CLOSED"})
    self.assertEqual(
        by_name["item_status"], {"enum_values": "IN_STOCK, BACKORDER"}
    )
    self.assertEqual(by_name["ambiguous_status"], {})

  def test_json_schema_ref_array_items_preserve_nested_defaults_and_enums(self):
    json_doc = (
        '{"type":"object","definitions":{"Address":{"type":"object",'
        '"properties":{"country":{"type":"string","enum":["US","CA"],'
        '"default":"US"}}}},"properties":{"addresses":{"type":"array",'
        '"items":{"$ref":"#/definitions/Address"}}}}'
    )
    entity = _topic(
        schemaMetadata={
            "platformSchema": {
                "com.linkedin.schema.KafkaSchema": {
                    "documentSchema": json_doc,
                    "documentSchemaType": "JSON",
                }
            },
            "fields": [
                _field(
                    "[version=2.0].[type=Customer].[type=array].addresses",
                    native_type="array",
                    type_class="ArrayType",
                ),
                _field(
                    "[version=2.0].[type=Customer].[type=array].addresses"
                    ".[type=Address].Address",
                    native_type="Address",
                    type_class="RecordType",
                ),
                _field(
                    "[version=2.0].[type=Customer].[type=array].addresses"
                    ".[type=Address].Address.[type=string].country",
                    native_type="string",
                    type_class="EnumType",
                ),
            ],
        }
    )

    obj = _only_object(entity)
    country = obj.schema.fields[0].fields[0].fields[0]

    self.assertEqual(country.name, "country")
    self.assertEqual(country.default_value, "US")
    self.assertEqual(dict(country.annotations), {"enum_values": "US, CA"})


class RecipeAndRedactionTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.recipe = _kafka_recipe()
    self.config = self.recipe["source"]["config"]

  def assert_refused(self, pattern: str) -> errors.RefusalError:
    with self.assertRaisesRegex(errors.RefusalError, pattern) as raised:
      recipe_lib.check(self.recipe, _PROFILES)
    return raised.exception

  def test_template_recipe_passes(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.profile.source_type, "kafka")
    self.assertEqual(checked.key, "shop-events")
    self.assertEqual(
        checked.settings,
        {
            "platform_instance": "shop-events",
            "connection.bootstrap": "broker1.example.com:9092",
        },
    )

  def test_disable_topic_record_naming_strategy_must_be_true(self):
    del self.config["disable_topic_record_naming_strategy"]
    self.assert_refused("disable_topic_record_naming_strategy")

    self.config["disable_topic_record_naming_strategy"] = False
    self.assert_refused("disable_topic_record_naming_strategy is False")

  def test_message_sampling_and_unsupported_features_are_refused(self):
    cases = (
        ("schema_resolution", {"enabled": True}, "schema_resolution.enabled"),
        ("profiling", {"enabled": True}, "profiling.enabled"),
        ("ingest_schemas_as_entities", True, "ingest_schemas_as_entities"),
        ("confluent_catalog", {"enabled": True}, "confluent_catalog.enabled"),
    )
    for key, bad_value, pattern in cases:
      with self.subTest(key=key):
        recipe = _kafka_recipe()
        recipe["source"]["config"][key] = bad_value
        with self.assertRaisesRegex(errors.RefusalError, pattern):
          recipe_lib.check(recipe, _PROFILES)

  def test_optional_disabled_blocks_may_be_omitted(self):
    for key in (
        "schema_resolution",
        "profiling",
        "ingest_schemas_as_entities",
        "confluent_catalog",
    ):
      del self.config[key]

    recipe_lib.check(self.recipe, _PROFILES)

  def test_redaction_keeps_bootstrap_printable_and_redacts_credentials(self):
    self.config["connection"]["schema_registry_config"] = {
        "basic.auth.user.info": "sr_user:super-secret-sr-pw"
    }

    secrets = redaction.secret_texts(self.recipe, _PROFILE)

    self.assertIn("not-a-real-kafka-password", secrets)
    self.assertIn("dh_reader", secrets)
    self.assertIn("sr_user:super-secret-sr-pw", secrets)
    self.assertIn("super-secret-sr-pw", secrets)
    self.assertNotIn("broker1.example.com:9092", secrets)
    self.assertNotIn("shop-events", secrets)

  def test_deeply_nested_value_schema_path_is_omitted_without_recursion_error(
      self,
  ):
    deep_path = ".".join(f"n{i}" for i in range(420))
    schema_metadata = {
        "schemaName": "shop.orders-value",
        "platformSchema": {
            "com.linkedin.schema.KafkaSchema": {
                "documentSchemaType": "AVRO",
                "documentSchema": "",
            }
        },
        "fields": [
            _field("[version=2.0].ok"),
            _field(f"[version=2.0].{deep_path}"),
        ],
    }

    obj = _only_object(_topic(schemaMetadata=schema_metadata))

    self.assertEqual([f.name for f in obj.schema.fields], ["ok"])
    self.assertEqual(obj.schema.omitted_paths, (deep_path,))

  def test_streaming_schema_walkers_handle_deep_trees_iteratively(self):
    depth = 1500
    leaf = schema_tree.Node(
        "leaf",
        streaming_schema._FieldFacts(
            "string", "StringType", "leaf desc", "abc", {"enum_values": "A, B"}
        ),
        (),
    )
    current = leaf
    for i in range(depth - 2, 0, -1):
      # Alternate synthesized (payload=None) and listed parent nodes.
      payload = (
          None
          if i % 2 == 0
          else streaming_schema._FieldFacts("record", "RecordType", None)
      )
      current = schema_tree.Node(f"n{i}", payload, (current,))
    sibling = schema_tree.Node(
        "first",
        streaming_schema._FieldFacts("int", "NumberType", None),
        (),
    )
    root = schema_tree.Node("root", None, (sibling, current))

    converted = streaming_schema._schema_field(root)

    self.assertEqual(converted.name, "root")
    self.assertEqual(converted.data_type, "record")
    self.assertEqual(converted.metadata_type, "STRUCT")
    self.assertEqual([f.name for f in converted.fields], ["first", "n1"])
    paths = streaming_schema._schema_field_paths((converted,))
    self.assertEqual(len(paths), depth + 1)
    self.assertIn(("root", "first"), paths)
    expected_leaf_path = (
        "root",
        *(f"n{i}" for i in range(1, depth - 1)),
        "leaf",
    )
    self.assertIn(expected_leaf_path, paths)

  def test_document_hint_walkers_handle_deep_avro_and_json_schemas(self):
    depth = 450
    avro_node: dict[str, object] = {
        "type": "enum",
        "name": "DeepEnum",
        "symbols": ["A", "B"],
    }
    for i in range(depth - 1, -1, -1):
      avro_node = {
          "type": "record",
          "name": f"Rec{i}",
          "fields": [{"name": f"f{i}", "type": avro_node, "default": "A"}],
      }
    avro_hints = streaming_schema._extract_avro_hints(avro_node)
    self.assertEqual(len(avro_hints.defaults_by_path), schema_tree.MAX_DEPTH)
    self.assertEqual(avro_hints.enum_values_by_path, {})

    json_node: dict[str, object] = {
        "type": "string",
        "enum": ["X", "Y"],
        "default": "X",
    }
    for i in range(depth - 1, -1, -1):
      json_node = {"type": "object", "properties": {f"p{i}": json_node}}
    json_hints = streaming_schema._extract_json_schema_hints(json_node)
    self.assertEqual(json_hints.defaults_by_path, {})
    self.assertEqual(json_hints.enum_values_by_path, {})


class StreamingSchemaHardeningTest(unittest.TestCase):

  def test_json_schema_diamond_dag_is_bounded(self):
    defs: dict[str, object] = {
        "D30": {
            "type": "object",
            "properties": {
                "leaf": {"type": "string", "enum": ["A", "B"], "default": "A"}
            },
        }
    }
    for i in range(29, -1, -1):
      defs[f"D{i}"] = {
          "type": "object",
          "properties": {
              "a": {"$ref": f"#/$defs/D{i + 1}"},
              "b": {"$ref": f"#/$defs/D{i + 1}"},
          },
      }
    schema_obj = {"$ref": "#/$defs/D0", "$defs": defs}

    start = time.monotonic()
    hints = streaming_schema._extract_json_schema_hints(schema_obj)
    elapsed = time.monotonic() - start

    self.assertLess(elapsed, 2.0)
    self.assertLessEqual(len(hints.defaults_by_path), schema_tree.MAX_FIELDS)
    self.assertLessEqual(len(hints.enum_values_by_path), schema_tree.MAX_FIELDS)

  def test_json_schema_chained_array_item_ref_dag_is_bounded(self):
    defs: dict[str, object] = {
        "A25": {
            "type": "object",
            "properties": {"v": {"type": "string", "default": "x"}},
        }
    }
    for i in range(24, -1, -1):
      defs[f"A{i}"] = {
          "type": "object",
          "properties": {
              "items": {"type": "array", "items": {"$ref": f"#/$defs/A{i + 1}"}}
          },
      }
    schema_obj = {"$ref": "#/$defs/A0", "$defs": defs}

    start = time.monotonic()
    hints = streaming_schema._extract_json_schema_hints(schema_obj)
    elapsed = time.monotonic() - start

    self.assertLess(elapsed, 2.0)
    self.assertLessEqual(len(hints.defaults_by_path), schema_tree.MAX_FIELDS)
    self.assertLessEqual(len(hints.enum_values_by_path), schema_tree.MAX_FIELDS)

  def test_avro_wide_and_shared_dag_schema_is_bounded(self):
    leaf: dict[str, object] = {
        "type": "record",
        "name": "Leaf",
        "fields": [{
            "name": "status",
            "type": {"type": "enum", "name": "S", "symbols": ["OK"]},
            "default": "OK",
        }],
    }
    current = leaf
    for i in range(24, -1, -1):
      current = {
          "type": "record",
          "name": f"N{i}",
          "fields": [
              {"name": "left", "type": current},
              {"name": "right", "type": current},
          ],
      }

    start = time.monotonic()
    hints = streaming_schema._extract_avro_hints(current)
    elapsed = time.monotonic() - start

    self.assertLess(elapsed, 2.0)
    self.assertLessEqual(len(hints.defaults_by_path), schema_tree.MAX_FIELDS)
    self.assertLessEqual(len(hints.enum_values_by_path), schema_tree.MAX_FIELDS)

  def test_avro_wide_flat_schema_caps_entries_at_max_fields(self):
    wide = {
        "type": "record",
        "name": "Wide",
        "fields": [
            {"name": f"f{i}", "type": "string", "default": "v"}
            for i in range(schema_tree.MAX_FIELDS + 5_000)
        ],
    }

    start = time.monotonic()
    hints = streaming_schema._extract_avro_hints(wide)
    elapsed = time.monotonic() - start

    self.assertLess(elapsed, 2.0)
    self.assertEqual(len(hints.defaults_by_path), schema_tree.MAX_FIELDS)

  def test_avro_shared_union_dag_is_bounded(self):
    union_node: list[object] = []
    union_node.extend([union_node] * 1_000)
    schema_obj = {
        "type": "record",
        "name": "UnionBomb",
        "fields": [{"name": "u", "type": union_node}],
    }

    start = time.monotonic()
    hints = streaming_schema._extract_avro_hints(schema_obj)
    elapsed = time.monotonic() - start

    self.assertLess(elapsed, 2.0)
    self.assertEqual(hints.enum_values_by_path, {})

  def test_avro_max_fields_with_defaults_and_enums_preserves_both(self):
    enum_type = {"type": "enum", "name": "Status", "symbols": ["A", "B"]}
    wide = {
        "type": "record",
        "name": "WideEnums",
        "fields": [
            {"name": f"f{i}", "type": ["null", enum_type], "default": "A"}
            for i in range(schema_tree.MAX_FIELDS)
        ],
    }

    start = time.monotonic()
    hints = streaming_schema._extract_avro_hints(wide)
    elapsed = time.monotonic() - start

    self.assertLess(elapsed, 2.0)
    self.assertEqual(len(hints.defaults_by_path), schema_tree.MAX_FIELDS)
    self.assertEqual(len(hints.enum_values_by_path), schema_tree.MAX_FIELDS)

  def test_json_schema_wide_flat_schema_caps_entries_at_max_fields(self):
    wide = {
        "type": "object",
        "properties": {
            f"p{i}": {"type": "string", "default": "A", "enum": ["A", "B"]}
            for i in range(schema_tree.MAX_FIELDS + 5_000)
        },
    }

    start = time.monotonic()
    hints = streaming_schema._extract_json_schema_hints(wide)
    elapsed = time.monotonic() - start

    self.assertLess(elapsed, 2.0)
    self.assertEqual(len(hints.defaults_by_path), schema_tree.MAX_FIELDS)
    self.assertEqual(len(hints.enum_values_by_path), schema_tree.MAX_FIELDS)

  def test_protobuf_many_newlines_without_package_is_linear(self):
    doc = "\n" * 100_000

    start = time.monotonic()
    hints = streaming_schema._extract_document_hints("PROTOBUF", doc)
    elapsed = time.monotonic() - start

    self.assertLess(elapsed, 1.0)
    self.assertIsNone(hints.namespace)
    self.assertEqual(hints.enum_values_by_type, {})

  def test_protobuf_many_unclosed_block_comment_tokens_in_string_is_linear(
      self,
  ):
    doc = 'option (x) = "' + "/*" * 50_000 + '";'

    start = time.monotonic()
    enums = streaming_schema._extract_proto_enums(doc, None)
    elapsed = time.monotonic() - start

    self.assertLess(elapsed, 1.0)
    self.assertEqual(enums, {})

  def test_protobuf_unclosed_block_comment_outside_string_is_linear(self):
    doc = "enum Status { OK = 0; }\n" + "/*" * 50_000

    start = time.monotonic()
    enums = streaming_schema._extract_proto_enums(doc, "shop")
    elapsed = time.monotonic() - start

    self.assertLess(elapsed, 1.0)
    self.assertEqual(enums["Status"], "OK")
    self.assertEqual(enums["shop.Status"], "OK")

  def test_protobuf_comments_and_string_literals_preserve_enum_extraction(self):
    doc = (
        "// package commented.out;\n"
        "/* // block comment with line-comment marker\n"
        "   package also.commented;\n"
        "*/\n"
        "  package shop.real;\n"
        "message Outer {\n"
        '  option (desc) = "a\\"/* not a comment // still string { }";\n'
        "  option (single) = 'enum Fake { BAD = 0; } /* not a comment';\n"
        "  // /* unclosed block token inside line comment\n"
        "  enum/*inline*/Status {\n"
        '    OPEN = 0 [(label) = "} /* not comment */; FAKE = 99;"];\n'
        "    /* CLOSED_COMMENTED = 99; */\n"
        "    CLOSED = 1; // trailing comment\n"
        "  }\n"
        "}\n"
    )

    hints = streaming_schema._extract_document_hints("PROTOBUF", doc)

    self.assertEqual(hints.namespace, "shop.real")
    self.assertEqual(hints.enum_values_by_type["Outer.Status"], "OPEN, CLOSED")
    self.assertEqual(
        hints.enum_values_by_type["shop.real.Outer.Status"], "OPEN, CLOSED"
    )
    self.assertEqual(hints.enum_values_by_type["Status"], "OPEN, CLOSED")
    self.assertNotIn("Fake", hints.enum_values_by_type)

  def test_protobuf_string_escape_and_boundary_edge_cases(self):
    # Escaped backslash before closing quote must close the string so the
    # following block comment is still stripped.
    escaped_backslash = (
        'option (x) = "abc\\\\"; /* enum Fake { A = 0; } */\n'
        "/* multiline\n"
        "   header */package shop.ok;\n"
        "enum Real { OK = 0; }\n"
    )
    hints = streaming_schema._extract_document_hints(
        "PROTOBUF", escaped_backslash
    )
    self.assertEqual(hints.namespace, "shop.ok")
    self.assertEqual(hints.enum_values_by_type["Real"], "OK")
    self.assertNotIn("Fake", hints.enum_values_by_type)

    # Unclosed string terminated by newline does not swallow subsequent package
    # or enum declarations; trailing backslash at EOF does not crash.
    unclosed = (
        'option (broken) = "unclosed\n'
        "package shop.after;\n"
        "enum After { YES = 1; }\n"
        'option (eof) = "trailing\\'
    )
    hints_unclosed = streaming_schema._extract_document_hints(
        "PROTOBUF", unclosed
    )
    self.assertEqual(hints_unclosed.namespace, "shop.after")
    self.assertEqual(hints_unclosed.enum_values_by_type["After"], "YES")


class StreamingSchemaFixesTest(unittest.TestCase):

  def test_fqn_host_from_url_returns_none_for_a_malformed_url(self):
    for url in (
        "https://[2001:db8::1",
        "https://pulsar.example.com:notaport",
        "https://pulsar.example.com:99999",
    ):
      with self.subTest(url=url):
        self.assertIsNone(streaming_schema.fqn_host_from_url(url))

  def test_json_schema_nullable_array_items_are_walked(self):
    schema_obj = {
        "type": "object",
        "properties": {
            "parcels": {
                "type": ["array", "null"],
                "items": {
                    "type": "object",
                    "properties": {
                        "carrier": {
                            "type": "string",
                            "enum": ["UPS", "DHL"],
                            "default": "UPS",
                        }
                    },
                },
            },
            "address": {
                "type": ["null", "object"],
                "properties": {"country": {"type": "string", "default": "US"}},
            },
        },
    }

    hints = streaming_schema._extract_json_schema_hints(schema_obj)

    self.assertEqual(
        hints.enum_values_by_path, {("parcels", "carrier"): "UPS, DHL"}
    )
    self.assertEqual(
        hints.defaults_by_path,
        {("parcels", "carrier"): "UPS", ("address", "country"): "US"},
    )

  def test_avro_enum_referenced_by_name_gets_its_symbols(self):
    schema_obj = {
        "type": "record",
        "name": "Order",
        "namespace": "com.example.shop",
        "fields": [
            {
                "name": "status",
                "type": {
                    "type": "enum",
                    "name": "OrderStatus",
                    "symbols": ["OPEN", "CLOSED"],
                },
            },
            {"name": "previous_status", "type": ["null", "OrderStatus"]},
            {
                "name": "history",
                "type": {
                    "type": "array",
                    "items": "com.example.shop.OrderStatus",
                },
            },
            {"name": "note", "type": "string"},
        ],
    }

    hints = streaming_schema._extract_avro_hints(schema_obj)

    self.assertEqual(
        hints.enum_values_by_type,
        {
            "OrderStatus": "OPEN, CLOSED",
            "com.example.shop.OrderStatus": "OPEN, CLOSED",
        },
    )
    self.assertEqual(
        hints.enum_values_by_path,
        {
            ("status",): "OPEN, CLOSED",
            ("previous_status",): "OPEN, CLOSED",
            ("history",): "OPEN, CLOSED",
        },
    )

  def test_avro_field_referencing_a_named_enum_is_annotated(self):
    avro_doc = (
        '{"type":"record","name":"Order","namespace":"com.example.shop",'
        '"fields":['
        '{"name":"status","type":{"type":"enum","name":"OrderStatus",'
        '"symbols":["OPEN","CLOSED"]}},'
        '{"name":"previous_status","type":["null","OrderStatus"]}'
        "]}"
    )
    entity = _topic(
        datasetProperties={
            "name": "shop.orders",
            "customProperties": {"Schema Name": "shop.orders-value"},
        },
        schemaMetadata={
            "platformSchema": {
                "com.linkedin.schema.KafkaSchema": {
                    "documentSchema": avro_doc,
                    "documentSchemaType": "AVRO",
                }
            },
            "fields": [
                _field(
                    "[version=2.0].[type=Order].[type=enum].status",
                    native_type="status",
                    type_class="EnumType",
                ),
                _field(
                    "[version=2.0].[type=Order].[type=enum].previous_status",
                    native_type="previous_status",
                    type_class="EnumType",
                ),
            ],
        },
    )

    obj = _only_object(entity)

    fields = {f.name: f for f in obj.schema.fields}
    self.assertEqual(
        dict(fields["previous_status"].annotations),
        {"enum_values": "OPEN, CLOSED"},
    )

  def test_union_with_nested_fields_is_a_struct(self):
    self.assertEqual(
        streaming_schema._metadata_type_and_mode("UnionType", True),
        ("STRUCT", "NULLABLE"),
    )
    self.assertEqual(
        streaming_schema._metadata_type_and_mode("UnionType", False),
        ("OTHER", "NULLABLE"),
    )

  def test_protobuf_oneof_with_branches_is_a_struct_in_the_import(self):
    obj = next(o for o in _recorded_objects() if o.name == "shop.shipments")

    tracking = next(f for f in obj.schema.fields if f.name == "tracking")
    self.assertEqual(
        (tracking.data_type, tracking.metadata_type, tracking.mode),
        ("oneof", "STRUCT", "NULLABLE"),
    )
    self.assertEqual(
        [f.name for f in tracking.fields], ["tracking_number", "tracking_url"]
    )


def _recorded_objects() -> tuple[model.SourceObject, ...]:
  """Returns the objects converted from the recorded Kafka output."""
  output = entities.parse(_kafka_records())
  return _PROFILE.convert(output.entities, _SETTINGS).objects


class KafkaRecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "kafka.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)

  def test_template_passes_the_recipe_check(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertEqual(checked.key, "shop-events")

  def test_template_sets_every_setting_the_profile_reads(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_has_no_sink_no_transformers_and_no_credential(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    connection = self.recipe["source"]["config"]["connection"]
    self.assertEqual(
        connection["schema_registry_url"],
        "https://schema-registry.example.com:8081",
    )
    consumer = connection["consumer_config"]
    self.assertEqual(consumer["security.protocol"], "SASL_SSL")
    self.assertEqual(consumer["sasl.password"], "${KAFKA_PASSWORD}")

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn("A recipe tells the extractor how to reach Kafka", self.text)

  def test_golden_test_uses_the_settings_of_the_template(self):
    fixture = _kafka_recipe()["source"]["config"]
    template = self.recipe["source"]["config"]

    self.assertEqual(
        fixture["platform_instance"], template["platform_instance"]
    )
    self.assertEqual(
        fixture["connection"]["bootstrap"], template["connection"]["bootstrap"]
    )


class KafkaRunTest(unittest.TestCase):
  """End-to-end runs of the Kafka profile against recorded DataHub output."""

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.folder = pathlib.Path(folder.name)
    self.output = self.folder / "kc_import.jsonl"
    self.lines: list[str] = []
    self.http = testing_support.google_cloud()
    self.recipe = _kafka_recipe()
    self.datahub = testing_support.FakeDatahub(_kafka_records())

  def run_kafka(self, **options) -> None:
    options.setdefault("output", self.output)
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("kafka.yaml"),
            entry_group=_KAFKA_ENTRY_GROUP,
            **options,
        ),
        testing_support.environment(
            self.recipe, self.datahub, self.http, self.lines
        ),
    )

  def printed(self) -> str:
    return "\n".join(self.lines)

  def test_import_file_equals_the_golden_file(self):
    self.run_kafka()

    self.assertEqual(
        self.output.read_bytes(), _KAFKA_GOLDEN.read_bytes()
    )
    self.assertIn(
        "left out by a rule of the profile: 2 x tag entity", self.lines
    )
    self.assertIn(
        "extractor output not used: 9 x browsePathsV2, 9 x status", self.lines
    )

  def test_loopback_bootstrap_emits_fqn_as_is(self):
    self.recipe["source"]["config"]["connection"][
        "bootstrap"
    ] = "localhost:9092"

    self.run_kafka()

    items = [
        json.loads(line)
        for line in self.output.read_text(encoding="utf-8").splitlines()
    ]
    self.assertEqual(len(items), 10)
    for item in items:
      self.assertTrue(
          item["entry"]["fullyQualifiedName"].startswith(
              "kafka:`localhost:9092`"
          )
      )

  def test_schemaless_warning_is_accepted_and_printed(self):
    self.datahub = testing_support.FakeDatahub(
        _kafka_records(),
        warnings=[
            extraction.LogEntry(
                (
                    "Unable to find a matching subject name for the topic in"
                    " the schema registry"
                ),
                (
                    "The entity is either schema-less, or no messages have"
                    " been written yet. If this is unexpected, check the"
                    " topic_subject_map and topic_naming related configs."
                    " Consider enabling 'schema_resolution.enabled' to"
                    " automatically infer schema from message data."
                ),
                ("entity=topic, schema_type=value, topic=shop.notifications",),
            )
        ],
    )

    self.run_kafka()

    self.assertTrue(self.output.is_file())
    self.assertIn(
        "extractor warning accepted as normal for this source: Unable to find"
        " a matching subject name",
        self.printed(),
    )

  def test_bucket_uploads_and_starts_streaming_import_job(self):
    self.run_kafka(bucket="my-bucket")

    jobs = [r for r in self.http.requests if "/metadataJobs?" in r[1]]
    self.assertEqual(len(jobs), 1)
    self.assertIn("metadataJobId=kafka-shop-events-20260102-030405", jobs[0][1])
    entry_types_prefix = (
        "projects/dataplex-connector-types/locations/global/entryTypes/"
    )
    aspect_types_prefix = (
        "projects/dataplex-connector-types/locations/global/aspectTypes/"
    )
    self.assertEqual(
        json.loads(jobs[0][2]),
        {
            "type": "IMPORT",
            "importSpec": {
                "sourceStorageUri": (
                    "gs://my-bucket/kafka/shop-events/20260102T030405Z/"
                ),
                "entrySyncMode": "FULL",
                "aspectSyncMode": "INCREMENTAL",
                "scope": {
                    "entryGroups": [
                        "projects/123456789012/locations/us-central1"
                        "/entryGroups/kafka-shop-events"
                    ],
                    "entryTypes": [
                        entry_types_prefix + "streaming-cluster",
                        entry_types_prefix + "streaming-topic",
                    ],
                    "aspectTypes": [
                        aspect_types_prefix + "source-metadata",
                        aspect_types_prefix + "topic-config",
                        aspect_types_prefix + "business-tags",
                        (
                            "projects/dataplex-types/locations/global"
                            "/aspectTypes/schema"
                        ),
                    ],
                },
            },
        },
    )

  def test_never_prints_kafka_password(self):
    self.datahub = testing_support.FakeDatahub(
        [],
        failures=[
            extraction.LogEntry(
                "Kafka Error",
                "Auth failed",
                ("bad password not-a-real-kafka-password for dh_reader",),
            )
        ],
    )

    with self.assertRaises(errors.RefusalError) as raised:
      self.run_kafka()

    self.assertNotIn("not-a-real-kafka-password", str(raised.exception))
    self.assertEqual(
        raised.exception.details,
        (
            (
                "extractor failure: Kafka Error: Auth failed"
                " (bad password *** for ***)"
            ),
        ),
    )


if __name__ == "__main__":
  unittest.main()
