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

"""Tests of the Hive Metastore (`hive-metastore`) profile."""

import copy
import json
import pathlib
from typing import Any
import unittest

import kc_connector
from kc_connector.categories import lakehouse
from kc_connector.core import convert as convert_lib
from kc_connector.core import entities as entities_lib
from kc_connector.core import errors
from kc_connector.core import extraction
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.profiles import hive_metastore
import yaml

_PROFILE = hive_metastore.HiveMetastoreProfile()
_PROFILES = {"hive-metastore": _PROFILE}
_RECIPES = pathlib.Path(kc_connector.__file__).parent / "recipes"
_THRIFT_SETTINGS = {
    "platform_instance": "hms-prod",
    "connection_type": "thrift",
    "host_port": "hms.example.com:9083",
}
_INSTANCE_URN = model.platform_instance_urn("hive", "hms-prod")
_PLATFORM_URN = model.platform_urn("hive")

_CATALOG_URN = "urn:li:container:hms-catalog-hive"
_DB_SALES_URN = "urn:li:container:hms-schema-sales"
_DB_ANALYTICS_URN = "urn:li:container:hms-schema-analytics"
_TABLE_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:hive,hms-prod.sales.orders,PROD)"
)
_VIEW_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:hive,hms-prod.sales.recent_orders,PROD)"
)
_MV_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:hive,"
    "hms-prod.analytics.monthly_revenue_mv,PROD)"
)
_TARGET = import_items.Target(
    project_number="123456789",
    location="us-central1",
    entry_group="hms-prod-eg",
)


def _with_instance(aspects: dict[str, Any]) -> dict[str, Any]:
  return {
      "dataPlatformInstance": {
          "platform": _PLATFORM_URN,
          "instance": _INSTANCE_URN,
      },
      **aspects,
  }


def _field(
    field_path: str = "[version=2.0].[type=long].order_id",
    native_type: str = "bigint",
    type_class: str = "NumberType",
    *,
    prefix: str = "com.linkedin.pegasus2avro.schema.",
    nullable: bool = True,
    is_partitioning_key: bool | None = None,
    description: str | None = None,
) -> dict[str, Any]:
  result: dict[str, Any] = {
      "fieldPath": field_path,
      "nativeDataType": native_type,
      "type": {"type": {f"{prefix}{type_class}": {}}},
      "nullable": nullable,
  }
  if is_partitioning_key is not None:
    result["isPartitioningKey"] = is_partitioning_key
  if description is not None:
    result["description"] = description
  return result


def _catalog_container(
    name: str = "hive",
    urn: str = _CATALOG_URN,
    *,
    sub_type: str = "Catalog",
) -> model.Entity:
  return model.Entity(
      urn,
      "container",
      _with_instance({
          "containerProperties": {"name": name},
          "subTypes": {"typeNames": [sub_type]},
      }),
  )


def _schema_container(
    name: str = "sales",
    urn: str = _DB_SALES_URN,
    *,
    parent_urn: str = _CATALOG_URN,
    description: str | None = None,
    sub_type: str = "Schema",
) -> model.Entity:
  props: dict[str, Any] = {"name": name}
  if description is not None:
    props["description"] = description
  return model.Entity(
      urn,
      "container",
      _with_instance({
          "containerProperties": props,
          "container": {"container": parent_urn},
          "subTypes": {"typeNames": [sub_type]},
      }),
  )


