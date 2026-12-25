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

"""Tests of the Hex profile.

The golden test converts extractor output that was recorded with acryl-datahub
1.7.0.17 from a real Hex workspace with four projects, and compares the import
file byte for byte. In the recording, the workspace name, workspace UUID,
instance name, warehouse database name, and owner email address are replaced
with example values, and the context document records (which require
`include_context_documents: true`, refused by the connector) are removed.
"""

from collections.abc import Mapping
import copy
import pathlib
from typing import Any
import unittest

import yaml

import kc_connector
from kc_connector import profiles as profiles_pkg
from kc_connector.categories import bi
from kc_connector.core import errors
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.profiles import hex as hex_profile
from tests import bi_testing
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_HEX_OUTPUT = testing_support.TESTDATA / "hex" / "datahub_output.json"
_HEX_GOLDEN = testing_support.TESTDATA / "hex" / "kc_import.golden.jsonl"
_HEX_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "hex",
        "config": {
            "workspace_name": "Acme Analytics",
            "workspace_id": "00000000-0000-7000-8000-000000000001",
            "base_url": "https://app.hex.tech/api/v1",
            "platform_instance": "acme-hex",
            "include_context_documents": False,
            "patch_metadata": False,
            "include_lineage": False,
            "include_run_history": False,
            "stateful_ingestion": {"enabled": False},
        },
    },
}

_INSTANCE = "instance/acme-hex"
_WORKSPACE_URN = "urn:li:container:ff56fbdff6e5b729fe6871b5eae7721e"
_PROJECT_IDS = (
    "01a26461-b3d9-7689-9755-6411c5b38bff",
    "01a26461-d9ba-7141-aca0-e5318b62686f",
    "01a26461-f879-775e-9385-d5656a7fe53e",
    "01a26462-11d7-7389-a75f-120b4657a1a0",
)
_SALES_ID = _PROJECT_IDS[0]
_SALES_URN = f"urn:li:dashboard:(hex,acme-hex.{_SALES_ID})"
_COMPONENT_ID = "01a26469-0000-7000-8000-000000000099"
_COMPONENT_URN = f"urn:li:chart:(hex,acme-hex.{_COMPONENT_ID})"


def _dashboard(project_id: str) -> str:
  return f"{_INSTANCE}/dashboards/{project_id}"


def _chart(component_id: str) -> str:
  return f"{_INSTANCE}/charts/{component_id}"


def _records() -> list[dict[str, Any]]:
  return testing_support.records_of(_HEX_OUTPUT)


def _recipe(**settings) -> dict[str, Any]:
  recipe = copy.deepcopy(dict(_HEX_RECIPE))
  recipe["source"]["config"].update(settings)
  return recipe


def _run(records, recipe=None) -> bi_testing.Result:
  return bi_testing.run(recipe or _HEX_RECIPE, records)


def _record(records, urn: str, name: str, aspect: dict[str, Any]):
  """Returns a record of one aspect of an entity, of the run of the records."""
  return testing_support.record(
      urn, name, aspect, run_id=records[0]["systemMetadata"]["runId"]
  )


def _refusal(test: unittest.TestCase, records, recipe=None) -> str:
  """Returns the details of the refusal of a run."""
  with test.assertRaises(errors.RefusalError) as refused:
    _run(records, recipe=recipe)
  return "\n".join(refused.exception.details)


