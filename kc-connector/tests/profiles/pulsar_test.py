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

"""Tests of the Apache Pulsar profile.

Covers cluster/tenant/namespace/topic hierarchy synthesis, persistent vs
non-persistent FQNs and entry IDs, Avro and Pulsar-JSON schema parsing,
partitioned topic detection, schemaless topics, recipe rules, normal warnings,
and secret redaction.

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
from kc_connector.core import extraction
from kc_connector.core import gcp
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.core import run as run_lib
from kc_connector.profiles import pulsar
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_PULSAR_OUTPUT = testing_support.TESTDATA / "pulsar" / "datahub_output.json"
_PULSAR_GOLDEN = (
    testing_support.TESTDATA / "pulsar" / "kc_import.golden.jsonl"
)
_PULSAR_ENTRY_GROUP = gcp.EntryGroup(
    testing_support.PROJECT, "us-central1", "pulsar-shop-pulsar"
)
_PULSAR_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "pulsar",
        "config": {
            "web_service_url": "https://pulsar.example.com:8443",
            "service_url": "pulsar+ssl://pulsar.example.com:6651",
            "platform_instance": "shop-pulsar",
            "env": "PROD",
            "tenants": ["retail", "billing"],
            "exclude_individual_partitions": True,
            "stateful_ingestion": {"enabled": False},
        },
    },
    "pipeline_name": "kc-pulsar-shop-pulsar",
}

_PROFILE = pulsar.PulsarProfile()
_PROFILES = profiles.by_source_type()
_SETTINGS = {
    "platform_instance": "shop-pulsar",
    "web_service_url": "http://pulsar.example.com:8080",
}


def _pulsar_recipe() -> dict[str, Any]:
  """Returns a copy of the Pulsar recipe that a test may change."""
  return copy.deepcopy(dict(_PULSAR_RECIPE))


def _pulsar_records() -> list[dict[str, Any]]:
  """Returns the records of the recorded Pulsar DataHub output."""
  return testing_support.records_of(_PULSAR_OUTPUT)


def _urn(fullname: str, instance: str = "shop-pulsar") -> str:
  return (
      f"urn:li:dataset:(urn:li:dataPlatform:pulsar,{instance}.{fullname},PROD)"
  )


def _topic_entity(fullname: str, **aspects) -> model.Entity:
  aspects.setdefault("subTypes", {"typeNames": ["Topic"]})
  return model.Entity(_urn(fullname), "dataset", aspects)


class TopLevelTest(unittest.TestCase):

  def test_cluster_prefers_service_url_over_web_service_url(self):
    cases = (
        ("pulsar://pulsar.example.com:6650", "pulsar.example.com:6650"),
        ("pulsar+ssl://pulsar.example.com:6651", "pulsar.example.com:6651"),
        (
            "pulsar://broker1.example.com:6650,broker2.example.com:6650",
            "broker1.example.com:6650",
        ),
        (
            "pulsar://localhost:6650,broker2.example.com:6650",
            "broker2.example.com:6650",
        ),
        ("pulsar.example.com:6650", "pulsar.example.com:6650"),
    )
    for service_url, expected in cases:
      with self.subTest(service_url=service_url):
        top = _PROFILE.top_level(
            "shop-pulsar",
            {
                "service_url": service_url,
                "web_service_url": "http://pulsar.example.com:8080",
            },
        )
        self.assertEqual(top.level, "cluster")
        self.assertEqual(top.name, "shop-pulsar")
        self.assertEqual(top.native_type, "CLUSTER")
        self.assertEqual(top.fqn_name, expected)
        self.assertFalse(top.omit_fqn)

  def test_loopback_service_url_omits_fqn_without_falling_back_to_admin_url(
      self,
  ):
    for service_url in (
        "pulsar://localhost:6650",
        "pulsar://127.0.0.1:6650",
        "pulsar+ssl://[::1]:6651",
    ):
      with self.subTest(service_url=service_url):
        top = _PROFILE.top_level(
            "shop-pulsar",
            {
                "service_url": service_url,
                "web_service_url": "http://pulsar.example.com:8080",
            },
        )
        self.assertTrue(top.omit_fqn)
        self.assertIsNone(top.fqn_name)

  def test_cluster_falls_back_to_web_service_url_when_service_url_absent(self):
    top = _PROFILE.top_level(
        "shop-pulsar",
        {"web_service_url": "https://pulsar.example.com:8443/admin"},
    )

    self.assertEqual(top.level, "cluster")
    self.assertEqual(top.name, "shop-pulsar")
    self.assertEqual(top.native_type, "CLUSTER")
    self.assertEqual(top.fqn_name, "pulsar.example.com:8443")
    self.assertFalse(top.omit_fqn)

  def test_cluster_without_explicit_port(self):
    top = _PROFILE.top_level(
        "shop-pulsar", {"web_service_url": "https://pulsar.example.com"}
    )

    self.assertEqual(top.fqn_name, "pulsar.example.com")
    self.assertFalse(top.omit_fqn)

  def test_loopback_or_missing_url_omits_fqn(self):
    for url in (
        "http://localhost:8080",
        "http://127.0.0.1:8080",
        "http://[::1]:8080",
        None,
        "",
    ):
      with self.subTest(url=url):
        top = _PROFILE.top_level("shop-pulsar", {"web_service_url": url})
        self.assertTrue(top.omit_fqn)
        self.assertIsNone(top.fqn_name)

  def test_for_extractor_strips_connector_only_service_url(self):
    recipe = {
        "source": {
            "type": "pulsar",
            "config": {
                "web_service_url": "http://pulsar.example.com:8080",
                "service_url": "pulsar://pulsar.example.com:6650",
                "platform_instance": "shop-pulsar",
            },
        }
    }

    stripped = recipe_lib.for_extractor(recipe, _PROFILE)

    self.assertNotIn("service_url", stripped["source"]["config"])
    self.assertEqual(
        stripped["source"]["config"]["web_service_url"],
        "http://pulsar.example.com:8080",
    )
    self.assertIn("service_url", recipe["source"]["config"])


class TopicMappingTest(unittest.TestCase):

  def test_synthesizes_deduplicated_tenants_and_namespaces(self):
    conversion = _PROFILE.convert(
        [
            _topic_entity("persistent://retail/orders/created"),
            _topic_entity("persistent://retail/orders/shipments"),
            _topic_entity("non-persistent://retail/analytics/pageviews"),
        ],
        _SETTINGS,
    )

    self.assertEqual(conversion.problems, ())
    self.assertEqual(conversion.skipped, ())
    tenants = [o for o in conversion.objects if o.level == "tenant"]
    namespaces = [o for o in conversion.objects if o.level == "namespace"]
    topics = [o for o in conversion.objects if o.level == "topic"]
    self.assertEqual([t.name for t in tenants], ["retail"])
    self.assertTrue(all(t.synthetic for t in tenants))
    self.assertEqual([n.name for n in namespaces], ["orders", "analytics"])
    self.assertTrue(all(n.synthetic for n in namespaces))
    self.assertEqual(len(topics), 3)

  def test_persistent_and_non_persistent_same_name_do_not_collide(self):
    conversion = _PROFILE.convert(
        [
            _topic_entity("persistent://retail/orders/events"),
            _topic_entity("non-persistent://retail/orders/events"),
        ],
        _SETTINGS,
    )

    self.assertEqual(conversion.problems, ())
    topics = [o for o in conversion.objects if o.level == "topic"]
    self.assertEqual(
        [(t.name, t.display_name, t.fqn_name, t.fqn_subtype) for t in topics],
        [
            ("persistent:events", "events", "events", None),
            ("non-persistent:events", "events", "events", "non-persistent"),
        ],
    )
    self.assertEqual(
        [t.aspects["topic-config"]["persistence"] for t in topics],
        ["PERSISTENT", "NON_PERSISTENT"],
    )

  def test_partitioned_avro_topic_maps_schema_and_properties(self):
    avro_doc = json.dumps({
        "type": "record",
        "name": "OrderCreated",
        "namespace": "com.example.retail",
        "doc": "Order created event.",
        "fields": [
            {"name": "order_id", "type": "string"},
            {
                "name": "status",
                "type": {
                    "type": "enum",
                    "name": "Status",
                    "symbols": ["NEW", "DONE"],
                },
            },
            {"name": "currency", "type": "string", "default": "USD"},
        ],
    })
    entity = _topic_entity(
        "persistent://retail/orders/created",
        datasetProperties={
            "description": "Order created event.",
            "customProperties": {
                "owner": "orders-team",
                "schema_version": "2",
                "schema_type": "AVRO",
                "partitioned": "true",
            },
        },
        schemaMetadata={
            "schemaName": "com.example.retail.OrderCreated",
            "platformSchema": {
                "com.linkedin.schema.KafkaSchema": {
                    "documentSchema": avro_doc,
                    "documentSchemaType": "AVRO",
                }
            },
            "fields": [
                {
                    "fieldPath": (
                        "[version=2.0].[type=OrderCreated].[type=string].order_id"
                    ),
                    "nativeDataType": "order_id",
                    "type": {"type": {"com.linkedin.schema.StringType": {}}},
                },
                {
                    "fieldPath": (
                        "[version=2.0].[type=OrderCreated].[type=enum].status"
                    ),
                    "nativeDataType": "status",
                    "type": {"type": {"com.linkedin.schema.EnumType": {}}},
                },
                {
                    "fieldPath": (
                        "[version=2.0].[type=OrderCreated].[type=string].currency"
                    ),
                    "nativeDataType": "currency",
                    "description": "\nField default value: USD",
                    "type": {"type": {"com.linkedin.schema.StringType": {}}},
                },
            ],
        },
    )

    conversion = _PROFILE.convert([entity], _SETTINGS)
    self.assertEqual(conversion.problems, ())
    topic = [o for o in conversion.objects if o.level == "topic"][0]
    self.assertEqual(topic.native_type, "PARTITIONED_TOPIC")
    self.assertEqual(topic.description, "Order created event.")
    self.assertEqual(
        topic.properties,
        {
            "schema_version": "2",
            "owner": "orders-team",
            "schema_namespace": "com.example.retail",
        },
    )
    self.assertEqual(
        topic.aspects["topic-config"],
        {
            "persistence": "PERSISTENT",
            "schemaRegistry": "PULSAR",
            "valueSubject": "com.example.retail.OrderCreated",
            "valueFormat": "AVRO",
        },
    )
    self.assertIsNotNone(topic.schema)
    fields = {f.name: f for f in topic.schema.fields}
    self.assertEqual(fields["status"].annotations, {"enum_values": "NEW, DONE"})
    self.assertEqual(fields["currency"].default_value, "USD")

  def test_unsupported_schema_type_keeps_value_format_without_schema_aspect(
      self,
  ):
    entity = _topic_entity(
        "persistent://retail/orders/proto_topic",
        datasetProperties={
            "customProperties": {
                "schema_version": "0",
                "schema_type": "PROTOBUF",
                "partitioned": "false",
            }
        },
        schemaMetadata={
            "schemaName": "com.example.retail.ProtoEvent",
            "platformSchema": {
                "com.linkedin.schema.KafkaSchema": {
                    "documentSchema": "",
                    "documentSchemaType": "PROTOBUF",
                }
            },
            "fields": [],
        },
    )

    conversion = _PROFILE.convert([entity], _SETTINGS)
    self.assertEqual(conversion.problems, ())
    topic = [o for o in conversion.objects if o.level == "topic"][0]
    self.assertIsNone(topic.schema)
    self.assertEqual(
        topic.aspects["topic-config"],
        {
            "persistence": "PERSISTENT",
            "schemaRegistry": "PULSAR",
            "valueSubject": "com.example.retail.ProtoEvent",
            "valueFormat": "PROTOBUF",
        },
    )

  def test_unknown_entity_type_or_bad_urn_is_a_problem(self):
    bad_type = model.Entity("urn:li:container:abc", "container", {})
    bad_subtype = _topic_entity(
        "persistent://retail/orders/x", subTypes={"typeNames": ["Table"]}
    )
    bad_urn = model.Entity(
        "urn:li:dataset:(urn:li:dataPlatform:pulsar,shop-pulsar.bad-name,PROD)",
        "dataset",
        {"subTypes": {"typeNames": ["Topic"]}},
    )

    conversion = _PROFILE.convert([bad_type, bad_subtype, bad_urn], _SETTINGS)
    self.assertEqual(len(conversion.problems), 3)
    self.assertEqual(conversion.objects, ())


class RecipeAndWarningsTest(unittest.TestCase):

  def _recipe(self, **overrides):
    config = {
        "web_service_url": "http://pulsar.example.com:8080",
        "platform_instance": "shop-pulsar",
        "env": "PROD",
        "exclude_individual_partitions": True,
        "stateful_ingestion": {"enabled": False},
    }
    config.update(overrides)
    return {"source": {"type": "pulsar", "config": config}}

  def test_rejects_exclude_individual_partitions_false(self):
    with self.assertRaisesRegex(
        errors.RefusalError, "exclude_individual_partitions"
    ):
      recipe_lib.check(
          self._recipe(exclude_individual_partitions=False), _PROFILES
      )

  def test_rejects_domain_setting(self):
    with self.assertRaisesRegex(errors.RefusalError, "domain"):
      recipe_lib.check(
          self._recipe(domain={"retail": {"allow": [".*"]}}), _PROFILES
      )

  def test_accepts_schemaless_and_unsupported_schema_warnings(self):
    ext = extraction.Extraction(
        warnings=(
            extraction.LogEntry(
                title=None,
                message=(
                    "Failed to get schema from schema registry; the topic is"
                    " either schema-less or no messages have been written to"
                    " the topic yet"
                ),
                contexts=("NoSchemaFound",),
            ),
            extraction.LogEntry(
                title=None,
                message=(
                    "Parsing Pulsar schema type is currently not implemented"
                ),
                contexts=(
                    "persistent://retail/orders/p (schema_type=PROTOBUF)",
                ),
            ),
        ),
        warning_total=2,
        records_written=10,
    )

    accepted = extraction.check(ext, _PROFILE.normal_warnings)
    self.assertEqual(len(accepted), 2)

  def test_redacts_token_and_client_secret(self):
    recipe = self._recipe(
        token="super-secret-jwt-token",
        client_secret="super-secret-oauth",
    )
    secrets = redaction.secret_texts(recipe, _PROFILE)

    self.assertIn("super-secret-jwt-token", secrets)
    self.assertIn("super-secret-oauth", secrets)


class ProfileShapeTest(unittest.TestCase):

  def test_profile_uses_every_streaming_level(self):
    self.assertEqual(
        _PROFILE.levels, ("cluster", "tenant", "namespace", "topic")
    )

  def test_entry_source_system_is_upper_case(self):
    self.assertEqual(_PROFILE.entry_source_system, "PULSAR")

  def test_malformed_web_service_url_omits_fqn(self):
    top = _PROFILE.top_level(
        "shop-pulsar",
        {
            "platform_instance": "shop-pulsar",
            "web_service_url": "https://[2001:db8::1:8443",
        },
    )

    self.assertTrue(top.omit_fqn)


class UrlRedactionTest(unittest.TestCase):

  def test_service_and_web_urls_redact_only_embedded_credentials(self):
    recipe = {
        "source": {
            "type": "pulsar",
            "config": {
                "platform_instance": "pulsar-prod",
                "service_url": (
                    "pulsar+ssl://broker_user:brokerPass1@pulsar.example:6651"
                ),
                "web_service_url": (
                    "https://web_user:webPass2@pulsar.example:8443/admin"
                ),
            },
        }
    }

    secrets = redaction.secret_texts(recipe, _PROFILE)

    self.assertEqual(
        secrets,
        [
            "broker_user:brokerPass1",
            "web_user:webPass2",
            "brokerPass1",
            "webPass2",
        ],
    )
    self.assertEqual(
        redaction.redact(
            "pulsar+ssl://broker_user:brokerPass1@pulsar.example:6651 and"
            " https://web_user:webPass2@pulsar.example:8443/admin",
            secrets,
        ),
        "pulsar+ssl://***@pulsar.example:6651 and"
        " https://***@pulsar.example:8443/admin",
    )


class PulsarRecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "pulsar.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)

  def test_template_passes_the_recipe_check(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertEqual(checked.key, "shop-pulsar")

  def test_template_sets_every_setting_the_profile_reads(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_has_no_sink_no_transformers_and_no_credential(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    config = self.recipe["source"]["config"]
    self.assertEqual(
        config["web_service_url"], "https://pulsar.example.com:8443"
    )
    self.assertEqual(
        config["service_url"], "pulsar+ssl://pulsar.example.com:6651"
    )
    self.assertEqual(config["token"], "${PULSAR_TOKEN}")
    self.assertNotIn("client_secret", config)

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn(
        "A recipe tells the extractor how to reach Apache Pulsar", self.text
    )

  def test_golden_test_uses_the_settings_of_the_template(self):
    fixture = _pulsar_recipe()["source"]["config"]
    template = self.recipe["source"]["config"]

    for setting in profiles.by_source_type()["pulsar"].recipe_settings:
      with self.subTest(setting=setting):
        self.assertEqual(fixture[setting], template[setting])


class PulsarGoldenTest(unittest.TestCase):
  """Runs the connector end-to-end on real recorded Pulsar extractor output."""

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.folder = pathlib.Path(folder.name)
    self.output = self.folder / "kc_import.jsonl"
    self.lines: list[str] = []
    self.http = testing_support.google_cloud()
    self.recipe = _pulsar_recipe()
    self.datahub = testing_support.FakeDatahub(_pulsar_records())

  def run_pulsar(self, **options) -> None:
    options.setdefault("output", self.output)
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=_PULSAR_ENTRY_GROUP,
            **options,
        ),
        testing_support.environment(
            self.recipe, self.datahub, self.http, self.lines
        ),
    )

  def test_import_file_equals_the_golden_file(self):
    self.run_pulsar()

    content = self.output.read_bytes()
    self.assertEqual(content, _PULSAR_GOLDEN.read_bytes())
    self.assertNotIn(b"datahub", content.lower())
    self.assertNotIn("service_url", self.datahub.recipes[0]["source"]["config"])
    self.assertIn(
        "extractor output not used: 5 x browsePaths, 5 x browsePathsV2, 5 x"
        " status",
        self.lines,
    )

  def test_loopback_web_service_url_omits_fqn(self):
    del self.recipe["source"]["config"]["service_url"]
    self.recipe["source"]["config"][
        "web_service_url"
    ] = "http://127.0.0.1:18080"

    self.run_pulsar()

    items = [
        json.loads(line)
        for line in self.output.read_text(encoding="utf-8").splitlines()
    ]
    self.assertEqual(len(items), 11)
    for item in items:
      self.assertNotIn("fullyQualifiedName", item["entry"])
    self.assertIn("fully qualified name omitted for 11 entries", self.lines)

  def test_loopback_service_url_omits_fqn(self):
    self.recipe["source"]["config"]["service_url"] = "pulsar://127.0.0.1:6650"

    self.run_pulsar()

    items = [
        json.loads(line)
        for line in self.output.read_text(encoding="utf-8").splitlines()
    ]
    self.assertEqual(len(items), 11)
    for item in items:
      self.assertNotIn("fullyQualifiedName", item["entry"])
    self.assertIn("fully qualified name omitted for 11 entries", self.lines)


if __name__ == "__main__":
  unittest.main()
