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

"""Tests of the Cube profile.

The golden test converts extractor output that was recorded from a real Cube
deployment with four cubes and two views, and compares the import file byte
for byte. In the recording, the address of the deployment and the name of the
instance are replaced with example values; nothing else is changed.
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
from kc_connector.categories import bi
from kc_connector.core import errors
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.profiles import cube
from tests import bi_testing
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_CUBE_OUTPUT = testing_support.TESTDATA / "cube" / "datahub_output.json"
_CUBE_GOLDEN = testing_support.TESTDATA / "cube" / "kc_import.golden.jsonl"
_CUBE_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "cube",
        "config": {
            "api_url": "https://cube.example.com/cubejs-api",
            "platform_instance": "acme-cube",
            "stateful_ingestion": {"enabled": False},
        },
    },
}

_INSTANCE = "instance/acme-cube"
_CUBES = ("customers", "order_items", "orders", "products")
_VIEWS = ("executive_reporting", "sales_analytics")
_ORDERS_URN = "urn:li:dataset:(urn:li:dataPlatform:cube,acme-cube.orders,PROD)"
_CUSTOMERS_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:cube,acme-cube.customers,PROD)"
)
_DEPLOYMENT_URN = "urn:li:container:f9fd4ed984213de839ab1c5b5393287e"


def _dataset(name: str) -> str:
  return f"{_INSTANCE}/datasets/{name}"


def _cube_recipe() -> dict[str, Any]:
  return copy.deepcopy(dict(_CUBE_RECIPE))


def _records() -> list[dict[str, Any]]:
  return testing_support.records_of(_CUBE_OUTPUT)


def _run(records) -> bi_testing.Result:
  return bi_testing.run(_CUBE_RECIPE, records)


def _record(records, urn: str, name: str, aspect: dict[str, Any]):
  """Returns a record of one aspect of an entity, of the run of the records."""
  return testing_support.record(
      urn, name, aspect, run_id=records[0]["systemMetadata"]["runId"]
  )


def _custom(records, urn: str = _ORDERS_URN) -> dict[str, str]:
  """Returns the extractor's properties of a dataset, to change them."""
  return bi_testing.aspect(records, urn, "datasetProperties")[
      "customProperties"
  ]


def _refusal(test: unittest.TestCase, records, recipe=None) -> str:
  """Returns the details of the refusal of a run."""
  with test.assertRaises(errors.RefusalError) as refused:
    bi_testing.run(recipe or _CUBE_RECIPE, records)
  return "\n".join(refused.exception.details)


class CubeGoldenTest(unittest.TestCase):

  def test_import_file_equals_the_golden_file(self):
    written = _run(_records()).written

    self.assertEqual(written, _CUBE_GOLDEN.read_bytes())


