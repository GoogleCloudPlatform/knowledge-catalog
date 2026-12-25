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

"""Tests of the Metabase profile.

The golden test converts extractor output that was recorded from a real
Metabase with nested collections, two dashboards, seven questions and two
models, and compares the import file byte for byte. In the recording, the
address of Metabase and the email addresses of its users are replaced with
example values; nothing else is changed.
"""

from collections.abc import Mapping
import copy
import json
import pathlib
from typing import Any
import unittest

import yaml

import kc_connector
from kc_connector import profiles
from kc_connector.core import errors
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.profiles import metabase
from tests import bi_testing
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_METABASE_OUTPUT = (
    testing_support.TESTDATA / "metabase" / "datahub_output.json"
)
_METABASE_GOLDEN = (
    testing_support.TESTDATA / "metabase" / "kc_import.golden.jsonl"
)
_METABASE_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "metabase",
        "config": {
            "connect_uri": "https://metabase.example.com",
            "platform_instance": "acme-metabase",
            "extract_models": True,
            "stateful_ingestion": {"enabled": False},
        },
    },
}

_INSTANCE = "instance/acme-metabase"
_COLLECTION_7 = "urn:li:container:2b80326d49ba7464515d32d5c10284cd"
_DASHBOARD_2 = "urn:li:dashboard:(metabase,2)"
_DASHBOARD_3 = "urn:li:dashboard:(metabase,3)"
_QUESTION_42 = "urn:li:chart:(metabase,42)"
_MODEL_40 = "urn:li:dataset:(urn:li:dataPlatform:metabase,model.40,PROD)"
_MODEL_41 = "urn:li:dataset:(urn:li:dataPlatform:metabase,model.41,PROD)"


def _records() -> list[dict[str, Any]]:
  return testing_support.records_of(_METABASE_OUTPUT)


def _run(records, recipe=None) -> bi_testing.Result:
  return bi_testing.run(recipe or _METABASE_RECIPE, records)


def _recipe() -> dict[str, Any]:
  return copy.deepcopy(dict(_METABASE_RECIPE))


class MetabaseGoldenTest(unittest.TestCase):

  def test_import_file_equals_the_golden_file(self):
    written = _run(_records()).written

    self.assertEqual(written, _METABASE_GOLDEN.read_bytes())


