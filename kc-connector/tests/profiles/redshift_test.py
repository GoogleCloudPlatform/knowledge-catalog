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

"""Tests of the Amazon Redshift profile.

Covers hierarchy mapping, Serverless/Provisioned/custom-DNS FQN derivation,
entry resources, Redshift type mapping (including DataHub NullType fixes),
dist/sort key column annotations, materialized views, external tables,
view-SQL omission, system-schema and tag-entity skipping, recipe rules,
secret redaction, and full-run conversion.
"""

from collections.abc import Mapping, Sequence
import copy
import json
import pathlib
import tempfile
from typing import Any
import unittest

import yaml

import kc_connector
from kc_connector import profiles
from kc_connector.categories import database
from kc_connector.core import convert
from kc_connector.core import entities
from kc_connector.core import errors
from kc_connector.core import gcp
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.core import run as run_lib
from kc_connector.profiles import redshift
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_REDSHIFT_OUTPUT = testing_support.TESTDATA / "redshift" / "datahub_output.json"
_REDSHIFT_GOLDEN = (
    testing_support.TESTDATA / "redshift" / "kc_import.golden.jsonl"
)
_REDSHIFT_ENTRY_GROUP = gcp.EntryGroup(
    testing_support.PROJECT, "us-central1", "redshift-analytics-prod"
)

_PROFILE = redshift.RedshiftProfile()
_PROFILES = profiles.by_source_type()
_KEY = "analytics-prod"
_SERVERLESS_HOST_PORT = (
    "analytics-wg.123456789012.us-east-2.redshift-serverless.amazonaws.com:5439"
)
_PROVISIONED_HOST_PORT = (
    "analytics-cluster.abc123def456.us-west-2.redshift.amazonaws.com:5439"
)
_SETTINGS = {
    "platform_instance": _KEY,
    "host_port": _SERVERLESS_HOST_PORT,
    "is_serverless": True,
}
_DB_URN = "urn:li:container:db-analytics"
_SCHEMA_URN = "urn:li:container:schema-sales"
_TABLE_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:redshift,"
    "analytics-prod.analytics.sales.web_sales,PROD)"
)
_VIEW_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:redshift,"
    "analytics-prod.analytics.sales.v_web_sales,PROD)"
)
_MVIEW_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:redshift,"
    "analytics-prod.analytics.sales.mv_web_sales_by_site,PROD)"
)
_INSTANCE_ASPECT = testing_support.instance_aspect("redshift", _KEY)


def _column(
    name: str = "id",
    native_type: str = "INTEGER",
    type_class: str = "NumberType",
    nullable: bool = True,
    tags: Sequence[str] = (),
    **extra: Any,
) -> dict[str, Any]:
  col: dict[str, Any] = {
      "fieldPath": name,
      "nullable": nullable,
      "type": {"type": {f"com.linkedin.schema.{type_class}": {}}},
      "nativeDataType": native_type,
      "recursive": False,
      "globalTags": {"tags": [{"tag": t} for t in tags]},
  }
  col.update(extra)
  return col


def _container(
    urn: str,
    name: str,
    sub_type: str,
    parent: str | None = None,
    **aspects: Any,
) -> model.Entity:
  aspects.setdefault("containerProperties", {"name": name})
  aspects.setdefault("subTypes", {"typeNames": [sub_type]})
  aspects.setdefault("dataPlatformInstance", _INSTANCE_ASPECT)
  if parent is not None:
    aspects.setdefault("container", {"container": parent})
  return model.Entity(urn, "container", aspects)


def _dataset(
    urn: str = _TABLE_URN,
    name: str = "web_sales",
    parent: str = _SCHEMA_URN,
    sub_type: str = "Table",
    columns: Sequence[Mapping[str, Any]] | None = None,
    **aspects: Any,
) -> model.Entity:
  aspects.setdefault("datasetProperties", {"name": name})
  aspects.setdefault("subTypes", {"typeNames": [sub_type]})
  aspects.setdefault("container", {"container": parent})
  aspects.setdefault("dataPlatformInstance", _INSTANCE_ASPECT)
  aspects.setdefault(
      "schemaMetadata",
      {"fields": [_column()] if columns is None else list(columns)},
  )
  return model.Entity(urn, "dataset", aspects)