class CubeProfileTest(unittest.TestCase):

  def test_cubes_and_views_are_datasets_under_the_deployment(self):
    result = _run(_records())

    self.assertCountEqual(
        result.entries,
        [_INSTANCE] + [_dataset(name) for name in _CUBES + _VIEWS],
    )
    self.assertIsNone(bi_testing.parent(result.entries[_INSTANCE]))
    for name, native_type in (("orders", "CUBE"), ("sales_analytics", "VIEW")):
      with self.subTest(name=name):
        entry = result.entries[_dataset(name)]
        self.assertEqual(bi_testing.parent(entry), _INSTANCE)
        self.assertEqual(bi_testing.ancestors(entry), [_INSTANCE])
        self.assertEqual(
            result.aspects(_dataset(name))[bi_testing.PROPERTIES]["nativeType"],
            native_type,
        )
    self.assertIn(
        "left out by a rule of the profile: 1 x container that stands for the"
        " deployment",
        result.lines,
    )

  def test_names_and_fully_qualified_names(self):
    entries = _run(_records()).entries

    orders = entries[_dataset("orders")]
    self.assertEqual(orders["entrySource"]["system"], "CUBE")
    self.assertEqual(orders["entrySource"]["displayName"], "Orders")
    self.assertEqual(
        orders["entrySource"]["resource"],
        "projects/example-project/instances/acme-cube/datasets/Orders",
    )
    self.assertEqual(
        orders["fullyQualifiedName"], "cube:dataset:acme-cube.orders"
    )
    self.assertEqual(
        entries[_INSTANCE]["fullyQualifiedName"],
        "cube:acme-cube",
    )

  def test_cube_has_its_file_its_segments_its_joins_and_its_counts(self):
    aspects = _run(_records()).aspects(_dataset("orders"))

    self.assertEqual(
        aspects[bi_testing.PROPERTIES]["properties"],
        {
            "file_name": "cubes/orders.yml",
            "segments": "completed",
            "join_customers": "belongsTo",
            "schema_fields_omitted": "0",
        },
    )
    self.assertEqual(
        aspects[bi_testing.DATASET_MODEL],
        {"measureCount": 1, "dimensionCount": 4},
    )

  def test_member_is_a_measure_or_a_dimension(self):
    fields = _run(_records()).aspects(_dataset("orders"))[bi_testing.SCHEMA][
        "fields"
    ]

    self.assertEqual(
        [(field["name"], field["semantic"]) for field in fields[:2]],
        [("order_count", "MEASURE"), ("order_timestamp", "DIMENSION")],
    )
    self.assertEqual(fields[0]["dataType"], "measure (countDistinct)")
    self.assertNotIn("mode", fields[0])

  def test_links_are_from_views_to_cubes_and_from_cubes_to_joined_cubes(self):
    links = _run(_records()).links

    self.assertCountEqual(
        links,
        [
            (_dataset("executive_reporting"), _dataset("customers")),
            (_dataset("executive_reporting"), _dataset("orders")),
            (_dataset("sales_analytics"), _dataset("customers")),
            (_dataset("sales_analytics"), _dataset("order_items")),
            (_dataset("sales_analytics"), _dataset("orders")),
            (_dataset("sales_analytics"), _dataset("products")),
            (_dataset("order_items"), _dataset("orders")),
            (_dataset("order_items"), _dataset("products")),
            (_dataset("orders"), _dataset("customers")),
        ],
    )

  def test_definition_of_a_view_is_never_written(self):
    written = _run(_records()).written.decode("utf-8")

    self.assertNotIn("includes:", written)

  def test_view_has_its_folders_as_one_property(self):
    properties = _run(_records()).aspects(_dataset("sales_analytics"))[
        bi_testing.PROPERTIES
    ]["properties"]

    self.assertEqual(
        json.loads(properties["view_folders"]),
        {
            "Revenue": "gross_revenue, net_revenue, line_net_amount",
            "Q4 Regional": "region, segment, order_timestamp",
        },
    )

  def test_run_owns_only_the_entry_types_of_an_instance_and_a_dataset(self):
    self.assertEqual(
        [
            level.name
            for level in bi.MAPPING.active_levels(cube.CubeProfile.levels)
        ],
        [bi.INSTANCE, bi.DATASET],
    )

  def test_counts_that_are_no_numbers_are_left_out(self):
    for measures, dimensions, expected in (
        ("3", None, {"measureCount": 3}),
        (None, "0", {"dimensionCount": 0}),
        ("many", "-1", None),
        ("", "1.5", None),
        ("\u0663", "\uff12", None),
        (None, None, None),
    ):
      with self.subTest(measures=measures, dimensions=dimensions):
        records = _records()
        custom = _custom(records)
        for name, value in (("measures", measures), ("dimensions", dimensions)):
          if value is None:
            del custom[name]
          else:
            custom[name] = value

        aspects = _run(records).aspects(_dataset("orders"))

        self.assertEqual(aspects.get(bi_testing.DATASET_MODEL), expected)

  def test_external_url_is_sanitized_and_unsafe_schemes_are_dropped(self):
    for raw, expected in (
        (
            "https://cube.example.com/cubes/orders",
            "https://cube.example.com/cubes/orders",
        ),
        (
            "https://user:pass@cube.example.com/cubes/orders",
            "https://cube.example.com/cubes/orders",
        ),
        ("javascript:alert(1)", None),
    ):
      with self.subTest(raw=raw):
        records = _records()
        bi_testing.aspect(records, _ORDERS_URN, "datasetProperties")[
            "externalUrl"
        ] = raw

        properties = _run(records).aspects(_dataset("orders"))[
            bi_testing.PROPERTIES
        ]["properties"]

        self.assertEqual(properties.get("externalUrl"), expected)

  def test_bare_join_and_folder_keys_and_empty_join_values_are_ignored(self):
    records = _records()
    orders_custom = _custom(records)
    orders_custom["join."] = "belongsTo"
    orders_custom["folder."] = "order_count"
    orders_custom["join.customers"] = ""
    sales_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:cube,"
        "acme-cube.sales_analytics,PROD)"
    )
    _custom(records, sales_urn)["folder."] = "order_count"

    result = _run(records)
    orders_props = result.aspects(_dataset("orders"))[bi_testing.PROPERTIES][
        "properties"
    ]
    sales_props = result.aspects(_dataset("sales_analytics"))[
        bi_testing.PROPERTIES
    ]["properties"]

    self.assertNotIn("join_", orders_props)
    self.assertNotIn("join_customers", orders_props)
    self.assertNotIn("view_folders", orders_props)
    self.assertNotIn("", json.loads(sales_props["view_folders"]))
    self.assertNotIn((_dataset("orders"), _dataset("customers")), result.links)

  def test_all_omitted_schema_fields_drop_schema_and_report_omitted(self):
    records = _records()
    schema_aspect = bi_testing.aspect(records, _ORDERS_URN, "schemaMetadata")
    sample = copy.deepcopy(schema_aspect["fields"][0])
    schema_aspect["fields"] = [
        {**sample, "fieldPath": ""},
        {**sample, "fieldPath": "@1"},
    ]

    result = _run(records)
    aspects = result.aspects(_dataset("orders"))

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

  def test_owners_and_tags_are_contacts_and_business_tags(self):
    records = _records()
    owners = {"owners": [{"owner": "urn:li:corpuser:ada", "type": "DATAOWNER"}]}
    tags = {"tags": [{"tag": "urn:li:tag:finance"}]}
    records.append(_record(records, _ORDERS_URN, "ownership", owners))
    records.append(_record(records, _ORDERS_URN, "globalTags", tags))

    aspects = _run(records).aspects(_dataset("orders"))

    self.assertEqual(
        aspects[bi_testing.CONTACTS],
        {"identities": [{"role": "owner", "name": "ada"}]},
    )
    self.assertEqual(
        aspects[bi_testing.TAGS],
        {"tags": [{"tagKey": "finance", "tagValue": ""}]},
    )

  def test_what_is_no_cube_of_the_run_is_no_end_of_a_link(self):
    records = _records()
    before = _run(records).links
    custom = _custom(records)
    # A cube that the extractor did not report, and the cube itself.
    custom["join.returns"] = "hasMany"
    custom["join.orders"] = "hasMany"
    upstreams = [
        # A warehouse table.
        {
            "dataset": (
                "urn:li:dataset:(urn:li:dataPlatform:postgres,shop.orders,PROD)"
            ),
            "type": "TRANSFORMED",
        },
        {"dataset": _ORDERS_URN, "type": "TRANSFORMED"},
        {"type": "TRANSFORMED"},
        "not an upstream",
    ]
    records.append(
        _record(
            records, _ORDERS_URN, "upstreamLineage", {"upstreams": upstreams}
        )
    )

    result = _run(records)

    self.assertCountEqual(result.links, before)
    properties = result.aspects(_dataset("orders"))[bi_testing.PROPERTIES][
        "properties"
    ]
    self.assertEqual(properties["join_returns"], "hasMany")

  def test_cube_that_is_joined_and_included_twice_has_one_link(self):
    records = _records()
    upstream = {"dataset": _CUSTOMERS_URN, "type": "TRANSFORMED"}
    records.append(
        _record(
            records,
            _ORDERS_URN,
            "upstreamLineage",
            {"upstreams": [upstream, upstream]},
        )
    )

    links = _run(records).links

    self.assertEqual(
        links.count((_dataset("orders"), _dataset("customers"))), 1
    )

  def test_output_of_another_instance_is_refused(self):
    recipe = _cube_recipe()
    recipe["source"]["config"]["platform_instance"] = "other-cube"

    # The identifiers of the datasets start with another key than the recipe's.
    details = _refusal(self, _records(), recipe)

    self.assertIn(
        f"{_ORDERS_URN}: the dataset is not a cube or a view with a name in"
        " Cube",
        details,
    )

  def test_dataset_that_is_no_cube_or_view_with_a_name_is_refused(self):
    def no_title(records):
      del bi_testing.aspect(records, _ORDERS_URN, "datasetProperties")["name"]

    def labels(*names):
      def change(records):
        bi_testing.aspect(records, _ORDERS_URN, "subTypes")["typeNames"] = list(
            names
        )

      return change

    def no_type(records):
      del _custom(records)["type"]

    for name, change in (
        ("no title", no_title),
        ("no label", labels()),
        ("two labels", labels("Cube", "Semantic Model")),
        ("unknown label", labels("Table")),
        ("unhashable dict label", labels({"name": "Cube"})),
        ("unhashable list label", labels(["Cube"])),
        ("no type", no_type),
    ):
      with self.subTest(name):
        records = _records()
        change(records)

        self.assertIn(
            f"{_ORDERS_URN}: the dataset is not a cube or a view with a name"
            " in Cube",
            _refusal(self, records),
        )

  def test_output_with_two_deployments_is_refused(self):
    records = _records()
    other = "urn:li:container:0123456789abcdef0123456789abcdef"
    records.append(
        _record(records, other, "subTypes", {"typeNames": ["Cube Deployment"]})
    )

    details = _refusal(self, records)

    for urn in (_DEPLOYMENT_URN, other):
      with self.subTest(urn=urn):
        self.assertIn(
            f"{urn}: the output has 2 containers that stand for a deployment;"
            " one run reads one deployment",
            details,
        )

  def test_dataset_whose_label_and_type_disagree_is_refused(self):
    records = _records()
    bi_testing.aspect(records, _ORDERS_URN, "datasetProperties")[
        "customProperties"
    ]["type"] = "view"

    with self.assertRaises(errors.RefusalError) as refused:
      _run(records)

    self.assertIn(
        f"{_ORDERS_URN}: the dataset is not a cube or a view with a name in"
        " Cube",
        "\n".join(refused.exception.details),
    )

  def test_malformed_dataset_urns_are_refused(self):
    prefix = "urn:li:dataset:(urn:li:dataPlatform:cube,acme-cube.orders"
    for bad_urn in (
        f"{prefix},",
        f"{prefix},)",
        f"{prefix}),extra",
        f"{prefix},PROD",
        f"{prefix},PROD)extra)",
        f"{prefix}),PROD)",
        f"{prefix},   )",
    ):
      with self.subTest(bad_urn=bad_urn):
        records = _records()
        for record in records:
          if record.get("entityUrn") == _ORDERS_URN:
            record["entityUrn"] = bad_urn

        self.assertIn(
            f"{bad_urn}: the dataset is not a cube or a view with a name in"
            " Cube",
            _refusal(self, records),
        )

  def test_dataset_outside_the_deployment_is_refused(self):
    records = bi_testing.without(_records(), _ORDERS_URN, "container")

    with self.assertRaises(errors.RefusalError) as refused:
      _run(records)

    self.assertIn(
        f"{_ORDERS_URN}: the dataset is not in the container of the deployment",
        "\n".join(refused.exception.details),
    )

  def test_unhashable_container_is_refused(self):
    for value in ({"urn": _DEPLOYMENT_URN}, [_DEPLOYMENT_URN]):
      with self.subTest(value=value):
        records = _records()
        bi_testing.aspect(records, _ORDERS_URN, "container")[
            "container"
        ] = value

        self.assertIn(
            f"{_ORDERS_URN}: the dataset is not in the container of the"
            " deployment",
            _refusal(self, records),
        )

  def test_container_that_is_no_deployment_is_refused(self):
    records = _records()
    bi_testing.aspect(records, _DEPLOYMENT_URN, "subTypes")["typeNames"] = [
        "Folder"
    ]

    with self.assertRaises(errors.RefusalError) as refused:
      _run(records)

    self.assertIn(
        f"{_DEPLOYMENT_URN}: this entity of type 'container' is not known",
        "\n".join(refused.exception.details),
    )

  def test_partial_extraction_flags_omitted_or_true_are_accepted(self):
    all_profiles = profiles.by_source_type()
    flags = (
        "include_cubes",
        "include_views",
        "include_lineage",
        "emit_member_details",
        "tag_measures_and_dimensions",
    )

    checked = recipe_lib.check(_cube_recipe(), all_profiles)
    self.assertEqual(checked.key, "acme-cube")

    recipe = _cube_recipe()
    for flag in flags:
      recipe["source"]["config"][flag] = True
    checked = recipe_lib.check(recipe, all_profiles)
    self.assertEqual(checked.key, "acme-cube")

  def test_partial_extraction_flags_set_to_false_are_refused(self):
    all_profiles = profiles.by_source_type()
    for setting, expected_reason in (
        ("include_cubes", "deletes existing cube entries"),
        ("include_views", "deletes existing view entries"),
        ("include_lineage", "view reference entry links"),
        (
            "emit_member_details",
            "cube join links, join_* properties, and view_folders",
        ),
        ("tag_measures_and_dimensions", "MEASURE/DIMENSION semantics"),
    ):
      with self.subTest(setting=setting):
        recipe = _cube_recipe()
        recipe["source"]["config"][setting] = False

        with self.assertRaises(errors.RefusalError) as refused:
          recipe_lib.check(recipe, all_profiles)

        message = str(refused.exception)
        self.assertIn(f"source.config.{setting}", message)
        self.assertIn(expected_reason, message)

  def test_emit_semantic_model_entities_must_be_false_or_omitted(self):
    all_profiles = profiles.by_source_type()

    checked = recipe_lib.check(_cube_recipe(), all_profiles)
    self.assertEqual(checked.key, "acme-cube")

    false_recipe = _cube_recipe()
    false_recipe["source"]["config"]["emit_semantic_model_entities"] = False
    checked = recipe_lib.check(false_recipe, all_profiles)
    self.assertEqual(checked.key, "acme-cube")

    true_recipe = _cube_recipe()
    true_recipe["source"]["config"]["emit_semantic_model_entities"] = True
    with self.assertRaises(errors.RefusalError) as refused:
      recipe_lib.check(true_recipe, all_profiles)

    message = str(refused.exception)
    self.assertIn("source.config.emit_semantic_model_entities", message)
    self.assertIn("semanticModel and metric entities", message)
    self.assertIn("deletes existing view entries", message)


class CubeRecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "cube.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_the_recipe_check(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertEqual(checked.key, "acme-cube")

  def test_template_sets_every_setting_the_profile_reads(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_has_no_sink_no_transformers_and_no_credential(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertEqual(
        self.config["api_url"], "https://cube.example.com/cubejs-api"
    )
    self.assertEqual(self.config["stateful_ingestion"], {"enabled": False})
    self.assertEqual(self.config["api_token"], "${CUBE_API_TOKEN}")

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn(
        "A recipe tells the extractor how to reach the API of a Cube"
        " deployment",
        self.text,
    )

  def test_golden_test_uses_the_settings_of_the_template(self):
    fixture = _cube_recipe()["source"]["config"]

    for setting in (
        *profiles.by_source_type()["cube"].recipe_settings,
        "api_url",
        "stateful_ingestion",
    ):
      with self.subTest(setting=setting):
        self.assertEqual(fixture[setting], self.config[setting])

  def test_api_token_and_api_url_userinfo_are_redacted(self):
    profile = cube.CubeProfile()
    template_secrets = redaction.secret_texts(self.recipe, profile)
    self.assertIn("${CUBE_API_TOKEN}", template_secrets)
    self.assertNotIn("acme-cube", template_secrets)

    recipe = _cube_recipe()
    uri = "https://cube-user:not-a-real-uri-pw@cube.example.com/cubejs-api"
    recipe["source"]["config"]["api_url"] = uri
    recipe["source"]["config"]["api_token"] = "not-a-real-api-token"

    secrets = redaction.secret_texts(recipe, profile)

    for secret in (
        "not-a-real-api-token",
        uri,
        "cube-user:not-a-real-uri-pw",
        "not-a-real-uri-pw",
    ):
      with self.subTest(secret=secret):
        self.assertIn(secret, secrets)
    self.assertNotIn("acme-cube", secrets)
    redacted = redaction.redact(
        f"auth failed for not-a-real-api-token at {uri}"
        " (password not-a-real-uri-pw)",
        secrets,
    )
    for secret in (
        "not-a-real-api-token",
        "cube-user",
        "not-a-real-uri-pw",
    ):
      self.assertNotIn(secret, redacted)


if __name__ == "__main__":
  unittest.main()
