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

"""Tests of the Grafana profile.

The golden test converts extractor output that was recorded from a real
Grafana with two folders, two dashboards (one in a folder, one in none), six
panels and four panel queries, and compares the import file byte for byte. In
the recording, the address of Grafana and the name of the instance are
replaced with example values; nothing else is changed.
"""

from collections.abc import Mapping
import copy
import pathlib
from typing import Any
import unittest

import yaml

import kc_connector
from kc_connector import profiles
from kc_connector.core import errors
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.profiles import grafana
from tests import bi_testing
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_GRAFANA_OUTPUT = testing_support.TESTDATA / "grafana" / "datahub_output.json"
_GRAFANA_GOLDEN = (
    testing_support.TESTDATA / "grafana" / "kc_import.golden.jsonl"
)
_GRAFANA_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "grafana",
        "config": {
            "url": "https://grafana.example.com",
            "platform_instance": "acme-grafana",
            "stateful_ingestion": {"enabled": False},
        },
    },
}

_INSTANCE = "instance/acme-grafana"
_EXEC_FOLDER_URN = "urn:li:container:24bbb27e5e35616b57c6e18a8040d681"
_SALES_FOLDER_URN = "urn:li:container:2778b1dca3697c46acb74b6687251b14"
_SALES_FOLDER = f"{_INSTANCE}/folders/3742023901495296"
_SALES = f"{_INSTANCE}/dashboards/seed-sales-performance-dashboard"
_SALES_URN = (
    "urn:li:dashboard:(grafana,acme-grafana.seed-sales-performance-dashboard)"
)
_SUMMARY = f"{_INSTANCE}/dashboards/seed-executive-summary"
_SUMMARY_URN = "urn:li:dashboard:(grafana,acme-grafana.seed-executive-summary)"
_PANEL_URN = "urn:li:chart:(grafana,acme-grafana.seed-executive-summary.1)"
_PANEL2_URN = "urn:li:chart:(grafana,acme-grafana.seed-executive-summary.2)"
_QUERY_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:grafana,acme-grafana"
    ".grafana-postgresql-datasource.bg3yn2c9wkirkb.seed-executive-summary.1,"
    "PROD)"
)
# The panels, and those of them that have a query, as `{dashboard}.{panel}`.
_QUERIES = (
    "seed-executive-summary.1",
    "seed-executive-summary.2",
    "seed-sales-performance-dashboard.1",
    "seed-sales-performance-dashboard.2",
)
_PANELS = (
    *_QUERIES,
    "seed-executive-summary.100",
    "seed-sales-performance-dashboard.100",
)
# The container that the extractor writes for the panels of the dashboard.
_SUMMARY_CONTAINER = "urn:li:container:875fdd9ab104ebcd642ce3a15c490a90"
# The container of the panels of the sales dashboard.
_SALES_CONTAINER = "urn:li:container:e34653be7bd958774491ffb8bf0fb1fb"
_TAGS = {
    "tags": [
        {"tagKey": "finance", "tagValue": ""},
        {"tagKey": "executive", "tagValue": ""},
    ]
}


def _grafana_recipe() -> dict[str, Any]:
  return copy.deepcopy(dict(_GRAFANA_RECIPE))


def _records() -> list[dict[str, Any]]:
  return testing_support.records_of(_GRAFANA_OUTPUT)


def _container_facts(records) -> dict[str, Any]:
  """Returns what the extractor writes on the container of the summary."""
  return bi_testing.aspect(records, _SUMMARY_CONTAINER, "containerProperties")[
      "customProperties"
  ]


def _details(refused) -> str:
  return "\n".join(refused.exception.details)


def _run(records, recipe=None) -> bi_testing.Result:
  return bi_testing.run(recipe or _GRAFANA_RECIPE, records)


class GrafanaGoldenTest(unittest.TestCase):

  def test_import_file_equals_the_golden_file(self):
    written = _run(_records()).written

    self.assertEqual(written, _GRAFANA_GOLDEN.read_bytes())