def _dataset(
    urn: str = _TABLE_URN,
    name: str = "orders",
    *,
    sub_type: str = "table",
    container: str | None = _DB_SALES_URN,
    description: str | None = None,
    custom_properties: dict[str, str] | None = None,
    fields: list[dict[str, Any]] | None = None,
    include_schema: bool = True,
    extra_aspects: dict[str, Any] | None = None,
) -> model.Entity:
  dataset_props: dict[str, Any] = {"name": name}
  if description is not None:
    dataset_props["description"] = description
  if custom_properties is not None:
    dataset_props["customProperties"] = custom_properties

  aspects: dict[str, Any] = {
      "datasetProperties": dataset_props,
      "subTypes": {"typeNames": [sub_type]},
  }
  if container is not None:
    aspects["container"] = {"container": container}
  if include_schema:
    aspects["schemaMetadata"] = {
        "fields": [_field()] if fields is None else fields
    }
  if extra_aspects:
    aspects.update(extra_aspects)
  return model.Entity(urn, "dataset", _with_instance(aspects))


def _convert(
    *entities: model.Entity, settings: dict[str, Any] | None = None
) -> model.Conversion:
  return _PROFILE.convert(
      list(entities), _THRIFT_SETTINGS if settings is None else settings
  )


class TopLevelAndFqnTest(unittest.TestCase):

  def test_profile_constants(self):
    self.assertEqual(_PROFILE.source_type, "hive-metastore")
    self.assertEqual(_PROFILE.platform, "hive")
    self.assertIs(_PROFILE.category, lakehouse.MAPPING)
    self.assertEqual(
        _PROFILE.levels,
        (lakehouse.INSTANCE, lakehouse.NAMESPACE, lakehouse.TABLE, lakehouse.VIEW),
    )
    self.assertEqual(_PROFILE.entry_source_system, "HIVE")
    self.assertEqual(_PROFILE.properties_system, "HIVE")
    self.assertEqual(_PROFILE.fqn_system, "hive_metastore")
    self.assertEqual(dict(_PROFILE.fqn_subtypes), {})
    self.assertEqual(_PROFILE.key_setting, "platform_instance")
    self.assertTrue(_PROFILE.extractor_takes_key)
    self.assertEqual(_PROFILE.connector_only_settings, ("metastore_host_port",))
    self.assertNotIn("viewProperties", _PROFILE.aspects_read)

  def test_top_level_thrift_with_host_port_and_default_port(self):
    top = _PROFILE.top_level("hms-prod", _THRIFT_SETTINGS)
    self.assertEqual(top.level, lakehouse.INSTANCE)
    self.assertEqual(top.name, "hms-prod")
    self.assertEqual(top.native_type, "METASTORE")
    self.assertEqual(top.fqn_name, "hms.example.com:9083")
    self.assertFalse(top.omit_fqn)

    top_default_port = _PROFILE.top_level(
        "hms-prod",
        {
            "platform_instance": "hms-prod",
            "connection_type": "thrift",
            "host_port": "hms.example.com",
        },
    )
    self.assertEqual(top_default_port.fqn_name, "hms.example.com:9083")
    self.assertFalse(top_default_port.omit_fqn)

  def test_top_level_thrift_loopback_omits_fqn(self):
    for addr in ("localhost:9083", "127.0.0.1:9083", "[::1]:9083"):
      with self.subTest(addr=addr):
        top = _PROFILE.top_level(
            "hms-prod",
            {
                "platform_instance": "hms-prod",
                "connection_type": "thrift",
                "host_port": addr,
            },
        )
        self.assertTrue(top.omit_fqn)

  def test_top_level_sql_mode_with_and_without_metastore_host_port(self):
    sql_with_addr = {
        "platform_instance": "hms-prod",
        "connection_type": "sql",
        "host_port": "pg.internal:5432",
        "metastore_host_port": "hms.example.com",
    }
    top_addr = _PROFILE.top_level("hms-prod", sql_with_addr)
    self.assertEqual(top_addr.fqn_name, "hms.example.com:9083")
    self.assertFalse(top_addr.omit_fqn)
    self.assertIsNone(top_addr.fqn)

    sql_loopback = {
        "platform_instance": "hms-prod",
        "connection_type": "sql",
        "host_port": "pg.internal:5432",
        "metastore_host_port": "127.0.0.1:9083",
    }
    top_loop = _PROFILE.top_level("hms-prod", sql_loopback)
    self.assertTrue(top_loop.omit_fqn)

    sql_no_addr = {
        "platform_instance": "hms-prod",
        "connection_type": "sql",
        "host_port": "pg.internal:5432",
    }
    top_custom = _PROFILE.top_level("hms-prod", sql_no_addr)
    self.assertFalse(top_custom.omit_fqn)
    self.assertEqual(
        top_custom.fqn, model.FqnForm("custom", ("hms-prod",), subtype="hive")
    )