def _records_for(items: Sequence[model.Entity]) -> list[dict[str, Any]]:
  records = []
  for entity in items:
    for aspect_name, aspect in entity.aspects.items():
      records.append(testing_support.record(entity.urn, aspect_name, aspect))
  return records


class TopLevelTest(unittest.TestCase):

  def test_serverless_endpoint_derives_fqn_segments_and_region(self):
    top = _PROFILE.top_level(_KEY, _SETTINGS)

    self.assertEqual(top.level, database.INSTANCE)
    self.assertEqual(top.name, _KEY)
    self.assertEqual(top.native_type, "WORKGROUP")
    self.assertEqual(top.fqn_segments, ("analytics-wg", "us-east-2", "5439"))
    self.assertEqual(top.region, "us-east-2")
    self.assertFalse(top.omit_fqn)

  def test_provisioned_endpoint_derives_cluster_native_type_and_fqn(self):
    top = _PROFILE.top_level(
        _KEY,
        {
            "platform_instance": _KEY,
            "host_port": _PROVISIONED_HOST_PORT,
            "is_serverless": False,
        },
    )

    self.assertEqual(top.native_type, "CLUSTER")
    self.assertEqual(
        top.fqn_segments, ("analytics-cluster", "us-west-2", "5439")
    )
    self.assertEqual(top.region, "us-west-2")
    self.assertFalse(top.omit_fqn)

  def test_custom_dns_or_tunnel_omits_fqn(self):
    for host_port in (
        "localhost:5439",
        "redshift.internal.example:5439",
        "analytics-wg.123456789012.us-east-2.redshift-serverless.amazonaws.com:0",
        "analytics-wg.123456789012.us-east-2.redshift-serverless.amazonaws.com:99999",
        "analytics-wg.123456789012.us-east-2.redshift-serverless.amazonaws.com:05439",
        None,
    ):
      with self.subTest(host_port=host_port):
        top = _PROFILE.top_level(
            _KEY, {"platform_instance": _KEY, "host_port": host_port}
        )
        self.assertTrue(top.omit_fqn)
        self.assertIsNone(top.fqn_segments)
        self.assertIsNone(top.region)