class GrafanaProfileTest(unittest.TestCase):

  def test_objects_are_identified_without_the_key_that_the_extractor_adds(
      self,
  ):
    entries = _run(_records()).entries

    self.assertCountEqual(
        entries,
        [
            _INSTANCE,
            _SALES_FOLDER,
            f"{_INSTANCE}/folders/3742029249232896",
            _SALES,
            _SUMMARY,
        ]
        + [f"{_INSTANCE}/charts/{panel}" for panel in _PANELS]
        + [f"{_INSTANCE}/datasets/{query}" for query in _QUERIES],
    )

  def test_dashboard_is_under_its_instance(self):
    entries = _run(_records()).entries

    for entry_id in (_SALES, _SUMMARY):
      with self.subTest(entry_id=entry_id):
        self.assertEqual(bi_testing.parent(entries[entry_id]), _INSTANCE)
        self.assertEqual(bi_testing.ancestors(entries[entry_id]), [_INSTANCE])
    self.assertEqual(
        entries[_SALES]["entrySource"]["resource"],
        "projects/example-project/instances/acme-grafana/folders/Sales"
        " Analytics/dashboards/Sales Performance Dashboard",
    )
    self.assertEqual(
        entries[_SUMMARY]["entrySource"]["resource"],
        "projects/example-project/instances/acme-grafana/dashboards/Executive"
        " Summary",
    )

  def test_panel_and_its_query_are_under_their_instance(self):
    entries = _run(_records()).entries

    sales_panel = f"{_INSTANCE}/charts/seed-sales-performance-dashboard.1"
    sales_query = f"{_INSTANCE}/datasets/seed-sales-performance-dashboard.1"
    for entry_id in (sales_panel, sales_query):
      with self.subTest(entry_id=entry_id):
        self.assertEqual(bi_testing.parent(entries[entry_id]), _INSTANCE)
        self.assertEqual(bi_testing.ancestors(entries[entry_id]), [_INSTANCE])
    self.assertEqual(
        entries[sales_panel]["entrySource"]["resource"],
        "projects/example-project/instances/acme-grafana/folders/Sales"
        " Analytics/dashboards/Sales Performance Dashboard/charts/Monthly"
        " Revenue Trend",
    )
    self.assertEqual(
        entries[sales_query]["entrySource"]["resource"],
        "projects/example-project/instances/acme-grafana/folders/Sales"
        " Analytics/dashboards/Sales Performance Dashboard/datasets/Monthly"
        " Revenue Trend",
    )

  def test_container_that_repeats_a_dashboard_is_no_entry(self):
    result = _run(_records())

    self.assertIn(
        "left out by a rule of the profile: 2 x container that repeats a"
        " dashboard for its panels",
        result.lines,
    )
    self.assertEqual(
        [e for e in result.entries if "/folders/" in e],
        [_SALES_FOLDER, f"{_INSTANCE}/folders/3742029249232896"],
    )

  def test_names_are_shown_and_links_lead_to_grafana(self):
    entries = _run(_records()).entries

    panel = entries[f"{_INSTANCE}/charts/seed-executive-summary.1"]
    self.assertEqual(bi_testing.parent(panel), _INSTANCE)
    self.assertEqual(panel["entrySource"]["system"], "GRAFANA")
    self.assertEqual(panel["entrySource"]["displayName"], "Total Orders KPI")
    self.assertEqual(
        panel["entrySource"]["resource"],
        "projects/example-project/instances/acme-grafana/dashboards/Executive"
        " Summary/charts/Total Orders KPI",
    )
    self.assertEqual(
        panel["fullyQualifiedName"],
        "grafana:chart:acme-grafana.`seed-executive-summary.1`",
    )
    self.assertEqual(
        entries[_SUMMARY]["fullyQualifiedName"],
        "grafana:dashboard:acme-grafana.seed-executive-summary",
    )
    sales = entries[_SALES]
    sales_panel = entries[
        f"{_INSTANCE}/charts/seed-sales-performance-dashboard.1"
    ]
    self.assertEqual(bi_testing.parent(sales), _INSTANCE)
    self.assertEqual(bi_testing.parent(sales_panel), _INSTANCE)
    self.assertEqual(
        sales["entrySource"]["resource"],
        "projects/example-project/instances/acme-grafana/folders/Sales"
        " Analytics/dashboards/Sales Performance Dashboard",
    )
    self.assertEqual(
        sales_panel["entrySource"]["resource"],
        "projects/example-project/instances/acme-grafana/folders/Sales"
        " Analytics/dashboards/Sales Performance Dashboard/charts/Monthly"
        " Revenue Trend",
    )

  def test_panel_has_its_type_its_data_source_and_the_tags(self):
    aspects = _run(_records()).aspects(
        f"{_INSTANCE}/charts/seed-executive-summary.1"
    )

    self.assertEqual(aspects[bi_testing.CHART], {"chartType": "stat"})
    self.assertEqual(aspects[bi_testing.TAGS], _TAGS)
    self.assertEqual(
        aspects[bi_testing.PROPERTIES],
        {
            "system": "GRAFANA",
            "nativeType": "PANEL",
            "properties": {
                "datasource_type": "grafana-postgresql-datasource",
                "datasource_uid": "bg3yn2c9wkirkb",
                "targets_count": "1",
                "externalUrl": (
                    "https://grafana.example.com/d/seed-executive-summary"
                    "?viewPanel=1"
                ),
            },
        },
    )

  def test_query_has_its_columns_and_its_language_and_no_text(self):
    result = _run(_records())

    aspects = result.aspects(f"{_INSTANCE}/datasets/seed-executive-summary.1")
    self.assertEqual(
        aspects[bi_testing.DATASET_MODEL], {"queryLanguage": "SQL"}
    )
    self.assertEqual(
        aspects[bi_testing.SCHEMA],
        {
            "fields": [
                {
                    "name": "total_orders",
                    "dataType": "BIGINT",
                    "metadataType": "NUMBER",
                },
                {
                    "name": "time",
                    "dataType": "timestamp",
                    "metadataType": "TIMESTAMP",
                },
            ]
        },
    )
    written = result.written.decode("utf-8")
    self.assertNotIn("SELECT", written)
    # The sentence that the extractor writes as the description of a query.
    self.assertNotIn("using datasource", written)

  def test_dashboard_has_its_owner_and_its_version(self):
    aspects = _run(_records()).aspects(_SUMMARY)

    self.assertEqual(
        aspects[bi_testing.CONTACTS],
        {"identities": [{"role": "owner", "name": "admin"}]},
    )
    self.assertEqual(
        aspects[bi_testing.PROPERTIES]["properties"],
        {
            "version": "2",
            "externalUrl": (
                "https://grafana.example.com/d/seed-executive-summary"
            ),
        },
    )

  def test_links_are_from_a_dashboard_to_its_panels_and_on_to_the_queries(
      self,
  ):
    links = _run(_records()).links

    self.assertCountEqual(
        links,
        [
            (
                f"{_INSTANCE}/dashboards/{panel.rpartition('.')[0]}",
                f"{_INSTANCE}/charts/{panel}",
            )
            for panel in _PANELS
        ]
        + [
            (f"{_INSTANCE}/charts/{query}", f"{_INSTANCE}/datasets/{query}")
            for query in _QUERIES
        ],
    )

  def test_output_of_another_instance_is_refused(self):
    recipe = _grafana_recipe()
    recipe["source"]["config"]["platform_instance"] = "other-grafana"

    # The identifiers of the output start with another key than the recipe's,
    # so the profile finds no object in them.
    with self.assertRaisesRegex(
        errors.RefusalError, "14 entities that the grafana profile cannot map"
    ):
      _run(_records(), recipe=recipe)

  def test_panel_whose_dashboard_is_not_in_the_output_is_refused(self):
    records = bi_testing.without(_records(), _SUMMARY_URN)

    with self.assertRaises(errors.RefusalError) as refused:
      _run(records)

    details = "\n".join(refused.exception.details)
    self.assertIn(
        f"{_PANEL_URN}: the panel has no ID, no title or no dashboard in"
        " Grafana",
        details,
    )
    self.assertIn(
        f"{_SUMMARY_CONTAINER}: the container of a dashboard's panels names no"
        " dashboard of the output",
        details,
    )

  def test_dashboard_without_the_container_of_its_panels_is_refused(self):
    records = bi_testing.without(_records(), _SUMMARY_CONTAINER)

    with self.assertRaises(errors.RefusalError) as refused:
      _run(records)

    details = _details(refused)
    self.assertIn(
        f"{_SUMMARY_URN}: the dashboard names no container for its panels",
        details,
    )
    self.assertIn(
        f"{_PANEL_URN}: the panel has no ID, no title or no dashboard in"
        " Grafana",
        details,
    )

  def test_panel_in_the_container_of_another_dashboard_is_refused(self):
    records = _records()
    bi_testing.aspect(records, _PANEL_URN, "container")[
        "container"
    ] = _SALES_CONTAINER

    with self.assertRaises(errors.RefusalError) as refused:
      _run(records)

    self.assertIn(
        f"{_PANEL_URN}: the panel is in the container of another dashboard",
        _details(refused),
    )

  def test_dashboard_whose_container_names_another_dashboard_is_refused(self):
    records = _records()
    _container_facts(records)[
        "dashboard_id"
    ] = "seed-sales-performance-dashboard"

    with self.assertRaises(errors.RefusalError) as refused:
      _run(records)

    self.assertIn(
        f"{_SUMMARY_URN}: the container of the dashboard names another"
        " dashboard",
        _details(refused),
    )

  def test_dashboard_in_a_folder_that_its_container_does_not_name_is_refused(
      self,
  ):
    records = bi_testing.without(_records(), _SUMMARY_CONTAINER, "container")
    _container_facts(records)["folder_id"] = "42"

    with self.assertRaises(errors.RefusalError) as refused:
      _run(records)

    self.assertIn(
        f"{_SUMMARY_URN}: the dashboard is in a folder that its container does"
        " not name",
        _details(refused),
    )

  def test_entities_that_the_profile_does_not_know_are_refused(self):
    user = "urn:li:corpuser:ada"
    records = _records()
    records.append(
        testing_support.record(
            user, "status", {}, run_id=records[0]["systemMetadata"]["runId"]
        )
    )
    folder = "urn:li:container:24bbb27e5e35616b57c6e18a8040d681"
    bi_testing.aspect(records, folder, "subTypes")["typeNames"] = [
        "Organization"
    ]

    with self.assertRaises(errors.RefusalError) as refused:
      _run(records)

    details = _details(refused)
    self.assertIn(
        f"{user}: entities of type 'corpuser' are not known to come from the"
        " Grafana extractor",
        details,
    )
    self.assertIn(
        f"{folder}: the container is not a folder with an ID and a name in"
        " Grafana",
        details,
    )

  def test_query_that_names_another_dashboard_than_its_container_is_refused(
      self,
  ):
    records = _records()
    bi_testing.aspect(records, _QUERY_URN, "datasetProperties")[
        "customProperties"
    ]["dashboard_uid"] = "seed-sales-performance-dashboard"

    with self.assertRaises(errors.RefusalError) as refused:
      _run(records)

    self.assertIn(
        f"{_QUERY_URN}: the dataset is not the query of a panel",
        _details(refused),
    )

  def test_query_without_a_language_has_no_dataset_model_aspect(self):
    records = bi_testing.without(_records(), _QUERY_URN, "viewProperties")

    aspects = _run(records).aspects(
        f"{_INSTANCE}/datasets/seed-executive-summary.1"
    )

    self.assertNotIn(bi_testing.DATASET_MODEL, aspects)

  def test_dataset_that_is_no_query_of_a_panel_is_refused(self):
    records = _records()
    del bi_testing.aspect(records, _QUERY_URN, "datasetProperties")[
        "customProperties"
    ]["panel_id"]

    with self.assertRaises(errors.RefusalError) as refused:
      _run(records)

    self.assertIn(
        f"{_QUERY_URN}: the dataset is not the query of a panel",
        "\n".join(refused.exception.details),
    )

  def test_dashboard_in_a_folder_that_is_not_in_the_output_is_refused(self):
    records = _records()
    custom = bi_testing.aspect(
        records, _SUMMARY_CONTAINER, "containerProperties"
    )["customProperties"]
    # A dashboard in no folder names the folder `0`; this one names a folder
    # that the output does not hold.
    custom["folder_id"] = "42"

    with self.assertRaisesRegex(
        errors.RefusalError, "cannot be placed in the hierarchy"
    ):
      _run(records)

  def test_external_url_sanitization_and_precedence(self):
    # Valid externalUrl strips userinfo and takes precedence over
    # dashboardUrl and chartUrl.
    records = _records()
    bi_testing.aspect(records, _SALES_FOLDER_URN, "containerProperties")[
        "externalUrl"
    ] = "https://user:secret@grafana.example.com/dashboards/f/sales"
    summary_info = bi_testing.aspect(records, _SUMMARY_URN, "dashboardInfo")
    summary_info["externalUrl"] = (
        "https://user:secret@grafana.example.com/d/preferred"
    )
    summary_info["dashboardUrl"] = "https://grafana.example.com/d/fallback"
    panel_info = bi_testing.aspect(records, _PANEL_URN, "chartInfo")
    panel_info["externalUrl"] = (
        "https://user:secret@grafana.example.com/d/preferred?viewPanel=1"
    )
    panel_info["chartUrl"] = (
        "https://grafana.example.com/d/fallback?viewPanel=1"
    )
    bi_testing.aspect(records, _QUERY_URN, "datasetProperties")[
        "externalUrl"
    ] = "https://user:secret@grafana.example.com/explore/query-1"

    result = _run(records)
    self.assertNotIn("secret", result.written.decode("utf-8"))
    self.assertEqual(
        result.aspects(_SALES_FOLDER)[bi_testing.PROPERTIES]["properties"][
            "externalUrl"
        ],
        "https://grafana.example.com/dashboards/f/sales",
    )
    self.assertEqual(
        result.aspects(_SUMMARY)[bi_testing.PROPERTIES]["properties"][
            "externalUrl"
        ],
        "https://grafana.example.com/d/preferred",
    )
    self.assertEqual(
        result.aspects(f"{_INSTANCE}/charts/seed-executive-summary.1")[
            bi_testing.PROPERTIES
        ]["properties"]["externalUrl"],
        "https://grafana.example.com/d/preferred?viewPanel=1",
    )
    self.assertEqual(
        result.aspects(f"{_INSTANCE}/datasets/seed-executive-summary.1")[
            bi_testing.PROPERTIES
        ]["properties"]["externalUrl"],
        "https://grafana.example.com/explore/query-1",
    )

    # Unsafe javascript: externalUrl is dropped; dashboards and panels fall
    # back to sanitized dashboardUrl/chartUrl and omit externalUrl when both
    # candidates are unsafe.
    unsafe_records = _records()
    bi_testing.aspect(unsafe_records, _SALES_FOLDER_URN, "containerProperties")[
        "externalUrl"
    ] = "javascript:alert(1)"
    bi_testing.aspect(unsafe_records, _QUERY_URN, "datasetProperties")[
        "externalUrl"
    ] = "javascript:alert(1)"
    summary_info = bi_testing.aspect(
        unsafe_records, _SUMMARY_URN, "dashboardInfo"
    )
    summary_info["externalUrl"] = "javascript:alert(1)"
    summary_info["dashboardUrl"] = (
        "https://user:secret@grafana.example.com/d/fallback"
    )
    sales_info = bi_testing.aspect(unsafe_records, _SALES_URN, "dashboardInfo")
    sales_info["externalUrl"] = "javascript:alert(1)"
    sales_info["dashboardUrl"] = "javascript:alert(2)"
    panel_info = bi_testing.aspect(unsafe_records, _PANEL_URN, "chartInfo")
    panel_info["externalUrl"] = "javascript:alert(1)"
    panel_info["chartUrl"] = (
        "https://user:secret@grafana.example.com/d/fallback?viewPanel=1"
    )
    panel2_info = bi_testing.aspect(unsafe_records, _PANEL2_URN, "chartInfo")
    panel2_info["externalUrl"] = "javascript:alert(1)"
    panel2_info["chartUrl"] = "javascript:alert(2)"

    unsafe_result = _run(unsafe_records)
    self.assertNotIn("javascript:", unsafe_result.written.decode("utf-8"))
    self.assertNotIn("secret", unsafe_result.written.decode("utf-8"))
    self.assertNotIn(
        "properties",
        unsafe_result.aspects(_SALES_FOLDER)[bi_testing.PROPERTIES],
    )
    self.assertNotIn(
        "externalUrl",
        unsafe_result.aspects(f"{_INSTANCE}/datasets/seed-executive-summary.1")[
            bi_testing.PROPERTIES
        ]["properties"],
    )
    self.assertEqual(
        unsafe_result.aspects(_SUMMARY)[bi_testing.PROPERTIES]["properties"][
            "externalUrl"
        ],
        "https://grafana.example.com/d/fallback",
    )
    self.assertNotIn(
        "externalUrl",
        unsafe_result.aspects(_SALES)[bi_testing.PROPERTIES]["properties"],
    )
    self.assertEqual(
        unsafe_result.aspects(f"{_INSTANCE}/charts/seed-executive-summary.1")[
            bi_testing.PROPERTIES
        ]["properties"]["externalUrl"],
        "https://grafana.example.com/d/fallback?viewPanel=1",
    )
    self.assertNotIn(
        "externalUrl",
        unsafe_result.aspects(f"{_INSTANCE}/charts/seed-executive-summary.2")[
            bi_testing.PROPERTIES
        ]["properties"],
    )

  def test_nested_folders_keep_flat_parent_and_nested_resource(self):
    records = _records()
    records.append(
        testing_support.record(
            _SALES_FOLDER_URN,
            "container",
            {"container": _EXEC_FOLDER_URN},
            run_id=records[0]["systemMetadata"]["runId"],
        )
    )

    entries = _run(records).entries

    sales_panel = f"{_INSTANCE}/charts/seed-sales-performance-dashboard.1"
    for entry_id in (_SALES_FOLDER, _SALES, sales_panel):
      with self.subTest(entry_id=entry_id):
        self.assertEqual(bi_testing.parent(entries[entry_id]), _INSTANCE)
        self.assertEqual(bi_testing.ancestors(entries[entry_id]), [_INSTANCE])
    self.assertEqual(
        entries[_SALES_FOLDER]["entrySource"]["resource"],
        "projects/example-project/instances/acme-grafana/folders/Executive"
        " Reporting/folders/Sales Analytics",
    )
    self.assertEqual(
        entries[_SALES]["entrySource"]["resource"],
        "projects/example-project/instances/acme-grafana/folders/Executive"
        " Reporting/folders/Sales Analytics/dashboards/Sales Performance"
        " Dashboard",
    )
    self.assertEqual(
        entries[sales_panel]["entrySource"]["resource"],
        "projects/example-project/instances/acme-grafana/folders/Executive"
        " Reporting/folders/Sales Analytics/dashboards/Sales Performance"
        " Dashboard/charts/Monthly Revenue Trend",
    )

  def test_folder_parent_cycle_is_refused(self):
    records = _records()
    run_id = records[0]["systemMetadata"]["runId"]
    records.extend([
        testing_support.record(
            _SALES_FOLDER_URN,
            "container",
            {"container": _EXEC_FOLDER_URN},
            run_id=run_id,
        ),
        testing_support.record(
            _EXEC_FOLDER_URN,
            "container",
            {"container": _SALES_FOLDER_URN},
            run_id=run_id,
        ),
    ])

    with self.assertRaisesRegex(
        errors.RefusalError, "cannot be placed in the hierarchy"
    ) as refused:
      _run(records)

    self.assertIn("is its own ancestor", _details(refused))

  def test_panel_whose_dashboard_urn_has_no_uid_is_refused(self):
    records = _records()
    invalid_dashboard_urn = "urn:li:dashboard:(grafana,acme-grafana.bad,uid)"
    none_panel_urn = "urn:li:chart:(grafana,acme-grafana.None.1)"
    _container_facts(records)["dashboard_id"] = "bad,uid"
    for record in records:
      if record.get("entityUrn") == _SUMMARY_URN:
        record["entityUrn"] = invalid_dashboard_urn
      elif record.get("entityUrn") == _PANEL_URN:
        record["entityUrn"] = none_panel_urn

    with self.assertRaises(errors.RefusalError) as refused:
      _run(records)

    self.assertIn(
        f"{none_panel_urn}: the panel is in the container of another dashboard",
        _details(refused),
    )

  def test_panel_with_empty_suffix_is_refused(self):
    records = _records()
    empty_suffix_urn = (
        "urn:li:chart:(grafana,acme-grafana.seed-executive-summary.)"
    )
    for record in records:
      if record.get("entityUrn") == _PANEL_URN:
        record["entityUrn"] = empty_suffix_urn

    with self.assertRaises(errors.RefusalError) as refused:
      _run(records)

    self.assertIn(
        f"{empty_suffix_urn}: the panel is in the container of another"
        " dashboard",
        _details(refused),
    )

  def test_query_with_all_schema_fields_omitted_records_omitted_count(self):
    records = _records()
    bi_testing.aspect(records, _QUERY_URN, "schemaMetadata")["fields"] = [
        {
            "fieldPath": "",
            "nativeDataType": "TEXT",
            "type": {"type": {"com.linkedin.schema.StringType": {}}},
        },
        {
            "fieldPath": "@bad",
            "nativeDataType": "TEXT",
            "type": {"type": {"com.linkedin.schema.StringType": {}}},
        },
    ]

    result = _run(records)

    aspects = result.aspects(f"{_INSTANCE}/datasets/seed-executive-summary.1")
    self.assertNotIn(bi_testing.SCHEMA, aspects)
    self.assertEqual(
        aspects[bi_testing.PROPERTIES]["properties"]["schema_fields_omitted"],
        "2 (, @bad)",
    )
    self.assertTrue(
        any(
            "schema fields left out" in line and ": 2" in line
            for line in result.lines
        )
    )

  def test_non_mapping_aspect_payloads_produce_problems_without_raising(self):
    profile = grafana.GrafanaProfile()
    settings = {"platform_instance": "acme-grafana"}
    valid_dash_container = model.Entity(
        _SUMMARY_CONTAINER,
        "container",
        {
            "subTypes": {"typeNames": ["Dashboard"]},
            "containerProperties": {
                "customProperties": {
                    "dashboard_id": "seed-executive-summary",
                    "folder_id": "0",
                },
                "name": "Executive Summary",
            },
        },
    )
    valid_dashboard = model.Entity(
        _SUMMARY_URN,
        "dashboard",
        {
            "dashboardInfo": {"title": "Executive Summary"},
            "container": {"container": _SUMMARY_CONTAINER},
        },
    )
    folder_non_mapping_parent = model.Entity(
        _SALES_FOLDER_URN,
        "container",
        {
            "subTypes": {"typeNames": ["Folder"]},
            "containerProperties": {
                "customProperties": {"folder_id": "3742023901495296"},
                "name": "Sales Analytics",
            },
            "container": 123,
        },
    )
    query_non_mapping_view = model.Entity(
        _QUERY_URN,
        "dataset",
        {
            "datasetProperties": {
                "name": "Total Orders KPI",
                "customProperties": {
                    "dashboard_uid": "seed-executive-summary",
                    "panel_id": "1",
                },
            },
            "container": {"container": _SUMMARY_CONTAINER},
            "viewProperties": "not-a-mapping",
        },
    )
    bad_subtypes = "urn:li:container:bad-subtypes"
    bad_container_props = "urn:li:container:bad-container-props"
    bad_dash_container = "urn:li:container:bad-dash-container"
    bad_dash_info = "urn:li:dashboard:(grafana,acme-grafana.bad-info)"
    bad_dash_parent = "urn:li:dashboard:(grafana,acme-grafana.bad-parent)"
    bad_dash_props = "urn:li:dashboard:(grafana,acme-grafana.bad-cprops)"
    bad_chart_info = "urn:li:chart:(grafana,acme-grafana.bad-chart-info.1)"
    bad_chart_parent = "urn:li:chart:(grafana,acme-grafana.bad-chart-parent.1)"
    bad_dataset_props = (
        "urn:li:dataset:(urn:li:dataPlatform:grafana,acme-grafana.bad-ds,PROD)"
    )
    bad_dataset_parent = (
        "urn:li:dataset:(urn:li:dataPlatform:grafana,acme-grafana.bad-dsp,PROD)"
    )
    entities = (
        valid_dash_container,
        valid_dashboard,
        folder_non_mapping_parent,
        query_non_mapping_view,
        model.Entity(bad_subtypes, "container", {"subTypes": "bad"}),
        model.Entity(
            bad_container_props,
            "container",
            {
                "subTypes": {"typeNames": ["Folder"]},
                "containerProperties": ["not", "a", "mapping"],
            },
        ),
        model.Entity(
            bad_dash_container,
            "container",
            {
                "subTypes": {"typeNames": ["Dashboard"]},
                "containerProperties": "not-a-mapping",
            },
        ),
        model.Entity(
            bad_dash_info,
            "dashboard",
            {
                "dashboardInfo": ["bad"],
                "container": {"container": _SUMMARY_CONTAINER},
            },
        ),
        model.Entity(
            bad_dash_parent,
            "dashboard",
            {
                "dashboardInfo": {"title": "Bad Parent"},
                "container": "not-a-mapping",
            },
        ),
        model.Entity(
            bad_dash_props,
            "dashboard",
            {
                "dashboardInfo": {"title": "Bad Container Props"},
                "container": {"container": bad_dash_container},
            },
        ),
        model.Entity(
            bad_chart_info,
            "chart",
            {
                "chartInfo": ["bad"],
                "container": {"container": _SUMMARY_CONTAINER},
            },
        ),
        model.Entity(
            bad_chart_parent,
            "chart",
            {
                "chartInfo": {"title": "Bad Chart Parent"},
                "container": ["not-a-mapping"],
            },
        ),
        model.Entity(
            bad_dataset_props,
            "dataset",
            {
                "datasetProperties": ["bad"],
                "container": {"container": _SUMMARY_CONTAINER},
            },
        ),
        model.Entity(
            bad_dataset_parent,
            "dataset",
            {
                "datasetProperties": {
                    "name": "Bad Query Parent",
                    "customProperties": {
                        "dashboard_uid": "seed-executive-summary",
                        "panel_id": "2",
                    },
                },
                "container": 456,
            },
        ),
    )

    conversion = profile.convert(entities, settings)

    objects_by_urn = {obj.urn: obj for obj in conversion.objects}
    self.assertIn(_SALES_FOLDER_URN, objects_by_urn)
    self.assertIsNone(objects_by_urn[_SALES_FOLDER_URN].parent_urn)
    self.assertIn(_QUERY_URN, objects_by_urn)
    self.assertNotIn("dataset-model", objects_by_urn[_QUERY_URN].aspects)
    problem_urns = {problem.urn for problem in conversion.problems}
    self.assertEqual(
        problem_urns,
        {
            bad_subtypes,
            bad_container_props,
            bad_dash_container,
            bad_dash_info,
            bad_dash_parent,
            bad_dash_props,
            bad_chart_info,
            bad_chart_parent,
            bad_dataset_props,
            bad_dataset_parent,
        },
    )


class GrafanaRecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "grafana.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_the_recipe_check(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertEqual(checked.key, "acme-grafana")

  def test_basic_mode_omitted_or_false_is_accepted(self):
    self.assertNotIn("basic_mode", self.config)
    checked_omitted = recipe_lib.check(self.recipe, profiles.by_source_type())
    self.assertEqual(checked_omitted.key, "acme-grafana")

    recipe = copy.deepcopy(self.recipe)
    recipe["source"]["config"]["basic_mode"] = False
    checked_false = recipe_lib.check(recipe, profiles.by_source_type())
    self.assertEqual(checked_false.key, "acme-grafana")

  def test_basic_mode_true_is_refused(self):
    recipe = copy.deepcopy(self.recipe)
    recipe["source"]["config"]["basic_mode"] = True

    with self.assertRaisesRegex(
        errors.RefusalError, r"source\.config\.basic_mode is True"
    ):
      recipe_lib.check(recipe, profiles.by_source_type())

  def test_skip_text_panels_omitted_or_false_is_accepted(self):
    self.assertNotIn("skip_text_panels", self.config)
    checked_omitted = recipe_lib.check(self.recipe, profiles.by_source_type())
    self.assertEqual(checked_omitted.key, "acme-grafana")

    recipe = copy.deepcopy(self.recipe)
    recipe["source"]["config"]["skip_text_panels"] = False
    checked_false = recipe_lib.check(recipe, profiles.by_source_type())
    self.assertEqual(checked_false.key, "acme-grafana")

  def test_skip_text_panels_true_is_refused(self):
    recipe = copy.deepcopy(self.recipe)
    recipe["source"]["config"]["skip_text_panels"] = True

    with self.assertRaisesRegex(
        errors.RefusalError, r"source\.config\.skip_text_panels is True"
    ):
      recipe_lib.check(recipe, profiles.by_source_type())

  def test_template_sets_every_setting_the_profile_reads(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_has_no_sink_no_transformers_and_no_credential(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertEqual(self.config["url"], "https://grafana.example.com")
    self.assertEqual(self.config["stateful_ingestion"], {"enabled": False})
    self.assertEqual(
        self.config["service_account_token"], "${GRAFANA_TOKEN}"
    )

  def test_credentials_and_url_userinfo_are_redacted(self):
    profile = grafana.GrafanaProfile()
    template_secrets = redaction.secret_texts(self.recipe, profile)
    self.assertIn("${GRAFANA_TOKEN}", template_secrets)
    self.assertNotIn("acme-grafana", template_secrets)

    recipe = _grafana_recipe()
    url = "https://uri-user:not-a-real-uri-pw@grafana.example.com"
    recipe["source"]["config"]["url"] = url
    recipe["source"]["config"]["service_account_token"] = (
        "not-a-real-grafana-token"
    )

    secrets = redaction.secret_texts(recipe, profile)

    for secret in (
        "not-a-real-grafana-token",
        url,
        "uri-user:not-a-real-uri-pw",
        "not-a-real-uri-pw",
    ):
      with self.subTest(secret=secret):
        self.assertIn(secret, secrets)
    self.assertNotIn("acme-grafana", secrets)
    redacted = redaction.redact(
        f"auth failed with token not-a-real-grafana-token at {url}"
        " (password not-a-real-uri-pw)",
        secrets,
    )
    for leaked in (
        "not-a-real-grafana-token",
        "uri-user",
        "not-a-real-uri-pw",
    ):
      with self.subTest(leaked=leaked):
        self.assertNotIn(leaked, redacted)

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn(
        "A recipe tells the extractor how to reach Grafana", self.text
    )

  def test_golden_test_uses_the_settings_of_the_template(self):
    fixture = _grafana_recipe()["source"]["config"]

    for setting in (
        *profiles.by_source_type()["grafana"].recipe_settings,
        "stateful_ingestion",
    ):
      with self.subTest(setting=setting):
        self.assertEqual(fixture[setting], self.config[setting])


if __name__ == "__main__":
  unittest.main()
