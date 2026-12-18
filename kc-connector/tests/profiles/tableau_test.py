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

"""Tests of the Tableau profile.

The golden test converts extractor output that was recorded from a real site
of Tableau Cloud with five projects (one inside another), three workbooks, 11
dashboards, 34 sheets, one published and five embedded data sources, and
compares the import file byte for byte. In the recording, the host of Tableau,
the site, the name of the instance and the email addresses of the users are
replaced with example values; nothing else is changed.
"""

from collections.abc import Mapping
import copy
import pathlib
import types
from typing import Any
import unittest

import yaml

import kc_connector
from kc_connector import profiles
from kc_connector.core import errors
from kc_connector.core import extraction
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.profiles import tableau
from tests import bi_testing
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_TABLEAU_OUTPUT = testing_support.TESTDATA / "tableau" / "datahub_output.json"
_TABLEAU_GOLDEN = (
    testing_support.TESTDATA / "tableau" / "kc_import.golden.jsonl"
)
_TABLEAU_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "tableau",
        "config": {
            "connect_uri": "https://tableau.example.com",
            "site": "acme",
            "platform_instance": "acme-tableau",
            "emit_all_published_datasources": True,
            "stateful_ingestion": {"enabled": False},
        },
    },
}

_INSTANCE = "instance/acme-tableau"
_HOST_SITE = "`tableau.example.com`.acme"
_PROJECT_ID = "fdeaa44c-7535-49d7-b5c0-ba9baddab589"
_OUTER_PROJECT_ID = "21b8d274-f7a2-46f3-88bf-58a3b2536973"
_WORKBOOK_ID = "b321406b-b3f0-7087-5cf2-545486555f8c"
_DASHBOARD_ID = "9345f6bc-9b0e-953e-e75a-f1bacb410bb3"
_SHEET_ID = "569d046a-cc7b-e833-538c-cb78c2f5473d"
_PUBLISHED_ID = "4851ab94-96a6-ece3-45da-87e73aa3c8dc"
_EMBEDDED_ID = "69c901c7-2b8a-45e2-dc7c-a52db9c5e2a8"
_PROJECT = f"{_INSTANCE}/folders/project-{_PROJECT_ID}"
_OUTER_PROJECT = f"{_INSTANCE}/folders/project-{_OUTER_PROJECT_ID}"
_WORKBOOK = f"{_INSTANCE}/folders/workbook-{_WORKBOOK_ID}"
_DASHBOARD = f"{_INSTANCE}/dashboards/{_DASHBOARD_ID}"
_SHEET = f"{_INSTANCE}/charts/{_SHEET_ID}"
_PUBLISHED = f"{_INSTANCE}/datasets/{_PUBLISHED_ID}"
_EMBEDDED = f"{_INSTANCE}/datasets/{_EMBEDDED_ID}"
_SHEET_URN = f"urn:li:chart:(tableau,acme-tableau.{_SHEET_ID})"
_EMBEDDED_URN = (
    f"urn:li:dataset:(urn:li:dataPlatform:tableau,acme-tableau.{_EMBEDDED_ID},"
    "PROD)"
)


def _records() -> list[dict[str, Any]]:
  return testing_support.records_of(_TABLEAU_OUTPUT)


def _recipe(**settings) -> dict[str, Any]:
  recipe = copy.deepcopy(dict(_TABLEAU_RECIPE))
  recipe["source"]["config"].update(settings)
  return recipe


def _run(records, recipe=None, *, warnings=()) -> bi_testing.Result:
  return bi_testing.run(
      recipe or _TABLEAU_RECIPE, records, warnings=warnings
  )


def _record(records, urn: str, name: str, aspect: dict[str, Any]):
  """Returns a record of one aspect of an entity, of the run of the records."""
  return testing_support.record(
      urn, name, aspect, run_id=records[0]["systemMetadata"]["runId"]
  )


class TableauGoldenTest(unittest.TestCase):

  def test_import_file_equals_the_golden_file(self):
    written = _run(_records()).written

    self.assertEqual(written, _TABLEAU_GOLDEN.read_bytes())


