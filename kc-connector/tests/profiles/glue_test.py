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

"""Tests of the AWS Glue Data Catalog (`glue`) profile."""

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
from kc_connector.profiles import glue
import yaml

_PROFILE = glue.GlueProfile()
_PROFILES = {"glue": _PROFILE}
_RECIPES = pathlib.Path(kc_connector.__file__).parent / "recipes"
_SETTINGS = {"platform_instance": "analytics-prod", "aws_region": "us-east-1"}
_INSTANCE_URN = model.platform_instance_urn("glue", "analytics-prod")
_PLATFORM_URN = model.platform_urn("glue")

_DB_URN = "urn:li:container:glue-db-sales"
_TABLE_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:glue,analytics-prod.sales.orders,PROD)"
)
_VIEW_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:glue,"
    "analytics-prod.sales.recent_orders,PROD)"
)
_TARGET = import_items.Target(
    project_number="123456789",
    location="us-central1",
    entry_group="glue-analytics",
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
    nullable: bool = False,
    description: str | None = None,
) -> dict[str, Any]:
  result: dict[str, Any] = {
      "fieldPath": field_path,
      "nativeDataType": native_type,
      "type": {"type": {f"com.linkedin.schema.{type_class}": {}}},
      "nullable": nullable,
  }
  if description is not None:
    result["description"] = description
  return result


def _database(
    name: str = "sales",
    urn: str = _DB_URN,
    *,
    description: str | None = "Sales domain tables",
    qualified_name: str | None = "arn:aws:glue:us-east-1:123456789012:database/sales",
    sub_type: str = "Database",
) -> model.Entity:
  props: dict[str, Any] = {"name": name}
  if description is not None:
    props["description"] = description
  if qualified_name is not None:
    props["qualifiedName"] = qualified_name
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
    container: str | None = _DB_URN,
    description: str | None = None,
    qualified_name: str | None = (
        "arn:aws:glue:us-east-1:123456789012:table/sales/orders"
    ),
    custom_properties: dict[str, str] | None = None,
    fields: list[dict[str, Any]] | None = None,
    include_schema: bool = True,
    tags: list[str] | None = None,
    owners: list[str] | None = None,
    extra_aspects: dict[str, Any] | None = None,
) -> model.Entity:
  dataset_props: dict[str, Any] = {"name": name}
  if description is not None:
    dataset_props["description"] = description
  if qualified_name is not None:
    dataset_props["qualifiedName"] = qualified_name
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
  if tags is not None:
    aspects["globalTags"] = {
        "tags": [{"tag": f"urn:li:tag:{t}"} for t in tags]
    }
  if owners is not None:
    aspects["ownership"] = {
        "owners": [{"owner": f"urn:li:corpuser:{o}"} for o in owners]
    }
  if extra_aspects:
    aspects.update(extra_aspects)
  return model.Entity(urn, "dataset", _with_instance(aspects))


def _convert(
    *entities: model.Entity, settings: dict[str, Any] | None = None
) -> model.Conversion:
  return _PROFILE.convert(
      list(entities), _SETTINGS if settings is None else settings
  )


class TopLevelTest(unittest.TestCase):

  def test_profile_constants(self):
    self.assertEqual(_PROFILE.source_type, "glue")
    self.assertEqual(_PROFILE.platform, "glue")
    self.assertIs(_PROFILE.category, lakehouse.MAPPING)
    self.assertEqual(
        _PROFILE.levels,
        (lakehouse.INSTANCE, lakehouse.NAMESPACE, lakehouse.TABLE, lakehouse.VIEW),
    )
    self.assertEqual(_PROFILE.entry_source_system, "AWS_GLUE")
    self.assertEqual(_PROFILE.properties_system, "AWS_GLUE")
    self.assertEqual(_PROFILE.fqn_system, "aws_glue")
    self.assertEqual(
        dict(_PROFILE.fqn_subtypes),
        {
            lakehouse.INSTANCE: "catalog",
            lakehouse.NAMESPACE: "database",
            lakehouse.TABLE: "table",
            lakehouse.VIEW: "table",
        },
    )
    self.assertEqual(_PROFILE.key_setting, "platform_instance")
    self.assertTrue(_PROFILE.extractor_takes_key)

  def test_top_level_object(self):
    top = _PROFILE.top_level("analytics-prod", _SETTINGS)

    self.assertEqual(
        top,
        model.SourceObject(
            level=lakehouse.INSTANCE,
            name="analytics-prod",
            native_type="DATA_CATALOG",
            properties={},
            region="us-east-1",
            omit_fqn=True,
        ),
    )