class MetabaseProfileTest(unittest.TestCase):

  def test_objects_are_identified_by_their_ids_in_metabase(self):
    entries = _run(_records()).entries

    self.assertCountEqual(
        entries,
        [_INSTANCE]
        + [f"{_INSTANCE}/folders/{n}" for n in (4, 5, 6, 7)]
        + [f"{_INSTANCE}/dashboards/{n}" for n in (2, 3)]
        + [f"{_INSTANCE}/charts/{n}" for n in (42, 43, 44, 46, 47, 48, 49)]
        + [f"{_INSTANCE}/datasets/{n}" for n in (40, 41)],
    )

  def test_nested_collection_and_model_anchor_to_instance(self):
    entries = _run(_records()).entries

    for entry_id in (f"{_INSTANCE}/folders/7", f"{_INSTANCE}/datasets/41"):
      with self.subTest(entry_id=entry_id):
        entry = entries[entry_id]
        self.assertEqual(bi_testing.parent(entry), _INSTANCE)
        self.assertEqual(bi_testing.ancestors(entry), [_INSTANCE])

  def test_names_are_shown_and_links_lead_to_metabase(self):
    entries = _run(_records()).entries

    question = entries[f"{_INSTANCE}/charts/42"]
    source = question["entrySource"]
    self.assertEqual(source["system"], "METABASE")
    self.assertEqual(source["displayName"], "Monthly Revenue Trend")
    self.assertEqual(
        source["resource"],
        "projects/example-project/instances/acme-metabase/folders/Sales"
        " Analytics/charts/Monthly Revenue Trend",
    )
    self.assertEqual(
        source["description"], "Net revenue by month across all regions."
    )
    self.assertEqual(
        question["aspects"][bi_testing.PROPERTIES]["data"]["properties"][
            "externalUrl"
        ],
        "https://metabase.example.com/card/42",
    )
    model_entry = entries[f"{_INSTANCE}/datasets/41"]
    self.assertEqual(
        model_entry["entrySource"]["resource"],
        "projects/example-project/instances/acme-metabase/folders/Sales"
        " Analytics/folders/Q4 Regional/datasets/Monthly Revenue Summary",
    )
    self.assertEqual(
        model_entry["aspects"][bi_testing.PROPERTIES]["data"]["properties"][
            "externalUrl"
        ],
        "https://metabase.example.com/model/41",
    )

  def test_fully_qualified_names_have_the_level_the_key_and_the_id(self):
    entries = _run(_records()).entries

    self.assertEqual(
        {
            entry_id: entries[entry_id]["fullyQualifiedName"]
            for entry_id in (
                _INSTANCE,
                f"{_INSTANCE}/folders/7",
                f"{_INSTANCE}/dashboards/2",
                f"{_INSTANCE}/charts/42",
                f"{_INSTANCE}/datasets/41",
            )
        },
        {
            _INSTANCE: "metabase:acme-metabase",
            f"{_INSTANCE}/folders/7": "metabase:folder:acme-metabase.7",
            f"{_INSTANCE}/dashboards/2": "metabase:dashboard:acme-metabase.2",
            f"{_INSTANCE}/charts/42": "metabase:chart:acme-metabase.42",
            f"{_INSTANCE}/datasets/41": "metabase:dataset:acme-metabase.41",
        },
    )

  def test_question_has_its_chart_aspect_its_owner_and_its_database(self):
    entries = _run(_records()).entries

    aspects = entries[f"{_INSTANCE}/charts/42"]["aspects"]
    self.assertEqual(
        aspects[bi_testing.CHART]["data"],
        {
            "chartType": "LINE",
            "dimensions": [{"name": "month"}, {"name": "net_revenue"}],
            "queryLanguage": "SQL",
        },
    )
    self.assertEqual(
        aspects[bi_testing.CONTACTS]["data"],
        {
            "identities": [{
                "role": "owner",
                "name": "bi-connectors@example.com",
                "id": "bi-connectors@example.com",
            }]
        },
    )
    self.assertEqual(
        aspects[bi_testing.PROPERTIES]["data"],
        {
            "system": "METABASE",
            "nativeType": "QUESTION",
            "properties": {
                "database_id": "2",
                "externalUrl": "https://metabase.example.com/card/42",
            },
        },
    )

  def test_model_has_its_fields_without_a_mode(self):
    entries = _run(_records()).entries

    aspects = entries[f"{_INSTANCE}/datasets/41"]["aspects"]
    self.assertEqual(
        aspects[bi_testing.SCHEMA]["data"]["fields"][:2],
        [
            {
                "name": "order_month",
                "dataType": "type/DateTime",
                "metadataType": "DATETIME",
            },
            {
                "name": "region",
                "dataType": "type/Text",
                "metadataType": "STRING",
            },
        ],
    )
    self.assertEqual(
        aspects[bi_testing.PROPERTIES]["data"]["properties"],
        {
            "query_type": "native",
            "display_type": "table",
            "externalUrl": "https://metabase.example.com/model/41",
            "schema_fields_omitted": "0",
        },
    )

  def test_sql_text_is_never_written(self):
    written = _run(_records()).written.decode("utf-8")

    self.assertNotIn("SELECT", written)
    self.assertNotIn("retail_analytics", written)

  def test_links_are_from_dashboards_to_questions_and_from_those_to_models(
      self,
  ):
    links = _run(_records()).links

    self.assertCountEqual(
        links,
        [
            (f"{_INSTANCE}/dashboards/2", f"{_INSTANCE}/charts/42"),
            (f"{_INSTANCE}/dashboards/2", f"{_INSTANCE}/charts/43"),
            (f"{_INSTANCE}/dashboards/3", f"{_INSTANCE}/charts/44"),
            (f"{_INSTANCE}/dashboards/3", f"{_INSTANCE}/charts/46"),
            (f"{_INSTANCE}/charts/47", f"{_INSTANCE}/datasets/41"),
            (f"{_INSTANCE}/charts/48", f"{_INSTANCE}/datasets/41"),
            (f"{_INSTANCE}/charts/49", f"{_INSTANCE}/datasets/41"),
        ],
    )

  def test_links_include_models_pinned_directly_on_dashboards(self):
    records = _records()
    external_table = (
        "urn:li:dataset:(urn:li:dataPlatform:postgres,shop.public.orders,PROD)"
    )
    dashboard_2 = bi_testing.aspect(records, _DASHBOARD_2, "dashboardInfo")
    dashboard_2["datasetEdges"] = [
        {"destinationUrn": _MODEL_41},
        {"destinationUrn": external_table},
        {"destinationUrn": _QUESTION_42},
    ]
    dashboard_2["datasets"] = [
        {"string": _MODEL_41},
        _COLLECTION_7,
    ]
    dashboard_3 = bi_testing.aspect(records, _DASHBOARD_3, "dashboardInfo")
    dashboard_3["datasets"] = [_MODEL_40, external_table, _DASHBOARD_3]

    links = _run(records).links

    self.assertIn(
        (f"{_INSTANCE}/dashboards/2", f"{_INSTANCE}/datasets/41"), links
    )
    self.assertEqual(
        links.count((f"{_INSTANCE}/dashboards/2", f"{_INSTANCE}/datasets/41")),
        1,
    )
    self.assertIn(
        (f"{_INSTANCE}/dashboards/3", f"{_INSTANCE}/datasets/40"), links
    )
    self.assertNotIn(
        (f"{_INSTANCE}/dashboards/2", f"{_INSTANCE}/folders/7"), links
    )
    self.assertNotIn(
        (f"{_INSTANCE}/dashboards/3", f"{_INSTANCE}/dashboards/3"), links
    )

  def test_tags_that_the_extractor_makes_for_collections_are_left_out(self):
    result = _run(_records())
    entries, written, lines = result.entries, result.written, result.lines

    self.assertIn(
        "left out by a rule of the profile: 2 x tag that the extractor makes"
        " for a collection",
        lines,
    )
    self.assertNotIn("metabase_collection_", written.decode("utf-8"))
    self.assertNotIn(
        "dataplex-connector-types.global.business-tags",
        entries[f"{_INSTANCE}/charts/42"]["aspects"],
    )

  def test_extractor_gets_the_recipe_without_the_key(self):
    recipes = _run(_records()).recipes

    (for_extractor,) = recipes
    self.assertNotIn("platform_instance", for_extractor["source"]["config"])
    self.assertIs(for_extractor["source"]["config"]["extract_models"], True)

  def test_recipe_that_does_not_extract_models_is_refused(self):
    for value in (False, None):
      with self.subTest(value=value):
        recipe = _recipe()
        if value is None:
          del recipe["source"]["config"]["extract_models"]
        else:
          recipe["source"]["config"]["extract_models"] = value

        with self.assertRaisesRegex(errors.RefusalError, "extract_models"):
          _run(_records(), recipe=recipe)

  def test_question_without_a_title_is_refused(self):
    records = _records()
    del bi_testing.aspect(records, _QUESTION_42, "chartInfo")["title"]

    with self.assertRaises(errors.RefusalError) as refused:
      _run(records)

    self.assertIn(
        f"{_QUESTION_42}: the question has no ID or no title in Metabase",
        "\n".join(refused.exception.details),
    )

  def test_dataset_that_is_not_a_model_is_refused(self):
    records = _records()
    table = (
        "urn:li:dataset:(urn:li:dataPlatform:postgres,shop.public.orders,PROD)"
    )
    # The table has a name, so only its identifier says that it is no model.
    records.append(_record(records, table, "datasetProperties", {"name": "o"}))

    with self.assertRaises(errors.RefusalError) as refused:
      _run(records)

    self.assertIn(f"{table}: the dataset is not a model", _details(refused))

  def test_model_without_a_name_is_refused(self):
    records = _records()
    del bi_testing.aspect(records, _MODEL_41, "datasetProperties")["name"]

    with self.assertRaises(errors.RefusalError) as refused:
      _run(records)

    self.assertIn(f"{_MODEL_41}: the dataset is not a model", _details(refused))

  def test_model_of_another_environment_is_a_model(self):
    records = json.loads(
        json.dumps(_records()).replace("model.41,PROD)", "model.41,NON_PROD)")
    )

    entries = _run(records).entries

    self.assertIn(f"{_INSTANCE}/datasets/41", entries)

  def test_entities_that_the_profile_does_not_know_are_refused(self):
    collection = _COLLECTION_7
    dashboard = _DASHBOARD_2
    flow = "urn:li:dataFlow:(x,y,PROD)"
    bad_dashboard = "urn:li:dashboard:(metabase,dash-x)"
    card = "urn:li:chart:(metabase,card-x)"
    non_ascii_dashboard = "urn:li:dashboard:(metabase,\u0662)"
    non_ascii_chart = "urn:li:chart:(metabase,\u0662)"
    non_ascii_model = (
        "urn:li:dataset:(urn:li:dataPlatform:metabase,model.\u0662,PROD)"
    )

    def add(urn, name, aspect):
      return lambda records: records.append(_record(records, urn, name, aspect))

    def drop(urn, name, *path):
      def change(records):
        holder = bi_testing.aspect(records, urn, name)
        for step in path[:-1]:
          holder = holder[step]
        del holder[path[-1]]

      return change

    def drop_aspect(urn, name):
      def change(records):
        records[:] = bi_testing.without(records, urn, name)

      return change

    def relabel(records):
      bi_testing.aspect(records, collection, "subTypes")["typeNames"] = [
          "Folder"
      ]

    cases = (
        (
            "unknown_entity_type",
            add(flow, "status", {}),
            (
                f"{flow}: entities of type 'dataFlow' are not known to come"
                " from the Metabase extractor"
            ),
        ),
        (
            "container_wrong_subtype",
            relabel,
            (
                f"{collection}: the container is not labelled as a Metabase"
                " collection"
            ),
        ),
        (
            "container_missing_subtypes",
            drop_aspect(collection, "subTypes"),
            (
                f"{collection}: the container is not labelled as a Metabase"
                " collection"
            ),
        ),
        (
            "collection_missing_id",
            drop(
                collection,
                "containerProperties",
                "customProperties",
                "collection_id",
            ),
            f"{collection}: the collection has no ID or no name in Metabase",
        ),
        (
            "collection_missing_name",
            drop(collection, "containerProperties", "name"),
            f"{collection}: the collection has no ID or no name in Metabase",
        ),
        (
            "dashboard_missing_title",
            drop(dashboard, "dashboardInfo", "title"),
            f"{dashboard}: the dashboard has no ID or no title in Metabase",
        ),
        (
            "dashboard_non_numeric_urn",
            add(bad_dashboard, "dashboardInfo", {"title": "t"}),
            f"{bad_dashboard}: the dashboard has no ID or no title in Metabase",
        ),
        (
            "dashboard_non_ascii_digits",
            add(non_ascii_dashboard, "dashboardInfo", {"title": "t"}),
            (
                f"{non_ascii_dashboard}: the dashboard has no ID or no title"
                " in Metabase"
            ),
        ),
        (
            "chart_non_numeric_urn",
            add(card, "chartInfo", {"title": "t"}),
            f"{card}: the question has no ID or no title in Metabase",
        ),
        (
            "chart_non_ascii_digits",
            add(non_ascii_chart, "chartInfo", {"title": "t"}),
            (
                f"{non_ascii_chart}: the question has no ID or no title in"
                " Metabase"
            ),
        ),
        (
            "model_non_ascii_digits",
            add(non_ascii_model, "datasetProperties", {"name": "m"}),
            f"{non_ascii_model}: the dataset is not a model",
        ),
    )
    for case, change, detail in cases:
      with self.subTest(case=case):
        records = _records()
        change(records)

        with self.assertRaises(errors.RefusalError) as refused:
          _run(records)

        self.assertIn(detail, _details(refused))

  def test_object_whose_collection_is_not_in_the_output_is_refused(self):
    records = _records()
    inner = bi_testing.aspect(records, _MODEL_41, "container")["container"]

    with self.assertRaisesRegex(
        errors.RefusalError, "cannot be placed in the hierarchy"
    ):
      _run(bi_testing.without(records, inner))

  def test_question_without_owner_and_query_has_neither_aspect(self):
    records = bi_testing.without(
        bi_testing.without(_records(), _QUESTION_42, "ownership"),
        _QUESTION_42,
        "chartQuery",
    )

    aspects = _run(records).aspects(f"{_INSTANCE}/charts/42")

    self.assertNotIn(bi_testing.CONTACTS, aspects)
    self.assertNotIn("queryLanguage", aspects[bi_testing.CHART])

  def test_external_urls_strip_credentials_and_skip_unsafe_candidates(self):
    records = _records()
    bi_testing.aspect(records, _COLLECTION_7, "containerProperties")[
        "externalUrl"
    ] = "https://user:pass@metabase.example.com/collection/7"
    dashboard_2 = bi_testing.aspect(records, _DASHBOARD_2, "dashboardInfo")
    dashboard_2["externalUrl"] = "javascript:alert(1)"
    dashboard_2["dashboardUrl"] = (
        "https://user:pass@metabase.example.com/dashboard/2"
    )
    bi_testing.aspect(records, _DASHBOARD_3, "dashboardInfo")["externalUrl"] = (
        "https://user:pass@metabase.example.com/ext/3"
    )
    question_42 = bi_testing.aspect(records, _QUESTION_42, "chartInfo")
    question_42["externalUrl"] = "javascript:alert(1)"
    question_42["chartUrl"] = "https://user:pass@metabase.example.com/card/42"
    model_41 = bi_testing.aspect(records, _MODEL_41, "datasetProperties")
    model_41["externalUrl"] = "javascript:alert(1)"
    model_41["customProperties"]["metabase_url"] = (
        "https://user:pass@metabase.example.com/model/41"
    )

    result = _run(records)

    expected = {
        f"{_INSTANCE}/folders/7": (
            "https://metabase.example.com/collection/7"
        ),
        f"{_INSTANCE}/dashboards/2": (
            "https://metabase.example.com/dashboard/2"
        ),
        f"{_INSTANCE}/dashboards/3": "https://metabase.example.com/ext/3",
        f"{_INSTANCE}/charts/42": "https://metabase.example.com/card/42",
        f"{_INSTANCE}/datasets/41": "https://metabase.example.com/model/41",
    }
    for entry_id, url in expected.items():
      with self.subTest(entry_id=entry_id):
        props = result.aspects(entry_id)[bi_testing.PROPERTIES]["properties"]
        self.assertEqual(props["externalUrl"], url)

  def test_unsafe_external_urls_are_omitted(self):
    records = _records()
    bi_testing.aspect(records, _COLLECTION_7, "containerProperties")[
        "externalUrl"
    ] = "javascript:alert(1)"
    dashboard_2 = bi_testing.aspect(records, _DASHBOARD_2, "dashboardInfo")
    dashboard_2["externalUrl"] = "javascript:alert(1)"
    dashboard_2["dashboardUrl"] = "javascript:alert(2)"
    question_42 = bi_testing.aspect(records, _QUESTION_42, "chartInfo")
    question_42["externalUrl"] = "javascript:alert(1)"
    question_42["chartUrl"] = "javascript:alert(2)"
    model_41 = bi_testing.aspect(records, _MODEL_41, "datasetProperties")
    model_41["externalUrl"] = "javascript:alert(1)"
    model_41["customProperties"]["metabase_url"] = "javascript:alert(2)"

    result = _run(records)

    for entry_id in (
        f"{_INSTANCE}/folders/7",
        f"{_INSTANCE}/dashboards/2",
        f"{_INSTANCE}/charts/42",
        f"{_INSTANCE}/datasets/41",
    ):
      with self.subTest(entry_id=entry_id):
        props = result.aspects(entry_id)[bi_testing.PROPERTIES].get(
            "properties", {}
        )
        self.assertNotIn("externalUrl", props)

  def test_model_with_all_omitted_schema_fields_omits_schema_and_counts(self):
    records = _records()
    bi_testing.aspect(records, _MODEL_41, "schemaMetadata")["fields"] = [
        {
            "fieldPath": "",
            "nativeDataType": "type/Text",
            "type": {"type": {"com.linkedin.schema.StringType": {}}},
        },
        {
            "fieldPath": "@bad",
            "nativeDataType": "type/Text",
            "type": {"type": {"com.linkedin.schema.StringType": {}}},
        },
    ]

    result = _run(records)

    aspects = result.aspects(f"{_INSTANCE}/datasets/41")
    self.assertNotIn(bi_testing.SCHEMA, aspects)
    self.assertEqual(
        aspects[bi_testing.PROPERTIES]["properties"]["schema_fields_omitted"],
        "2 (, @bad)",
    )
    self.assertIn(
        "schema fields left out, because Knowledge Catalog rejects their"
        " names or takes no more than 10,000 fields in one schema: 2",
        result.lines,
    )