class ConvertTest(unittest.TestCase):

  def test_drops_catalog_container_and_maps_schema_to_namespace(self):
    conversion = _convert(
        _catalog_container(),
        _schema_container(name="sales"),
    )

    self.assertEqual(conversion.problems, ())
    self.assertEqual(
        conversion.skipped,
        (model.Skipped(_CATALOG_URN, "catalog container"),),
    )
    self.assertEqual(
        conversion.objects,
        (
            model.SourceObject(
                level=lakehouse.NAMESPACE,
                name="sales",
                native_type="DATABASE",
                properties={},
                urn=_DB_SALES_URN,
                parent_urn=None,
            ),
        ),
    )

  def test_drops_top_database_container_when_use_catalog_subtype_false(self):
    conversion = _convert(
        _catalog_container(sub_type="Database"),
        _schema_container(name="sales"),
    )
    self.assertEqual(conversion.problems, ())
    self.assertEqual(
        conversion.skipped,
        (model.Skipped(_CATALOG_URN, "catalog container"),),
    )
    self.assertEqual(len(conversion.objects), 1)
    self.assertEqual(conversion.objects[0].level, lakehouse.NAMESPACE)

  def test_external_table_aspects_partitions_and_nested_pegasus_schema(self):
    conversion = _convert(
        _catalog_container(),
        _schema_container(),
        _dataset(
            description="External orders fact table.",
            custom_properties={
                "table_type": "EXTERNAL_TABLE",
                "table_location": "s3a://acme-lake/sales/orders/",
                "spark.sql.sources.provider": "delta",
                "metadata_location": (
                    "s3://acme-lake/sales/orders/_delta_log/00010.json"
                ),
                "partitioned_columns": "order_date, region",
                "numFiles": "42",
                "numRows": "150000",
                "totalSize": "52428800",
                "EXTERNAL": "TRUE",
                "comment": "External orders fact table.",
                "internal_secret_token": "do-not-leak",
            },
            fields=[
                _field(
                    "[version=2.0].[type=long].order_id",
                    "bigint",
                    "NumberType",
                    description="Primary order ID",
                ),
                _field(
                    "[version=2.0].[type=struct].[type=struct].shipping",
                    "struct<region:string,carrier:string>",
                    "RecordType",
                ),
                # Nested field shares name with partition col and gets flagged
                # isPartitioningKey=True by DataHub; profile MUST ignore flag!
                _field(
                    "[version=2.0].[type=struct].[type=struct].shipping.[type=string].region",
                    "string",
                    "StringType",
                    is_partitioning_key=True,
                ),
                _field(
                    "[version=2.0].[type=struct].[type=array].[type=string].tags",
                    "array<string>",
                    "ArrayType",
                ),
                _field(
                    "[version=2.0].[type=int].order_date",
                    "date",
                    "DateType",
                    is_partitioning_key=True,
                ),
                _field(
                    "[version=2.0].[type=string].region",
                    "string",
                    "StringType",
                    is_partitioning_key=True,
                ),
            ],
        ),
    )

    self.assertEqual(conversion.problems, ())
    table = conversion.objects[1]
    self.assertEqual(table.level, lakehouse.TABLE)
    self.assertEqual(table.native_type, "TABLE")
    self.assertEqual(table.description, "External orders fact table.")
    self.assertEqual(
        table.properties,
        {"EXTERNAL": "TRUE", "schema_source": "DECLARED"},
    )
    self.assertEqual(
        table.aspects[lakehouse.TABLE_DETAILS_ASPECT],
        {
            "tableFormat": "DELTA",
            "nativeTableFormat": "delta",
            "tableType": "EXTERNAL",
            "nativeTableType": "EXTERNAL_TABLE",
        },
    )
    self.assertEqual(
        table.aspects[lakehouse.STORAGE_ASPECT],
        {
            "service": "S3",
            "sourceUris": ["s3a://acme-lake/sales/orders/"],
            "sizeBytes": 52428800,
            "numItems": 150000,
        },
    )
    self.assertEqual(
        table.aspects[lakehouse.DATA_LAYOUT_ASPECT],
        {
            "locationFqn": "s3:acme-lake.sales/orders",
            "partitionFields": [
                {"name": "order_date", "sourceColumn": "order_date"},
                {"name": "region", "sourceColumn": "region"},
            ],
            "fileCount": 42,
        },
    )
    self.assertEqual(
        table.aspects[lakehouse.TABLE_SNAPSHOT_ASPECT],
        {
            "metadataLocation": (
                "s3://acme-lake/sales/orders/_delta_log/00010.json"
            )
        },
    )
    # Verify MCE com.linkedin.pegasus2avro.schema.* types are mapped properly!
    self.assertIsNotNone(table.schema)
    by_name = {f.name: f for f in table.schema.fields}
    self.assertEqual(by_name["order_id"].metadata_type, "NUMBER")
    self.assertIsNone(by_name["order_id"].mode)
    self.assertEqual(by_name["order_id"].description, "Primary order ID")
    self.assertEqual(by_name["shipping"].metadata_type, "STRUCT")
    self.assertEqual(
        [(c.name, c.metadata_type) for c in by_name["shipping"].fields],
        [("region", "STRING")],
    )
    self.assertEqual(by_name["tags"].metadata_type, "OTHER")
    self.assertEqual(by_name["tags"].mode, "REPEATED")
    self.assertEqual(by_name["order_date"].metadata_type, "DATETIME")

  def test_table_details_format_and_type_variants_without_guessing(self):
    cases = [
        (
            {"table_type": "MANAGED_TABLE", "spark.sql.sources.provider": "hive"},
            {
                "tableFormat": "HIVE",
                "nativeTableFormat": "hive",
                "tableType": "MANAGED",
                "nativeTableType": "MANAGED_TABLE",
            },
        ),
        (
            {"table_type": "EXTERNAL_TABLE", "spark.sql.sources.provider": "iceberg"},
            {
                "tableFormat": "ICEBERG",
                "nativeTableFormat": "iceberg",
                "tableType": "EXTERNAL",
                "nativeTableType": "EXTERNAL_TABLE",
            },
        ),
        (
            {"table_type": "INDEX_TABLE", "spark.sql.sources.provider": "paimon"},
            {
                "tableFormat": "OTHER",
                "nativeTableFormat": "paimon",
                "tableType": "OTHER",
                "nativeTableType": "INDEX_TABLE",
            },
        ),
        # Never guess format from metadata_location alone.
        (
            {
                "table_type": "EXTERNAL_TABLE",
                "metadata_location": "s3://bucket/table/metadata/v1.json",
            },
            {
                "tableType": "EXTERNAL",
                "nativeTableType": "EXTERNAL_TABLE",
            },
        ),
    ]
    for custom, expected in cases:
      with self.subTest(custom=custom):
        conversion = _convert(
            _catalog_container(),
            _schema_container(),
            _dataset(custom_properties=custom),
        )
        self.assertEqual(conversion.problems, ())
        table = conversion.objects[1]
        self.assertEqual(
            table.aspects.get(lakehouse.TABLE_DETAILS_ASPECT), expected
        )

  def test_materialized_view_maps_to_lakehouse_view(self):
    conversion = _convert(
        _catalog_container(),
        _schema_container(name="analytics", urn=_DB_ANALYTICS_URN),
        _dataset(
            urn=_MV_URN,
            name="monthly_revenue_mv",
            sub_type="table",
            container=_DB_ANALYTICS_URN,
            description="Precomputed monthly revenue.",
            custom_properties={
                "table_type": "MATERIALIZED_VIEW",
                "table_location": "hdfs://hms-cluster:8020/warehouse/mv",
                "create_date": "2026-01-01",
                "EXTERNAL": "TRUE",
                "numFiles": "1",
                "numRows": "24",
                "totalSize": "4096",
                "view_definition": "SELECT sum(amount) FROM sales.orders",
            },
        ),
    )

    self.assertEqual(conversion.problems, ())
    mv = conversion.objects[1]
    self.assertEqual(mv.level, lakehouse.VIEW)
    self.assertEqual(mv.native_type, "MATERIALIZED_VIEW")
    self.assertEqual(mv.properties, {"schema_source": "DECLARED"})
    self.assertEqual(mv.aspects, {})

  def test_view_strips_sql_and_ignores_view_properties(self):
    conversion = _convert(
        _catalog_container(),
        _schema_container(),
        _dataset(
            urn=_VIEW_URN,
            name="recent_orders",
            sub_type="view",
            custom_properties={
                "is_view": "True",
                "view_definition": "SELECT * FROM sales.orders WHERE secret = 1",
                "viewExpandedText": "SELECT secret FROM sales.orders",
                "sql": "SELECT 1",
            },
            extra_aspects={
                "viewProperties": {
                    "materialized": False,
                    "viewLanguage": "SQL",
                    "viewLogic": "SELECT * FROM sales.orders WHERE secret = 1",
                }
            },
        ),
    )

    self.assertEqual(conversion.problems, ())
    view = conversion.objects[1]
    self.assertEqual(view.level, lakehouse.VIEW)
    self.assertEqual(view.native_type, "VIEW")
    self.assertEqual(view.properties, {"schema_source": "DECLARED"})
    self.assertEqual(view.aspects, {})

  def test_file_uri_and_negative_stats_handled_cleanly(self):
    conversion = _convert(
        _catalog_container(),
        _schema_container(),
        _dataset(
            custom_properties={
                "table_type": "MANAGED_TABLE",
                "table_location": "file:/opt/hive/data/warehouse/sales.db/orders",
                "totalSize": "-1",
                "numRows": "invalid",
                "numFiles": "-5",
            }
        ),
    )

    self.assertEqual(conversion.problems, ())
    table = conversion.objects[1]
    self.assertEqual(
        table.aspects[lakehouse.STORAGE_ASPECT],
        {
            "service": "FILE",
            "sourceUris": ["file:///opt/hive/data/warehouse/sales.db/orders"],
        },
    )
    self.assertNotIn(lakehouse.DATA_LAYOUT_ASPECT, table.aspects)

  def test_non_catalog_entities_skipped_and_problems_reported(self):
    tag_entity = model.Entity("urn:li:tag:env:prod", "tag", {})
    conversion = _convert(
        _catalog_container(), _schema_container(), tag_entity
    )
    self.assertEqual(conversion.problems, ())
    self.assertEqual(
        conversion.skipped,
        (
            model.Skipped(_CATALOG_URN, "catalog container"),
            model.Skipped("urn:li:tag:env:prod", "tag entity"),
        ),
    )

    cases = {
        "entities of type 'dataFlow'": [
            model.Entity("urn:li:dataFlow:(hive,f1,PROD)", "dataFlow", {})
        ],
        r"sub-types \['Unknown'\]": [
            _schema_container(sub_type="Unknown")
        ],
        r"sub-types \['Topic'\]": [
            _schema_container(),
            _dataset(sub_type="Topic"),
        ],
        "names no parent database": [_dataset(container=None)],
        "has no name": [_schema_container(name="")],
        "has no list of fields": [
            _schema_container(),
            _dataset(
                include_schema=False,
                extra_aspects={"schemaMetadata": {"fields": "bad"}},
            ),
        ],
    }
    for pattern, entities in cases.items():
      with self.subTest(pattern=pattern):
        res = _convert(*entities)
        self.assertTrue(res.problems)
        self.assertRegex(
            " | ".join(p.message for p in res.problems), pattern
        )


class RecipeTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "hive-metastore.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_recipe_check_and_has_no_datahub_or_creds(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.profile.source_type, "hive-metastore")
    self.assertEqual(checked.key, "hms-prod")
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertNotIn("password", self.config)
    self.assertIs(self.config["use_kerberos"], True)
    self.assertEqual(self.config["kerberos_qop"], "auth-conf")
    self.assertNotIn("datahub", self.text.lower())

  def test_connector_only_setting_stripped_for_extractor(self):
    recipe = copy.deepcopy(self.recipe)
    recipe["source"]["config"]["connection_type"] = "sql"
    recipe["source"]["config"]["metastore_host_port"] = "hms.example.com:9083"

    checked = recipe_lib.check(recipe, _PROFILES)
    self.assertEqual(
        checked.settings["metastore_host_port"], "hms.example.com:9083"
    )
    stripped = recipe_lib.for_extractor(recipe, _PROFILE)
    self.assertNotIn("metastore_host_port", stripped["source"]["config"])

  def test_required_rules_enforced(self):
    required_settings = {
        "mode": "trino",
        "include_catalog_name_in_ids": True,
        "enable_properties_merge": True,
        "simplify_nested_field_paths": True,
        "include_view_lineage": True,
        "emit_storage_lineage": True,
    }
    for setting, wrong_value in required_settings.items():
      with self.subTest(missing=setting):
        recipe = copy.deepcopy(self.recipe)
        del recipe["source"]["config"][setting]
        with self.assertRaisesRegex(
            errors.RefusalError, rf"does not set source\.config\.{setting}"
        ):
          recipe_lib.check(recipe, _PROFILES)

      with self.subTest(wrong=setting):
        recipe = copy.deepcopy(self.recipe)
        recipe["source"]["config"][setting] = wrong_value
        with self.assertRaisesRegex(
            errors.RefusalError, rf"source\.config\.{setting} is {wrong_value!r}"
        ):
          recipe_lib.check(recipe, _PROFILES)

  def test_optional_rules_enforced(self):
    for setting, bad_value in (
        ("convert_urns_to_lowercase", True),
        ("connection_type", "jdbc"),
        ("domain", {"urn:li:domain:sales": {"allow": [".*"]}}),
        ("profiling", {"enabled": True}),
    ):
      with self.subTest(setting=setting):
        recipe = copy.deepcopy(self.recipe)
        recipe["source"]["config"][setting] = bad_value
        with self.assertRaises(errors.RefusalError):
          recipe_lib.check(recipe, _PROFILES)