class ConvertTest(unittest.TestCase):

  def test_four_level_hierarchy_and_properties(self):
    ents = [
        _container(_DB_URN, "analytics", "Database"),
        _container(_SCHEMA_URN, "sales", "Schema", parent=_DB_URN),
        _dataset(
            _TABLE_URN,
            "web_sales",
            columns=[
                _column(
                    "ws_item_sk",
                    "BIGINT",
                    "NumberType",
                    nullable=False,
                    tags=("urn:li:tag:DIST_KEY", "urn:li:tag:SORT_KEY"),
                    description="Item surrogate key.",
                ),
                _column(
                    "ws_net_paid",
                    "NUMERIC(18,2)",
                    "NumberType",
                    nullable=True,
                ),
            ],
            datasetProperties={
                "name": "web_sales",
                "description": "Web sales fact table.",
                "customProperties": {
                    "table_type": "TABLE",
                    "dist_style": "KEY",
                    "parameters": "internal-unlisted-param",
                    "serde_parameters": "should-be-dropped",
                },
            },
        ),
        _dataset(
            _VIEW_URN,
            "v_web_sales",
            sub_type="View",
            columns=[_column("ws_item_sk", "BIGINT", "NumberType")],
            viewProperties={
                "materialized": False,
                "viewLanguage": "SQL",
                "viewLogic": "SELECT SECRET_VIEW_SQL_TOKEN FROM web_sales",
            },
        ),
        _dataset(
            _MVIEW_URN,
            "mv_web_sales_by_site",
            sub_type="View",
            columns=[_column("web_site_sk", "BIGINT", "NumberType")],
            viewProperties={
                "materialized": True,
                "viewLanguage": "SQL",
                "viewLogic": "SELECT SECRET_MV_SQL_TOKEN FROM web_sales",
            },
        ),
    ]

    conversion = _PROFILE.convert(ents, _SETTINGS)

    self.assertEqual(conversion.problems, ())
    self.assertEqual(conversion.skipped, ())
    by_urn = {obj.urn: obj for obj in conversion.objects}

    table = by_urn[_TABLE_URN]
    self.assertEqual(table.level, database.TABLE)
    self.assertEqual(table.native_type, "TABLE")
    self.assertEqual(table.properties, {"dist_style": "KEY"})
    self.assertEqual(
        table.aspects, {database.SQL_ACCESS_ASPECT: {"dialect": "Redshift"}}
    )
    self.assertEqual(
        table.schema.fields[0].annotations,
        {"dist_key": "true", "sort_key": "true"},
    )
    self.assertEqual(table.schema.fields[1].annotations, {})

    view = by_urn[_VIEW_URN]
    self.assertEqual(view.level, database.VIEW)
    self.assertEqual(view.native_type, "VIEW")

    mview = by_urn[_MVIEW_URN]
    self.assertEqual(mview.level, database.VIEW)
    self.assertEqual(mview.native_type, redshift.MATERIALIZED_VIEW)

  def test_external_table_preserves_native_type_and_location(self):
    ext_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:redshift,"
        "analytics-prod.analytics.spectrum_ext.events,PROD)"
    )
    ents = [
        _container(_DB_URN, "analytics", "Database"),
        _container(_SCHEMA_URN, "spectrum_ext", "Schema", parent=_DB_URN),
        _dataset(
            ext_urn,
            "events",
            datasetProperties={
                "name": "events",
                "customProperties": {
                    "table_type": "EXTERNAL_TABLE",
                    "location": "s3://example-curated/events/",
                    "input_parameters": (
                        "org.apache.hadoop.mapred.TextInputFormat"
                    ),
                },
            },
        ),
    ]

    conversion = _PROFILE.convert(ents, _SETTINGS)
    table = [o for o in conversion.objects if o.level == database.TABLE][0]
    self.assertEqual(table.native_type, redshift.EXTERNAL_TABLE)
    self.assertEqual(
        table.properties, {"location": "s3://example-curated/events/"}
    )

  def test_spectrum_v2_struct_and_array_field_paths_build_nested_tree(self):
    ext_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:redshift,"
        "analytics-prod.analytics.spectrum_ext.nested_events,PROD)"
    )
    cols = [
        _column("event_id", "BIGINT", "NumberType", nullable=False),
        _column(
            "[version=2.0].[type=struct].payload",
            "struct<user_id:bigint,tags:array<string>>",
            "RecordType",
        ),
        _column(
            "[version=2.0].[type=struct].payload.[type=number].user_id",
            "bigint",
            "NumberType",
        ),
        _column(
            "[version=2.0].[type=struct].payload.[type=array].tags",
            "array<string>",
            "ArrayType",
        ),
        _column(
            "[version=2.0].[type=array].items",
            "array<struct<sku:string>>",
            "ArrayType",
        ),
        _column(
            "[version=2.0].[type=array].items.[type=struct].[type=string].sku",
            "string",
            "StringType",
        ),
    ]
    ents = [
        _container(_DB_URN, "analytics", "Database"),
        _container(_SCHEMA_URN, "spectrum_ext", "Schema", parent=_DB_URN),
        _dataset(
            ext_urn,
            "nested_events",
            columns=cols,
            datasetProperties={
                "name": "nested_events",
                "customProperties": {
                    "table_type": "EXTERNAL_TABLE",
                    "location": "s3://example-curated/nested_events/",
                },
            },
        ),
    ]

    conversion = _PROFILE.convert(ents, _SETTINGS)
    self.assertEqual(conversion.problems, ())
    table = [o for o in conversion.objects if o.level == database.TABLE][0]
    assert table.schema is not None
    by_name = {f.name: f for f in table.schema.fields}
    self.assertEqual(list(by_name), ["event_id", "payload", "items"])
    for f in table.schema.fields:
      self.assertNotIn("[version=2.0]", f.name)

    payload = by_name["payload"]
    self.assertEqual(payload.metadata_type, "STRUCT")
    self.assertEqual([c.name for c in payload.fields], ["user_id", "tags"])
    self.assertEqual(payload.fields[0].metadata_type, "NUMBER")
    self.assertEqual(payload.fields[1].mode, "REPEATED")

    items = by_name["items"]
    self.assertEqual(items.mode, "REPEATED")
    self.assertEqual(items.metadata_type, "STRUCT")
    self.assertEqual([c.name for c in items.fields], ["sku"])
    self.assertEqual(items.fields[0].metadata_type, "STRING")

  def test_redshift_type_mappings_fix_datahub_null_types(self):
    cols = [
        _column("c_bool", "BOOLEAN", "BooleanType"),
        _column("c_int", "INTEGER", "NumberType"),
        _column("c_varchar", "CHARACTER VARYING(64)", "StringType"),
        _column("c_date", "DATE", "TimeType"),
        _column("c_ts", "TIMESTAMP WITHOUT TIME ZONE", "TimeType"),
        _column("c_tstz", "TIMESTAMP WITH TIME ZONE", "NullType"),
        _column("c_time", "TIME WITHOUT TIME ZONE", "NullType"),
        _column("c_timetz", "TIME WITH TIME ZONE", "NullType"),
        _column("c_interval", "INTERVAL DAY TO SECOND", "NullType"),
        _column("c_varbyte", "BINARY VARYING(64)", "NullType"),
        _column("c_bytes", "BYTES", "BytesType"),
        _column("c_geom", "GEOMETRY", "NullType"),
        _column("c_geog", "GEOGRAPHY", "NullType"),
        _column("c_super", "SUPER", "NullType"),
        _column("c_hll", "HLLSKETCH", "NullType"),
    ]
    ents = [
        _container(_DB_URN, "analytics", "Database"),
        _container(_SCHEMA_URN, "edge_cases", "Schema", parent=_DB_URN),
        _dataset(_TABLE_URN, "type_coverage", columns=cols),
    ]

    conversion = _PROFILE.convert(ents, _SETTINGS)
    self.assertEqual(conversion.problems, ())
    table = [o for o in conversion.objects if o.level == database.TABLE][0]
    got = {f.name: f.metadata_type for f in table.schema.fields}
    self.assertEqual(
        got,
        {
            "c_bool": "BOOLEAN",
            "c_int": "NUMBER",
            "c_varchar": "STRING",
            "c_date": "DATETIME",
            "c_ts": "DATETIME",
            "c_tstz": "DATETIME",
            "c_time": "DATETIME",
            "c_timetz": "DATETIME",
            "c_interval": "DATETIME",
            "c_varbyte": "STRING",
            "c_bytes": "STRING",
            "c_geom": "GEOSPATIAL",
            "c_geog": "GEOSPATIAL",
            "c_super": "OTHER",
            "c_hll": "OTHER",
        },
    )

  def test_system_schemas_and_tag_entities_are_skipped(self):
    sys_schema_urn = "urn:li:container:schema-pg-automv"
    sys_table_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:redshift,"
        "analytics-prod.analytics.pg_automv.internal_tbl,PROD)"
    )
    tag_entity = model.Entity(
        "urn:li:tag:DIST_KEY", "tag", {"tagKey": {"name": "DIST_KEY"}}
    )
    ents = [
        _container(_DB_URN, "analytics", "Database"),
        _container(sys_schema_urn, "pg_automv", "Schema", parent=_DB_URN),
        _dataset(sys_table_urn, "internal_tbl", parent=sys_schema_urn),
        tag_entity,
    ]

    conversion = _PROFILE.convert(ents, _SETTINGS)
    self.assertEqual(conversion.problems, ())
    self.assertEqual([o.level for o in conversion.objects], [database.DATABASE])
    self.assertEqual(
        {s.urn for s in conversion.skipped},
        {sys_schema_urn, sys_table_urn, "urn:li:tag:DIST_KEY"},
    )

  def test_empty_schema_broken_view_succeeds(self):
    ents = [
        _container(_DB_URN, "analytics", "Database"),
        _container(_SCHEMA_URN, "edge_cases", "Schema", parent=_DB_URN),
        _dataset(
            _VIEW_URN,
            "v_broken",
            sub_type="View",
            columns=[],
            viewProperties={
                "materialized": False,
                "viewLanguage": "SQL",
                "viewLogic": "SELECT * FROM missing_tbl",
            },
        ),
    ]

    conversion = _PROFILE.convert(ents, _SETTINGS)
    self.assertEqual(conversion.problems, ())
    view = [o for o in conversion.objects if o.level == database.VIEW][0]
    self.assertEqual(view.schema.fields, ())