def _record(records, urn: str, name: str, aspect: dict[str, Any]):
  """Returns a record of one aspect of an entity, of the run of the records."""
  return testing_support.record(
      urn, name, aspect, run_id=records[0]["systemMetadata"]["runId"]
  )


def _details(refused) -> str:
  return "\n".join(refused.exception.details)


class MetabaseRecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "metabase.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_the_recipe_check(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertEqual(checked.key, "acme-metabase")

  def test_template_sets_every_setting_the_profile_reads(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_sets_every_setting_that_a_rule_checks(self):
    for rule in metabase.MetabaseProfile.recipe_rules:
      with self.subTest(setting=rule.setting):
        self.assertIs(self.config[rule.setting], True)

  def test_template_has_no_sink_no_transformers_and_no_credential(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertEqual(self.config["connect_uri"], "https://metabase.example.com")
    self.assertEqual(self.config["username"], "${METABASE_USER}")
    self.assertEqual(self.config["password"], "${METABASE_PASSWORD}")

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn(
        "A recipe tells the extractor how to reach Metabase", self.text
    )

  def test_golden_test_uses_the_settings_of_the_template(self):
    fixture = _recipe()["source"]["config"]

    for setting in (
        *profiles.by_source_type()["metabase"].recipe_settings,
        "connect_uri",
        "extract_models",
        "stateful_ingestion",
    ):
      with self.subTest(setting=setting):
        self.assertEqual(fixture[setting], self.config[setting])

  def test_credentials_and_connect_uri_userinfo_are_redacted(self):
    profile = metabase.MetabaseProfile()
    template_secrets = redaction.secret_texts(self.recipe, profile)
    self.assertIn("${METABASE_USER}", template_secrets)
    self.assertIn("${METABASE_PASSWORD}", template_secrets)
    self.assertNotIn("acme-metabase", template_secrets)

    recipe = _recipe()
    uri = "https://uri-user:not-a-real-uri-pw@metabase.example.com"
    recipe["source"]["config"]["connect_uri"] = uri
    recipe["source"]["config"]["username"] = "metabase-reader"
    recipe["source"]["config"]["password"] = "not-a-real-password"

    secrets = redaction.secret_texts(recipe, profile)

    for secret in (
        "metabase-reader",
        "not-a-real-password",
        uri,
        "uri-user:not-a-real-uri-pw",
        "not-a-real-uri-pw",
    ):
      with self.subTest(secret=secret):
        self.assertIn(secret, secrets)
    self.assertNotIn("acme-metabase", secrets)
    redacted = redaction.redact(
        f"login failed for metabase-reader / not-a-real-password at {uri}",
        secrets,
    )
    for secret in (
        "metabase-reader",
        "not-a-real-password",
        "uri-user",
        "not-a-real-uri-pw",
    ):
      self.assertNotIn(secret, redacted)


if __name__ == "__main__":
  unittest.main()