def _component_records(records) -> list[dict[str, Any]]:
  """Returns records for a Hex Component in the workspace."""
  return [
      _record(
          records,
          _COMPONENT_URN,
          "chartInfo",
          {
              "customProperties": {"id": _COMPONENT_ID},
              "title": "Revenue KPI Component",
              "description": "Shared revenue metric.\n\n",
              "chartUrl": (
                  "https://app.hex.tech/00000000-0000-7000-8000-000000000001/"
                  f"hex/{_COMPONENT_ID}"
              ),
              "inputs": [
                  "urn:li:dataset:(urn:li:dataPlatform:postgres,"
                  "warehouse.thelook_ecommerce.order_items,PROD)"
              ],
          },
      ),
      _record(
          records,
          _COMPONENT_URN,
          "subTypes",
          {"typeNames": ["Component"]},
      ),
      _record(
          records,
          _COMPONENT_URN,
          "dataPlatformInstance",
          {
              "platform": "urn:li:dataPlatform:hex",
              "instance": (
                  "urn:li:dataPlatformInstance:"
                  "(urn:li:dataPlatform:hex,acme-hex)"
              ),
          },
      ),
      _record(
          records,
          _COMPONENT_URN,
          "container",
          {"container": _WORKSPACE_URN},
      ),
      _record(
          records,
          _COMPONENT_URN,
          "ownership",
          {
              "owners": [{
                  "owner": "urn:li:corpuser:owner@example.com",
                  "type": "TECHNICAL_OWNER",
              }]
          },
      ),
      _record(
          records,
          _COMPONENT_URN,
          "globalTags",
          {"tags": [{"tag": "urn:li:tag:hex:status:Published"}]},
      ),
  ]


class HexGoldenTest(unittest.TestCase):

  def test_import_file_equals_the_golden_file(self):
    written = _run(_records()).written

    self.assertEqual(written, _HEX_GOLDEN.read_bytes())