class EndToEndImportItemsTest(unittest.TestCase):

  def test_fqn_resource_and_no_leaks(self):
    ents = [
        _container(_DB_URN, "analytics", "Database"),
        _container(_SCHEMA_URN, "sales", "Schema", parent=_DB_URN),
        _dataset(
            _TABLE_URN,
            "web_sales",
            columns=[
                _column(
                    "ws_item_sk",
                    "BIGINT",
                    "NumberType",
                    tags=("urn:li:tag:DIST_KEY",),
                )
            ],
            datasetProperties={
                "name": "web_sales",
                "customProperties": {"table_type": "TABLE", "dist_style": "KEY"},
            },
        ),
        _dataset(
            _VIEW_URN,
            "v_web_sales",
            sub_type="View",
            columns=[_column("ws_item_sk", "BIGINT", "NumberType")],
            viewProperties={
                "materialized": False,
                "viewLanguage": "SQL",
                "viewLogic": "SELECT SECRET_VIEW_SQL_TOKEN_DO_NOT_IMPORT FROM t",
            },
        ),
        model.Entity(
            "urn:li:tag:DIST_KEY", "tag", {"tagKey": {"name": "DIST_KEY"}}
        ),
    ]
    records = _records_for(ents)
    with tempfile.TemporaryDirectory() as tmp:
      extractor_path = pathlib.Path(tmp) / "out.json"
      extractor_path.write_text(json.dumps(records), encoding="utf-8")
      loaded = entities.read(extractor_path)

    converted = convert.convert(_PROFILE, _KEY, _SETTINGS, loaded, False)
    target = import_items.Target(
        project_number=testing_support.PROJECT_NUMBER,
        location="us-central1",
        entry_group="redshift-analytics-prod",
        project_id=testing_support.PROJECT,
    )
    items = import_items.build(_PROFILE, converted, target)
    raw = "\n".join(import_items.dumps(item) for item in items)

    self.assertNotIn("SECRET_VIEW_SQL_TOKEN_DO_NOT_IMPORT", raw)
    self.assertNotIn("urn:li:", raw)
    self.assertNotIn("datahub", raw.lower())

    by_id = {
        import_items.entry_id_from_name(i["entry"]["name"]): i["entry"]
        for i in items
    }
    self.assertEqual(
        by_id[f"instance/{_KEY}"]["fullyQualifiedName"],
        "redshift:analytics-wg.us-east-2.5439",
    )
    self.assertEqual(
        by_id[f"instance/{_KEY}/databases/analytics"]["fullyQualifiedName"],
        "redshift:analytics-wg.us-east-2.5439.analytics",
    )
    self.assertEqual(
        by_id[f"instance/{_KEY}/databases/analytics/schemas/sales"][
            "fullyQualifiedName"
        ],
        "redshift:analytics-wg.us-east-2.5439.analytics.sales",
    )
    self.assertEqual(
        by_id[
            f"instance/{_KEY}/databases/analytics/schemas/sales"
            "/tables/web_sales"
        ]["fullyQualifiedName"],
        "redshift:analytics-wg.us-east-2.5439.analytics.sales.web_sales",
    )
    self.assertEqual(
        by_id[
            f"instance/{_KEY}/databases/analytics/schemas/sales"
            "/tables/web_sales"
        ]["entrySource"]["resource"],
        f"projects/{testing_support.PROJECT}/instances/analytics-prod"
        "/databases/analytics/schemas/sales/tables/web_sales",
    )


