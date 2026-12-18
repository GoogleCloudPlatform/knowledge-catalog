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

"""Tests of what the profiles of BI sources share."""

import types
import unittest

from kc_connector.categories import bi
from kc_connector.core import convert
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import schema_tree
from kc_connector.profiles import bi_common
from tests import testing_support


def _field(path: str, type_class: str, **parts) -> dict[str, object]:
  return {
      "fieldPath": path,
      "type": {"type": {f"com.linkedin.schema.{type_class}": {}}},
      **parts,
  }


def _tagged(*names: str) -> dict[str, object]:
  return {"tags": [{"tag": f"urn:li:tag:{name}"} for name in names]}


class FqnTest(unittest.TestCase):

  def test_fqn_system_and_subtypes(self):
    self.assertEqual(bi_common.fqn_system("metabase"), "metabase")
    self.assertEqual(bi_common.fqn_system("qlik-sense"), "qlik_sense")
    self.assertEqual(
        bi_common.fqn_system("powerbi-report-server"), "powerbi_report_server"
    )
    self.assertEqual(
        dict(bi_common.FQN_SUBTYPES),
        {
            bi.FOLDER: bi.FOLDER,
            bi.DASHBOARD: bi.DASHBOARD,
            bi.CHART: bi.CHART,
            bi.DATASET: bi.DATASET,
        },
    )
    self.assertEqual(
        dict(bi_common.fqn_subtypes((bi.INSTANCE, bi.CHART, bi.DATASET))),
        {bi.CHART: bi.CHART, bi.DATASET: bi.DATASET},
    )
    self.assertIs(bi_common.fqn_subtypes(), bi_common.FQN_SUBTYPES)

  def test_top_level_and_import_items_build_registered_fqns(self):
    class _BiProfile(model.Profile):
      source_type = "metabase"
      platform = "metabase"
      category = bi.MAPPING
      entry_source_system = "Metabase"
      properties_system = "METABASE"
      fqn_system = bi_common.fqn_system("metabase")
      fqn_subtypes = bi_common.FQN_SUBTYPES
      key_setting = "platform_instance"
      recipe_settings = ("platform_instance",)
      recipe_rules = ()
      normal_warnings = ()
      aspects_read = frozenset()

      def top_level(self, key, settings):
        del settings
        return bi_common.top_level(key, "INSTANCE")

      def convert(self, entities, settings):
        del entities, settings
        return model.Conversion(())

    top = bi_common.top_level("acme", "INSTANCE")
    self.assertIsNone(top.fqn)
    chart = model.SourceObject(
        bi.CHART, "42", "QUESTION", {}, urn="urn:li:chart:(metabase,acme.42)"
    )
    own = model.FqnForm("tableau", ("host", "site"), "sheet")
    named = model.SourceObject(
        bi.CHART,
        "7",
        "SHEET",
        {},
        urn="urn:li:chart:(metabase,acme.7)",
        fqn=own,
    )
    omitted = model.SourceObject(
        bi.CHART,
        "9",
        "COMPONENT",
        {},
        urn="urn:li:chart:(metabase,acme.9)",
        omit_own_fqn=True,
    )
    target = import_items.Target(
        testing_support.PROJECT_NUMBER, "us-central1", "bi-metabase"
    )
    items = import_items.build(
        _BiProfile(),
        convert.Converted(top, (chart, named, omitted), {}, {}),
        target,
    )
    by_name = {
        item["entry"]["name"].rsplit("/", 1)[1]: item["entry"].get(
            "fullyQualifiedName"
        )
        for item in items
    }
    self.assertEqual(
        by_name,
        {
            "acme": "metabase:acme",
            "42": "metabase:chart:acme.42",
            "7": "tableau:sheet:host.site",
            "9": None,
        },
    )