class TableauProfileTest(unittest.TestCase):

  def test_every_kind_of_object_is_imported(self):
    result = _run(_records())

    kinds = {}
    for entry_id in result.entries:
      native_type = result.aspects(entry_id)[bi_testing.PROPERTIES][
          "nativeType"
      ]
      kinds[native_type] = kinds.get(native_type, 0) + 1
    self.assertEqual(
        kinds,
        {
            "SITE": 1,
            "PROJECT": 5,
            "WORKBOOK": 3,
            "DASHBOARD": 11,
            "SHEET": 34,
            "PUBLISHED_DATA_SOURCE": 1,
            "EMBEDDED_DATA_SOURCE": 5,
        },
    )

  def test_project_and_workbook_are_folders_with_their_kind_in_the_id(self):
    entries = _run(_records()).entries

    self.assertIsNone(bi_testing.parent(entries[_INSTANCE]))
    for entry_id in (
        _OUTER_PROJECT,
        _PROJECT,
        _WORKBOOK,
        _DASHBOARD,
        _SHEET,
        _PUBLISHED,
        _EMBEDDED,
    ):
      with self.subTest(entry_id=entry_id):
        self.assertEqual(bi_testing.parent(entries[entry_id]), _INSTANCE)
        self.assertEqual(bi_testing.ancestors(entries[entry_id]), [_INSTANCE])
    self.assertEqual(
        entries[_OUTER_PROJECT]["entrySource"]["resource"],
        "projects/example-project/instances/acme-tableau/folders/Sales"
        " Analytics",
    )
    self.assertEqual(
        entries[_PROJECT]["entrySource"]["resource"],
        "projects/example-project/instances/acme-tableau/folders/Sales"
        " Analytics/folders/Q4 Regional",
    )

  def test_fully_qualified_names_are_those_of_knowledge_catalog_for_tableau(
      self,
  ):
    entries = _run(_records()).entries

    self.assertEqual(
        {
            entry_id: entries[entry_id]["fullyQualifiedName"]
            for entry_id in (
                _INSTANCE,
                _PROJECT,
                _WORKBOOK,
                _DASHBOARD,
                _SHEET,
                _PUBLISHED,
            )
        },
        {
            _INSTANCE: f"tableau:{_HOST_SITE}",
            _PROJECT: f"tableau:project:{_HOST_SITE}.{_PROJECT_ID}",
            _WORKBOOK: (
                f"tableau:workbook:{_HOST_SITE}.{_PROJECT_ID}.{_WORKBOOK_ID}"
            ),
            _DASHBOARD: (
                f"tableau:dashboard:{_HOST_SITE}.{_PROJECT_ID}.{_WORKBOOK_ID}"
                f".{_DASHBOARD_ID}"
            ),
            _SHEET: (
                f"tableau:sheet:{_HOST_SITE}.{_PROJECT_ID}.{_WORKBOOK_ID}"
                f".{_SHEET_ID}"
            ),
            _PUBLISHED: (
                f"tableau:datasource:{_HOST_SITE}.{_OUTER_PROJECT_ID}"
                f".{_PUBLISHED_ID}"
            ),
        },
    )
    # Knowledge Catalog has no FQN class for an embedded data source.
    self.assertNotIn("fullyQualifiedName", entries[_EMBEDDED])

  def test_recipe_without_a_site_omits_fully_qualified_names(self):
    recipe = _recipe()
    del recipe["source"]["config"]["site"]

    entries = _run(_records(), recipe=recipe).entries

    self.assertNotIn("fullyQualifiedName", entries[_INSTANCE])
    self.assertNotIn("fullyQualifiedName", entries[_SHEET])
    self.assertNotIn("fullyQualifiedName", entries[_PROJECT])
    for entry in entries.values():
      self.assertNotIn("fullyQualifiedName", entry)

  def test_empty_site_omits_fully_qualified_names_and_site_property(self):
    result = _run(_records(), recipe=_recipe(site=""))

    self.assertEqual(
        result.aspects(_INSTANCE)[bi_testing.PROPERTIES]["properties"],
        {"host": "tableau.example.com"},
    )
    for entry in result.entries.values():
      self.assertNotIn("fullyQualifiedName", entry)

  def test_redaction_collects_tokens_and_connect_uri_credentials(self):
    recipe = _recipe(
        connect_uri="https://reader:url-secret@tableau.example.com",
        token_name="my-token-name",
        token_value="my-token-secret",
    )

    secrets = redaction.secret_texts(recipe, tableau.TableauProfile())

    self.assertIn("my-token-name", secrets)
    self.assertIn("my-token-secret", secrets)
    self.assertIn("reader:url-secret", secrets)
    self.assertIn("url-secret", secrets)
    self.assertNotIn("acme-tableau", secrets)
    self.assertNotIn("acme", secrets)
    self.assertNotIn("tableau.example.com", secrets)

  def test_all_omitted_schema_fields_recorded_without_schema_aspect(self):
    records = _records()
    string_type = {"type": {"com.linkedin.schema.StringType": {}}}
    records.append(
        _record(
            records,
            _EMBEDDED_URN,
            "schemaMetadata",
            {
                "fields": [
                    {"fieldPath": "", "type": string_type},
                    {"fieldPath": "@1", "type": string_type},
                ]
            },
        )
    )

    result = _run(records)

    aspects = result.aspects(_EMBEDDED)
    self.assertNotIn(bi_testing.SCHEMA, aspects)
    self.assertEqual(
        aspects[bi_testing.PROPERTIES]["properties"]["schema_fields_omitted"],
        "2 (, @1)",
    )
    self.assertTrue(
        any(
            line.startswith("schema fields left out,") and line.endswith(": 2")
            for line in result.lines
        ),
        result.lines,
    )

  def test_user_in_the_address_is_never_written(self):
    recipe = _recipe(connect_uri="https://reader:secret@tableau.example.com")

    result = _run(_records(), recipe=recipe)

    self.assertEqual(
        result.entries[_INSTANCE]["fullyQualifiedName"], f"tableau:{_HOST_SITE}"
    )
    self.assertNotIn("secret", result.written.decode("utf-8"))

  def test_site_has_its_host_and_its_name(self):
    aspects = _run(_records()).aspects(_INSTANCE)

    self.assertEqual(
        aspects[bi_testing.PROPERTIES],
        {
            "system": "TABLEAU",
            "nativeType": "SITE",
            "properties": {"host": "tableau.example.com", "site": "acme"},
        },
    )

  def test_names_are_shown_and_links_lead_to_tableau(self):
    result = _run(_records())
    entries = result.entries

    source = entries[_DASHBOARD]["entrySource"]
    self.assertEqual(source["system"], "TABLEAU")
    self.assertEqual(source["displayName"], "Sales Overview")
    self.assertEqual(
        source["resource"],
        "projects/example-project/instances/acme-tableau/folders/Sales"
        " Analytics/folders/Q4 Regional/folders/Sales"
        " Performance/dashboards/Sales Overview",
    )
    self.assertEqual(
        result.aspects(_DASHBOARD)[bi_testing.PROPERTIES]["properties"][
            "externalUrl"
        ],
        "https://tableau.example.com/#/site/acme/views/SalesPerformance"
        "/SalesOverview",
    )

  def test_workbook_has_its_ids_and_its_owner(self):
    aspects = _run(_records()).aspects(_WORKBOOK)

    self.assertEqual(
        aspects[bi_testing.PROPERTIES]["properties"],
        {
            "workbook_id": _WORKBOOK_ID,
            "luid": "882eb709-930a-4e3e-bc36-4159331da827",
            "externalUrl": (
                "https://tableau.example.com/#/site/acme/workbooks/2070371"
            ),
        },
    )
    self.assertEqual(
        aspects[bi_testing.CONTACTS],
        {
            "identities": [{
                "role": "owner",
                "name": "ada@example.com",
                "id": "ada@example.com",
            }]
        },
    )

  def test_field_of_a_data_source_is_a_dimension_or_a_measure(self):
    fields = _run(_records()).aspects(_PUBLISHED)[bi_testing.SCHEMA]["fields"]

    self.assertEqual(len(fields), 26)
    self.assertEqual(
        fields[0],
        {
            "name": "Signup Date",
            "dataType": "DATE",
            "metadataType": "DATETIME",
            "semantic": "DIMENSION",
        },
    )
    self.assertEqual(
        sorted({field["semantic"] for field in fields}),
        ["DIMENSION", "MEASURE"],
    )

  def test_links_follow_dashboard_sheet_data_source_and_its_source(self):
    links = _run(_records()).links

    self.assertEqual(len(links), 62)
    for link in (
        (_DASHBOARD, _SHEET),
        (_SHEET, _EMBEDDED),
        (_EMBEDDED, _PUBLISHED),
    ):
      with self.subTest(link=link):
        self.assertIn(link, links)

  def test_tables_and_files_that_data_sources_read_are_left_out(self):
    result = _run(_records())

    self.assertIn(
        "left out by a rule of the profile: 10 x table or file that a data"
        " source reads, not an object of Tableau",
        result.lines,
    )
    self.assertNotIn(".xlsx", result.written.decode("utf-8"))

  def test_tags_of_an_object_are_its_business_tags(self):
    records = _records()
    tags = {"tags": [{"tag": "urn:li:tag:finance"}]}
    records.append(_record(records, _SHEET_URN, "globalTags", tags))

    aspects = _run(records).aspects(_SHEET)

    self.assertEqual(
        aspects[bi_testing.TAGS],
        {"tags": [{"tagKey": "finance", "tagValue": ""}]},
    )

  def test_custom_sql_query_has_its_language_and_not_its_text(self):
    records = _records()
    bi_testing.aspect(records, _EMBEDDED_URN, "subTypes")["typeNames"] = [
        "View",
        "Custom SQL",
    ]
    view = {
        "materialized": False,
        "viewLogic": "SELECT 1 AS probe",
        "viewLanguage": "SQL",
    }
    records.append(_record(records, _EMBEDDED_URN, "viewProperties", view))

    result = _run(records)

    aspects = result.aspects(_EMBEDDED)
    self.assertEqual(aspects[bi_testing.PROPERTIES]["nativeType"], "CUSTOM_SQL")
    self.assertEqual(
        aspects[bi_testing.DATASET_MODEL], {"queryLanguage": "SQL"}
    )
    self.assertNotIn("fullyQualifiedName", result.entries[_EMBEDDED])
    self.assertNotIn("probe", result.written.decode("utf-8"))

  def test_dataset_of_tableau_of_an_unknown_kind_is_refused(self):
    records = _records()
    bi_testing.aspect(records, _EMBEDDED_URN, "subTypes")["typeNames"] = [
        "Flow"
    ]

    with self.assertRaises(errors.RefusalError) as refused:
      _run(records)

    self.assertIn(
        f"{_EMBEDDED_URN}: the dataset is not a published data source",
        "\n".join(refused.exception.details),
    )

  def test_output_of_another_instance_is_refused(self):
    # The identifiers of the output start with another key than the recipe's,
    # so the profile finds no dashboard, sheet or data source in them.
    with self.assertRaisesRegex(
        errors.RefusalError, "51 entities that the tableau profile cannot map"
    ):
      _run(_records(), recipe=_recipe(platform_instance="other-tableau"))

  def test_formula_of_a_calculated_field_is_never_written(self):
    result = _run(_records())

    self.assertNotIn("formula:", result.written.decode("utf-8"))
    descriptions = []
    for entry_id in result.entries:
      schema = result.aspects(entry_id).get(bi_testing.SCHEMA, {})
      descriptions.extend(
          field.get("description") for field in schema.get("fields", [])
      )
    # The description that the field has in Tableau is kept.
    self.assertIn(
        "Was shipment early, ontime or late based on ship mode", descriptions
    )

  def test_recipe_with_a_platform_instance_map_is_refused(self):
    recipe = _recipe(platform_instance_map={"postgres": "warehouse"})

    with self.assertRaisesRegex(errors.RefusalError, "platform_instance_map"):
      recipe_lib.check(recipe, {"tableau": tableau.TableauProfile()})

  def test_recipe_without_emit_all_published_datasources_is_refused(self):
    for value in (None, False):
      with self.subTest(value=value):
        recipe = _recipe()
        if value is None:
          del recipe["source"]["config"]["emit_all_published_datasources"]
        else:
          recipe["source"]["config"]["emit_all_published_datasources"] = value

        with self.assertRaisesRegex(
            errors.RefusalError, "emit_all_published_datasources"
        ):
          recipe_lib.check(recipe, {"tableau": tableau.TableauProfile()})

  def test_missing_upstream_lineage_warning_does_not_stop_the_run(self):
    warning = extraction.LogEntry(
        "No upstream table lineage found",
        "No upstream tables lineage found for this datasource.If lineage is"
        " expected, this may be due to known limitations in the Tableau"
        " Metadata API not returning complete information;else, this warning"
        " can be ignored.",
        ("Order Items (ID: 713eeac8-04fc-ffa3-5dd1-711a4ee95c5a)",),
    )

    result = _run(_records(), warnings=[warning])

    self.assertEqual(
        result.written, _TABLEAU_GOLDEN.read_bytes()
    )
    self.assertIn(
        "extractor warning accepted as normal for this source: No upstream"
        " table lineage found: No upstream tables lineage found for this"
        " datasource.If lineage is expected, this may be due to known"
        " limitations in the Tableau Metadata API not returning complete"
        " information;else, this warning can be ignored. (Order Items (ID:"
        " 713eeac8-04fc-ffa3-5dd1-711a4ee95c5a)). It means: Tableau's"
        " Metadata API returned no upstream tables or data sources for a"
        " data source; the data source is imported, without a link to an"
        " upstream Tableau data source.",
        result.lines,
    )

  def test_unexpected_warning_still_stops_the_run(self):
    warning = extraction.LogEntry(
        "Unexpected Query Error",
        "Failed to get datasource details",
        ("ds_luid=123",),
    )

    with self.assertRaisesRegex(
        errors.RefusalError, "warning that is not known to be harmless"
    ):
      _run(_records(), warnings=[warning])


