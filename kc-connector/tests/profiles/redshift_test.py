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
import json
import pathlib
import tempfile
from typing import Any
import unittest

from kc_connector import profiles
from kc_connector.categories import database
from kc_connector.core import convert
from kc_connector.core import entities
from kc_connector.core import errors
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.profiles import redshift
from tests import testing_support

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
    for host_port in ("localhost:5439", "redshift.internal.example:5439", None):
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
    ):
      with self.subTest(setting=setting):
        recipe = self._valid_recipe()
        recipe["source"]["config"][setting] = True
        with self.assertRaises(errors.RefusalError):
          recipe_lib.check(recipe, _PROFILES)


if __name__ == "__main__":
  unittest.main()