class ContactsTest(unittest.TestCase):

  def test_owner_with_an_email_address_has_it_as_id_too(self):
    ownership = {
        "owners": [
            {"owner": "urn:li:corpuser:ada@example.com", "type": "DATAOWNER"},
            {"owner": "urn:li:corpuser:grace"},
        ]
    }

    self.assertEqual(
        bi_common.contacts({"ownership": ownership}),
        {
            "identities": [
                {
                    "role": "owner",
                    "name": "ada@example.com",
                    "id": "ada@example.com",
                },
                {"role": "owner", "name": "grace"},
            ]
        },
    )

  def test_owner_name_is_decoded_and_a_repeated_owner_is_one_identity(self):
    ownership = {
        "owners": [
            {"owner": "urn:li:corpuser:ada%40example.com", "type": "DATAOWNER"},
            {"owner": "urn:li:corpuser:ada@example.com", "type": "TECHNICAL"},
            {"owner": "urn:li:corpuser:OWNER%20%28Finance%29"},
        ]
    }

    self.assertEqual(
        bi_common.contacts({"ownership": ownership}),
        {
            "identities": [
                {
                    "role": "owner",
                    "name": "ada@example.com",
                    "id": "ada@example.com",
                },
                {"role": "owner", "name": "OWNER (Finance)"},
            ]
        },
    )

  def test_no_user_as_owner_gives_no_aspect(self):
    for aspects in (
        {},
        {"ownership": {"owners": []}},
        {"ownership": {"owners": [{"owner": "urn:li:corpGroup:sales"}]}},
        {"ownership": {"owners": [{"owner": "urn:li:corpuser:"}]}},
        {"ownership": {"owners": "ada"}},
    ):
      with self.subTest(aspects=aspects):
        self.assertIsNone(bi_common.contacts(aspects))


class BusinessTagsTest(unittest.TestCase):

  def test_tag_with_a_colon_has_a_key_and_a_value(self):
    self.assertEqual(
        bi_common.business_tags(
            {"globalTags": _tagged("finance", "tier:gold")}
        ),
        {
            "tags": [
                {"tagKey": "finance", "tagValue": ""},
                {"tagKey": "tier", "tagValue": "gold"},
            ]
        },
    )

  def test_tags_are_url_unquoted_and_deduplicated(self):
    self.assertEqual(
        bi_common.business_tags({
            "globalTags": _tagged(
                "Sales%20Analytics",
                "Sales Analytics",
                "tier%3Agold",
                "tier:gold",
                "finance",
                "finance",
            )
        }),
        {
            "tags": [
                {"tagKey": "Sales Analytics", "tagValue": ""},
                {"tagKey": "tier", "tagValue": "gold"},
                {"tagKey": "finance", "tagValue": ""},
            ]
        },
    )

  def test_no_tags_gives_no_aspect(self):
    self.assertIsNone(bi_common.business_tags({}))
    self.assertIsNone(bi_common.business_tags({"globalTags": {"tags": []}}))


class ChartTest(unittest.TestCase):

  def test_names_joined_with_commas_and_names_in_a_json_array(self):
    self.assertEqual(
        bi_common.names("month, net_revenue, month"),
        [{"name": "month"}, {"name": "net_revenue"}],
    )
    self.assertEqual(
        bi_common.names('["Sum of a, b", "count"]'),
        [{"name": "Sum of a, b"}, {"name": "count"}],
    )
    self.assertEqual(bi_common.names(""), [])
    # Text that only starts like an array is one name.
    self.assertEqual(
        bi_common.names("[draft] total"), [{"name": "[draft] total"}]
    )

  def test_names_ignores_null_non_scalars_and_deeply_nested_brackets(self):
    self.assertEqual(
        bi_common.names(
            '[null, {"expr": "SQL"}, ["nested"], "revenue", "", "  ", 42]'
        ),
        [{"name": "revenue"}, {"name": "42"}],
    )
    deeply_nested = "[" * 10000 + "]" * 10000
    self.assertEqual(bi_common.names(deeply_nested), [{"name": deeply_nested}])

  def test_empty_parts_are_left_out(self):
    self.assertEqual(
        bi_common.chart(
            chart_type="BAR",
            measures="",
            dimensions="region",
            query_language=None,
        ),
        {"chartType": "BAR", "dimensions": [{"name": "region"}]},
    )
    self.assertIsNone(bi_common.chart(chart_type=None, measures=""))


def _schema(fields, **parts) -> tuple[model.Schema | None, tuple[str, ...]]:
  return bi_common.schema({"schemaMetadata": {"fields": fields}}, **parts)