class EndToEndBuildTest(unittest.TestCase):

  def _sample_output(self) -> entities_lib.DatahubOutput:
    return entities_lib.DatahubOutput(
        entities=(
            _catalog_container(),
            _schema_container(name="sales", urn=_DB_SALES_URN),
            _schema_container(name="analytics", urn=_DB_ANALYTICS_URN),
            _dataset(
                urn=_TABLE_URN,
                name="orders",
                container=_DB_SALES_URN,
                description="Orders fact table.",
                custom_properties={
                    "table_type": "EXTERNAL_TABLE",
                    "table_location": "s3://acme-lake/sales/orders",
                    "spark.sql.sources.provider": "delta",
                    "metadata_location": "s3://acme-lake/sales/orders/meta.json",
                    "partitioned_columns": "order_date",
                    "numFiles": "10",
                    "numRows": "500",
                    "totalSize": "2048",
                },
            ),
            _dataset(
                urn=_VIEW_URN,
                name="recent_orders",
                sub_type="view",
                container=_DB_SALES_URN,
                custom_properties={"is_view": "True"},
                extra_aspects={
                    "viewProperties": {
                        "materialized": False,
                        "viewLanguage": "SQL",
                        "viewLogic": "SELECT * FROM sales.orders WHERE secret = 42",
                    }
                },
            ),
            _dataset(
                urn=_MV_URN,
                name="monthly_revenue_mv",
                sub_type="table",
                container=_DB_ANALYTICS_URN,
                custom_properties={
                    "table_type": "MATERIALIZED_VIEW",
                },
            ),
        ),
        records=20,
        repeated_aspects=0,
        run_id="hms-test-run",
        last_observed_ms=1700000000000,
    )

  def test_build_import_items_thrift_fqns_and_security(self):
    converted = convert_lib.convert(
        _PROFILE,
        "hms-prod",
        _THRIFT_SETTINGS,
        self._sample_output(),
        allow_empty=False,
    )
    items = import_items.build(_PROFILE, converted, _TARGET)
    by_id = {
        item["entry"]["name"].split("/entries/", 1)[1]: item for item in items
    }

    self.assertEqual(
        {
            eid: item["entry"]["fullyQualifiedName"]
            for eid, item in by_id.items()
        },
        {
            "instance/hms-prod": "hive_metastore:`hms.example.com:9083`",
            "instance/hms-prod/namespaces/sales": (
                "hive_metastore:`hms.example.com:9083`.sales"
            ),
            "instance/hms-prod/namespaces/analytics": (
                "hive_metastore:`hms.example.com:9083`.analytics"
            ),
            "instance/hms-prod/namespaces/sales/tables/orders": (
                "hive_metastore:`hms.example.com:9083`.sales.orders"
            ),
            "instance/hms-prod/namespaces/sales/views/recent_orders": (
                "hive_metastore:`hms.example.com:9083`.sales.recent_orders"
            ),
            "instance/hms-prod/namespaces/analytics/views/monthly_revenue_mv": (
                "hive_metastore:`hms.example.com:9083`"
                ".analytics.monthly_revenue_mv"
            ),
        },
    )

    serialized = json.dumps(items)
    self.assertNotIn("urn:li:", serialized)
    self.assertNotIn("datahub", serialized.lower())
    self.assertNotIn("SELECT * FROM", serialized)

  def test_build_import_items_sql_fallback_custom_fqns(self):
    sql_settings = {
        "platform_instance": "hms-prod",
        "connection_type": "sql",
        "host_port": "pg.internal:5432",
    }
    converted = convert_lib.convert(
        _PROFILE,
        "hms-prod",
        sql_settings,
        self._sample_output(),
        allow_empty=False,
    )
    items = import_items.build(_PROFILE, converted, _TARGET)
    by_id = {
        item["entry"]["name"].split("/entries/", 1)[1]: item for item in items
    }

    self.assertEqual(
        {
            eid: item["entry"]["fullyQualifiedName"]
            for eid, item in by_id.items()
        },
        {
            "instance/hms-prod": "custom:hive:hms-prod",
            "instance/hms-prod/namespaces/sales": "custom:hive:hms-prod.sales",
            "instance/hms-prod/namespaces/analytics": (
                "custom:hive:hms-prod.analytics"
            ),
            "instance/hms-prod/namespaces/sales/tables/orders": (
                "custom:hive:hms-prod.sales.orders"
            ),
            "instance/hms-prod/namespaces/sales/views/recent_orders": (
                "custom:hive:hms-prod.sales.recent_orders"
            ),
            "instance/hms-prod/namespaces/analytics/views/monthly_revenue_mv": (
                "custom:hive:hms-prod.analytics.monthly_revenue_mv"
            ),
        },
    )

    self.assertEqual(
        by_id["instance/hms-prod/namespaces/sales/tables/orders"]["entry"][
            "entrySource"
        ]["resource"],
        f"projects/{_TARGET.resource_project}/instances/hms-prod/namespaces/sales/tables/orders",
    )

  def test_loopback_and_sql_metastore_host_port_and_uri_sanitization(self):
    for settings in (
        {
            "platform_instance": "hms-prod",
            "connection_type": "thrift",
            "host_port": "user:pass@localhost:9083",
        },
        {
            "platform_instance": "hms-prod",
            "connection_type": "sql",
            "host_port": "db.internal:5432",
            "metastore_host_port": "127.0.0.1:9083",
        },
    ):
      with self.subTest(connection_type=settings["connection_type"]):
        converted = convert_lib.convert(
            _PROFILE,
            "hms-prod",
            settings,
            self._sample_output(),
            allow_empty=False,
        )
        items = import_items.build(_PROFILE, converted, _TARGET)
        for item in items:
          self.assertNotIn("fullyQualifiedName", item["entry"])

    sql_with_hms = convert_lib.convert(
        _PROFILE,
        "hms-prod",
        {
            "platform_instance": "hms-prod",
            "connection_type": "sql",
            "host_port": "db.internal:5432",
            "metastore_host_port": "user:pass@hms.example.com:9083",
        },
        self._sample_output(),
        allow_empty=False,
    )
    items = import_items.build(_PROFILE, sql_with_hms, _TARGET)
    self.assertEqual(
        items[0]["entry"]["fullyQualifiedName"],
        "hive_metastore:`hms.example.com:9083`",
    )

    cred_output = entities_lib.DatahubOutput(
        entities=(
            _catalog_container(),
            _schema_container(name="sales", urn=_DB_SALES_URN),
            _dataset(
                urn=_TABLE_URN,
                name="orders",
                container=_DB_SALES_URN,
                custom_properties={
                    "table_type": "EXTERNAL_TABLE",
                    "table_location": "s3://AKIA:SECRET@acme-lake/sales/orders?sig=1",
                    "metadata_location": "s3://AKIA:SECRET@acme-lake/sales/orders/meta.json?sig=1",
                },
            ),
        ),
        records=3,
        repeated_aspects=0,
        run_id="hms-cred-test",
        last_observed_ms=1700000000000,
    )
    cred_conv = convert_lib.convert(
        _PROFILE, "hms-prod", _THRIFT_SETTINGS, cred_output, allow_empty=False
    )
    tbl = cred_conv.objects[1]
    self.assertEqual(
        tbl.aspects[lakehouse.STORAGE_ASPECT]["sourceUris"],
        ["s3://acme-lake/sales/orders"],
    )
    self.assertEqual(
        tbl.aspects[lakehouse.TABLE_SNAPSHOT_ASPECT]["metadataLocation"],
        "s3://acme-lake/sales/orders/meta.json",
    )

  def test_non_root_catalog_container_is_refused(self):
    nested_catalog = model.Entity(
        "urn:li:container:nested-cat",
        "container",
        _with_instance({
            "containerProperties": {"name": "nested"},
            "subTypes": {"typeNames": ["Catalog"]},
            "container": {"container": _CATALOG_URN},
        }),
    )
    res = _convert(_catalog_container(), nested_catalog)
    self.assertTrue(res.problems)

  def test_any_extractor_warning_refused(self):
    unexpected = extraction.Extraction(
        warnings=(extraction.LogEntry(None, "Failed to process table"),),
        warning_total=1,
        records_written=5,
    )
    with self.assertRaisesRegex(
        errors.RefusalError, "warning that is not known to be harmless"
    ):
      extraction.check(unexpected, _PROFILE.normal_warnings)


if __name__ == "__main__":
  unittest.main()
