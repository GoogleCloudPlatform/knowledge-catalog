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

"""Tests of the Apache Hive (HiveServer2, `hive`) profile."""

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
from kc_connector.profiles import hive
import yaml

_PROFILE = hive.HiveProfile()
_PROFILES = {"hive": _PROFILE}
_RECIPES = pathlib.Path(kc_connector.__file__).parent / "recipes"
_HMS_SETTINGS = {
    "platform_instance": "hive-prod",
    "metastore_host_port": "hms.example.com:9083",
}
_CUSTOM_SETTINGS = {
    "platform_instance": "hive-prod",
}
_INSTANCE_URN = model.platform_instance_urn("hive", "hive-prod")
_PLATFORM_URN = model.platform_urn("hive")

_DB_SALES_URN = "urn:li:container:hive-db-sales"
_DB_ANALYTICS_URN = "urn:li:container:hive-db-analytics"
_TABLE_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:hive,hive-prod.hive_sales.orders,PROD)"
)
_VIEW_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:hive,"
    "hive-prod.hive_sales.recent_orders,PROD)"
)
_MV_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:hive,"
    "hive-prod.hive_analytics.monthly_revenue_mv,PROD)"
)
_TARGET = import_items.Target(
    project_number="123456789",
    location="us-central1",
    entry_group="hive-prod-eg",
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
    field_path: str = "order_id",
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


def _db_container(
    name: str = "hive_sales",
    urn: str = _DB_SALES_URN,
    *,
    description: str | None = None,
    sub_type: str = "Database",
) -> model.Entity:
  props: dict[str, Any] = {"name": name}
  if description is not None:
    props["description"] = description
  return model.Entity(
      urn,
      "container",
      _with_instance({
          "containerProperties": props,
          "subTypes": {"typeNames": [sub_type]},
      }),
  )


def _dataset(
    urn: str = _TABLE_URN,
    name: str = "orders",
    *,
    sub_type: str = "Table",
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
      list(entities), _HMS_SETTINGS if settings is None else settings
  )


class TopLevelAndFqnTest(unittest.TestCase):

  def test_profile_constants(self):
    self.assertEqual(_PROFILE.source_type, "hive")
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
    self.assertEqual(_PROFILE.normal_warnings, ())
    self.assertNotIn("viewProperties", _PROFILE.aspects_read)

  def test_top_level_with_metastore_host_port_and_default_port(self):
    top = _PROFILE.top_level("hive-prod", _HMS_SETTINGS)
    self.assertEqual(top.level, lakehouse.INSTANCE)
    self.assertEqual(top.name, "hive-prod")
    self.assertEqual(top.native_type, "METASTORE")
    self.assertEqual(top.fqn_name, "hms.example.com:9083")
    self.assertFalse(top.omit_fqn)
    self.assertIsNone(top.fqn)

    top_default = _PROFILE.top_level(
        "hive-prod",
        {
            "platform_instance": "hive-prod",
            "metastore_host_port": "hms.example.com",
        },
    )
    self.assertEqual(top_default.fqn_name, "hms.example.com:9083")
    self.assertFalse(top_default.omit_fqn)

  def test_top_level_loopback_metastore_omits_fqn(self):
    for addr in ("localhost:9083", "127.0.0.1:9083", "[::1]:9083"):
      with self.subTest(addr=addr):
        top = _PROFILE.top_level(
            "hive-prod",
            {
                "platform_instance": "hive-prod",
                "metastore_host_port": addr,
            },
        )
        self.assertTrue(top.omit_fqn)

  def test_top_level_without_metastore_uses_custom_fqn(self):
    top = _PROFILE.top_level("hive-prod", _CUSTOM_SETTINGS)
    self.assertFalse(top.omit_fqn)
    self.assertEqual(
        top.fqn, model.FqnForm("custom", ("hive-prod",), subtype="hive")
    )


class ConvertTest(unittest.TestCase):

  def test_maps_database_container_to_namespace(self):
    conversion = _convert(_db_container(name="hive_sales"))
    self.assertEqual(conversion.problems, ())
    self.assertEqual(conversion.skipped, ())
    self.assertEqual(
        conversion.objects,
        (
            model.SourceObject(
                level=lakehouse.NAMESPACE,
                name="hive_sales",
                native_type="DATABASE",
                properties={},
                urn=_DB_SALES_URN,
                parent_urn=None,
            ),
        ),
    )

  def test_external_table_describe_formatted_aspects_and_mixed_schema(self):
    conversion = _convert(
        _db_container(),
        _dataset(
            description="External orders fact table.",
            custom_properties={
                "Database": "hive_sales",
                "Owner": "hive",
                "Location": "s3a://acme-lake/sales/orders/",
                "Table Type": "EXTERNAL_TABLE",
                "InputFormat": (
                    "org.apache.hadoop.hive.ql.io.parquet."
                    "MapredParquetInputFormat"
                ),
                "OutputFormat": (
                    "org.apache.hadoop.hive.ql.io.parquet."
                    "MapredParquetOutputFormat"
                ),
                "SerDe Library": (
                    "org.apache.hadoop.hive.ql.io.parquet.serde."
                    "ParquetHiveSerDe"
                ),
                "Compressed": "No",
                "Table Parameters: EXTERNAL": "TRUE",
                "Table Parameters: parquet.compression": "SNAPPY",
                "Table Parameters: spark.sql.sources.provider": "delta",
                "Table Parameters: metadata_location": (
                    "s3://acme-lake/sales/orders/_delta_log/00010.json"
                ),
                "Table Parameters: numFiles": "42",
                "Table Parameters: numRows": "150000",
                "Table Parameters: totalSize": "52428800",
                "Table Parameters: comment": "External orders fact table.",
                "Table Parameters: internal_secret_token": "do-not-leak",
            },
            fields=[
                _field(
                    "order_id",
                    "bigint",
                    "NumberType",
                    description="Primary order ID",
                ),
                _field(
                    "[version=2.0].[type=struct].[type=struct].shipping",
                    "struct<region:string,carrier:string>",
                    "RecordType",
                    description="Shipping details",
                ),
                # Nested field shares name with partition col; must NOT appear
                # in data-layout.partitionFields even if flagged.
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
                    "[version=2.0].[type=struct].[type=map].[type=string].attributes",
                    "map<string,string>",
                    "MapType",
                ),
                _field(
                    "order_date",
                    "date",
                    "DateType",
                    is_partitioning_key=True,
                ),
                _field(
                    "region",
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
        {
            "EXTERNAL": "TRUE",
            "parquet.compression": "SNAPPY",
            "SerDe Library": (
                "org.apache.hadoop.hive.ql.io.parquet.serde.ParquetHiveSerDe"
            ),
            "OutputFormat": (
                "org.apache.hadoop.hive.ql.io.parquet."
                "MapredParquetOutputFormat"
            ),
            "Compressed": "No",
            "schema_source": "DECLARED",
        },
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
            "format": "PARQUET",
            "sizeBytes": 52428800,
            "numItems": 150000,
        },
    )
    self.assertEqual(
        table.aspects[lakehouse.DATA_LAYOUT_ASPECT],
        {
            "locationFqn": "s3:acme-lake.sales/orders",
            "nativeFormat": (
                "org.apache.hadoop.hive.ql.io.parquet.MapredParquetInputFormat"
            ),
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
    self.assertIsNotNone(table.schema)
    by_name = {f.name: f for f in table.schema.fields}
    self.assertEqual(by_name["order_id"].metadata_type, "NUMBER")
    self.assertIsNone(by_name["order_id"].mode)
    self.assertEqual(by_name["shipping"].metadata_type, "STRUCT")
    self.assertEqual(
        [(c.name, c.metadata_type) for c in by_name["shipping"].fields],
        [("region", "STRING")],
    )
    self.assertEqual(by_name["tags"].metadata_type, "OTHER")
    self.assertEqual(by_name["tags"].mode, "REPEATED")
    self.assertEqual(by_name["attributes"].metadata_type, "OTHER")
    self.assertEqual(by_name["order_date"].metadata_type, "DATETIME")

  def test_storage_formats_orc_text_and_unknown_input_format(self):
    cases = [
        (
            "org.apache.hadoop.hive.ql.io.orc.OrcInputFormat",
            "ORC",
        ),
        (
            "org.apache.hadoop.mapred.TextInputFormat",
            "TEXT",
        ),
        (
            "com.example.CustomBinaryInputFormat",
            None,
        ),
    ]
    for input_fmt, expected_storage_fmt in cases:
      with self.subTest(input_fmt=input_fmt):
        conversion = _convert(
            _db_container(),
            _dataset(
                custom_properties={
                    "Table Type": "MANAGED_TABLE",
                    "Location": "file:/opt/hive/data/warehouse/t",
                    "InputFormat": input_fmt,
                }
            ),
        )
        self.assertEqual(conversion.problems, ())
        table = conversion.objects[1]
        self.assertEqual(
            table.aspects[lakehouse.STORAGE_ASPECT].get("format"),
            expected_storage_fmt,
        )
        self.assertEqual(
            table.aspects[lakehouse.DATA_LAYOUT_ASPECT]["nativeFormat"],
            input_fmt,
        )

  def test_table_details_markers_without_guessing(self):
    cases = [
        (
            {
                "Table Type": "MANAGED_TABLE",
                "Table Parameters: table_type": "ICEBERG",
            },
            {
                "tableFormat": "ICEBERG",
                "nativeTableFormat": "ICEBERG",
                "tableType": "MANAGED",
                "nativeTableType": "MANAGED_TABLE",
            },
        ),
        (
            {
                "Table Type": "EXTERNAL_TABLE",
                "Table Parameters: spark.sql.sources.provider": "hudi",
            },
            {
                "tableFormat": "HUDI",
                "nativeTableFormat": "hudi",
                "tableType": "EXTERNAL",
                "nativeTableType": "EXTERNAL_TABLE",
            },
        ),
        # Never guess format from InputFormat or metadata_location alone.
        (
            {
                "Table Type": "EXTERNAL_TABLE",
                "InputFormat": "org.apache.hadoop.hive.ql.io.orc.OrcInputFormat",
                "Table Parameters: metadata_location": (
                    "s3://bucket/table/metadata/v1.json"
                ),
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
            _db_container(),
            _dataset(custom_properties=custom),
        )
        self.assertEqual(conversion.problems, ())
        table = conversion.objects[1]
        self.assertEqual(
            table.aspects.get(lakehouse.TABLE_DETAILS_ASPECT), expected
        )

  def test_materialized_view_maps_to_lakehouse_view_without_sql(self):
    conversion = _convert(
        _db_container(name="hive_analytics", urn=_DB_ANALYTICS_URN),
        _dataset(
            urn=_MV_URN,
            name="monthly_revenue_mv",
            sub_type="Table",
            container=_DB_ANALYTICS_URN,
            description="Precomputed monthly revenue.",
            custom_properties={
                "Table Type": "MATERIALIZED_VIEW",
                "Location": "file:/opt/hive/data/warehouse/mv",
                "InputFormat": "org.apache.hadoop.hive.ql.io.orc.OrcInputFormat",
                "Original Query": (
                    "SELECT * FROM hive_sales.orders WHERE secret = "
                    "'SECRET_HIVE_VIEW_SQL_999'"
                ),
                "Expanded Query": "SELECT * FROM hive_sales.orders",
            },
        ),
    )

    self.assertEqual(conversion.problems, ())
    mv = conversion.objects[1]
    self.assertEqual(mv.level, lakehouse.VIEW)
    self.assertEqual(mv.native_type, "MATERIALIZED_VIEW")
    self.assertEqual(mv.properties, {"schema_source": "DECLARED"})
    self.assertEqual(mv.aspects, {})

  def test_view_strips_all_sql_and_last_subtype_wins(self):
    # Simulate real HiveServer2 output: `subTypes: ["Table"]` followed by
    # `viewProperties` followed by `subTypes: ["View"]`.
    records = [
        {
            "entityType": "container",
            "entityUrn": _DB_SALES_URN,
            "changeType": "UPSERT",
            "aspectName": "containerProperties",
            "aspect": {"json": {"name": "hive_sales"}},
        },
        {
            "entityType": "container",
            "entityUrn": _DB_SALES_URN,
            "changeType": "UPSERT",
            "aspectName": "dataPlatformInstance",
            "aspect": {
                "json": {
                    "platform": _PLATFORM_URN,
                    "instance": _INSTANCE_URN,
                }
            },
        },
        {
            "entityType": "container",
            "entityUrn": _DB_SALES_URN,
            "changeType": "UPSERT",
            "aspectName": "subTypes",
            "aspect": {"json": {"typeNames": ["Database"]}},
        },
        {
            "entityType": "dataset",
            "entityUrn": _VIEW_URN,
            "changeType": "UPSERT",
            "aspectName": "container",
            "aspect": {"json": {"container": _DB_SALES_URN}},
        },
        {
            "entityType": "dataset",
            "entityUrn": _VIEW_URN,
            "changeType": "UPSERT",
            "aspectName": "dataPlatformInstance",
            "aspect": {
                "json": {
                    "platform": _PLATFORM_URN,
                    "instance": _INSTANCE_URN,
                }
            },
        },
        {
            "entityType": "dataset",
            "entityUrn": _VIEW_URN,
            "changeType": "UPSERT",
            "aspectName": "datasetProperties",
            "aspect": {
                "json": {
                    "name": "recent_orders",
                    "description": "Recent orders view in Hive",
                    "customProperties": {
                        "Table Type": "VIRTUAL_VIEW",
                        "SerDe Library": "null",
                        "Original Query": "SELECT order_id FROM hive_sales.orders",
                        "None ": "WHERE region <> \"SECRET_HIVE_VIEW_SQL_999\"",
                        "Expanded Query": "SELECT `orders`.`order_id`",
                    },
                }
            },
        },
        {
            "entityType": "dataset",
            "entityUrn": _VIEW_URN,
            "changeType": "UPSERT",
            "aspectName": "schemaMetadata",
            "aspect": {"json": {"fields": [_field()]}},
        },
        {
            "entityType": "dataset",
            "entityUrn": _VIEW_URN,
            "changeType": "UPSERT",
            "aspectName": "subTypes",
            "aspect": {"json": {"typeNames": ["Table"]}},
        },
        {
            "entityType": "dataset",
            "entityUrn": _VIEW_URN,
            "changeType": "UPSERT",
            "aspectName": "viewProperties",
            "aspect": {
                "json": {
                    "materialized": False,
                    "viewLanguage": "SQL",
                    "viewLogic": (
                        "CREATE VIEW recent_orders AS SELECT order_id FROM "
                        "orders WHERE region <> 'SECRET_HIVE_VIEW_SQL_999'"
                    ),
                }
            },
        },
        {
            "entityType": "dataset",
            "entityUrn": _VIEW_URN,
            "changeType": "UPSERT",
            "aspectName": "subTypes",
            "aspect": {"json": {"typeNames": ["View"]}},
        },
    ]

    sys_meta = {"runId": "hive-test-run", "lastObserved": 1700000000000}
    parsed = entities_lib.parse([{**r, "systemMetadata": sys_meta} for r in records])
    self.assertEqual(parsed.repeated_aspects, 1)
    converted = convert_lib.convert(
        _PROFILE, "hive-prod", _HMS_SETTINGS, parsed, allow_empty=False
    )
    items = import_items.build(_PROFILE, converted, _TARGET)
    by_id = {
        item["entry"]["name"].split("/entries/", 1)[1]: item for item in items
    }
    view_entry = by_id["instance/hive-prod/namespaces/hive_sales/views/recent_orders"]
    self.assertIn("lakehouse-view", view_entry["entry"]["entryType"])
    serialized = json.dumps(items)
    self.assertNotIn("SECRET_HIVE_VIEW_SQL_999", serialized)
    self.assertNotIn("CREATE VIEW", serialized)
    self.assertNotIn("Original Query", serialized)

  def test_non_catalog_entities_skipped_and_problems_reported(self):
    tag_entity = model.Entity("urn:li:tag:env:prod", "tag", {})
    conversion = _convert(_db_container(), tag_entity)
    self.assertEqual(conversion.problems, ())
    self.assertEqual(
        conversion.skipped,
        (model.Skipped("urn:li:tag:env:prod", "tag entity"),),
    )

    cases = {
        "entities of type 'dataFlow'": [
            model.Entity("urn:li:dataFlow:(hive,f1,PROD)", "dataFlow", {})
        ],
        r"sub-types \['Catalog'\]": [
            _db_container(sub_type="Catalog")
        ],
        r"sub-types \['Topic'\]": [
            _db_container(),
            _dataset(sub_type="Topic"),
        ],
        "names no parent database": [_dataset(container=None)],
        "has no name": [_db_container(name="")],
        "has no list of fields": [
            _db_container(),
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
    self.text = (_RECIPES / "hive.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_recipe_check_and_has_no_datahub_or_creds(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.profile.source_type, "hive")
    self.assertEqual(checked.key, "hive-prod")
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertEqual(self.config["username"], "${HIVE_USER}")
    self.assertEqual(self.config["password"], "${HIVE_PASSWORD}")
    connect_args = self.config["options"]["connect_args"]
    self.assertEqual(connect_args["auth_mechanism"], "LDAP")
    self.assertIs(connect_args["use_ssl"], True)
    self.assertIs(connect_args["verify_cert"], True)
    self.assertNotIn("datahub", self.text.lower())

  def test_connector_only_setting_stripped_for_extractor(self):
    recipe = copy.deepcopy(self.recipe)
    recipe["source"]["config"]["metastore_host_port"] = "hms.example.com:9083"

    checked = recipe_lib.check(recipe, _PROFILES)
    self.assertEqual(
        checked.settings["metastore_host_port"], "hms.example.com:9083"
    )
    stripped = recipe_lib.for_extractor(recipe, _PROFILE)
    self.assertNotIn("metastore_host_port", stripped["source"]["config"])

  def test_required_rules_enforced(self):
    required_settings = (
        ("include_view_lineage", True),
        ("emit_storage_lineage", True),
        ("profiling.enabled", True),
        ("classification.enabled", True),
    )
    for setting, wrong_value in required_settings:
      with self.subTest(missing=setting):
        recipe = copy.deepcopy(self.recipe)
        parts = setting.split(".")
        target = recipe["source"]["config"]
        for part in parts[:-1]:
          target = target[part]
        del target[parts[-1]]
        with self.assertRaisesRegex(
            errors.RefusalError, rf"does not set source\.config\.{setting}"
        ):
          recipe_lib.check(recipe, _PROFILES)

      with self.subTest(wrong=setting):
        recipe = copy.deepcopy(self.recipe)
        parts = setting.split(".")
        target = recipe["source"]["config"]
        for part in parts[:-1]:
          target = target[part]
        target[parts[-1]] = wrong_value
        with self.assertRaisesRegex(
            errors.RefusalError, rf"source\.config\.{setting} is {wrong_value!r}"
        ):
          recipe_lib.check(recipe, _PROFILES)

  def test_optional_rules_enforced(self):
    for setting, bad_value in (
        ("convert_urns_to_lowercase", True),
        ("include_table_location_lineage", True),
        ("domain", {"urn:li:domain:sales": {"allow": [".*"]}}),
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
            _db_container(name="hive_sales", urn=_DB_SALES_URN),
            _db_container(name="hive_analytics", urn=_DB_ANALYTICS_URN),
            _dataset(
                urn=_TABLE_URN,
                name="orders",
                container=_DB_SALES_URN,
                description="Orders fact table.",
                custom_properties={
                    "Table Type": "EXTERNAL_TABLE",
                    "Location": "s3://acme-lake/sales/orders",
                    "InputFormat": (
                        "org.apache.hadoop.hive.ql.io.parquet."
                        "MapredParquetInputFormat"
                    ),
                    "Table Parameters: spark.sql.sources.provider": "delta",
                    "Table Parameters: metadata_location": (
                        "s3://acme-lake/sales/orders/meta.json"
                    ),
                    "Table Parameters: numFiles": "10",
                    "Table Parameters: numRows": "500",
                    "Table Parameters: totalSize": "2048",
                },
            ),
            _dataset(
                urn=_VIEW_URN,
                name="recent_orders",
                sub_type="View",
                container=_DB_SALES_URN,
                custom_properties={
                    "Table Type": "VIRTUAL_VIEW",
                    "Original Query": "SELECT * FROM orders",
                    "None ": "WHERE x <> 'SECRET_HIVE_VIEW_SQL_999'",
                },
                extra_aspects={
                    "viewProperties": {
                        "materialized": False,
                        "viewLanguage": "SQL",
                        "viewLogic": (
                            "CREATE VIEW recent_orders AS SELECT * FROM orders "
                            "WHERE x <> 'SECRET_HIVE_VIEW_SQL_999'"
                        ),
                    }
                },
            ),
            _dataset(
                urn=_MV_URN,
                name="monthly_revenue_mv",
                sub_type="Table",
                container=_DB_ANALYTICS_URN,
                custom_properties={
                    "Table Type": "MATERIALIZED_VIEW",
                    "Original Query": "SELECT count(*) FROM orders",
                },
            ),
        ),
        records=20,
        repeated_aspects=1,
        run_id="hive-test-run",
        last_observed_ms=1700000000000,
    )

  def test_build_import_items_hms_fqns_and_security(self):
    converted = convert_lib.convert(
        _PROFILE,
        "hive-prod",
        _HMS_SETTINGS,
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
            "instance/hive-prod": "hive_metastore:`hms.example.com:9083`",
            "instance/hive-prod/namespaces/hive_sales": (
                "hive_metastore:`hms.example.com:9083`.hive_sales"
            ),
            "instance/hive-prod/namespaces/hive_analytics": (
                "hive_metastore:`hms.example.com:9083`.hive_analytics"
            ),
            "instance/hive-prod/namespaces/hive_sales/tables/orders": (
                "hive_metastore:`hms.example.com:9083`.hive_sales.orders"
            ),
            "instance/hive-prod/namespaces/hive_sales/views/recent_orders": (
                "hive_metastore:`hms.example.com:9083`.hive_sales.recent_orders"
            ),
            "instance/hive-prod/namespaces/hive_analytics/views/monthly_revenue_mv": (
                "hive_metastore:`hms.example.com:9083`"
                ".hive_analytics.monthly_revenue_mv"
            ),
        },
    )

    self.assertEqual(
        by_id["instance/hive-prod/namespaces/hive_sales/tables/orders"][
            "entry"
        ]["entrySource"]["resource"],
        f"projects/{_TARGET.resource_project}/instances/hive-prod/namespaces/hive_sales/tables/orders",
    )

    serialized = json.dumps(items)
    self.assertNotIn("urn:li:", serialized)
    self.assertNotIn("datahub", serialized.lower())
    self.assertNotIn("SECRET_HIVE_VIEW_SQL_999", serialized)
    self.assertNotIn("SELECT ", serialized)

  def test_loopback_metastore_omits_fqn_and_literal_null_filtered(self):
    output = entities_lib.DatahubOutput(
        entities=(
            _db_container(),
            _dataset(
                sub_type="Table",
                custom_properties={
                    "Table Type": "null",
                    "Location": "s3://AKIA:SECRET@acme-lake/sales/orders?sig=1",
                    "Table Parameters: metadata_location": "null",
                },
            ),
            _dataset(
                urn="urn:li:dataset:(urn:li:dataPlatform:hive,hive-prod.hive_sales.v_tbl,PROD)",
                name="v_tbl",
                sub_type="Table",
                custom_properties={"Table Type": "VIRTUAL_VIEW"},
            ),
        ),
        records=3,
        repeated_aspects=0,
        run_id="hive-null-test",
        last_observed_ms=1700000000000,
    )
    converted = convert_lib.convert(
        _PROFILE,
        "hive-prod",
        {
            "platform_instance": "hive-prod",
            "metastore_host_port": "user:pass@localhost:9083",
        },
        output,
        allow_empty=False,
    )
    items = import_items.build(_PROFILE, converted, _TARGET)
    for item in items:
      self.assertNotIn("fullyQualifiedName", item["entry"])
    table_obj = converted.objects[1]
    self.assertNotIn(lakehouse.TABLE_DETAILS_ASPECT, table_obj.aspects)
    self.assertNotIn(lakehouse.TABLE_SNAPSHOT_ASPECT, table_obj.aspects)
    self.assertEqual(
        table_obj.aspects[lakehouse.STORAGE_ASPECT]["sourceUris"],
        ["s3://acme-lake/sales/orders"],
    )
    view_obj = converted.objects[2]
    self.assertEqual(view_obj.level, lakehouse.VIEW)
    self.assertEqual(view_obj.native_type, "VIEW")

    mv_as_view = _convert(
        _db_container(),
        _dataset(
            urn="urn:li:dataset:(urn:li:dataPlatform:hive,hive-prod.hive_sales.mv_v,PROD)",
            name="mv_v",
            sub_type="View",
            custom_properties={"Table Type": "MATERIALIZED_VIEW"},
        ),
    )
    self.assertEqual(mv_as_view.problems, ())
    self.assertEqual(mv_as_view.objects[1].level, lakehouse.VIEW)
    self.assertEqual(mv_as_view.objects[1].native_type, "MATERIALIZED_VIEW")

  def test_unexpected_warnings_refused(self):
    unexpected = extraction.Extraction(
        warnings=(extraction.LogEntry(None, "Failed to query HiveServer2"),),
        warning_total=1,
        records_written=5,
    )
    with self.assertRaisesRegex(
        errors.RefusalError, "warning that is not known to be harmless"
    ):
      extraction.check(unexpected, _PROFILE.normal_warnings)

  def test_build_import_items_custom_fqn_fallback(self):
    converted = convert_lib.convert(
        _PROFILE,
        "hive-prod",
        _CUSTOM_SETTINGS,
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
            "instance/hive-prod": "custom:hive:hive-prod",
            "instance/hive-prod/namespaces/hive_sales": (
                "custom:hive:hive-prod.hive_sales"
            ),
            "instance/hive-prod/namespaces/hive_analytics": (
                "custom:hive:hive-prod.hive_analytics"
            ),
            "instance/hive-prod/namespaces/hive_sales/tables/orders": (
                "custom:hive:hive-prod.hive_sales.orders"
            ),
            "instance/hive-prod/namespaces/hive_sales/views/recent_orders": (
                "custom:hive:hive-prod.hive_sales.recent_orders"
            ),
            "instance/hive-prod/namespaces/hive_analytics/views/monthly_revenue_mv": (
                "custom:hive:hive-prod.hive_analytics.monthly_revenue_mv"
            ),
        },
    )


if __name__ == "__main__":
  unittest.main()