class SchemaTest(unittest.TestCase):

  def test_field_has_its_native_type_and_no_mode(self):
    schema, omitted = _schema([
        _field(
            "amount",
            "NumberType",
            nativeDataType="type/Decimal",
            description="Net amount",
            nullable=False,
        ),
        _field("note", "NullType", description=""),
    ])

    self.assertEqual(
        schema,
        model.Schema((
            model.SchemaField(
                "amount",
                "type/Decimal",
                "NUMBER",
                None,
                {},
                description="Net amount",
            ),
            # Without a native type, the data type repeats the metadata type.
            model.SchemaField("note", "OTHER", "OTHER", None, {}),
        )),
    )
    self.assertEqual(omitted, ())

  def test_date_and_time_types(self):
    schema, _ = _schema([_field("day", "DateType"), _field("at", "TimeType")])

    self.assertEqual(
        [field.metadata_type for field in schema.fields],
        ["DATETIME", "TIMESTAMP"],
    )

  def test_field_that_knowledge_catalog_rejects_is_left_out_and_counted(self):
    schema, omitted = _schema(
        [_field("ok", "StringType"), _field("", "StringType")]
    )

    self.assertEqual([field.name for field in schema.fields], ["ok"])
    self.assertEqual(schema.omitted_paths, ("",))
    self.assertEqual(omitted, ())

  def test_field_that_is_listed_twice_is_one_field_with_the_last_facts(self):
    schema, _ = _schema([
        _field("id", "StringType"),
        _field("name", "StringType"),
        _field("id", "NumberType"),
    ])

    self.assertEqual(
        [(field.name, field.metadata_type) for field in schema.fields],
        # The field is at the place of its last listing.
        [("name", "STRING"), ("id", "NUMBER")],
    )

  def test_no_schema_if_every_field_is_left_out_and_paths_are_returned(self):
    schema, omitted = _schema(
        [_field("", "StringType"), _field("@1", "StringType")]
    )

    self.assertIsNone(schema)
    self.assertEqual(omitted, ("", "@1"))

  def test_description_of_a_field_is_cut_to_the_utf16_limit(self):
    schema, _ = _schema([
        _field("ascii", "StringType", description="d" * 1030),
        # 1023 BMP units + 2-unit emoji = 1025 UTF-16 units -> drop emoji.
        _field("boundary", "StringType", description="a" * 1023 + "\U0001F600"),
        # 513 emojis = 1026 UTF-16 units -> keep 512 emojis (1024 UTF-16 units).
        _field("emoji", "StringType", description="\U0001F600" * 513),
    ])

    self.assertEqual(schema.fields[0].description, "d" * 1024)
    self.assertEqual(schema.fields[1].description, "a" * 1023)
    self.assertEqual(schema.fields[2].description, "\U0001F600" * 512)

  def test_description_transform_runs_before_truncation(self):
    def strip_formula(desc: str) -> str | None:
      head, _, _ = desc.partition("\n\nformula:")
      return head.strip() or None

    schema, _ = _schema(
        [
            _field(
                "boundary",
                "StringType",
                description="a" * 1020 + "\n\nformula: SUM([Sales])",
            ),
            _field(
                "only_formula",
                "StringType",
                description="  \n\nformula: SUM([Sales])",
            ),
            _field(
                "still_long",
                "StringType",
                description="b" * 1050 + "\n\nformula: SUM([Sales])",
            ),
        ],
        description_transform=strip_formula,
    )

    self.assertEqual(schema.fields[0].description, "a" * 1020)
    self.assertIsNone(schema.fields[1].description)
    self.assertEqual(schema.fields[2].description, "b" * 1024)

  def test_fields_beyond_the_limit_are_left_out_and_counted(self):
    limit = schema_tree.MAX_FIELDS

    schema, omitted = _schema(
        [_field(f"f{n}", "StringType") for n in range(limit + 2)]
    )

    self.assertEqual(len(schema.fields), limit)
    self.assertEqual(schema.omitted_paths, (f"f{limit}", f"f{limit + 1}"))
    self.assertEqual(omitted, ())

  def test_no_fields_gives_no_schema(self):
    self.assertEqual(bi_common.schema({}), (None, ()))
    self.assertEqual(_schema([]), (None, ()))

  def test_semantic_is_read_from_a_tag_only_if_the_source_says_so(self):
    fields = [
        _field("region", "StringType", globalTags=_tagged("Dimension")),
        _field("total", "NumberType", globalTags=_tagged("MEASURE", "pii")),
        _field(
            "both", "NumberType", globalTags=_tagged("Measure", "Dimension")
        ),
        _field("plain", "NumberType"),
    ]

    with_tags, _ = _schema(fields, semantic_from_tags=True)
    without, _ = _schema(fields)

    self.assertEqual(
        [field.semantic for field in with_tags.fields],
        ["DIMENSION", "MEASURE", None, None],
    )
    self.assertEqual([field.semantic for field in without.fields], [None] * 4)


