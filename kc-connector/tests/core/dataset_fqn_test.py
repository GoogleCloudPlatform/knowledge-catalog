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

"""Tests of naming the datasets that ETL tasks read and write."""

import unittest

from kc_connector.core import import_items
from kc_connector.profiles import dataset_fqn
from kc_connector.profiles import etl_common


def _urn(platform: str, name: str, env: str = "PROD") -> str:
  return f"urn:li:dataset:(urn:li:dataPlatform:{platform},{name},{env})"


class DatasetNameTest(unittest.TestCase):

  def test_bigquery_table_gets_knowledge_catalogs_name(self):
    named = dataset_fqn.dataset_name(_urn("bigquery", "my-proj.retail.orders"))

    self.assertEqual(
        named,
        dataset_fqn.DatasetName(
            "bigquery:my-proj.retail.orders", "bigquery", "orders", is_kc=True
        ),
    )

  def test_bigquery_table_without_project_keeps_the_urn(self):
    urn = _urn("bigquery", "retail.orders")

    named = dataset_fqn.dataset_name(urn)

    self.assertEqual(
        named, dataset_fqn.DatasetName(urn, "bigquery", "orders", is_kc=False)
    )

  def test_bigquery_table_with_platform_instance_keeps_the_urn(self):
    urn = _urn("bigquery", "prod.my-proj.retail.orders")

    self.assertFalse(dataset_fqn.dataset_name(urn).is_kc)

  def test_s3_path_gets_knowledge_catalogs_name(self):
    named = dataset_fqn.dataset_name(_urn("s3", "shop-bucket/incoming/orders"))

    self.assertEqual(
        named,
        dataset_fqn.DatasetName(
            "s3:shop-bucket.incoming/orders", "s3", "orders", is_kc=True
        ),
    )

  def test_gcs_bucket_gets_knowledge_catalogs_name(self):
    named = dataset_fqn.dataset_name(_urn("gcs", "shop-bucket"))

    self.assertEqual(
        named,
        dataset_fqn.DatasetName(
            "gcs:shop-bucket", "gcs", "shop-bucket", is_kc=True
        ),
    )

  def test_kafka_topic_keeps_the_urn(self):
    urn = _urn("kafka", "orders")

    self.assertEqual(
        dataset_fqn.dataset_name(urn),
        dataset_fqn.DatasetName(urn, "kafka", "orders", is_kc=False),
    )

  def test_urn_keeps_knowledge_catalogs_system_name(self):
    urn = _urn("postgres", "shop.public.orders")

    named = dataset_fqn.dataset_name(urn)

    self.assertEqual(named.fully_qualified_name, urn)
    self.assertEqual(named.system, "postgresql")
    self.assertEqual(named.name, "orders")

  def test_other_urns_are_not_named(self):
    self.assertIsNone(dataset_fqn.dataset_name("urn:li:dataJob:(x,y)"))
    self.assertIsNone(dataset_fqn.dataset_name("orders"))

  def test_envs_with_underscores_and_digits_are_read(self):
    for env in ("NON_PROD", "QA2"):
      with self.subTest(env=env):
        named = dataset_fqn.dataset_name(_urn("gcs", "shop-bucket", env=env))

        self.assertEqual(named.fully_qualified_name, "gcs:shop-bucket")

  def test_too_long_urn_is_not_named(self):
    urn = _urn("kafka", "x" * import_items.MAX_FQN_CHARS)

    self.assertIsNone(dataset_fqn.dataset_name(urn))


class TaskIoTest(unittest.TestCase):

  def test_datasets_are_listed_in_order_without_duplicates(self):
    io = {
        "inputDatasets": [
            _urn("kafka", "b"),
            _urn("bigquery", "p.d.a"),
            _urn("kafka", "b"),
        ],
        "outputDatasetEdges": [{"destinationUrn": _urn("s3", "bkt/out")}],
    }

    data = etl_common.task_io(io, with_depends_on=False)

    self.assertEqual(
        [i["fullyQualifiedName"] for i in data["inputs"]],
        ["bigquery:p.d.a", _urn("kafka", "b")],
    )
    self.assertEqual(
        data["outputs"],
        [{"fullyQualifiedName": "s3:bkt.out", "system": "s3", "name": "out"}],
    )
    self.assertNotIn("inputsOmitted", data)
    self.assertNotIn("outputsOmitted", data)

  def test_datasets_beyond_the_cap_and_unnamed_ones_are_counted(self):
    urns = [_urn("kafka", f"t{i:03d}") for i in range(53)]
    io = {"inputDatasets": urns + ["not-a-urn"], "outputDatasets": []}

    data = etl_common.task_io(io, with_depends_on=False)

    self.assertEqual(len(data["inputs"]), etl_common.MAX_DATASETS)
    self.assertEqual(data["inputsOmitted"], 4)
    self.assertNotIn("outputs", data)
    self.assertNotIn("outputsOmitted", data)


if __name__ == "__main__":
  unittest.main()
