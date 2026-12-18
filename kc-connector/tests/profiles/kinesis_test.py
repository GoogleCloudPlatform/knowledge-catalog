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

"""Tests of the Amazon Kinesis Data Streams profile.

Covers region container skipping, account/region FQN derivation from stream
ARNs, synthesized description suppression, Glue Schema Registry parsing (Avro,
JSON Schema, Protobuf), AWS Key:Value business tags, column-scoped Avro tags,
recipe rules, and secret redaction.

Also checks the recipe template, and the golden tests run the connector on
recorded extractor output and compare the import file byte for byte.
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
from kc_connector.core import gcp
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.core import run as run_lib
from kc_connector.profiles import kinesis
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_KINESIS_OUTPUT = testing_support.TESTDATA / "kinesis" / "datahub_output.json"
_KINESIS_GOLDEN = (
    testing_support.TESTDATA / "kinesis" / "kc_import.golden.jsonl"
)
_KINESIS_ENTRY_GROUP = gcp.EntryGroup(
    testing_support.PROJECT, "us-central1", "kinesis-shop-kinesis"
)
_KINESIS_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "kinesis",
        "config": {
            "aws_config": {
                "aws_region": "us-east-1",
            },
            "platform_instance": "shop-kinesis",
            "env": "PROD",
            "include_streams": True,
            "include_firehose": False,
            "extract_tags": True,
            "glue_schema_registry": {
                "enabled": True,
                "registry_name": "shop-registry",
                "use_naming_convention": True,
                "stream_schema_map": {"shop-shipments": "shipment-proto-v1"},
            },
            "stateful_ingestion": {"enabled": False},
        },
    },
    "pipeline_name": "kc-kinesis-shop-kinesis",
}

_PROFILE = kinesis.KinesisProfile()
_PROFILES = profiles.by_source_type()
_SETTINGS = {
    "platform_instance": "shop-kinesis",
    "aws_config.aws_region": "us-east-1",
}


def _kinesis_recipe() -> dict[str, Any]:
  """Returns a copy of the Kinesis recipe that a test may change."""
  return copy.deepcopy(dict(_KINESIS_RECIPE))


def _kinesis_records() -> list[dict[str, Any]]:
  """Returns the records of the recorded Kinesis DataHub output."""
  return testing_support.records_of(_KINESIS_OUTPUT)


def _region_container(region: str = "us-east-1") -> model.Entity:
  return model.Entity(
      "urn:li:container:region123",
      "container",
      {
          "subTypes": {"typeNames": ["Region"]},
          "containerProperties": {"name": region},
      },
  )


def _stream_entity(
    name: str = "shop-orders",
    region: str = "us-east-1",
    account_id: str = "123456789012",
    **extra_aspects,
) -> model.Entity:
  custom = {
      "stream_arn": f"arn:aws:kinesis:{region}:{account_id}:stream/{name}",
      "stream_status": "ACTIVE",
      "stream_mode": "PROVISIONED",
      "shard_count": "3",
      "retention_hours": "48",
      "encryption_type": "KMS",
  }
  aspects = {
      "subTypes": {"typeNames": ["Stream"]},
      "datasetProperties": {
          "name": name,
          "description": f"Kinesis Data Stream {name}",
          "externalUrl": (
              f"https://console.aws.amazon.com/kinesis/home?region={region}"
              f"#/streams/details/{name}"
          ),
          "customProperties": custom,
      },
  }
  aspects.update(extra_aspects)
  return model.Entity(
      f"urn:li:dataset:(urn:li:dataPlatform:kinesis,shop-kinesis.{region}.{name},PROD)",
      "dataset",
      aspects,
  )


class StreamMappingTest(unittest.TestCase):

  def test_maps_stream_skips_region_and_tags_and_derives_top_fqn(self):
    tag_entity = model.Entity("urn:li:tag:team:commerce", "tag", {"tagKey": {}})
    stream = _stream_entity(
        globalTags={
            "tags": [
                {"tag": "urn:li:tag:team:commerce"},
                {"tag": "urn:li:tag:pii"},
                {"tag": "urn:li:tag:Invalid Key:Has Spaces"},
            ]
        }
    )

    conversion = _PROFILE.convert(
        [_region_container(), stream, tag_entity], _SETTINGS
    )

    self.assertEqual(conversion.problems, ())
    self.assertEqual(
        [(s.urn, s.rule) for s in conversion.skipped],
        [
            ("urn:li:container:region123", "region container"),
            ("urn:li:tag:team:commerce", "tag entity"),
        ],
    )
    self.assertEqual(conversion.top_fqn_segments, ("us-east-1", "123456789012"))
    self.assertFalse(conversion.top_omit_fqn)
    self.assertEqual(conversion.top_region, "us-east-1")

    (obj,) = conversion.objects
    self.assertEqual(obj.level, "topic")
    self.assertEqual(obj.name, "shop-orders")
    self.assertEqual(obj.native_type, "DATA_STREAM")
    self.assertEqual(obj.region, "us-east-1")
    # Synthesized description "Kinesis Data Stream shop-orders" is never copied.
    self.assertIsNone(obj.description)
    self.assertEqual(
        obj.properties,
        {
            "stream_mode": "PROVISIONED",
            "externalUrl": (
                "https://console.aws.amazon.com/kinesis/home?region=us-east-1"
                "#/streams/details/shop-orders"
            ),
        },
    )
    self.assertEqual(
        obj.aspects["topic-config"],
        {
            "partitionCount": 3,
            "retentionMs": 48 * 3_600_000,
            "status": "ACTIVE",
            "encryption": "KMS",
        },
    )
    self.assertEqual(
        obj.aspects["business-tags"],
        {
            "tags": [
                {"tagKey": "team", "tagValue": "commerce"},
                {"tagKey": "pii", "tagValue": ""},
                {"tagKey": "Invalid Key", "tagValue": "Has Spaces"},
            ]
        },
    )
    self.assertEqual(obj.labels, {})

  def test_avro_schema_extracts_doc_namespace_enums_defaults_and_column_tags(
      self,
  ):
    avro_doc = json.dumps({
        "type": "record",
        "name": "OrderEvent",
        "namespace": "com.example.shop",
        "doc": "Real schema documentation.",
        "fields": [
            {"name": "order_id", "type": "string"},
            {
                "name": "email",
                "type": "string",
                "tags": ["pii"],
            },
        ],
    })
    stream = _stream_entity(
        schemaMetadata={
            "platformSchema": {
                "com.linkedin.schema.KafkaSchema": {
                    "documentSchema": avro_doc,
                    "documentSchemaType": "AVRO",
                }
            },
            "fields": [
                {
                    "fieldPath": (
                        "[version=2.0].[type=OrderEvent].[type=string].order_id"
                    ),
                    "nativeDataType": "order_id",
                    "type": {"type": {"com.linkedin.schema.StringType": {}}},
                },
                {
                    "fieldPath": (
                        "[version=2.0].[type=OrderEvent].[type=string].email"
                    ),
                    "nativeDataType": "email",
                    "type": {"type": {"com.linkedin.schema.StringType": {}}},
                    "jsonProps": json.dumps({"tags": ["pii"]}),
                },
            ],
        }
    )

    conversion = _PROFILE.convert([stream], _SETTINGS)
    self.assertEqual(conversion.problems, ())
    (obj,) = conversion.objects
    self.assertEqual(obj.description, "Real schema documentation.")
    self.assertEqual(obj.properties["schema_namespace"], "com.example.shop")
    self.assertEqual(
        obj.aspects["topic-config"]["schemaRegistry"], "GLUE_SCHEMA_REGISTRY"
    )
    self.assertEqual(obj.aspects["topic-config"]["valueFormat"], "AVRO")
    self.assertEqual(
        obj.aspects["business-tags@Schema.email"],
        {"tags": [{"tagKey": "pii", "tagValue": ""}]},
    )

  def test_rejects_mismatched_region_or_multiple_accounts(self):
    mismatch_container = _region_container("us-west-2")
    s1 = _stream_entity("s1", region="us-east-1", account_id="111111111111")
    s2 = _stream_entity("s2", region="us-east-1", account_id="222222222222")

    conversion = _PROFILE.convert([mismatch_container, s1, s2], _SETTINGS)
    self.assertGreaterEqual(len(conversion.problems), 2)

  def test_empty_conversion_omits_fqn(self):
    conversion = _PROFILE.convert([], _SETTINGS)
    self.assertEqual(conversion.problems, ())
    self.assertTrue(conversion.top_omit_fqn)
    self.assertIsNone(conversion.top_fqn_segments)
    self.assertEqual(conversion.top_region, "us-east-1")

  def test_json_schema_nullable_list_native_types_are_normalized(self):
    stream = _stream_entity(
        "app.clicks",
        schemaMetadata={
            "platformSchema": {
                "com.linkedin.schema.KafkaSchema": {
                    "documentSchema": json.dumps({
                        "type": "object",
                        "description": "App clickstream event.",
                        "properties": {
                            "customer_sk": {"type": ["integer", "null"]},
                            "page_url": {"type": ["string", "null"]},
                            "payload": {"type": ["string", "integer", "null"]},
                        },
                    }),
                    "documentSchemaType": "JSON",
                }
            },
            "fields": [
                {
                    "fieldPath": (
                        "[version=2.0].[type=Click].[type=integer].customer_sk"
                    ),
                    "nativeDataType": "['integer', 'null']",
                    "type": {"type": {"com.linkedin.schema.NumberType": {}}},
                },
                {
                    "fieldPath": (
                        "[version=2.0].[type=Click].[type=string].page_url"
                    ),
                    "nativeDataType": "['string', 'null']",
                    "type": {"type": {"com.linkedin.schema.StringType": {}}},
                },
                {
                    "fieldPath": "[version=2.0].[type=Click].payload",
                    "nativeDataType": "['string', 'integer', 'null']",
                    "type": {"type": {"com.linkedin.schema.UnionType": {}}},
                },
            ],
        },
    )

    conversion = _PROFILE.convert([stream], _SETTINGS)
    self.assertEqual(conversion.problems, ())
    (obj,) = conversion.objects
    by_name = {
        f.name: (f.data_type, f.metadata_type) for f in obj.schema.fields
    }
    self.assertEqual(
        by_name,
        {
            "customer_sk": ("integer", "NUMBER"),
            "page_url": ("string", "STRING"),
            "payload": ("string | integer", "OTHER"),
        },
    )

  def test_external_url_strips_credentials_and_drops_unsafe_schemes(self):
    stream_with_creds = _stream_entity()
    stream_with_creds.aspects["datasetProperties"]["externalUrl"] = (
        "https://reader:secret@console.aws.amazon.com/kinesis/home"
        "?region=us-east-1#/streams/details/shop-orders"
    )
    conversion = _PROFILE.convert([stream_with_creds], _SETTINGS)
    self.assertEqual(conversion.problems, ())
    (obj,) = conversion.objects
    self.assertEqual(
        obj.properties["externalUrl"],
        "https://console.aws.amazon.com/kinesis/home"
        "?region=us-east-1#/streams/details/shop-orders",
    )

    for unsafe in (
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "file:///etc/passwd",
        "//evil.example/stream",
    ):
      with self.subTest(unsafe=unsafe):
        stream = _stream_entity()
        stream.aspects["datasetProperties"]["externalUrl"] = unsafe
        conversion = _PROFILE.convert([stream], _SETTINGS)
        self.assertEqual(conversion.problems, ())
        (obj,) = conversion.objects
        self.assertNotIn("externalUrl", obj.properties)


class ProfileShapeTest(unittest.TestCase):

  def test_profile_uses_only_cluster_and_topic_levels(self):
    self.assertEqual(_PROFILE.levels, ("cluster", "topic"))

  def test_entry_source_system_is_upper_case(self):
    self.assertEqual(_PROFILE.entry_source_system, "KINESIS")

  def test_region_containers_of_two_regions_without_streams_is_a_problem(self):
    containers = [
        model.Entity(
            f"urn:li:container:{region}",
            "container",
            {
                "subTypes": {"typeNames": ["Region"]},
                "containerProperties": {"name": region},
            },
        )
        for region in ("us-east-1", "eu-west-1")
    ]

    conversion = _PROFILE.convert(
        containers, {"platform_instance": "shop-kinesis"}
    )

    self.assertEqual(conversion.objects, ())
    self.assertEqual(len(conversion.problems), 1)
    self.assertEqual(conversion.problems[0].urn, "urn:li:container:us-east-1")
    self.assertIn("more than one AWS region", conversion.problems[0].message)


class RecipeAndRedactionTest(unittest.TestCase):

  def _recipe(self, **overrides):
    config = {
        "aws_config": {"aws_region": "us-east-1"},
        "platform_instance": "shop-kinesis",
        "env": "PROD",
        "include_streams": True,
        "include_firehose": False,
        "stateful_ingestion": {"enabled": False},
    }
    config.update(overrides)
    return {"source": {"type": "kinesis", "config": config}}

  def test_requires_include_firehose_false(self):
    with self.assertRaisesRegex(errors.RefusalError, "include_firehose"):
      recipe_lib.check(self._recipe(include_firehose=True), _PROFILES)

    no_firehose = self._recipe()
    del no_firehose["source"]["config"]["include_firehose"]
    with self.assertRaisesRegex(errors.RefusalError, "include_firehose"):
      recipe_lib.check(no_firehose, _PROFILES)

  def test_rejects_include_streams_false(self):
    with self.assertRaisesRegex(errors.RefusalError, "include_streams"):
      recipe_lib.check(self._recipe(include_streams=False), _PROFILES)

  def test_redacts_aws_credentials(self):
    recipe = self._recipe(
        aws_config={
            "aws_region": "us-east-1",
            "aws_access_key_id": "AKIAEXAMPLEKEY1234",
            "aws_secret_access_key": "super-secret-aws-key",
        }
    )
    secrets = redaction.secret_texts(recipe, _PROFILE)

    self.assertIn("AKIAEXAMPLEKEY1234", secrets)
    self.assertIn("super-secret-aws-key", secrets)


class KinesisRecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "kinesis.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)

  def test_template_passes_the_recipe_check(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertEqual(checked.key, "shop-kinesis")

  def test_template_sets_every_setting_the_profile_reads(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_has_no_sink_no_transformers_and_no_credential(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    aws = self.recipe["source"]["config"]["aws_config"]
    self.assertNotIn("aws_access_key_id", aws)
    self.assertNotIn("aws_secret_access_key", aws)

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn(
        "A recipe tells the extractor which AWS region to scan", self.text
    )

  def test_golden_test_uses_the_settings_of_the_template(self):
    fixture = _kinesis_recipe()["source"]["config"]
    template = self.recipe["source"]["config"]

    self.assertEqual(
        fixture["platform_instance"], template["platform_instance"]
    )
    self.assertEqual(
        fixture["aws_config"]["aws_region"],
        template["aws_config"]["aws_region"],
    )


class KinesisGoldenTest(unittest.TestCase):
  """Runs the connector end-to-end on real recorded Kinesis extractor output."""

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.folder = pathlib.Path(folder.name)
    self.output = self.folder / "kc_import.jsonl"
    self.lines: list[str] = []
    self.http = testing_support.google_cloud()
    self.recipe = _kinesis_recipe()
    self.datahub = testing_support.FakeDatahub(
        _kinesis_records()
    )

  def run_kinesis(self, **options) -> None:
    options.setdefault("output", self.output)
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=_KINESIS_ENTRY_GROUP,
            **options,
        ),
        testing_support.environment(
            self.recipe, self.datahub, self.http, self.lines
        ),
    )

  def test_import_file_equals_the_golden_file(self):
    self.run_kinesis()

    content = self.output.read_bytes()
    self.assertEqual(content, _KINESIS_GOLDEN.read_bytes())
    self.assertNotIn(b"datahub", content.lower())
    self.assertIn(
        "left out by a rule of the profile: 1 x region container",
        self.lines,
    )
    self.assertIn(
        "left out by a rule of the profile: 4 x tag entity",
        self.lines,
    )
    self.assertIn(
        "extractor output not used: 5 x browsePathsV2, 4 x container, 5 x"
        " status",
        self.lines,
    )


if __name__ == "__main__":
  unittest.main()
