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

"""Tests of the helpers that the ETL profiles share."""

import unittest

from kc_connector.core import model
from kc_connector.profiles import etl_common

_JOB_A = "urn:li:dataJob:(urn:li:dataFlow:(nifi,f,PROD),a)"
_JOB_B = "urn:li:dataJob:(urn:li:dataFlow:(nifi,f,PROD),b)"


class HostTest(unittest.TestCase):

  def test_host_and_port_without_a_user(self):
    self.assertEqual(
        etl_common.host("https://reader:secret@nifi.example.com:8443/nifi/"),
        "nifi.example.com:8443",
    )

  def test_host_without_a_port(self):
    self.assertEqual(
        etl_common.host("https://flink.example.com/"), "flink.example.com"
    )

  def test_ipv6_host_is_bracketed(self):
    self.assertEqual(etl_common.host("http://[::1]:8081"), "[::1]:8081")
    self.assertEqual(etl_common.host("http://[::1]/"), "[::1]")

  def test_invalid_urls_have_no_host(self):
    cases = {
        "malformed IPv6": "http://[::1:8081",
        "port out of range": "http://flink.example.com:99999",
        "port not a number": "http://flink.example.com:http",
        "no host": "/nifi/",
        "not text": 8081,
        "missing": None,
    }
    for message, url in cases.items():
      with self.subTest(message=message):
        self.assertIsNone(etl_common.host(url))


class TaskIoTest(unittest.TestCase):

  def test_upstream_jobs_that_are_not_text_are_left_out(self):
    data = etl_common.task_io(
        {"inputDatajobs": [_JOB_B, None, 3, {"urn": _JOB_A}, _JOB_A]},
        with_depends_on=True,
    )

    self.assertEqual(
        data["dependsOn"], [model.ObjectRef(_JOB_A), model.ObjectRef(_JOB_B)]
    )

  def test_empty_lists_give_an_empty_aspect(self):
    # The profiles leave an empty `task-io` out.
    self.assertEqual(
        etl_common.task_io(
            {"inputDatasets": [], "outputDatasets": []}, with_depends_on=False
        ),
        {},
    )

  def test_column_mapping_count_of_a_list(self):
    self.assertEqual(
        etl_common.task_io(
            {"fineGrainedLineages": [{}, {}]}, with_depends_on=False
        ),
        {"columnMappingCount": 2},
    )

  def test_empty_list_counts_no_column_mappings(self):
    self.assertEqual(
        etl_common.task_io({"fineGrainedLineages": []}, with_depends_on=False),
        {"columnMappingCount": 0},
    )

  def test_null_or_other_column_mappings_are_not_counted(self):
    for value in (None, {}, "x"):
      with self.subTest(value=value):
        self.assertEqual(
            etl_common.task_io(
                {"fineGrainedLineages": value}, with_depends_on=False
            ),
            {},
        )


if __name__ == "__main__":
  unittest.main()