class RecipeAndRedactionTest(unittest.TestCase):

  def _valid_recipe(self) -> dict[str, Any]:
    return {
        "source": {
            "type": "redshift",
            "config": {
                "host_port": _SERVERLESS_HOST_PORT,
                "database": "analytics",
                "username": "kc_reader",
                "password": "not-a-real-redshift-password",
                "is_serverless": True,
                "platform_instance": _KEY,
                "match_fully_qualified_names": True,
                "patch_custom_properties": False,
                "include_table_lineage": False,
                "include_view_lineage": False,
                "include_copy_lineage": False,
                "include_unload_lineage": False,
                "include_share_lineage": False,
                "include_table_rename_lineage": False,
                "lineage_generate_queries": False,
                "include_usage_statistics": False,
                "include_query_usage_statistics": False,
                "profiling": {"enabled": False},
                "classification": {"enabled": False},
            },
        }
    }

  def test_valid_recipe_accepted_and_password_redacted(self):
    recipe = self._valid_recipe()
    checked = recipe_lib.check(recipe, _PROFILES)
    self.assertEqual(checked.profile.source_type, "redshift")
    self.assertEqual(checked.key, _KEY)
    self.assertEqual(checked.settings["host_port"], _SERVERLESS_HOST_PORT)

    secrets = redaction.secret_texts(recipe, _PROFILE)
    self.assertIn("not-a-real-redshift-password", secrets)
    self.assertIn("kc_reader", secrets)
    self.assertIn(_SERVERLESS_HOST_PORT, secrets)
    self.assertIn(
        "analytics-wg.123456789012.us-east-2.redshift-serverless.amazonaws.com",
        secrets,
    )
    redacted = redaction.redact(
        f"connection failed for {_SERVERLESS_HOST_PORT} user kc_reader",
        secrets,
    )
    self.assertNotIn("123456789012", redacted)
    self.assertNotIn("analytics-wg", redacted)
    self.assertNotIn("kc_reader", redacted)

  def test_refuses_match_fully_qualified_names_false_or_missing(self):
    recipe = self._valid_recipe()
    recipe["source"]["config"]["match_fully_qualified_names"] = False
    with self.assertRaises(errors.RefusalError):
      recipe_lib.check(recipe, _PROFILES)

    recipe = self._valid_recipe()
    del recipe["source"]["config"]["match_fully_qualified_names"]
    with self.assertRaises(errors.RefusalError):
      recipe_lib.check(recipe, _PROFILES)

  def test_refuses_patch_custom_properties_true(self):
    recipe = self._valid_recipe()
    recipe["source"]["config"]["patch_custom_properties"] = True
    with self.assertRaises(errors.RefusalError):
      recipe_lib.check(recipe, _PROFILES)

  def test_refuses_lineage_or_profiling_enabled(self):
    for setting in (
        "include_table_lineage",
        "include_view_lineage",
        "include_copy_lineage",
        "include_unload_lineage",
        "include_share_lineage",
        "include_table_rename_lineage",
        "lineage_generate_queries",
        "include_query_usage_statistics",
        "include_usage_statistics",
        "include_column_usage_stats",
        "extract_column_level_lineage",
    ):
      with self.subTest(setting=setting):
        recipe = self._valid_recipe()
        recipe["source"]["config"][setting] = True
        with self.assertRaises(errors.RefusalError):
          recipe_lib.check(recipe, _PROFILES)