_KEY = "acme-tableau"
_SETTINGS = {
    "platform_instance": _KEY,
    "connect_uri": "https://tableau.example.com",
    "site": "acme",
}
_PROJECT_URN = "urn:li:container:p1"
_WORKBOOK_URN = "urn:li:container:w1"


def _entity(urn: str, **aspects) -> model.Entity:
  return model.Entity(urn, urn.split(":")[2], aspects)


def _project() -> model.Entity:
  return _entity(
      _PROJECT_URN,
      subTypes={"typeNames": ["Project"]},
      containerProperties={
          "name": "Sales",
          "customProperties": {"project_id": "p-1"},
      },
  )


def _workbook() -> model.Entity:
  return _entity(
      _WORKBOOK_URN,
      subTypes={"typeNames": ["Workbook"]},
      container={"container": _PROJECT_URN},
      containerProperties={
          "name": "Book",
          "customProperties": {"workbook_id": "w-1"},
      },
  )


def _data_source(source_id: str, kind=("Embedded Data Source",), **aspects):
  return _entity(
      f"urn:li:dataset:(urn:li:dataPlatform:tableau,{_KEY}.{source_id},PROD)",
      subTypes={"typeNames": list(kind)},
      datasetProperties={"name": source_id},
      **aspects,
  )