class MappingProxyAspectsTest(unittest.TestCase):

  def test_helpers_accept_mapping_proxy_aspects(self):
    info = types.MappingProxyType({
        "customProperties": types.MappingProxyType({"k": "v", "n": 1}),
        "charts": [types.MappingProxyType({"string": "urn:a"})],
        "chartEdges": [types.MappingProxyType({"destinationUrn": "urn:b"})],
    })
    self.assertEqual(bi_common.custom_properties(info), {"k": "v"})
    self.assertEqual(
        bi_common.references(info, "charts", "chartEdges"), ["urn:a", "urn:b"]
    )

    aspects = types.MappingProxyType({
        "ownership": types.MappingProxyType({
            "owners": [
                types.MappingProxyType({"owner": "urn:li:corpuser:ada"})
            ]
        }),
        "globalTags": types.MappingProxyType({
            "tags": [types.MappingProxyType({"tag": "urn:li:tag:tier:gold"})]
        }),
        "schemaMetadata": types.MappingProxyType({
            "fields": [
                types.MappingProxyType({
                    "fieldPath": "amount",
                    "type": types.MappingProxyType({
                        "type": types.MappingProxyType({
                            "com.linkedin.schema.NumberType": (
                                types.MappingProxyType({})
                            )
                        })
                    }),
                    "globalTags": types.MappingProxyType({
                        "tags": [
                            types.MappingProxyType({
                                "tag": "urn:li:tag:MEASURE"
                            })
                        ]
                    }),
                })
            ]
        }),
    })
    self.assertEqual(
        bi_common.contacts(aspects),
        {"identities": [{"role": "owner", "name": "ada"}]},
    )
    self.assertEqual(
        bi_common.business_tags(aspects),
        {"tags": [{"tagKey": "tier", "tagValue": "gold"}]},
    )
    schema, omitted = bi_common.schema(aspects, semantic_from_tags=True)
    self.assertEqual(omitted, ())
    self.assertEqual(schema.fields[0].metadata_type, "NUMBER")
    self.assertEqual(schema.fields[0].semantic, "MEASURE")


class ReferencesTest(unittest.TestCase):

  def test_urns_of_the_list_and_of_the_edges_each_once(self):
    info = {
        "charts": ["urn:a", {"string": "urn:b"}],
        "chartEdges": [
            {"destinationUrn": "urn:b"},
            {"destinationUrn": "urn:c"},
        ],
    }

    self.assertEqual(
        bi_common.references(info, "charts", "chartEdges"),
        ["urn:a", "urn:b", "urn:c"],
    )
    self.assertEqual(bi_common.references({}, "charts", "chartEdges"), [])


class LinksTest(unittest.TestCase):

  def test_only_objects_of_the_right_levels_are_the_ends_of_a_link(self):
    dashboard = "urn:li:dashboard:(grafana,acme.d1)"
    skipped = "urn:li:dashboard:(grafana,acme.d2)"
    chart = "urn:li:chart:(grafana,acme.d1.1)"
    dataset = "urn:li:dataset:(urn:li:dataPlatform:grafana,acme.q1,PROD)"
    table = "urn:li:dataset:(urn:li:dataPlatform:postgres,db.t,PROD)"
    entities = (
        model.Entity(
            dashboard,
            "dashboard",
            # A dataset and the dashboard itself are no charts.
            {"dashboardInfo": {"charts": [chart, dataset, dashboard]}},
        ),
        # The profile left this dashboard out, so it has no links.
        model.Entity(
            skipped, "dashboard", {"dashboardInfo": {"charts": [chart]}}
        ),
        model.Entity(
            chart,
            "chart",
            # A table is no object of the run, and the chart is no dataset.
            {"chartInfo": {"inputs": [dataset, table, chart]}},
        ),
        model.Entity(dataset, "dataset", {}),
    )
    objects = {
        dashboard: model.SourceObject(
            bi.DASHBOARD, "d1", "DASHBOARD", {}, urn=dashboard
        ),
        chart: model.SourceObject(bi.CHART, "d1.1", "PANEL", {}, urn=chart),
        dataset: model.SourceObject(bi.DATASET, "q1", "QUERY", {}, urn=dataset),
    }

    self.assertEqual(
        bi_common.links(entities, objects),
        (model.Link(dashboard, chart), model.Link(chart, dataset)),
    )