class ConvertTest(unittest.TestCase):

  def test_database_container_maps_to_namespace(self):
    conversion = _convert(_database())

    self.assertEqual(conversion.problems, ())
    self.assertEqual(conversion.skipped, ())
    self.assertEqual(conversion.top_fqn_segments, ("us-east-1", "123456789012"))
    self.assertFalse(conversion.top_omit_fqn)
    self.assertEqual(conversion.top_region, "us-east-1")
    self.assertEqual(
        conversion.objects,
        (
            model.SourceObject(
                level=lakehouse.NAMESPACE,
                name="sales",
                native_type="DATABASE",
                properties={},
                urn=_DB_URN,
                parent_urn=None,
                description="Sales domain tables",
                region="us-east-1",
            ),
        ),
    )

  def test_iceberg_table_aspects_and_location_normalization(self):
    conversion = _convert(
        _database(),
        _dataset(
            description="One row per order.",
            custom_properties={
                "table_type": "ICEBERG",
                "Location": "s3a://acme-lake/sales/orders/",
                "InputFormat": (
                    "org.apache.hadoop.hive.ql.io.parquet.MapredParquetInputFormat"
                ),
                "metadata_location": (
                    "s3://acme-lake/sales/orders/metadata/00012.metadata.json"
                ),
                "totalSize": "1048576",
                "numRows": "42000",
                "classification": "parquet",
                "compressionType": "snappy",
                "secret_token": "do-not-leak",
                "datahub_internal_urn": "urn:li:dataset:something",
            },
            fields=[
                _field(
                    "[version=2.0].[type=long].order_id",
                    "bigint",
                    "NumberType",
                    nullable=False,
                    description="Primary order ID",
                ),
                _field(
                    "[version=2.0].[type=date].order_date",
                    "date",
                    "DateType",
                    nullable=True,
                ),
            ],
            owners=["data-platform"],
            tags=["sensitivity:confidential", "Team:Core Analytics"],
        ),
    )

    self.assertEqual(conversion.problems, ())
    table = conversion.objects[1]
    self.assertEqual(table.level, lakehouse.TABLE)
    self.assertEqual(table.native_type, "TABLE")
    self.assertEqual(table.region, "us-east-1")
    self.assertEqual(table.description, "One row per order.")
    # Only allowlisted properties + schema_source; secrets and arbitrary keys dropped.
    self.assertEqual(
        table.properties,
        {
            "classification": "parquet",
            "compressionType": "snappy",
            "schema_source": "DECLARED",
        },
    )
    self.assertEqual(
        table.aspects[lakehouse.TABLE_DETAILS_ASPECT],
        {"tableFormat": "ICEBERG", "nativeTableFormat": "ICEBERG"},
    )
    self.assertNotIn("tableType", table.aspects[lakehouse.TABLE_DETAILS_ASPECT])
    self.assertEqual(
        table.aspects[lakehouse.STORAGE_ASPECT],
        {
            "service": "S3",
            "sourceUris": ["s3a://acme-lake/sales/orders/"],
            "format": "PARQUET",
            "sizeBytes": 1048576,
            "numItems": 42000,
        },
    )
    self.assertEqual(
        table.aspects[lakehouse.DATA_LAYOUT_ASPECT],
        {
            "locationFqn": "s3:acme-lake.sales/orders",
            "nativeFormat": (
                "org.apache.hadoop.hive.ql.io.parquet.MapredParquetInputFormat"
            ),
        },
    )
    self.assertNotIn("partitionFields", table.aspects[lakehouse.DATA_LAYOUT_ASPECT])
    self.assertEqual(
        table.aspects[lakehouse.TABLE_SNAPSHOT_ASPECT],
        {
            "metadataLocation": (
                "s3://acme-lake/sales/orders/metadata/00012.metadata.json"
            )
        },
    )
    self.assertEqual(
        table.aspects[lakehouse.CONTACTS_ASPECT],
        {"identities": [{"role": "owner", "name": "data-platform"}]},
    )
    self.assertEqual(
        table.aspects[lakehouse.BUSINESS_TAGS_ASPECT],
        {
            "tags": [
                {"tagKey": "sensitivity", "tagValue": "confidential"},
                {"tagKey": "Team", "tagValue": "Core Analytics"},
            ]
        },
    )
    # Only label-safe tags become KC entrySource.labels (space in "Core Analytics" excluded).
    self.assertEqual(table.labels, {"sensitivity": "confidential"})
    # Glue never infers REQUIRED from nullable=False.
    self.assertIsNotNone(table.schema)
    self.assertEqual(
        [(f.name, f.data_type, f.metadata_type, f.mode) for f in table.schema.fields],
        [
            ("order_id", "bigint", "NUMBER", None),
            ("order_date", "date", "DATETIME", None),
        ],
    )
    self.assertEqual(table.schema.fields[0].description, "Primary order ID")

  def test_table_format_markers_and_no_guessing(self):
    cases = [
        ({"table_type": "ICEBERG"}, {"tableFormat": "ICEBERG", "nativeTableFormat": "ICEBERG"}),
        ({"spark.sql.sources.provider": "delta"}, {"tableFormat": "DELTA", "nativeTableFormat": "delta"}),
        ({"table_type": "HUDI"}, {"tableFormat": "HUDI", "nativeTableFormat": "HUDI"}),
        ({"spark.sql.sources.provider": "hive"}, {"tableFormat": "HIVE", "nativeTableFormat": "hive"}),
        ({"spark.sql.sources.provider": "paimon"}, {"tableFormat": "OTHER", "nativeTableFormat": "paimon"}),
        # Never guess format from InputFormat or metadata_location alone.
        (
            {
                "InputFormat": "org.apache.hadoop.hive.ql.io.parquet.MapredParquetInputFormat",
                "metadata_location": "s3://bucket/table/metadata/v1.json",
            },
            None,
        ),
    ]
    for custom, expected in cases:
      with self.subTest(custom=custom):
        conversion = _convert(_database(), _dataset(custom_properties=custom))
        self.assertEqual(conversion.problems, ())
        table = conversion.objects[1]
        self.assertEqual(
            table.aspects.get(lakehouse.TABLE_DETAILS_ASPECT), expected
        )

  def test_hive_table_with_negative_or_invalid_stats_omits_them(self):
    conversion = _convert(
        _database(),
        _dataset(
            custom_properties={
                "spark.sql.sources.provider": "hive",
                "Location": "s3://acme-lake/raw/events",
                "InputFormat": "org.apache.hadoop.hive.ql.io.orc.OrcInputFormat",
                "totalSize": "-1",
                "numRows": "not-a-number",
                "serde_serialization_library": (
                    "org.apache.hadoop.hive.ql.io.orc.OrcSerde"
                ),
                "bucket_columns": "['event_id']",
                "sort_columns": "[{'Column': 'ts', 'SortOrder': 1}]",
            }
        ),
    )

    self.assertEqual(conversion.problems, ())
    table = conversion.objects[1]
    self.assertEqual(
        table.aspects[lakehouse.STORAGE_ASPECT],
        {
            "service": "S3",
            "sourceUris": ["s3://acme-lake/raw/events"],
            "format": "ORC",
        },
    )
    self.assertEqual(
        table.properties["serde_serialization_library"],
        "org.apache.hadoop.hive.ql.io.orc.OrcSerde",
    )
    self.assertEqual(table.properties["bucket_columns"], "['event_id']")
    self.assertEqual(
        table.properties["sort_columns"],
        "[{'Column': 'ts', 'SortOrder': 1}]",
    )

  def test_view_strips_sql_and_omits_table_only_aspects(self):
    conversion = _convert(
        _database(),
        _dataset(
            urn=_VIEW_URN,
            name="recent_orders",
            sub_type="View",
            qualified_name=(
                "arn:aws:glue:us-east-1:123456789012:table/sales/recent_orders"
            ),
            custom_properties={
                "ViewOriginalText": "SELECT * FROM sales.orders WHERE secret = 1",
                "ViewExpandedText": "SELECT id FROM sales.orders",
                "view_definition": "CREATE VIEW recent_orders AS SELECT 1",
                "sql": "SELECT 1",
                "query": "SELECT 1",
                "definition": "SELECT 1",
                "Location": "s3://acme-lake/should-not-become-storage",
                "classification": "parquet",
                "OutputFormat": "org.apache.hadoop.hive.ql.io.parquet.MapredParquetOutputFormat",
                "SerdeInfo": "{'Parameters': {'secret': 'token'}}",
                "table_type": "ICEBERG",
                "metadata_location": "s3://acme-lake/meta.json",
            },
            tags=["tier:gold"],
            owners=["alice%40example.com"],
            extra_aspects={
                "viewProperties": {
                    "materialized": False,
                    "viewLanguage": "SQL",
                    "viewLogic": "SELECT * FROM sales.orders",
                }
            },
        ),
    )

    self.assertEqual(conversion.problems, ())
    view = conversion.objects[1]
    self.assertEqual(view.level, lakehouse.VIEW)
    self.assertEqual(view.native_type, "VIEW")
    self.assertEqual(view.properties, {"schema_source": "DECLARED"})
    for forbidden in (
        lakehouse.TABLE_DETAILS_ASPECT,
        lakehouse.STORAGE_ASPECT,
        lakehouse.DATA_LAYOUT_ASPECT,
        lakehouse.TABLE_SNAPSHOT_ASPECT,
    ):
      self.assertNotIn(forbidden, view.aspects)
    self.assertEqual(
        view.aspects[lakehouse.BUSINESS_TAGS_ASPECT],
        {"tags": [{"tagKey": "tier", "tagValue": "gold"}]},
    )
    self.assertEqual(
        view.aspects[lakehouse.CONTACTS_ASPECT],
        {
            "identities": [
                {"role": "owner", "name": "alice@example.com", "id": "alice@example.com"}
            ]
        },
    )

  def test_empty_schema_counts_as_not_delivered(self):
    conversion = _convert(_database(), _dataset(fields=[]))

    self.assertEqual(conversion.problems, ())
    table = conversion.objects[1]
    self.assertIsNone(table.schema)
    self.assertNotIn("schema_source", table.properties)

  def test_nested_v2_schema_and_repeated_array_mode(self):
    conversion = _convert(
        _database(),
        _dataset(
            fields=[
                _field(
                    "[version=2.0].[type=struct].customer",
                    "struct<id:string,tags:array<string>>",
                    "RecordType",
                ),
                _field(
                    "[version=2.0].[type=struct].customer.[type=string].id",
                    "string",
                    "StringType",
                ),
                _field(
                    "[version=2.0].[type=struct].customer.[type=array].tags",
                    "array<string>",
                    "ArrayType",
                ),
            ]
        ),
    )

    self.assertEqual(conversion.problems, ())
    schema = conversion.objects[1].schema
    self.assertIsNotNone(schema)
    (customer,) = schema.fields
    self.assertEqual(customer.name, "customer")
    self.assertEqual(customer.metadata_type, "STRUCT")
    self.assertIsNone(customer.mode)
    self.assertEqual(
        [(c.name, c.metadata_type, c.mode) for c in customer.fields],
        [("id", "STRING", None), ("tags", "OTHER", "REPEATED")],
    )

  def test_missing_arn_sets_top_omit_fqn(self):
    conversion = _convert(
        _database(qualified_name=None),
        _dataset(qualified_name="sales.orders"),
    )

    self.assertEqual(conversion.problems, ())
    self.assertIsNone(conversion.top_fqn_segments)
    self.assertTrue(conversion.top_omit_fqn)
    self.assertEqual(conversion.top_region, "us-east-1")

  def test_govcloud_arn_is_supported(self):
    settings = {"platform_instance": "gov-prod", "aws_region": "us-gov-west-1"}
    conversion = _convert(
        _database(
            qualified_name="arn:aws-us-gov:glue:us-gov-west-1:123456789012:database/sales"
        ),
        settings=settings,
    )

    self.assertEqual(conversion.problems, ())
    self.assertEqual(
        conversion.top_fqn_segments, ("us-gov-west-1", "123456789012")
    )
    self.assertFalse(conversion.top_omit_fqn)

  def test_non_catalog_entities_are_skipped(self):
    tag_entity = model.Entity("urn:li:tag:tier:gold", "tag", {})
    user_entity = model.Entity("urn:li:corpuser:alice", "corpuser", {})

    conversion = _convert(_database(), tag_entity, user_entity)

    self.assertEqual(conversion.problems, ())
    self.assertEqual(
        conversion.skipped,
        (
            model.Skipped("urn:li:tag:tier:gold", "tag entity"),
            model.Skipped("urn:li:corpuser:alice", "corpuser entity"),
        ),
    )

  def test_problems_are_reported(self):
    cases = {
        "aws_region": (
            [_database()],
            {"platform_instance": "analytics-prod"},
        ),
        "more than one AWS account": (
            [
                _database(
                    qualified_name="arn:aws:glue:us-east-1:111111111111:database/sales"
                ),
                _dataset(
                    qualified_name="arn:aws:glue:us-east-1:222222222222:table/sales/orders"
                ),
            ],
            _SETTINGS,
        ),
        "does not match aws_region": (
            [
                _database(
                    qualified_name="arn:aws:glue:eu-west-1:123456789012:database/sales"
                )
            ],
            _SETTINGS,
        ),
        "entities of type 'dataFlow'": (
            [model.Entity("urn:li:dataFlow:(glue,job1,PROD)", "dataFlow", {})],
            _SETTINGS,
        ),
        r"sub-types \['Schema'\]": (
            [_database(sub_type="Schema")],
            _SETTINGS,
        ),
        r"sub-types \['Topic'\]": (
            [_database(), _dataset(sub_type="Topic")],
            _SETTINGS,
        ),
        "names no parent database": (
            [_dataset(container=None)],
            _SETTINGS,
        ),
        "has no name": (
            [_database(name="")],
            _SETTINGS,
        ),
        "has no list of fields": (
            [
                _database(),
                _dataset(
                    include_schema=False,
                    extra_aspects={"schemaMetadata": {"fields": "bad"}},
                ),
            ],
            _SETTINGS,
        ),
    }
    for pattern, (entities, settings) in cases.items():
      with self.subTest(pattern=pattern):
        conversion = _convert(*entities, settings=settings)
        self.assertTrue(conversion.problems)
        self.assertRegex(
            " | ".join(p.message for p in conversion.problems), pattern
        )


class RecipeTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "glue.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_recipe_check_and_sets_all_profile_settings(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.profile.source_type, "glue")
    self.assertEqual(checked.key, "analytics-prod")
    self.assertCountEqual(checked.settings, _PROFILE.recipe_settings)
    self.assertEqual(checked.settings["aws_region"], "us-east-1")

  def test_template_has_no_sink_transformers_creds_or_datahub_name(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertNotIn("aws_access_key_id", self.config)
    self.assertNotIn("aws_secret_access_key", self.config)
    self.assertNotIn("aws_session_token", self.config)
    self.assertNotIn("datahub", self.text.lower())

  def test_required_rules_must_be_present_and_have_required_values(self):
    required_settings = {
        "extract_transforms": True,
        "include_view_lineage": True,
        "emit_storage_lineage": True,
        "ignore_resource_links": False,
        "extract_delta_schema_from_parameters": False,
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

  def test_forbidden_settings_are_refused(self):
    for setting, value in (
        ("platform", "hive"),
        ("catalog_to_platform_instance", {"123456789012": "other"}),
    ):
      with self.subTest(setting=setting):
        recipe = copy.deepcopy(self.recipe)
        recipe["source"]["config"][setting] = value
        with self.assertRaisesRegex(
            errors.RefusalError, rf"sets source\.config\.{setting}"
        ):
          recipe_lib.check(recipe, _PROFILES)

  def test_optional_rules_refuse_disallowed_values_and_allow_omission(self):
    for setting in (
        "extract_column_parameters",
        "use_s3_bucket_tags",
        "use_s3_object_tags",
        "propagate_lakeformation_tags",
    ):
      with self.subTest(disallowed=setting):
        recipe = copy.deepcopy(self.recipe)
        recipe["source"]["config"][setting] = True
        with self.assertRaisesRegex(
            errors.RefusalError, rf"source\.config\.{setting} is True"
        ):
          recipe_lib.check(recipe, _PROFILES)

      with self.subTest(omitted=setting):
        recipe = copy.deepcopy(self.recipe)
        del recipe["source"]["config"][setting]
        recipe_lib.check(recipe, _PROFILES)

    with self.subTest(disallowed="emit_s3_lineage"):
      recipe = copy.deepcopy(self.recipe)
      recipe["source"]["config"]["emit_s3_lineage"] = True
      with self.assertRaisesRegex(
          errors.RefusalError, r"source\.config\.emit_s3_lineage is True"
      ):
        recipe_lib.check(recipe, _PROFILES)

    with self.subTest(disallowed="profiling.enabled"):
      recipe = copy.deepcopy(self.recipe)
      recipe["source"]["config"]["profiling"] = {"enabled": True}
      with self.assertRaisesRegex(
          errors.RefusalError, r"source\.config\.profiling\.enabled is True"
      ):
        recipe_lib.check(recipe, _PROFILES)


class EndToEndBuildTest(unittest.TestCase):

  def test_build_import_items_and_fqns(self):
    output = entities_lib.DatahubOutput(
        entities=(
            _database(),
            _dataset(
                description="One row per order.",
                custom_properties={
                    "table_type": "ICEBERG",
                    "Location": "s3://AKIA:SECRET@acme-lake/sales/orders?sig=1",
                    "InputFormat": (
                        "org.apache.hadoop.hive.ql.io.parquet.MapredParquetInputFormat"
                    ),
                    "metadata_location": (
                        "s3://AKIA:SECRET@acme-lake/sales/orders/metadata/00012.metadata.json?sig=1"
                    ),
                },
                owners=["data-platform"],
            ),
            _dataset(
                urn=_VIEW_URN,
                name="recent_orders",
                sub_type="View",
                qualified_name=(
                    "arn:aws:glue:us-east-1:123456789012:table/sales/recent_orders"
                ),
                custom_properties={
                    "ViewOriginalText": "SELECT * FROM sales.orders"
                },
            ),
            model.Entity("urn:li:tag:env:prod", "tag", {}),
        ),
        records=10,
        repeated_aspects=0,
        run_id="glue-test-run",
        last_observed_ms=1700000000000,
    )

    converted = convert_lib.convert(
        _PROFILE, "analytics-prod", _SETTINGS, output, allow_empty=False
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
            "instance/analytics-prod": (
                "aws_glue:catalog:us-east-1.123456789012"
            ),
            "instance/analytics-prod/namespaces/sales": (
                "aws_glue:database:us-east-1.123456789012.sales"
            ),
            "instance/analytics-prod/namespaces/sales/tables/orders": (
                "aws_glue:table:us-east-1.123456789012.sales.orders"
            ),
            "instance/analytics-prod/namespaces/sales/views/recent_orders": (
                "aws_glue:table:us-east-1.123456789012.sales.recent_orders"
            ),
        },
    )

    self.assertEqual(
        by_id["instance/analytics-prod/namespaces/sales/tables/orders"][
            "entry"
        ]["entrySource"]["resource"],
        f"projects/{_TARGET.resource_project}/instances/analytics-prod/namespaces/sales/tables/orders",
    )
    table_aspects = by_id[
        "instance/analytics-prod/namespaces/sales/tables/orders"
    ]["entry"]["aspects"]
    self.assertEqual(
        table_aspects["dataplex-types.global.storage"]["data"]["sourceUris"],
        ["s3://acme-lake/sales/orders"],
    )
    self.assertEqual(
        table_aspects["dataplex-connector-types.global.table-snapshot"]["data"][
            "metadataLocation"
        ],
        "s3://acme-lake/sales/orders/metadata/00012.metadata.json",
    )
    self.assertNotIn("AKIA", json.dumps(items))
    self.assertNotIn("sig=1", json.dumps(items))

    serialized = json.dumps(items)
    self.assertNotIn("urn:li:", serialized)
    self.assertNotIn("datahub", serialized.lower())
    self.assertNotIn("SELECT * FROM", serialized)

  def test_dataset_arn_region_mismatch_is_problem(self):
    conversion = _convert(
        _database(),
        _dataset(
            qualified_name="arn:aws:glue:eu-west-1:123456789012:table/sales/orders"
        ),
    )
    self.assertEqual(len(conversion.problems), 1)
    self.assertIn("does not match aws_region", conversion.problems[0].message)

  def test_normal_warnings_accepted_and_other_warnings_refused(self):
    normal = extraction.Extraction(
        warnings=(
            extraction.LogEntry(
                None, "Failed to extract Lake Formation tags for table"
            ),
            extraction.LogEntry(None, "View has no SQL definition"),
            extraction.LogEntry(
                None, "Failed to decode Presto view definition"
            ),
            extraction.LogEntry(
                None, "Could not parse delta schema for table"
            ),
        ),
        warning_total=4,
        records_written=10,
    )
    lines = extraction.check(normal, _PROFILE.normal_warnings)
    self.assertEqual(len(lines), 4)

    unexpected = extraction.Extraction(
        warnings=(
            extraction.LogEntry(None, "Failed to get tables from database"),
        ),
        warning_total=1,
        records_written=5,
    )
    with self.assertRaisesRegex(
        errors.RefusalError, "warning that is not known to be harmless"
    ):
      extraction.check(unexpected, _PROFILE.normal_warnings)


if __name__ == "__main__":
  unittest.main()
