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

"""Tests of the Superset profile.

The golden test converts extractor output that was recorded from a real
Superset with 6 dashboards, 15 charts and 6 datasets, with acryl-datahub
1.7.0.17, and compares the import file byte for byte. In the recording, the
address of Superset, the name of the instance and the email addresses are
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
from kc_connector.categories import bi
from kc_connector.core import errors
from kc_connector.core import extraction
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.profiles import superset
from tests import bi_testing
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_SUPERSET_OUTPUT = (
    testing_support.TESTDATA / "superset" / "datahub_output.json"
)
_SUPERSET_GOLDEN = (
    testing_support.TESTDATA / "superset" / "kc_import.golden.jsonl"
)
# The settings of the Superset recipe template that the connector reads or
# checks, with the address that the recording has.
_SUPERSET_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "superset",
        "config": {
            "connect_uri": "https://superset.example.com",
            "platform_instance": "acme-superset",
            "ingest_dashboards": True,
            "ingest_charts": True,
            "ingest_datasets": True,
            "stateful_ingestion": {"enabled": False},
        },
    },
}
_INSTANCE = "instance/acme-superset"
_DASHBOARD = f"{_INSTANCE}/dashboards/3"
_DASHBOARD_URN = "urn:li:dashboard:(superset,acme-superset.3)"
_CHART = f"{_INSTANCE}/charts/9"
_CHART_URN = "urn:li:chart:(superset,acme-superset.9)"
_DATASET = f"{_INSTANCE}/datasets/3"
_DATASET_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:superset,"
    "retail_analytics.thelook_ecommerce.Order Items,PROD)"
)
_OTHER_DATASET_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:superset,"
    "retail_analytics.thelook_ecommerce.Orders,PROD)"
)


def _superset_recipe() -> dict[str, Any]:
  return copy.deepcopy(dict(_SUPERSET_RECIPE))


def _superset_records() -> list[dict[str, Any]]:
  return testing_support.records_of(_SUPERSET_OUTPUT)


def _run(records, recipe=None) -> bi_testing.Result:
  return bi_testing.run(recipe or _SUPERSET_RECIPE, records)


def _aspect(records, urn: str, name: str) -> dict[str, Any]:
  """Returns an aspect of an entity that the extractor wrote as a snapshot."""
  for record in records:
    snapshot = record.get("proposedSnapshot")
    if not snapshot:
      continue
    (body,) = snapshot.values()
    if body["urn"] != urn:
      continue
    for aspect in body["aspects"]:
      ((key, value),) = aspect.items()
      if key.rsplit(".", 1)[1] == name:
        return value
  raise AssertionError((urn, name))


def _refusal(test: unittest.TestCase, records, recipe=None) -> str:
  with test.assertRaises(errors.RefusalError) as refused:
    _run(records, recipe)
  return "\n".join(refused.exception.details)


class SupersetGoldenTest(unittest.TestCase):

  def test_import_file_equals_the_golden_file(self):
    written = _run(_superset_records()).written

    self.assertEqual(written, _SUPERSET_GOLDEN.read_bytes())


class SupersetProfileTest(unittest.TestCase):

  def test_every_object_is_under_the_instance_by_its_number(self):
    result = _run(_superset_records())

    self.assertIsNone(bi_testing.parent(result.entries[_INSTANCE]))
    kinds = {}
    for entry_id, entry in result.entries.items():
      if entry_id == _INSTANCE:
        continue
      kind, number = entry_id.removeprefix(f"{_INSTANCE}/").split("/")
      kinds[kind] = kinds.get(kind, 0) + 1
      self.assertTrue(number.isdecimal(), entry_id)
      self.assertEqual(bi_testing.parent(entry), _INSTANCE)
      self.assertEqual(bi_testing.ancestors(entry), [_INSTANCE])
    self.assertEqual(kinds, {"dashboards": 6, "charts": 15, "datasets": 6})

  def test_run_owns_no_folder_entries(self):
    levels = bi.MAPPING.active_levels(superset.SupersetProfile.levels)

    self.assertEqual(
        [level.name for level in levels],
        [bi.INSTANCE, bi.DASHBOARD, bi.CHART, bi.DATASET],
    )

  def test_names_are_shown_and_links_lead_to_superset(self):
    entries = _run(_superset_records()).entries

    self.assertEqual(entries[_INSTANCE]["entrySource"]["system"], "SUPERSET")

    for entry_id, name, resource, external_url, fqn in (
        (
            _DASHBOARD,
            "Sales Overview",
            (
                "projects/example-project/instances/acme-superset"
                "/dashboards/Sales Overview"
            ),
            "https://superset.example.com/superset/dashboard/3/",
            "superset:dashboard:acme-superset.3",
        ),
        (
            _CHART,
            "Total Orders by Status",
            (
                "projects/example-project/instances/acme-superset"
                "/charts/Total Orders by Status"
            ),
            "https://superset.example.com/explore/?slice_id=9",
            "superset:chart:acme-superset.9",
        ),
        (
            _DATASET,
            "Order Items",
            (
                "projects/example-project/instances/acme-superset"
                "/datasets/Order Items"
            ),
            (
                "https://superset.example.com/explore/"
                "?datasource_type=table&datasource_id=3"
            ),
            "superset:dataset:acme-superset.3",
        ),
    ):
      with self.subTest(entry_id=entry_id):
        entry = entries[entry_id]
        self.assertEqual(entry["entrySource"]["system"], "SUPERSET")
        self.assertEqual(entry["entrySource"]["displayName"], name)
        self.assertEqual(entry["entrySource"]["resource"], resource)
        self.assertEqual(
            entry["aspects"][bi_testing.PROPERTIES]["data"]["properties"][
                "externalUrl"
            ],
            external_url,
        )
        self.assertEqual(entry["fullyQualifiedName"], fqn)

  def test_dashboard_has_its_owner_its_tags_and_its_certification(self):
    aspects = _run(_superset_records()).aspects(_DASHBOARD)

    self.assertEqual(
        aspects[bi_testing.CONTACTS],
        {
            "identities": [{
                "role": "owner",
                "name": "analytics.owner@example.com",
                "id": "analytics.owner@example.com",
            }]
        },
    )
    self.assertEqual(
        aspects[bi_testing.TAGS],
        {"tags": [{"tagKey": "sales", "tagValue": ""}]},
    )
    self.assertEqual(
        aspects[bi_testing.CERTIFICATION],
        {
            "certified": True,
            "certifiedBy": "Analytics Owner",
            "note": "Certified for the theLook eCommerce evaluation round.",
        },
    )
    self.assertEqual(
        aspects[bi_testing.PROPERTIES]["properties"],
        {
            "status": "published",
            "externalUrl": "https://superset.example.com/superset/dashboard/3/",
        },
    )

  def test_dashboard_that_is_not_certified_says_so(self):
    aspects = _run(_superset_records()).aspects(f"{_INSTANCE}/dashboards/2")

    self.assertEqual(aspects[bi_testing.CERTIFICATION], {"certified": False})

  def test_stringified_none_status_and_certification_fields_are_omitted(self):
    records = _superset_records()
    custom = _aspect(records, _DASHBOARD_URN, "DashboardInfo")[
        "customProperties"
    ]
    custom["Status"] = "None"
    custom["CertificationDetails"] = "None"

    aspects = _run(records).aspects(_DASHBOARD)

    self.assertEqual(
        aspects[bi_testing.PROPERTIES]["properties"],
        {"externalUrl": "https://superset.example.com/superset/dashboard/3/"},
    )
    self.assertEqual(
        aspects[bi_testing.CERTIFICATION],
        {"certified": True, "certifiedBy": "Analytics Owner"},
    )

  def test_uncertified_dashboard_omits_certified_by_and_note(self):
    for certified_by in ("None", "Analytics Owner"):
      with self.subTest(certified_by=certified_by):
        records = _superset_records()
        custom = _aspect(records, _DASHBOARD_URN, "DashboardInfo")[
            "customProperties"
        ]
        custom["IsCertified"] = "false"
        custom["CertifiedBy"] = certified_by
        custom["CertificationDetails"] = "None"

        aspects = _run(records).aspects(_DASHBOARD)

        self.assertEqual(
            aspects[bi_testing.CERTIFICATION], {"certified": False}
        )

  def test_dashboard_without_a_certification_fact_has_no_such_aspect(self):
    for value in (None, "", "yes"):
      with self.subTest(value=value):
        records = _superset_records()
        custom = _aspect(records, _DASHBOARD_URN, "DashboardInfo")[
            "customProperties"
        ]
        if value is None:
          del custom["IsCertified"]
        else:
          custom["IsCertified"] = value

        aspects = _run(records).aspects(_DASHBOARD)

        self.assertNotIn(bi_testing.CERTIFICATION, aspects)

  def test_chart_has_its_type_its_measures_and_its_dimensions(self):
    aspects = _run(_superset_records()).aspects(_CHART)

    self.assertEqual(
        aspects[bi_testing.CHART],
        {
            "chartType": "PIE",
            "measures": [{"name": "total_orders"}],
            "dimensions": [{"name": "status"}],
        },
    )

  def test_ad_hoc_sql_dimensions_are_omitted_from_chart_aspect(self):
    records = _superset_records()
    _aspect(records, _CHART_URN, "ChartInfo")["customProperties"][
        "Dimensions"
    ] = (
        "region, {'expressionType': 'SQL', 'sqlExpression': \"CASE WHEN"
        " country = 'US' THEN 'Domestic' ELSE 'Intl' END\", 'label': ''},"
        " status, CASE WHEN x > 1 THEN 'a' END_custom_label"
    )

    result = _run(records)

    self.assertEqual(
        result.aspects(_CHART)[bi_testing.CHART]["dimensions"],
        [{"name": "region"}, {"name": "status"}],
    )
    written = result.written.decode("utf-8")
    self.assertNotIn("expressionType", written)
    self.assertNotIn("sqlExpression", written)
    self.assertNotIn("_custom_label", written)

  def test_ad_hoc_sql_dimensions_with_commas_do_not_leak_fragments(self):
    cases = (
        "region, COALESCE(a, b)_custom_label, country",
        (
            "region, CASE WHEN x IN ('secret_client', 'other') THEN 'vip'"
            " END_custom_label, country"
        ),
        (
            "region, CASE WHEN x = 'secret, value' THEN 'vip'"
            " END_custom_label, country"
        ),
        (
            "region, CASE WHEN col = N'secret, value' THEN 'vip'"
            " END_custom_label, country"
        ),
        (
            "region, CASE WHEN col = E'secret, value' THEN 'vip'"
            " END_custom_label, country"
        ),
        (
            r"region, CASE WHEN col = 'it\'s, secret' THEN 'vip'"
            " END_custom_label, country"
        ),
        (
            r"region, CASE WHEN col = 'a, \'b' THEN 1"
            " END_custom_label, country"
        ),
        (
            r"region, CASE WHEN path = 'C:\' AND tier = 'secret, vip'"
            " THEN 1 END_custom_label, country"
        ),
        (
            r"region, CASE WHEN path = 'C:\dir, sub\' THEN 1"
            " END_custom_label, country"
        ),
        (
            r"region, CASE WHEN path = r'C:\' AND tier = 'secret, vip'"
            " THEN 1 END_custom_label, country"
        ),
        (
            r"region, CASE WHEN path = 'C:\' AND col = 'O''Brien, Jr.'"
            " THEN 1 END_custom_label, country"
        ),
        r"region, REGEXP_CONTAINS(x, r'\d+, \w+')_custom_label, country",
        r"region, REGEXP_EXTRACT(col, r'a), b')_custom_label, country",
        "region, COALESCE(a, b) + COALESCE(c, d)_custom_label, country",
        (
            "region, COALESCE(a, b)_custom_label,"
            " COALESCE(c, d)_custom_label, country"
        ),
        "region, CASE WHEN x = 'a, {b' THEN 1 END_custom_label, country",
        (
            'region, CASE WHEN payload = \'{"x": [{"a": 1}, {"b": 2},'
            ' {"c": 3}]}\' THEN \'vip\' END_custom_label, country'
        ),
        (
            "region, CASE WHEN x = 'secret, {a}, c' THEN 'vip'"
            " END_custom_label, country"
        ),
        (
            'region, CASE WHEN x = \'secret, {"k": "v"}, end\' THEN 1'
            " END_custom_label, country"
        ),
        "region, CASE WHEN x = 'secret, val'THEN 1 END_custom_label, country",
        'region, CASE WHEN x = "secret, val"THEN 1 END_custom_label, country',
        (
            r"region, CASE WHEN x = 'it\'s, secret'THEN 1"
            " END_custom_label, country"
        ),
        (
            "region, CASE WHEN x = 'a, b'THEN'd'ELSE'c'"
            "END_custom_label, country"
        ),
        (
            r"region, CASE WHEN path = 'C:\'AND tier = 'secret, vip'"
            "THEN 1 END_custom_label, country"
        ),
        "region, `col, secret`_custom_label, country",
        "region, `col``s, secret`_custom_label, country",
        "region, `col, secret`AS alias_custom_label, country",
        (
            "region, CASE WHEN `col, secret` = 'val, secret'"
            " THEN 1 END_custom_label, country"
        ),
        "region, Customer's Revenue_custom_label, country",
        "region, Sales (USD_custom_label, country",
    )
    for dimensions in cases:
      with self.subTest(dimensions=dimensions):
        records = _superset_records()
        _aspect(records, _CHART_URN, "ChartInfo")["customProperties"][
            "Dimensions"
        ] = dimensions

        result = _run(records)

        self.assertEqual(
            result.aspects(_CHART)[bi_testing.CHART]["dimensions"],
            [{"name": "region"}, {"name": "country"}],
        )
        written = result.written.decode("utf-8")
        self.assertNotIn("COALESCE", written)
        self.assertNotIn("REGEXP_", written)
        self.assertNotIn("secret_client", written)
        self.assertNotIn("secret, value", written)
        self.assertNotIn("secret, vip", written)
        self.assertNotIn("payload", written)
        self.assertNotIn("O''Brien", written)
        self.assertNotIn("Customer's Revenue", written)
        self.assertNotIn("_custom_label", written)

  def test_dict_repr_with_custom_label_and_nested_invalid_braces(self):
    self.assertEqual(
        superset._clean_dimensions(  # pylint: disable=protected-access
            "{'a': 'x_custom_label, y'}, region"
        ),
        "region",
    )
    self.assertEqual(
        superset._clean_dimensions(  # pylint: disable=protected-access
            "{a, {'k': 'v'}, b}bad, region"
        ),
        "b}bad, region",
    )
    self.assertEqual(
        superset._clean_dimensions(  # pylint: disable=protected-access
            "{a, {b, c}d, e}, region"
        ),
        "region",
    )
    nested_invalid = "{a, " * 2000 + "}x, " * 2000 + "region"
    self.assertEqual(
        superset._clean_dimensions(  # pylint: disable=protected-access
            nested_invalid
        ),
        ", ".join(["}x"] * 2000 + ["region"]),
    )
    nested_tail = "{a, " * 1000 + "x, " * 1000 + "}" * 1000 + "bad, region"
    self.assertEqual(
        superset._clean_dimensions(  # pylint: disable=protected-access
            nested_tail
        ),
        ", ".join(["x"] * 1000 + ["}" * 1000 + "bad", "region"]),
    )
    escaped_parity = "{" + "'a, " + r"{a, \'b, " * 800 + "region"
    self.assertEqual(
        superset._clean_dimensions(  # pylint: disable=protected-access
            escaped_parity
        ),
        ", ".join([r"\'b"] * 800 + ["region"]),
    )
    escaped_then_invalid = (
        "{"
        + "'a, "
        + r"{a, \'b, " * 400
        + "'"
        + "{x, " * 400
        + "}bad, " * 400
        + "region"
    )
    self.assertEqual(
        superset._clean_dimensions(  # pylint: disable=protected-access
            escaped_then_invalid
        ),
        ", ".join([r"\'b"] * 400 + ["'{x"] + ["}bad"] * 400 + ["region"]),
    )
    repeated_escaped_open = ", ".join([r"{'\'"] * 2000 + ["region"])
    self.assertEqual(
        superset._clean_dimensions(  # pylint: disable=protected-access
            repeated_escaped_open
        ),
        "region",
    )
    repeated_escaped_close = ", ".join(
        [r"{'\'"] * 1000 + ["'}x"] * 1000 + ["region"]
    )
    self.assertEqual(
        superset._clean_dimensions(  # pylint: disable=protected-access
            repeated_escaped_close
        ),
        ", ".join(["'}x"] * 1000 + ["region"]),
    )

  def test_plain_backtick_dimensions_are_preserved(self):
    for dimensions, expected in (
        ("region, `my_col`", "region, `my_col`"),
        ("`a, b`", "`a, b`"),
        ("region, `col, secret`_custom_label", "region"),
    ):
      with self.subTest(dimensions=dimensions):
        self.assertEqual(
            superset._clean_dimensions(  # pylint: disable=protected-access
                dimensions
            ),
            expected,
        )

  def test_prefix_like_contractions_before_sql_do_not_leak_or_drop_plain_names(
      self,
  ):
    prefix_names = (
        "n'a",
        "r's",
        "b'day",
        "e'mail",
        "x'y",
        "br's",
        "rb's",
        "N's",
        "R's",
    )
    cases = [
        (
            f"{name}, CASE WHEN x = 'secret, val' THEN 1 END_custom_label",
            [{"name": name}],
        )
        for name in prefix_names
    ]
    cases.extend([
        (
            "n'a, CASE WHEN col = N'secret, value' THEN 'vip'"
            " END_custom_label, r's",
            [{"name": "n'a"}, {"name": "r's"}],
        ),
        (
            "n'a, N'secret, val'_custom_label, country",
            [{"name": "n'a"}, {"name": "country"}],
        ),
        (
            "n'a, region, CASE WHEN x = 'val' THEN 1 END_custom_label",
            [{"name": "n'a"}, {"name": "region"}],
        ),
        (
            r"n'a, CASE WHEN path = 'C:\' AND tier = 'secret, vip'"
            " THEN 1 END_custom_label, country",
            [{"name": "n'a"}, {"name": "country"}],
        ),
        (
            "CASE WHEN x = 'secret, val' THEN 1 END_custom_label, n'a",
            [{"name": "n'a"}],
        ),
        (
            "o'brien, CASE WHEN x = 'secret, val'THEN 1 END_custom_label",
            [{"name": "o'brien"}],
        ),
        (
            "n'a, CASE WHEN x = 'secret, val'THEN 1 END_custom_label",
            [{"name": "n'a"}],
        ),
        (
            r"n'a, CASE WHEN path = 'C:\'AND tier = 'secret, vip'"
            "THEN 1 END_custom_label, country",
            [{"name": "n'a"}, {"name": "country"}],
        ),
        (
            "n'a, Customer's Revenue_custom_label, country",
            [{"name": "n'a"}, {"name": "country"}],
        ),
        (
            "o'brien_custom_label, region",
            [{"name": "region"}],
        ),
    ])
    for dimensions, expected in cases:
      with self.subTest(dimensions=dimensions):
        records = _superset_records()
        _aspect(records, _CHART_URN, "ChartInfo")["customProperties"][
            "Dimensions"
        ] = dimensions

        result = _run(records)

        self.assertEqual(
            result.aspects(_CHART)[bi_testing.CHART]["dimensions"], expected
        )
        written = result.written.decode("utf-8")
        self.assertNotIn("CASE WHEN", written)
        self.assertNotIn("secret", written)
        self.assertNotIn("_custom_label", written)

  def test_cross_token_brackets_and_quotes_do_not_leak_sql(self):
    cases = (
        (
            (
                "bad{name, {'expressionType': 'SQL', 'sqlExpression':"
                " 'SELECT secret', 'label': ''}, good}name, region"
            ),
            [{"name": "bad{name"}, {"name": "good}name"}, {"name": "region"}],
        ),
        (
            "bad(name, COALESCE(a, b)_custom_label, good)name, region",
            [{"name": "bad(name"}, {"name": "good)name"}, {"name": "region"}],
        ),
        (
            (
                'pipe_2", CASE WHEN x = "secret, val" THEN \'vip\''
                " END_custom_label, region"
            ),
            [{"name": 'pipe_2"'}, {"name": "region"}],
        ),
        (
            (
                "foo (bar)'s, CASE WHEN x = 'secret, val' THEN 'vip'"
                " END_custom_label, region"
            ),
            [{"name": "foo (bar)'s"}, {"name": "region"}],
        ),
        (
            (
                'bad "quote, CASE WHEN x = "secret, val" THEN \'vip\''
                " END_custom_label, region"
            ),
            [{"name": 'bad "quote'}, {"name": "region"}],
        ),
    )
    for dimensions, expected in cases:
      with self.subTest(dimensions=dimensions):
        records = _superset_records()
        _aspect(records, _CHART_URN, "ChartInfo")["customProperties"][
            "Dimensions"
        ] = dimensions

        result = _run(records)

        self.assertEqual(
            result.aspects(_CHART)[bi_testing.CHART]["dimensions"], expected
        )
        written = result.written.decode("utf-8")
        self.assertNotIn("SELECT secret", written)
        self.assertNotIn("secret", written)
        self.assertNotIn("COALESCE", written)
        self.assertNotIn("_custom_label", written)

  def test_unmatched_open_brace_does_not_swallow_following_dimensions(self):
    cases = (
        ("bad{name, region", [{"name": "bad{name"}, {"name": "region"}]),
        (
            "bad{name, {'expressionType': 'SQL', 'label': ''}, region",
            [{"name": "bad{name"}, {"name": "region"}],
        ),
    )
    for dimensions, expected in cases:
      with self.subTest(dimensions=dimensions):
        records = _superset_records()
        _aspect(records, _CHART_URN, "ChartInfo")["customProperties"][
            "Dimensions"
        ] = dimensions

        aspects = _run(records).aspects(_CHART)

        self.assertEqual(aspects[bi_testing.CHART]["dimensions"], expected)

  def test_apostrophe_in_plain_dimension_does_not_swallow_following_dimensions(
      self,
  ):
    records = _superset_records()
    _aspect(records, _CHART_URN, "ChartInfo")["customProperties"][
        "Dimensions"
    ] = "user's_region, owner's_country, O'Brien, col_n's, status"

    aspects = _run(records).aspects(_CHART)

    self.assertEqual(
        aspects[bi_testing.CHART]["dimensions"],
        [
            {"name": "user's_region"},
            {"name": "owner's_country"},
            {"name": "O'Brien"},
            {"name": "col_n's"},
            {"name": "status"},
        ],
    )

  def test_chart_with_only_dict_repr_dimension_omits_dimensions(self):
    records = _superset_records()
    _aspect(records, _CHART_URN, "ChartInfo")["customProperties"][
        "Dimensions"
    ] = "{'expressionType': 'SQL', 'sqlExpression': 'COUNT(*)', 'label': ''}"

    aspects = _run(records).aspects(_CHART)

    self.assertNotIn("dimensions", aspects[bi_testing.CHART])

  def test_filters_of_a_chart_are_not_imported(self):
    records = _superset_records()
    _aspect(records, _CHART_URN, "ChartInfo")["customProperties"][
        "Filters"
    ] = "status = Complete"

    result = _run(records)

    self.assertEqual(
        result.aspects(_CHART)[bi_testing.PROPERTIES]["properties"],
        {"externalUrl": "https://superset.example.com/explore/?slice_id=9"},
    )
    self.assertNotIn("status = Complete", result.written.decode("utf-8"))

  def test_external_url_takes_precedence_over_dashboard_and_chart_url(self):
    records = _superset_records()
    _aspect(records, _DASHBOARD_URN, "DashboardInfo")[
        "externalUrl"
    ] = "https://portal.example.com/dashboards/3"
    _aspect(records, _CHART_URN, "ChartInfo")[
        "externalUrl"
    ] = "https://portal.example.com/charts/9"

    result = _run(records)

    self.assertEqual(
        result.aspects(_DASHBOARD)[bi_testing.PROPERTIES]["properties"][
            "externalUrl"
        ],
        "https://portal.example.com/dashboards/3",
    )
    self.assertEqual(
        result.aspects(_CHART)[bi_testing.PROPERTIES]["properties"][
            "externalUrl"
        ],
        "https://portal.example.com/charts/9",
    )

  def test_urls_are_sanitized_before_becoming_properties(self):
    records = _superset_records()
    _aspect(records, _DASHBOARD_URN, "DashboardInfo")[
        "externalUrl"
    ] = "javascript:alert(1)"
    _aspect(records, _DASHBOARD_URN, "DashboardInfo")[
        "dashboardUrl"
    ] = "https://user:secret@superset.example.com/superset/dashboard/3/"
    _aspect(records, _CHART_URN, "ChartInfo")[
        "externalUrl"
    ] = "javascript:alert(1)"
    _aspect(records, _CHART_URN, "ChartInfo")[
        "chartUrl"
    ] = "https://user:secret@superset.example.com/explore/?slice_id=9"
    _aspect(records, _DATASET_URN, "DatasetProperties")[
        "externalUrl"
    ] = "https://user:secret@superset.example.com/explore/?datasource_id=3"

    result = _run(records)

    self.assertEqual(
        result.aspects(_DASHBOARD)[bi_testing.PROPERTIES]["properties"][
            "externalUrl"
        ],
        "https://superset.example.com/superset/dashboard/3/",
    )
    self.assertEqual(
        result.aspects(_CHART)[bi_testing.PROPERTIES]["properties"][
            "externalUrl"
        ],
        "https://superset.example.com/explore/?slice_id=9",
    )
    self.assertEqual(
        result.aspects(_DATASET)[bi_testing.PROPERTIES]["properties"][
            "externalUrl"
        ],
        "https://superset.example.com/explore/?datasource_id=3",
    )
    self.assertNotIn("secret", result.written.decode("utf-8"))
    self.assertNotIn("javascript:", result.written.decode("utf-8"))

  def test_dataset_has_its_fields_and_where_superset_reads_it(self):
    aspects = _run(_superset_records()).aspects(_DATASET)

    properties = aspects[bi_testing.PROPERTIES]
    self.assertEqual(properties["nativeType"], "VIRTUAL_DATASET")
    self.assertEqual(
        properties["properties"]["qualified_name"],
        "retail_analytics.thelook_ecommerce.Order Items",
    )
    fields = aspects[bi_testing.SCHEMA]["fields"]
    self.assertEqual(len(fields), 28)
    self.assertEqual(
        fields[5],
        {
            "name": "status",
            "dataType": "STRING",
            "metadataType": "STRING",
            "description": (
                "Fulfilment status of the item, for example Complete, Shipped,"
                " Cancelled or Returned."
            ),
        },
    )

  def test_dataset_with_all_fields_omitted_reports_paths_and_summary(self):
    records = _superset_records()
    _aspect(records, _DATASET_URN, "SchemaMetadata")["fields"] = [
        {
            "fieldPath": "",
            "type": {"type": {"com.linkedin.schema.StringType": {}}},
        },
        {
            "fieldPath": "@1",
            "type": {"type": {"com.linkedin.schema.StringType": {}}},
        },
    ]

    result = _run(records)

    aspects = result.aspects(_DATASET)
    self.assertNotIn(bi_testing.SCHEMA, aspects)
    self.assertEqual(
        aspects[bi_testing.PROPERTIES]["properties"]["schema_fields_omitted"],
        "2 (, @1)",
    )
    self.assertIn(
        "schema fields left out, because Knowledge Catalog rejects their"
        " names or takes no more than 10,000 fields in one schema: 2",
        result.lines,
    )

  def test_dataset_without_the_extractors_tag_is_a_plain_dataset(self):
    records = _superset_records()
    _aspect(records, _DATASET_URN, "GlobalTags")["tags"] = []

    aspects = _run(records).aspects(_DATASET)

    self.assertEqual(aspects[bi_testing.PROPERTIES]["nativeType"], "DATASET")

  def test_tag_that_the_extractor_makes_is_no_business_tag(self):
    result = _run(_superset_records())

    self.assertNotIn(bi_testing.TAGS, result.aspects(_DATASET))
    self.assertNotIn("superset:virtual", result.written.decode("utf-8"))
    self.assertIn(
        "left out by a rule of the profile: 11 x tag, written on the objects"
        " that have it",
        result.lines,
    )

  def test_mixed_user_and_extractor_tags(self):
    records = _superset_records()
    _aspect(records, _DATASET_URN, "GlobalTags")["tags"] = [
        {"tag": "urn:li:tag:superset%3Avirtual"},
        {"tag": "urn:li:tag:finance"},
    ]
    _aspect(records, _OTHER_DATASET_URN, "GlobalTags")["tags"] = [
        {"tag": "urn:li:tag:superset:certified"},
        {"tag": "urn:li:tag:sales"},
    ]

    result = _run(records)

    virtual = result.aspects(_DATASET)
    self.assertEqual(
        virtual[bi_testing.PROPERTIES]["nativeType"], "VIRTUAL_DATASET"
    )
    self.assertEqual(
        virtual[bi_testing.TAGS],
        {"tags": [{"tagKey": "finance", "tagValue": ""}]},
    )
    plain = result.aspects(f"{_INSTANCE}/datasets/4")
    self.assertEqual(plain[bi_testing.PROPERTIES]["nativeType"], "DATASET")
    self.assertEqual(
        plain[bi_testing.TAGS],
        {"tags": [{"tagKey": "sales", "tagValue": ""}]},
    )
    self.assertNotIn("superset:virtual", result.written.decode("utf-8"))
    self.assertNotIn("superset:certified", result.written.decode("utf-8"))

  def test_links_are_from_dashboards_to_charts_and_from_charts_to_datasets(
      self,
  ):
    links = _run(_superset_records()).links

    self.assertEqual(len(links), 30)
    self.assertIn((_DASHBOARD, _CHART), links)
    self.assertIn((_CHART, f"{_INSTANCE}/datasets/4"), links)
    self.assertEqual(
        sum(1 for source, _ in links if "/dashboards/" in source), 15
    )

  def test_missing_layout_of_a_dashboard_does_not_stop_the_run(self):
    warning = extraction.LogEntry(
        "Missing position_json",
        "Dashboard detail returned no position_json.",
        ('{"dashboard_id": 3}',),
    )

    lines = bi_testing.run(
        _SUPERSET_RECIPE, _superset_records(), warnings=[warning]
    ).lines

    self.assertTrue(
        any("Missing position_json" in line for line in lines), lines
    )

  def test_recipe_rules_refuse_disabled_or_missing_ingest_flags(self):
    cases = (
        ("ingest_datasets", None),
        ("ingest_datasets", False),
        ("ingest_dashboards", False),
        ("ingest_charts", False),
    )
    for setting, value in cases:
      with self.subTest(setting=setting, value=value):
        recipe = _superset_recipe()
        if value is None:
          del recipe["source"]["config"][setting]
        else:
          recipe["source"]["config"][setting] = value

        with self.assertRaisesRegex(errors.RefusalError, setting):
          _run(_superset_records(), recipe)

  def test_output_of_another_instance_is_refused(self):
    recipe = _superset_recipe()
    recipe["source"]["config"]["platform_instance"] = "other-superset"

    details = _refusal(self, _superset_records(), recipe)

    self.assertIn(
        f"{_CHART_URN}: the chart has no ID of this instance or no title in"
        " Superset",
        details,
    )
    self.assertIn(
        f"{_DASHBOARD_URN}: the dashboard has no ID of this instance or no"
        " title in Superset",
        details,
    )

  def test_object_without_a_title_is_refused(self):
    for urn, aspect, field, message in (
        (_DASHBOARD_URN, "DashboardInfo", "title", "the dashboard has no ID"),
        (_CHART_URN, "ChartInfo", "title", "the chart has no ID"),
        (_DATASET_URN, "DatasetProperties", "name", "the dataset is not a"),
    ):
      with self.subTest(urn=urn):
        records = _superset_records()
        _aspect(records, urn, aspect)[field] = ""

        self.assertIn(f"{urn}: {message}", _refusal(self, records))

  def test_dataset_with_datasource_id_first_or_with_fragment_is_accepted(self):
    for url in (
        (
            "https://superset.example.com/explore/"
            "?datasource_id=3&datasource_type=table"
        ),
        "https://superset.example.com/explore/?datasource_id=3#chart",
    ):
      with self.subTest(url=url):
        records = _superset_records()
        _aspect(records, _DATASET_URN, "DatasetProperties")[
            "externalUrl"
        ] = url

        entries = _run(records).entries

        self.assertIn(_DATASET, entries)

  def test_non_superset_dataset_urn_is_refused(self):
    records = _superset_records()
    table = (
        "urn:li:dataset:(urn:li:dataPlatform:postgres,shop.public.orders,PROD)"
    )
    records.append(
        testing_support.record(
            table,
            "datasetProperties",
            {
                "name": "orders",
                "externalUrl": (
                    "https://superset.example.com/explore/?datasource_id=99"
                ),
            },
            run_id=records[0]["systemMetadata"]["runId"],
        )
    )

    self.assertIn(
        f"{table}: the dataset is not a Superset dataset with a name and with"
        " its number in its link to Superset",
        _refusal(self, records),
    )

  def test_dataset_without_its_number_in_its_link_is_refused(self):
    for url in (
        None,
        "https://superset.example.com/explore/",
        "https://superset.example.com/explore/?other_datasource_id=3",
        "https://superset.example.com/explore/?datasource_id=3abc",
        "https://superset.example.com/explore/?datasource_id=\u0663",
        "https://superset.example.com/explore/?datasource_id=3&datasource_id=4",
        "https://superset.example.com/explore/?datasource_id=3&datasource_id=",
        "https://superset.example.com/explore/#?datasource_id=3",
        "https://[::1/?datasource_id=3",
        "javascript:alert(1)?datasource_id=3",
    ):
      with self.subTest(url=url):
        records = _superset_records()
        info = _aspect(records, _DATASET_URN, "DatasetProperties")
        if url is None:
          del info["externalUrl"]
        else:
          info["externalUrl"] = url

        self.assertIn(
            f"{_DATASET_URN}: the dataset is not a Superset dataset with a"
            " name and with its number in its link to Superset",
            _refusal(self, records),
        )

  def test_dataset_id_returns_none_on_malformed_ipv6_and_blank_duplicate(self):
    self.assertIsNone(
        superset._dataset_id(  # pylint: disable=protected-access
            "https://[::1/?datasource_id=3"
        )
    )
    self.assertIsNone(
        superset._dataset_id(  # pylint: disable=protected-access
            "https://superset.example.com/explore/"
            "?datasource_id=3&datasource_id="
        )
    )

  def test_redaction_collects_credentials_and_embedded_connect_uri_secrets(
      self,
  ):
    recipe = _superset_recipe()
    recipe["source"]["config"]["connect_uri"] = (
        "https://uri_user:uri-secret-pw@superset.example.com"
    )
    recipe["source"]["config"]["username"] = "superset_reader"
    recipe["source"]["config"]["password"] = "not-a-real-superset-pw"

    secrets = redaction.secret_texts(recipe, superset.SupersetProfile())

    for secret in (
        "superset_reader",
        "not-a-real-superset-pw",
        "uri_user:uri-secret-pw",
        "uri-secret-pw",
    ):
      with self.subTest(secret=secret):
        self.assertIn(secret, secrets)
    self.assertNotIn("acme-superset", secrets)

    template_text = (_RECIPES / "superset.yaml").read_text(encoding="utf-8")
    template_secrets = redaction.secret_texts(
        yaml.safe_load(template_text),
        superset.SupersetProfile(),
    )
    self.assertIn("${SUPERSET_USER}", template_secrets)
    self.assertIn("${SUPERSET_PASSWORD}", template_secrets)

  def test_two_datasets_with_one_number_are_refused(self):
    records = _superset_records()
    _aspect(records, _OTHER_DATASET_URN, "DatasetProperties")["externalUrl"] = (
        _aspect(records, _DATASET_URN, "DatasetProperties")["externalUrl"]
    )

    with self.assertRaisesRegex(
        errors.RefusalError, f"same entry ID '{_DATASET}'"
    ):
      _run(records)

  def test_entity_that_the_profile_does_not_know_is_refused(self):
    records = _superset_records()
    records.append(
        testing_support.record(
            "urn:li:container:0123456789abcdef0123456789abcdef",
            "status",
            {"removed": False},
            run_id=records[0]["systemMetadata"]["runId"],
        )
    )

    self.assertIn(
        "entities of type 'container' are not known to come from the Superset"
        " extractor",
        _refusal(self, records),
    )


class SupersetRecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "superset.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_the_recipe_check(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertEqual(checked.key, "acme-superset")

  def test_template_sets_every_setting_the_profile_reads(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_sets_every_setting_that_a_rule_checks(self):
    for rule in superset.SupersetProfile.recipe_rules:
      with self.subTest(setting=rule.setting):
        self.assertIs(self.config[rule.setting], True)

  def test_template_has_no_sink_no_transformers_and_no_credential(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertTrue(self.config["connect_uri"].startswith("https://"))
    self.assertEqual(self.config["stateful_ingestion"], {"enabled": False})
    self.assertEqual(self.config["username"], "${SUPERSET_USER}")
    self.assertEqual(self.config["password"], "${SUPERSET_PASSWORD}")

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn(
        "A recipe tells the extractor how to reach Superset", self.text
    )

  def test_golden_test_uses_the_settings_of_the_template(self):
    fixture = _superset_recipe()["source"]["config"]

    for setting in (
        *profiles.by_source_type()["superset"].recipe_settings,
        "connect_uri",
        "ingest_dashboards",
        "ingest_charts",
        "ingest_datasets",
        "stateful_ingestion",
    ):
      with self.subTest(setting=setting):
        self.assertEqual(fixture[setting], self.config[setting])


if __name__ == "__main__":
  unittest.main()