_GOLDEN_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "redshift",
        "config": {
            "host_port": _SERVERLESS_HOST_PORT,
            "database": "analytics",
            "username": "kc_reader",
            "password": "not-a-real-redshift-password",
            "is_serverless": True,
            "platform_instance": _KEY,
            "env": "PROD",
            "include_tables": True,
            "include_views": True,
            "match_fully_qualified_names": True,
            "schema_pattern": {
                "allow": [".*"],
                "deny": [
                    "^[^.]+\\.catalog_history$",
                    "^[^.]+\\.information_schema$",
                    "^[^.]+\\.pg_.*$",
                ],
            },
            "table_pattern": {"allow": [".*"], "deny": []},
            "view_pattern": {"allow": [".*"], "deny": []},
            "patch_custom_properties": False,
            "include_table_lineage": False,
            "include_view_lineage": False,
            "include_copy_lineage": False,
            "include_unload_lineage": False,
            "include_share_lineage": False,
            "include_table_rename_lineage": False,
            "lineage_generate_queries": False,
            "include_usage_statistics": False,
            "include_query_usage_statistics": False,
            "extract_ownership": False,
            "convert_urns_to_lowercase": False,
            "profiling": {"enabled": False},
            "classification": {"enabled": False},
            "stateful_ingestion": {"enabled": False},
        },
    },
    "pipeline_name": "kc-redshift-analytics-prod",
}


