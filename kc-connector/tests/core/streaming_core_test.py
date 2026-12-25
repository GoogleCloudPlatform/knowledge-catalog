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

"""Tests of the core features used by streaming sources (Pulsar and Kinesis).

Covers synthesized intermediate levels (`synthetic=True`), `source-metadata`
`region`, per-object `fqn_subtype`, multi-segment `fqn_segments`, and
top-level overrides carried on `model.Conversion`.
"""

from collections.abc import Mapping, Sequence
from typing import Any
import unittest

from kc_connector.categories import streaming
from kc_connector.core import convert
from kc_connector.core import entities
from kc_connector.core import errors
from kc_connector.core import import_items
from kc_connector.core import model
from tests import testing_support

_KEY = "shop-stream"
_TARGET = import_items.Target(
    testing_support.PROJECT_NUMBER, "us-central1", "streaming"
)
_PREFIX = (
    "projects/123456789012/locations/us-central1/entryGroups/streaming/entries/"
)
_TYPES = "dataplex-connector-types.global."


class _StreamingProfile(model.Profile):
  """A test streaming profile whose conversion result is controlled directly."""

  source_type = "streamtool"
  platform = "streamtool"
  category = streaming.MAPPING
  entry_source_system = "StreamTool"
  properties_system = "STREAMTOOL"
  fqn_system = "streamtool"
  key_setting = "platform_instance"
  recipe_settings = ("platform_instance",)
  recipe_rules = ()
  normal_warnings = ()
  aspects_read = frozenset({"info"})

  def __init__(
      self,
      conversion: model.Conversion,
      top: model.SourceObject | None = None,
  ):
    self._conversion = conversion
    self._top = top or model.SourceObject(
        streaming.CLUSTER, _KEY, "CLUSTER", {}
    )

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    return self._top

  def convert(
      self, entities_: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    return self._conversion


def _records(*urns: str) -> list[dict[str, Any]]:
  instance = testing_support.instance_aspect("streamtool", _KEY)
  rows = []
  for urn in urns:
    rows.append(testing_support.record(urn, "info", {}))
    rows.append(testing_support.record(urn, "dataPlatformInstance", instance))
  return rows


class SyntheticHierarchyTest(unittest.TestCase):

  def test_synthetic_tenant_and_namespace_build_full_chain(self):
    topic_urn = "urn:li:dataset:(urn:li:dataPlatform:streamtool,t1,PROD)"
    tenant = model.SourceObject(
        streaming.TENANT,
        "retail",
        "TENANT",
        {},
        urn="synthetic:tenant:retail",
        synthetic=True,
    )
    namespace = model.SourceObject(
        streaming.NAMESPACE,
        "orders",
        "NAMESPACE",
        {},
        urn="synthetic:ns:retail/orders",
        parent_urn="synthetic:tenant:retail",
        synthetic=True,
    )
    topic = model.SourceObject(
        streaming.TOPIC,
        "non-persistent:clicks",
        "TOPIC",
        {},
        urn=topic_urn,
        parent_urn="synthetic:ns:retail/orders",
        display_name="clicks",
        fqn_name="clicks",
        fqn_subtype="non-persistent",
    )
    profile = _StreamingProfile(
        model.Conversion((tenant, namespace, topic)),
        top=model.SourceObject(
            streaming.CLUSTER,
            _KEY,
            "CLUSTER",
            {},
            fqn_name="broker.example.com:6650",
        ),
    )

    converted = convert.convert(
        profile,
        _KEY,
        {},
        entities.parse(_records(topic_urn)),
        allow_empty=False,
    )
    items = import_items.build(profile, converted, _TARGET)
    by_id = {
        item["entry"]["name"].removeprefix(_PREFIX): item["entry"]
        for item in items
    }

    self.assertEqual(
        list(by_id),
        [
            "cluster/shop-stream",
            "cluster/shop-stream/tenants/retail",
            "cluster/shop-stream/tenants/retail/namespaces/orders",
            "cluster/shop-stream/tenants/retail/namespaces/orders/topics/non-persistent~3Aclicks",
        ],
    )
    topic_entry = by_id[
        "cluster/shop-stream/tenants/retail/namespaces/orders/topics/non-persistent~3Aclicks"
    ]
    self.assertEqual(
        topic_entry["fullyQualifiedName"],
        "streamtool:non-persistent:`broker.example.com:6650`.retail.orders.clicks",
    )
    self.assertEqual(topic_entry["entrySource"]["displayName"], "clicks")
    self.assertEqual(
        topic_entry["entrySource"]["resource"],
        "projects/123456789012/clusters/shop-stream/tenants/retail/namespaces/orders/topics/clicks",
    )

  def test_resource_uses_project_id_when_provided(self):
    topic_urn = "urn:li:dataset:(urn:li:dataPlatform:streamtool,t1,PROD)"
    topic = model.SourceObject(
        streaming.TOPIC, "orders", "TOPIC", {}, urn=topic_urn
    )
    profile = _StreamingProfile(model.Conversion((topic,)))
    converted = convert.convert(
        profile,
        _KEY,
        {},
        entities.parse(_records(topic_urn)),
        allow_empty=False,
    )
    target = import_items.Target(
        "123456789012",
        "us-central1",
        "streaming",
        project_id="my-project",
    )
    items = import_items.build(profile, converted, target)
    by_id = {
        item["entry"]["name"].removeprefix(_PREFIX): item["entry"]
        for item in items
    }
    self.assertEqual(
        by_id["cluster/shop-stream"]["entrySource"]["resource"],
        "projects/my-project/clusters/shop-stream",
    )
    self.assertEqual(
        by_id["cluster/shop-stream/topics/orders"]["entrySource"]["resource"],
        "projects/my-project/clusters/shop-stream/topics/orders",
    )

  def test_orphan_synthetic_object_is_refused(self):
    topic_urn = "urn:li:dataset:(urn:li:dataPlatform:streamtool,t1,PROD)"
    orphan = model.SourceObject(
        streaming.TENANT,
        "empty-tenant",
        "TENANT",
        {},
        urn="synthetic:tenant:empty-tenant",
        synthetic=True,
    )
    topic = model.SourceObject(
        streaming.TOPIC, "direct", "TOPIC", {}, urn=topic_urn
    )
    profile = _StreamingProfile(model.Conversion((orphan, topic)))

    with self.assertRaises(errors.RefusalError) as raised:
      convert.convert(
          profile,
          _KEY,
          {},
          entities.parse(_records(topic_urn)),
          allow_empty=False,
      )
    self.assertTrue(
        any("has no children" in d for d in raised.exception.details),
        raised.exception.details,
    )

  def test_synthetic_urn_colliding_with_extractor_entity_is_refused(self):
    topic_urn = "urn:li:dataset:(urn:li:dataPlatform:streamtool,t1,PROD)"
    colliding = model.SourceObject(
        streaming.TENANT,
        "retail",
        "TENANT",
        {},
        urn=topic_urn,
        synthetic=True,
    )
    profile = _StreamingProfile(model.Conversion((colliding,)))

    with self.assertRaises(errors.RefusalError) as raised:
      convert.convert(
          profile,
          _KEY,
          {},
          entities.parse(_records(topic_urn)),
          allow_empty=False,
      )
    self.assertTrue(
        any("collides" in d for d in raised.exception.details),
        raised.exception.details,
    )

  def test_empty_conversion_is_refused_unless_allowed(self):
    # A childless synthetic object is refused earlier, by the accounting
    # check (see test_orphan_synthetic_object_is_refused), so the empty-result
    # check is tested with a conversion that has no objects at all.
    profile = _StreamingProfile(model.Conversion(()))

    with self.assertRaisesRegex(
        errors.RefusalError, "no objects below the top level"
    ):
      convert.convert(profile, _KEY, {}, entities.parse([]), allow_empty=False)
    converted = convert.convert(
        profile, _KEY, {}, entities.parse([]), allow_empty=True
    )
    self.assertEqual(converted.objects, ())


class RegionAndMultiSegmentFqnTest(unittest.TestCase):

  def test_region_and_top_fqn_segments_propagate_to_entries(self):
    stream_urn = "urn:li:dataset:(urn:li:dataPlatform:streamtool,s1,PROD)"
    stream = model.SourceObject(
        streaming.TOPIC,
        "orders",
        "DATA_STREAM",
        {},
        urn=stream_urn,
        region="us-east-1",
    )
    profile = _StreamingProfile(
        model.Conversion(
            (stream,),
            top_fqn_segments=("us-east-1", "123456789012"),
            top_omit_fqn=False,
            top_region="us-east-1",
        ),
        top=model.SourceObject(
            streaming.CLUSTER, _KEY, "CLUSTER", {}, omit_fqn=True
        ),
    )

    converted = convert.convert(
        profile,
        _KEY,
        {},
        entities.parse(_records(stream_urn)),
        allow_empty=False,
    )
    items = import_items.build(profile, converted, _TARGET)
    by_id = {
        item["entry"]["name"].removeprefix(_PREFIX): item["entry"]
        for item in items
    }

    cluster = by_id["cluster/shop-stream"]
    topic = by_id["cluster/shop-stream/topics/orders"]
    self.assertEqual(
        cluster["fullyQualifiedName"], "streamtool:us-east-1.123456789012"
    )
    self.assertEqual(
        topic["fullyQualifiedName"], "streamtool:us-east-1.123456789012.orders"
    )
    self.assertEqual(
        cluster["aspects"][f"{_TYPES}source-metadata"]["data"]["region"],
        "us-east-1",
    )
    self.assertEqual(
        topic["aspects"][f"{_TYPES}source-metadata"]["data"]["region"],
        "us-east-1",
    )

  def test_topic_config_on_cluster_is_refused(self):
    stream_urn = "urn:li:dataset:(urn:li:dataPlatform:streamtool,s1,PROD)"
    stream = model.SourceObject(
        streaming.TOPIC, "orders", "TOPIC", {}, urn=stream_urn
    )
    profile = _StreamingProfile(
        model.Conversion((stream,)),
        top=model.SourceObject(
            streaming.CLUSTER,
            _KEY,
            "CLUSTER",
            {},
            aspects={streaming.TOPIC_CONFIG_ASPECT: {"partitionCount": 1}},
        ),
    )

    with self.assertRaises(errors.RefusalError) as raised:
      convert.convert(
          profile,
          _KEY,
          {},
          entities.parse(_records(stream_urn)),
          allow_empty=False,
      )
    self.assertTrue(
        any("topic-config" in d for d in raised.exception.details),
        raised.exception.details,
    )


if __name__ == "__main__":
  unittest.main()