class OwnIdTest(unittest.TestCase):

  def test_id_without_the_key(self):
    prefix = "urn:li:chart:(grafana,"

    self.assertEqual(
        bi_common.own_id(f"{prefix}acme.uid.3)", prefix, "acme"), "uid.3"
    )
    for urn in (
        f"{prefix}other.uid.3)",
        f"{prefix}acme.)",
        f"{prefix}acme.uid.3",
        # A further part after the ID is no part of the ID.
        f"{prefix}acme.uid.3,PROD)",
    ):
      with self.subTest(urn=urn):
        self.assertIsNone(bi_common.own_id(urn, prefix, "acme"))


class AddExternalUrlTest(unittest.TestCase):

  def test_picks_first_safe_sanitized_url(self):
    properties: dict[str, str] = {}

    bi_common.add_external_url(
        properties,
        "javascript:alert(1)",
        "https://user:secret@example.com/dashboards/1",
        "https://fallback.example.com/1",
    )

    self.assertEqual(
        properties, {"externalUrl": "https://example.com/dashboards/1"}
    )

  def test_omits_external_url_when_all_candidates_empty_or_unsafe(self):
    properties = {"kept": "1"}

    bi_common.add_external_url(properties, None, "", "ftp://example.com/a")

    self.assertEqual(properties, {"kept": "1"})


class SharedAspectsTest(unittest.TestCase):

  def test_owners_and_tags_of_an_entity(self):
    entity = model.Entity(
        "urn:a",
        "chart",
        {
            "ownership": {"owners": [{"owner": "urn:li:corpuser:ada"}]},
            "globalTags": _tagged("finance"),
        },
    )

    self.assertEqual(
        bi_common.shared_aspects(entity),
        {
            bi.CONTACTS_ASPECT: {
                "identities": [{"role": "owner", "name": "ada"}]
            },
            bi.BUSINESS_TAGS_ASPECT: {
                "tags": [{"tagKey": "finance", "tagValue": ""}]
            },
        },
    )
    self.assertEqual(
        bi_common.shared_aspects(model.Entity("urn:b", "chart", {})), {}
    )


class CategoryTest(unittest.TestCase):

  def test_entry_ids_are_flat_and_a_folder_can_hold_folders(self):
    self.assertIs(bi.MAPPING.id_scheme, model.IdScheme.FLAT)
    self.assertIs(bi.MAPPING.id_encoding, model.IdEncoding.SLUG)
    self.assertTrue(bi.MAPPING.resource_with_project)
    instance = bi.MAPPING.levels[bi.MAPPING.level_index(bi.INSTANCE)]
    self.assertEqual(instance.resource_segment, "instances")
    folder = bi.MAPPING.levels[bi.MAPPING.level_index(bi.FOLDER)]
    self.assertIn(bi.FOLDER, folder.allowed_parents)

  def test_chart_and_dataset_aspects_are_only_for_their_level(self):
    by_name = {level.name: level for level in bi.MAPPING.levels}

    self.assertIn(bi.CHART_ASPECT, by_name[bi.CHART].aspects)
    self.assertNotIn(bi.CHART_ASPECT, by_name[bi.DATASET].aspects)
    self.assertIn(bi.DATASET_MODEL_ASPECT, by_name[bi.DATASET].aspects)
    self.assertNotIn(bi.DATASET_MODEL_ASPECT, by_name[bi.DASHBOARD].aspects)
    self.assertEqual(by_name[bi.INSTANCE].aspects, ())


if __name__ == "__main__":
  unittest.main()