def _golden_recipe() -> dict[str, Any]:
  return copy.deepcopy(dict(_GOLDEN_RECIPE))


class GoldenTest(unittest.TestCase):
  """Golden-file checks against the sanitized real Redshift recording."""

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.output = pathlib.Path(folder.name) / "kc_import.jsonl"
    self.lines: list[str] = []

  def _run(self, records: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=_REDSHIFT_ENTRY_GROUP,
            output=self.output,
        ),
        testing_support.environment(
            _golden_recipe(),
            testing_support.FakeDatahub(records),
            testing_support.google_cloud(),
            self.lines,
        ),
    )
    return [
        json.loads(line)
        for line in self.output.read_text(encoding="utf-8").splitlines()
    ]

  def test_import_file_equals_the_golden_file(self):
    self._run(testing_support.records_of(_REDSHIFT_OUTPUT))

    golden = _REDSHIFT_GOLDEN.read_bytes()
    self.assertEqual(self.output.read_bytes(), golden)
    golden_text = golden.decode("utf-8")
    self.assertNotIn("urn:li:", golden_text)
    self.assertNotIn("datahub", golden_text.lower())
    self.assertNotIn("AUTO REFRESH", golden_text)
    self.assertIn(
        "left out by a rule of the profile: 1 x system schema", self.lines
    )
    self.assertIn(
        "left out by a rule of the profile: 2 x column dist/sort key tag"
        " materialized by DataHub",
        self.lines,
    )

  def test_entries_and_special_cases_of_recorded_server(self):
    items = self._run(testing_support.records_of(_REDSHIFT_OUTPUT))
    edge = "instance/analytics-prod/databases/analytics/schemas/edge"
    sales = "instance/analytics-prod/databases/analytics/schemas/sales"

    got = [
        (
            import_items.entry_id_from_name(item["entry"]["name"]),
            item["entry"]["entryType"].rsplit("/", 1)[-1],
        )
        for item in items
    ]
    self.assertEqual(
        got,
        [
            ("instance/analytics-prod", "database-instance"),
            ("instance/analytics-prod/databases/analytics", "database-database"),
            (edge, "database-schema"),
            (sales, "database-schema"),
            (f"{edge}/tables/caf~C3~A9_ventes", "database-table"),
            (f"{edge}/tables/type_coverage", "database-table"),
            (f"{sales}/tables/web_sales", "database-table"),
            (f"{edge}/views/v_broken", "database-view"),
            (f"{sales}/views/mv_web_sales_by_site", "database-view"),
            (f"{sales}/views/v_web_sales_by_item", "database-view"),
        ],
    )

    by_id = {
        import_items.entry_id_from_name(item["entry"]["name"]): item["entry"]
        for item in items
    }
    mv = by_id[f"{sales}/views/mv_web_sales_by_site"]
    self.assertEqual(
        mv["aspects"]["dataplex-connector-types.global.source-metadata"][
            "data"
        ]["nativeType"],
        redshift.MATERIALIZED_VIEW,
    )
    tc = by_id[f"{edge}/tables/type_coverage"]
    self.assertEqual(
        tc["aspects"]["dataplex-connector-types.global.source-metadata"][
            "data"
        ]["properties"]["dist_style"],
        "KEY",
    )
    tc_fields = {
        f["name"]: f
        for f in tc["aspects"]["dataplex-types.global.schema"]["data"]["fields"]
    }
    self.assertEqual(
        tc_fields["c_integer"]["annotations"],
        {"dist_key": "true", "sort_key": "true"},
    )
    self.assertEqual(tc_fields["c_timestamptz"]["metadataType"], "DATETIME")
    self.assertEqual(tc_fields["c_varbyte"]["metadataType"], "STRING")
    self.assertEqual(tc_fields["c_geometry"]["metadataType"], "GEOSPATIAL")
    self.assertEqual(tc_fields["c_super"]["metadataType"], "OTHER")
    v_broken = by_id[f"{edge}/views/v_broken"]
    self.assertEqual(
        v_broken["aspects"]["dataplex-types.global.schema"]["data"]["fields"],
        [],
    )


class RedshiftRecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "redshift.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_the_recipe_check(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertEqual(checked.key, "analytics-prod")

  def test_template_sets_every_setting_the_profile_reads(self):
    checked = recipe_lib.check(self.recipe, profiles.by_source_type())

    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_sets_every_setting_that_a_rule_requires(self):
    rules = profiles.by_source_type()["redshift"].recipe_rules
    required = [rule for rule in rules if rule.required]

    for rule in required:
      with self.subTest(setting=rule.setting):
        self.assertIn(self.config[rule.setting], rule.allowed)

  def test_template_sets_every_setting_that_a_rule_checks(self):
    for setting in (
        "patch_custom_properties",
        "include_table_lineage",
        "include_view_lineage",
        "include_copy_lineage",
        "include_unload_lineage",
        "include_share_lineage",
        "include_table_rename_lineage",
        "lineage_generate_queries",
        "include_usage_statistics",
        "include_query_usage_statistics",
        "extract_ownership",
        "convert_urns_to_lowercase",
    ):
      with self.subTest(setting=setting):
        self.assertIs(self.config[setting], False)
    self.assertIs(self.config["include_tables"], True)
    self.assertIs(self.config["include_views"], True)
    self.assertIs(self.config["is_serverless"], False)
    self.assertIs(self.config["profiling"]["enabled"], False)
    self.assertIs(self.config["classification"]["enabled"], False)
    self.assertIs(self.config["stateful_ingestion"]["enabled"], False)
    self.assertNotIn("domain", self.config)

  def test_template_has_no_sink_no_transformers_and_no_credential(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertEqual(self.config["host_port"], "${REDSHIFT_HOST_PORT}")
    self.assertEqual(self.config["username"], "${REDSHIFT_USER}")
    self.assertEqual(self.config["password"], "${REDSHIFT_PASSWORD}")
    self.assertIs(self.config["match_fully_qualified_names"], True)
    self.assertEqual(
        self.config["schema_pattern"]["deny"],
        [
            "^[^.]+\\.catalog_history$",
            "^[^.]+\\.information_schema$",
            "^[^.]+\\.pg_.*$",
        ],
    )
    self.assertEqual(
        self.config["table_pattern"], {"allow": [".*"], "deny": []}
    )
    self.assertEqual(self.config["view_pattern"], {"allow": [".*"], "deny": []})

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn(
        "A recipe tells the extractor how to reach Amazon Redshift", self.text
    )

  def test_fixture_recipe_matches_the_settings_of_the_template(self):
    fixture = _golden_recipe()["source"]["config"]

    for setting in (
        "platform_instance",
        "database",
        "env",
        "include_tables",
        "include_views",
        "match_fully_qualified_names",
        "schema_pattern",
        "table_pattern",
        "view_pattern",
        "patch_custom_properties",
        "include_table_lineage",
        "include_view_lineage",
        "include_copy_lineage",
        "include_unload_lineage",
        "include_share_lineage",
        "include_table_rename_lineage",
        "lineage_generate_queries",
        "include_usage_statistics",
        "include_query_usage_statistics",
        "extract_ownership",
        "convert_urns_to_lowercase",
        "profiling",
        "classification",
        "stateful_ingestion",
    ):
      with self.subTest(setting=setting):
        self.assertEqual(fixture[setting], self.config[setting])


if __name__ == "__main__":
  unittest.main()