class HexProfileTest(unittest.TestCase):

  def test_projects_are_dashboards_under_the_workspace(self):
    result = _run(_records())

    self.assertCountEqual(
        result.entries,
        [_INSTANCE] + [_dashboard(pid) for pid in _PROJECT_IDS],
    )
    sales = result.entries[_dashboard(_SALES_ID)]
    self.assertEqual(bi_testing.parent(sales), _INSTANCE)
    self.assertEqual(bi_testing.ancestors(sales), [_INSTANCE])
    self.assertEqual(sales["entrySource"]["system"], "HEX")
    self.assertEqual(sales["entrySource"]["displayName"], "Sales Overview")
    self.assertEqual(
        sales["entrySource"]["description"],
        "Revenue, order value and brand performance for theLook eCommerce.",
    )
    self.assertEqual(
        sales["entrySource"]["resource"],
        "projects/example-project/instances/acme-hex/dashboards/Sales Overview",
    )
    self.assertEqual(
        sales["fullyQualifiedName"],
        f"hex:dashboard:acme-hex.{_SALES_ID}",
    )
    self.assertEqual(
        result.entries[_INSTANCE]["fullyQualifiedName"],
        "hex:acme-hex",
    )
    self.assertEqual(
        result.aspects(_dashboard(_SALES_ID))[bi_testing.PROPERTIES],
        {
            "system": "HEX",
            "nativeType": "PROJECT",
            "properties": {
                "project_id": _SALES_ID,
                "externalUrl": (
                    "https://app.hex.tech/00000000-0000-7000-8000-000000000001/"
                    f"hex/{_SALES_ID}"
                ),
            },
        },
    )
    self.assertIn(
        "left out by a rule of the profile: 1 x container that stands for the"
        " workspace",
        result.lines,
    )

  def test_run_owns_only_instance_dashboard_and_chart_levels(self):
    self.assertEqual(
        [
            level.name
            for level in bi.MAPPING.active_levels(hex_profile.HexProfile.levels)
        ],
        [bi.INSTANCE, bi.DASHBOARD, bi.CHART],
    )

  def test_components_and_project_to_component_links_are_imported(self):
    records = _records() + _component_records(_records())
    bi_testing.aspect(records, _SALES_URN, "dashboardInfo")["charts"] = [
        _COMPONENT_URN
    ]

    result = _run(records)

    comp = result.entries[_chart(_COMPONENT_ID)]
    self.assertEqual(bi_testing.parent(comp), _INSTANCE)
    self.assertEqual(bi_testing.ancestors(comp), [_INSTANCE])
    self.assertEqual(
        comp["entrySource"]["displayName"], "Revenue KPI Component"
    )
    self.assertEqual(
        comp["entrySource"]["description"], "Shared revenue metric."
    )
    self.assertEqual(
        comp["entrySource"]["resource"],
        "projects/example-project/instances/acme-hex/charts/Revenue KPI"
        " Component",
    )
    self.assertNotIn("fullyQualifiedName", comp)
    self.assertEqual(
        result.aspects(_chart(_COMPONENT_ID))[bi_testing.PROPERTIES],
        {
            "system": "HEX",
            "nativeType": "COMPONENT",
            "properties": {
                "component_id": _COMPONENT_ID,
                "externalUrl": (
                    "https://app.hex.tech/00000000-0000-7000-8000-000000000001/"
                    f"hex/{_COMPONENT_ID}"
                ),
            },
        },
    )
    self.assertEqual(
        result.aspects(_chart(_COMPONENT_ID))[bi_testing.TAGS],
        {"tags": [{"tagKey": "hex", "tagValue": "status:Published"}]},
    )
    self.assertEqual(
        result.links,
        [(_dashboard(_SALES_ID), _chart(_COMPONENT_ID))],
    )

  def test_owners_and_tags_are_contacts_and_business_tags(self):
    records = _records()
    tag_urn = "urn:li:tag:hex:status:In development"
    records.append(_record(records, tag_urn, "tagKey", {"name": tag_urn[11:]}))
    records.append(
        _record(
            records,
            _SALES_URN,
            "globalTags",
            {"tags": [{"tag": tag_urn}]},
        )
    )

    result = _run(records)
    aspects = result.aspects(_dashboard(_SALES_ID))

    self.assertEqual(
        aspects[bi_testing.CONTACTS],
        {
            "identities": [{
                "role": "owner",
                "name": "owner@example.com",
                "id": "owner@example.com",
            }]
        },
    )
    self.assertEqual(
        aspects[bi_testing.TAGS],
        {"tags": [{"tagKey": "hex", "tagValue": "status:In development"}]},
    )
    self.assertIn(
        "left out by a rule of the profile: 1 x tag, written on the objects"
        " that have it",
        result.lines,
    )

  def test_blank_description_is_left_out(self):
    for description in ("\n\n  ", "", None):
      with self.subTest(description=description):
        records = _records()
        info = bi_testing.aspect(records, _SALES_URN, "dashboardInfo")
        if description is None:
          info.pop("description", None)
        else:
          info["description"] = description

        entry = _run(records).entries[_dashboard(_SALES_ID)]

        self.assertNotIn("description", entry["entrySource"])

  def test_last_refreshed_patch_record_does_not_drop_project_fields(self):
    records = _records()
    records.append({
        "entityType": "dashboard",
        "entityUrn": _SALES_URN,
        "changeType": "PATCH",
        "aspectName": "dashboardInfo",
        "aspect": {
            "json": [
                {"op": "add", "path": "/lastRefreshed", "value": 1796787308891}
            ]
        },
        "systemMetadata": records[0]["systemMetadata"],
    })

    entry = _run(records).entries[_dashboard(_SALES_ID)]

    self.assertEqual(entry["entrySource"]["displayName"], "Sales Overview")

  def test_external_url_with_credentials_is_sanitized(self):
    records = _records()
    bi_testing.aspect(records, _SALES_URN, "dashboardInfo")[
        "externalUrl"
    ] = f"https://user:secret@app.hex.tech/org/hex/{_SALES_ID}"

    result = _run(records)

    self.assertEqual(
        result.aspects(_dashboard(_SALES_ID))[bi_testing.PROPERTIES][
            "properties"
        ]["externalUrl"],
        f"https://app.hex.tech/org/hex/{_SALES_ID}",
    )

  def test_project_dashboard_url_fallback_and_sanitization(self):
    base_url = f"https://app.hex.tech/org/hex/{_SALES_ID}"
    secret_url = f"https://user:secret@app.hex.tech/org/hex/{_SALES_ID}"
    app_secret_url = f"https://user:secret@app.hex.tech/org/app/{_SALES_ID}"
    app_url = f"https://app.hex.tech/org/app/{_SALES_ID}"
    cases = (
        ("dashboard_url_credentials_stripped", None, secret_url, base_url),
        (
            "sanitized_external_url_precedes_dashboard_url",
            app_secret_url,
            base_url,
            app_url,
        ),
        (
            "unsafe_external_url_falls_back_to_sanitized_dashboard_url",
            "javascript:alert(1)",
            secret_url,
            base_url,
        ),
    )
    for name, external_url, dashboard_url, expected in cases:
      with self.subTest(case=name):
        records = _records()
        info = bi_testing.aspect(records, _SALES_URN, "dashboardInfo")
        info["dashboardUrl"] = dashboard_url
        if external_url is None:
          info.pop("externalUrl", None)
        else:
          info["externalUrl"] = external_url

        result = _run(records)

        self.assertEqual(
            result.aspects(_dashboard(_SALES_ID))[bi_testing.PROPERTIES][
                "properties"
            ]["externalUrl"],
            expected,
        )

  def test_component_url_sanitization_and_fallback(self):
    base_url = f"https://app.hex.tech/org/hex/{_COMPONENT_ID}"
    secret_url = f"https://user:secret@app.hex.tech/org/hex/{_COMPONENT_ID}"
    app_secret_url = f"https://user:secret@app.hex.tech/org/app/{_COMPONENT_ID}"
    app_url = f"https://app.hex.tech/org/app/{_COMPONENT_ID}"
    cases = (
        ("chart_url_credentials_stripped", None, secret_url, base_url),
        (
            "sanitized_external_url_precedes_chart_url",
            app_secret_url,
            base_url,
            app_url,
        ),
        (
            "unsafe_external_url_falls_back_to_sanitized_chart_url",
            "javascript:alert(1)",
            secret_url,
            base_url,
        ),
    )
    for name, external_url, chart_url, expected in cases:
      with self.subTest(case=name):
        base = _records()
        records = base + _component_records(base)
        info = bi_testing.aspect(records, _COMPONENT_URN, "chartInfo")
        info["chartUrl"] = chart_url
        if external_url is not None:
          info["externalUrl"] = external_url

        result = _run(records)

        self.assertEqual(
            result.aspects(_chart(_COMPONENT_ID))[bi_testing.PROPERTIES][
                "properties"
            ]["externalUrl"],
            expected,
        )

  def test_redacts_token_and_base_url_credentials(self):
    profile = hex_profile.HexProfile()
    recipe = _recipe(
        token="hex-secret-token-value",
        base_url="https://hex-user:hex-url-secret@app.hex.tech/api/v1",
    )

    secrets = redaction.secret_texts(recipe, profile)

    for secret in (
        "hex-secret-token-value",
        "hex-user:hex-url-secret",
        "hex-url-secret",
        "https://hex-user:hex-url-secret@app.hex.tech/api/v1",
    ):
      with self.subTest(secret=secret):
        self.assertIn(secret, secrets)
    self.assertNotIn("acme-hex", secrets)
    redacted = redaction.redact(
        "auth failed for hex-secret-token-value at"
        " https://hex-user:hex-url-secret@app.hex.tech/api/v1"
        " (password hex-url-secret)",
        secrets,
    )
    self.assertNotIn("hex-secret-token-value", redacted)
    self.assertNotIn("hex-url-secret", redacted)
    self.assertNotIn("hex-user", redacted)

  def test_recipe_rules_refuse_context_documents_patches_and_max_projects(self):
    cases = (
        ("include_context_documents", True, "include_context_documents"),
        ("patch_metadata", True, "patch_metadata"),
        ("max_projects", 10, "max_projects"),
    )
    profiles = {"hex": hex_profile.HexProfile()}
    for setting, value, expected in cases:
      with self.subTest(setting=setting):
        with self.assertRaisesRegex(errors.RefusalError, expected):
          recipe_lib.check(_recipe(**{setting: value}), profiles)

  def test_output_of_another_instance_is_refused(self):
    details = _refusal(self, _records(), _recipe(platform_instance="other-hex"))

    self.assertIn(
        f"{_SALES_URN}: the dashboard is not a Hex project with an ID of this"
        " instance and a title",
        details,
    )

  def test_document_entity_in_output_is_refused(self):
    records = _records()
    doc_urn = f"urn:li:document:hex-{_SALES_ID}"
    records.append(
        _record(records, doc_urn, "documentInfo", {"title": "Hex Project"})
    )

    details = _refusal(self, records)

    self.assertIn(
        f"{doc_urn}: entities of type 'document' are not known to come from the"
        " Hex extractor",
        details,
    )

  def test_output_without_workspace_container_is_refused(self):
    records = bi_testing.without(_records(), _WORKSPACE_URN)

    details = _refusal(self, records)

    for pid in _PROJECT_IDS:
      urn = f"urn:li:dashboard:(hex,acme-hex.{pid})"
      with self.subTest(urn=urn):
        self.assertIn(
            f"{urn}: the project is not in the container of the workspace",
            details,
        )

  def test_output_with_two_workspaces_is_refused(self):
    records = _records()
    other = "urn:li:container:0123456789abcdef0123456789abcdef"
    records.append(
        _record(records, other, "containerProperties", {"name": "Other"})
    )

    details = _refusal(self, records)

    for urn in (_WORKSPACE_URN, other):
      with self.subTest(urn=urn):
        self.assertIn(
            f"{urn}: the output has 2 containers that stand for a workspace;"
            " one run reads one workspace",
            details,
        )

  def test_project_outside_workspace_is_refused(self):
    records = bi_testing.without(_records(), _SALES_URN, "container")

    details = _refusal(self, records)

    self.assertIn(
        f"{_SALES_URN}: the project is not in the container of the workspace",
        details,
    )

  def test_unnamed_workspace_container_is_a_problem(self):
    workspace = model.Entity(
        _WORKSPACE_URN, "container", {"containerProperties": {}}
    )

    conversion = hex_profile.HexProfile().convert(
        (workspace,), {"platform_instance": "acme-hex"}
    )

    self.assertEqual(conversion.objects, ())
    self.assertEqual(len(conversion.problems), 1)
    self.assertEqual(conversion.problems[0].urn, _WORKSPACE_URN)
    self.assertEqual(
        conversion.problems[0].message, "the workspace container has no name"
    )

  def test_malformed_or_foreign_project_entities_are_problems(self):
    workspace = model.Entity(
        _WORKSPACE_URN,
        "container",
        {"containerProperties": {"name": "Acme Analytics"}},
    )
    foreign_container = "urn:li:container:0123456789abcdef0123456789abcdef"
    bad_project_msg = (
        "the dashboard is not a Hex project with an ID of this instance and a"
        " title"
    )
    foreign_project_msg = "the project is not in the container of the workspace"
    cases = (
        (
            "wrong_instance_without_custom_id",
            f"urn:li:dashboard:(hex,other-hex.{_SALES_ID})",
            {
                "dashboardInfo": {"title": "Sales", "customProperties": {}},
                "subTypes": {"typeNames": ["Project"]},
                "container": {"container": _WORKSPACE_URN},
            },
            bad_project_msg,
        ),
        (
            "missing_title",
            _SALES_URN,
            {
                "dashboardInfo": {"customProperties": {"id": _SALES_ID}},
                "subTypes": {"typeNames": ["Project"]},
                "container": {"container": _WORKSPACE_URN},
            },
            bad_project_msg,
        ),
        (
            "wrong_subtype",
            _SALES_URN,
            {
                "dashboardInfo": {
                    "title": "Sales",
                    "customProperties": {"id": _SALES_ID},
                },
                "subTypes": {"typeNames": ["Component"]},
                "container": {"container": _WORKSPACE_URN},
            },
            bad_project_msg,
        ),
        (
            "non_list_subtypes",
            _SALES_URN,
            {
                "dashboardInfo": {
                    "title": "Sales",
                    "customProperties": {"id": _SALES_ID},
                },
                "subTypes": {"typeNames": "Project"},
                "container": {"container": _WORKSPACE_URN},
            },
            bad_project_msg,
        ),
        (
            "mismatched_custom_id",
            _SALES_URN,
            {
                "dashboardInfo": {
                    "title": "Sales",
                    "customProperties": {"id": "different-id"},
                },
                "subTypes": {"typeNames": ["Project"]},
                "container": {"container": _WORKSPACE_URN},
            },
            bad_project_msg,
        ),
        (
            "foreign_container",
            _SALES_URN,
            {
                "dashboardInfo": {
                    "title": "Sales",
                    "customProperties": {"id": _SALES_ID},
                },
                "subTypes": {"typeNames": ["Project"]},
                "container": {"container": foreign_container},
            },
            foreign_project_msg,
        ),
        (
            "non_hashable_container",
            _SALES_URN,
            {
                "dashboardInfo": {
                    "title": "Sales",
                    "customProperties": {"id": _SALES_ID},
                },
                "subTypes": {"typeNames": ["Project"]},
                "container": {"container": [_WORKSPACE_URN]},
            },
            foreign_project_msg,
        ),
    )
    for name, urn, aspects, expected_message in cases:
      with self.subTest(case=name):
        entity = model.Entity(urn, "dashboard", aspects)

        conversion = hex_profile.HexProfile().convert(
            (workspace, entity), {"platform_instance": "acme-hex"}
        )

        self.assertEqual(conversion.objects, ())
        self.assertEqual(len(conversion.problems), 1)
        self.assertEqual(conversion.problems[0].urn, entity.urn)
        self.assertEqual(conversion.problems[0].message, expected_message)

  def test_malformed_or_foreign_component_entities_are_problems(self):
    workspace = model.Entity(
        _WORKSPACE_URN,
        "container",
        {"containerProperties": {"name": "Acme Analytics"}},
    )
    foreign_container = "urn:li:container:0123456789abcdef0123456789abcdef"
    bad_component_msg = (
        "the chart is not a Hex component with an ID of this instance and a"
        " title"
    )
    foreign_component_msg = (
        "the component is not in the container of the workspace"
    )
    cases = (
        (
            "wrong_instance_without_custom_id",
            f"urn:li:chart:(hex,other-hex.{_COMPONENT_ID})",
            {
                "chartInfo": {"title": "Metric", "customProperties": {}},
                "subTypes": {"typeNames": ["Component"]},
                "container": {"container": _WORKSPACE_URN},
            },
            bad_component_msg,
        ),
        (
            "missing_title",
            _COMPONENT_URN,
            {
                "chartInfo": {"customProperties": {"id": _COMPONENT_ID}},
                "subTypes": {"typeNames": ["Component"]},
                "container": {"container": _WORKSPACE_URN},
            },
            bad_component_msg,
        ),
        (
            "wrong_subtype",
            _COMPONENT_URN,
            {
                "chartInfo": {
                    "title": "Metric",
                    "customProperties": {"id": _COMPONENT_ID},
                },
                "subTypes": {"typeNames": ["Project"]},
                "container": {"container": _WORKSPACE_URN},
            },
            bad_component_msg,
        ),
        (
            "non_list_subtypes",
            _COMPONENT_URN,
            {
                "chartInfo": {
                    "title": "Metric",
                    "customProperties": {"id": _COMPONENT_ID},
                },
                "subTypes": {"typeNames": "Component"},
                "container": {"container": _WORKSPACE_URN},
            },
            bad_component_msg,
        ),
        (
            "mismatched_custom_id",
            _COMPONENT_URN,
            {
                "chartInfo": {
                    "title": "Metric",
                    "customProperties": {"id": "different-id"},
                },
                "subTypes": {"typeNames": ["Component"]},
                "container": {"container": _WORKSPACE_URN},
            },
            bad_component_msg,
        ),
        (
            "missing_container",
            _COMPONENT_URN,
            {
                "chartInfo": {
                    "title": "Metric",
                    "customProperties": {"id": _COMPONENT_ID},
                },
                "subTypes": {"typeNames": ["Component"]},
            },
            foreign_component_msg,
        ),
        (
            "foreign_container",
            _COMPONENT_URN,
            {
                "chartInfo": {
                    "title": "Metric",
                    "customProperties": {"id": _COMPONENT_ID},
                },
                "subTypes": {"typeNames": ["Component"]},
                "container": {"container": foreign_container},
            },
            foreign_component_msg,
        ),
        (
            "non_hashable_container",
            _COMPONENT_URN,
            {
                "chartInfo": {
                    "title": "Metric",
                    "customProperties": {"id": _COMPONENT_ID},
                },
                "subTypes": {"typeNames": ["Component"]},
                "container": {"container": [_WORKSPACE_URN]},
            },
            foreign_component_msg,
        ),
    )
    for name, urn, aspects, expected_message in cases:
      with self.subTest(case=name):
        entity = model.Entity(urn, "chart", aspects)

        conversion = hex_profile.HexProfile().convert(
            (workspace, entity), {"platform_instance": "acme-hex"}
        )

        self.assertEqual(conversion.objects, ())
        self.assertEqual(len(conversion.problems), 1)
        self.assertEqual(conversion.problems[0].urn, entity.urn)
        self.assertEqual(conversion.problems[0].message, expected_message)


class HexRecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "hex.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_the_recipe_check(self):
    checked = recipe_lib.check(self.recipe, profiles_pkg.by_source_type())

    self.assertEqual(checked.key, "acme-hex")

  def test_template_sets_every_setting_the_profile_reads(self):
    checked = recipe_lib.check(self.recipe, profiles_pkg.by_source_type())

    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_sets_every_guardrail_setting(self):
    self.assertIs(self.config["include_context_documents"], False)
    self.assertIs(self.config["patch_metadata"], False)
    self.assertNotIn("max_projects", self.config)

  def test_hex_template_disables_lineage_and_run_history(self):
    self.assertIs(self.config["include_lineage"], False)
    self.assertIs(self.config["include_run_history"], False)

  def test_template_has_no_sink_no_transformers_and_no_credential(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertEqual(self.config["base_url"], "https://app.hex.tech/api/v1")
    self.assertEqual(self.config["token"], "${HEX_TOKEN}")
    secrets = redaction.secret_texts(self.recipe, hex_profile.HexProfile())
    self.assertIn("${HEX_TOKEN}", secrets)
    self.assertNotIn("acme-hex", secrets)

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn(
        "A recipe tells the extractor how to reach a Hex workspace", self.text
    )

  def test_golden_test_uses_the_settings_of_the_template(self):
    fixture = _recipe()["source"]["config"]

    for setting in (
        *profiles_pkg.by_source_type()["hex"].recipe_settings,
        "workspace_name",
        "workspace_id",
        "base_url",
        "include_context_documents",
        "patch_metadata",
        "include_lineage",
        "include_run_history",
        "stateful_ingestion",
    ):
      with self.subTest(setting=setting):
        self.assertEqual(fixture[setting], self.config[setting])


if __name__ == "__main__":
  unittest.main()