def _convert(*entities: model.Entity, settings=None) -> model.Conversion:
  return tableau.TableauProfile().convert(entities, settings or _SETTINGS)


class TableauConversionTest(unittest.TestCase):
  """Cases that the recording does not have, on entities made for the test."""

  def test_entities_that_the_profile_does_not_know_are_problems(self):
    sheet = f"urn:li:chart:(tableau,{_KEY}.s-1)"
    dashboard = f"urn:li:dashboard:(tableau,{_KEY}.d-1)"
    cases = (
        (
            _entity("urn:li:dataFlow:(tableau,f,PROD)"),
            (
                "entities of type 'dataFlow' are not known to come from the"
                " Tableau extractor"
            ),
        ),
        (
            _entity(
                _PROJECT_URN,
                subTypes={"typeNames": ["Site"]},
                containerProperties={"name": "x"},
            ),
            (
                "the container is not a project or a workbook with an ID and a"
                " name in Tableau"
            ),
        ),
        (
            _entity(
                _PROJECT_URN,
                subTypes={"typeNames": ["Project"]},
                containerProperties={"customProperties": {"project_id": "p"}},
            ),
            (
                "the container is not a project or a workbook with an ID and a"
                " name in Tableau"
            ),
        ),
        (
            _entity(dashboard, dashboardInfo={"title": ""}),
            "the dashboard has no ID or no title in Tableau",
        ),
        (
            _entity(sheet, chartInfo={"title": ""}),
            "the sheet has no ID or no title in Tableau",
        ),
        (
            _entity(
                f"urn:li:dataset:(urn:li:dataPlatform:tableau,{_KEY}.x,PROD)",
                subTypes={"typeNames": ["Embedded Data Source"]},
                datasetProperties={},
            ),
            (
                "the dataset is not a published data source, an embedded data"
                " source or a custom SQL query with an ID and a name in Tableau"
            ),
        ),
        (
            # The identifier does not end as the extractor ends it.
            _entity(
                f"urn:li:dataset:(urn:li:dataPlatform:tableau,{_KEY}.x,PROD",
                subTypes={"typeNames": ["Embedded Data Source"]},
                datasetProperties={"name": "x"},
            ),
            (
                "the dataset is not a published data source, an embedded data"
                " source or a custom SQL query with an ID and a name in Tableau"
            ),
        ),
    )
    for entity, message in cases:
      with self.subTest(urn=entity.urn, message=message):
        conversion = _convert(entity)

        self.assertEqual(
            conversion.problems, (model.Problem(entity.urn, message),)
        )
        self.assertEqual(conversion.objects, ())

  def test_host_of_the_address(self):
    profile = tableau.TableauProfile()
    cases = (
        ("https://tableau.example.com:8443", "`tableau.example.com:8443`"),
        ("https://[2001:db8::1]:8850", "`[2001:db8::1]:8850`"),
        ("https://[2001:db8::1]", "`[2001:db8::1]`"),
    )
    for address, host in cases:
      with self.subTest(address=address):
        top = profile.top_level(_KEY, {**_SETTINGS, "connect_uri": address})

        self.assertEqual(top.fqn.system, "tableau")
        self.assertEqual(top.properties["host"], host.strip("`"))

  def test_address_without_a_host_omits_fully_qualified_names(self):
    profile = tableau.TableauProfile()
    for address in (
        None,
        8443,
        "tableau.example.com",
        "https:///path",
        "https://tableau.example.com:abc",
        "https://tableau.example.com:99999",
        "https://[2001:db8::1",
        "ftp://tableau.example.com",
    ):
      with self.subTest(address=address):
        top = profile.top_level(_KEY, {**_SETTINGS, "connect_uri": address})

        self.assertIsNone(top.fqn)
        self.assertTrue(top.omit_fqn)
        self.assertEqual(top.properties, {"site": "acme"})

  def test_unhashable_type_names_are_reported_as_problems(self):
    bad_container = _entity(
        _PROJECT_URN,
        subTypes={"typeNames": [{"bad": 1}]},
        containerProperties={
            "name": "Sales",
            "customProperties": {"project_id": "p-1"},
        },
    )
    bad_dataset = _entity(
        f"urn:li:dataset:(urn:li:dataPlatform:tableau,{_KEY}.ds-1,PROD)",
        subTypes={"typeNames": [{"bad": 1}]},
        datasetProperties={"name": "Bad"},
    )

    conversion = _convert(bad_container, bad_dataset)

    self.assertEqual(conversion.objects, ())
    self.assertEqual(len(conversion.problems), 2)

  def test_external_url_strips_credentials_and_drops_unsafe_schemes(self):
    project = _entity(
        _PROJECT_URN,
        subTypes={"typeNames": ["Project"]},
        containerProperties={
            "name": "Sales",
            "customProperties": {"project_id": "p-1"},
            "externalUrl": "javascript:alert(1)",
        },
    )
    workbook = _entity(
        _WORKBOOK_URN,
        subTypes={"typeNames": ["Workbook"]},
        container={"container": _PROJECT_URN},
        containerProperties={
            "name": "Book",
            "customProperties": {"workbook_id": "w-1"},
            "externalUrl": "https://user:secret@tableau.example.com/wb/1",
        },
    )
    dashboard = _entity(
        f"urn:li:dashboard:(tableau,{_KEY}.d-1)",
        container={"container": _WORKBOOK_URN},
        dashboardInfo={
            "title": "Dash",
            "externalUrl": "https://reader:pw@tableau.example.com/views/d1",
        },
    )
    sheet = _entity(
        f"urn:li:chart:(tableau,{_KEY}.s-1)",
        container={"container": _WORKBOOK_URN},
        chartInfo={
            "title": "Sheet",
            "externalUrl": "javascript:alert(1)",
            "chartUrl": "https://reader:pw@tableau.example.com/views/s1",
        },
    )
    dataset = _entity(
        f"urn:li:dataset:(urn:li:dataPlatform:tableau,{_KEY}.ds-1,PROD)",
        subTypes={"typeNames": ["Embedded Data Source"]},
        datasetProperties={
            "name": "DS",
            "externalUrl": "javascript:alert(1)",
        },
    )

    objects = _convert(project, workbook, dashboard, sheet, dataset).objects
    by_name = {obj.name: obj for obj in objects}

    self.assertNotIn("externalUrl", by_name["project-p-1"].properties)
    self.assertEqual(
        by_name["workbook-w-1"].properties["externalUrl"],
        "https://tableau.example.com/wb/1",
    )
    self.assertEqual(
        by_name["d-1"].properties["externalUrl"],
        "https://tableau.example.com/views/d1",
    )
    self.assertEqual(
        by_name["s-1"].properties["externalUrl"],
        "https://tableau.example.com/views/s1",
    )
    self.assertNotIn("externalUrl", by_name["ds-1"].properties)

  def test_formula_stripped_before_truncation_at_boundary_and_whitespace(self):
    def field(name: str, description: str) -> dict[str, Any]:
      return {
          "fieldPath": name,
          "type": {"type": {"com.linkedin.schema.StringType": {}}},
          "description": description,
      }

    fields = [
        field(f"len_{n}", "a" * n + "\n\nformula: [Secret] = 'literal'")
        for n in range(1015, 1024)
    ] + [
        field("over_limit", "b" * 1030 + "\n\nformula: [Secret]"),
        field("whitespace_before_formula", " \n\nformula: SUM([Sales])"),
        field("leading_formula", "formula: SUM([Sales])"),
        field("spaced_leading_formula", "  formula: SUM([Sales])"),
    ]
    source = _data_source("ds-1", schemaMetadata={"fields": fields})

    (obj,) = _convert(source).objects
    by_name = {f.name: f.description for f in obj.schema.fields}

    for n in range(1015, 1024):
      with self.subTest(length=n):
        self.assertEqual(by_name[f"len_{n}"], "a" * n)
    self.assertEqual(by_name["over_limit"], "b" * 1024)
    self.assertIsNone(by_name["whitespace_before_formula"])
    self.assertIsNone(by_name["leading_formula"])
    self.assertIsNone(by_name["spaced_leading_formula"])

  def test_all_omitted_schema_fields_returned_on_object(self):
    source = _data_source(
        "ds-1",
        schemaMetadata={
            "fields": [
                {
                    "fieldPath": "",
                    "type": {"type": {"com.linkedin.schema.StringType": {}}},
                },
                {
                    "fieldPath": "@1",
                    "type": {"type": {"com.linkedin.schema.StringType": {}}},
                },
            ]
        },
    )

    (obj,) = _convert(source).objects

    self.assertIsNone(obj.schema)
    self.assertEqual(obj.omitted_schema_fields, ("", "@1"))

  def test_sheet_without_a_workbook_omits_fully_qualified_name(self):
    sheet = _entity(
        f"urn:li:chart:(tableau,{_KEY}.s-1)", chartInfo={"title": "Sheet"}
    )
    in_book = _entity(
        f"urn:li:chart:(tableau,{_KEY}.s-2)",
        chartInfo={"title": "Sheet", "type": "BAR"},
        container={"container": _WORKBOOK_URN},
    )

    objects = _convert(_project(), _workbook(), sheet, in_book).objects

    by_name = {obj.name: obj for obj in objects}
    self.assertIsNone(by_name["s-1"].fqn)
    self.assertTrue(by_name["s-1"].omit_own_fqn)
    self.assertEqual(
        by_name["s-2"].fqn,
        model.FqnForm(
            "tableau",
            ("tableau.example.com", "acme", "p-1", "w-1", "s-2"),
            "sheet",
        ),
    )
    # The kind of chart is written if the extractor gives it.
    self.assertEqual(by_name["s-2"].aspects, {"chart": {"chartType": "BAR"}})
    self.assertEqual(by_name["s-1"].aspects, {})

  def test_unparented_workbook_and_dashboard_omit_fqn(self):
    workbook = _entity(
        _WORKBOOK_URN,
        subTypes={"typeNames": ["Workbook"]},
        containerProperties={
            "name": "Book",
            "customProperties": {"workbook_id": "w-1"},
        },
    )
    orphan_dashboard = _entity(
        f"urn:li:dashboard:(tableau,{_KEY}.d-1)",
        dashboardInfo={"title": "Orphan"},
    )
    book_dashboard = _entity(
        f"urn:li:dashboard:(tableau,{_KEY}.d-2)",
        dashboardInfo={"title": "In Unparented Book"},
        container={"container": _WORKBOOK_URN},
    )
    objects = _convert(workbook, orphan_dashboard, book_dashboard).objects

    by_name = {obj.name: obj for obj in objects}
    for name in ("workbook-w-1", "d-1", "d-2"):
      with self.subTest(name=name):
        self.assertIsNone(by_name[name].fqn)
        self.assertTrue(by_name[name].omit_own_fqn)

  def test_published_data_source_without_a_project_omits_fqn(self):
    source = _data_source("ds-1", kind=("Published Data Source",))

    (obj,) = _convert(source).objects

    self.assertIsNone(obj.fqn)
    self.assertTrue(obj.omit_own_fqn)

  def test_custom_sql_query_omits_fqn_and_keeps_language(self):
    with_language = _data_source(
        "q-1",
        kind=("View", "Custom SQL"),
        container={"container": _WORKBOOK_URN},
        viewProperties={"viewLogic": "SELECT 1", "viewLanguage": "SQL"},
    )
    without = _data_source("q-2", kind=("View", "Custom SQL"))

    objects = _convert(_project(), _workbook(), with_language, without).objects
    by_name = {obj.name: obj for obj in objects}

    self.assertIsNotNone(by_name["workbook-w-1"].fqn)
    self.assertIsNone(by_name["q-1"].fqn)
    self.assertTrue(by_name["q-1"].omit_own_fqn)
    self.assertEqual(
        by_name["q-1"].aspects, {"dataset-model": {"queryLanguage": "SQL"}}
    )
    self.assertEqual(by_name["q-2"].aspects, {})

  def test_data_source_links_only_to_other_data_sources_of_the_run(self):
    project = _project()
    table = _entity(
        "urn:li:dataset:(urn:li:dataPlatform:postgres,db.t,PROD)",
        # What a table reads is nothing that the profile follows.
        upstreamLineage={"upstreams": [{"dataset": "urn:x"}]},
    )
    published = _data_source("ds-1", kind=("Published Data Source",))
    embedded = _data_source(
        "ds-2",
        upstreamLineage={
            "upstreams": [
                types.MappingProxyType({"dataset": published.urn}),
                {"dataset": project.urn},
                {"dataset": table.urn},
                {"dataset": "urn:li:dataset:(gone)"},
            ]
        },
    )
    embedded = _entity(
        embedded.urn,
        **{
            **embedded.aspects,
            "upstreamLineage": {
                "upstreams": [
                    *embedded.aspects["upstreamLineage"]["upstreams"],
                    {"dataset": embedded.urn},
                ]
            },
        },
    )

    conversion = _convert(project, table, published, embedded)

    self.assertEqual(
        conversion.links, (model.Link(embedded.urn, published.urn),)
    )
    self.assertEqual([skip.urn for skip in conversion.skipped], [table.urn])


class TableauRecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "tableau.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_the_recipe_check(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertEqual(checked.key, "acme-tableau")

  def test_template_sets_every_setting_the_profile_reads(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_sets_every_required_rule_setting(self):
    for rule in tableau.TableauProfile.recipe_rules:
      if rule.required:
        with self.subTest(setting=rule.setting):
          self.assertIs(self.config[rule.setting], True)

  def test_template_has_no_sink_no_transformers_and_no_credential(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertEqual(
        self.config["connect_uri"], "https://tableau.example.com"
    )
    self.assertEqual(self.config["site"], "acme")
    self.assertEqual(self.config["token_name"], "${TABLEAU_TOKEN_NAME}")
    self.assertEqual(self.config["token_value"], "${TABLEAU_TOKEN_VALUE}")

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn(
        "A recipe tells the extractor how to reach Tableau Cloud or Tableau"
        " Server",
        self.text,
    )

  def test_golden_test_uses_the_settings_of_the_template(self):
    fixture = _recipe()["source"]["config"]

    for setting in (
        *profiles.by_source_type()["tableau"].recipe_settings,
        "emit_all_published_datasources",
        "stateful_ingestion",
    ):
      with self.subTest(setting=setting):
        self.assertEqual(fixture[setting], self.config[setting])


if __name__ == "__main__":
  unittest.main()
