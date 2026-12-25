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

"""Tests of the Amazon S3 (`s3`) profile."""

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
from kc_connector.core import redaction
from kc_connector.profiles import s3
import yaml

_PROFILE = s3.S3Profile()
_PROFILES = {"s3": _PROFILE}
_RECIPES = pathlib.Path(kc_connector.__file__).parent / "recipes"
_SETTINGS = {
    "platform_instance": "acme-s3",
    "aws_config.aws_region": "us-east-1",
}
_INSTANCE_URN = model.platform_instance_urn("s3", "acme-s3")
_PLATFORM_URN = model.platform_urn("s3")

_BUCKET_LAKE_URN = "urn:li:container:s3-bucket-acme-lake"
_BUCKET_RAW_URN = "urn:li:container:s3-bucket-raw-landing"
_FOLDER_SALES_URN = "urn:li:container:s3-folder-sales"
_FOLDER_REF_URN = "urn:li:container:s3-folder-reference"
_FOLDER_EVENTS_URN = "urn:li:container:s3-folder-events"
_ORDERS_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:s3,acme-s3.acme-lake/sales/orders,PROD)"
)
_COUNTRIES_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:s3,"
    "acme-s3.raw-landing/reference/countries.csv,PROD)"
)
_CLICKS_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:s3,"
    "acme-s3.raw-landing/events/click_sample.json,PROD)"
)
_TARGET = import_items.Target(
    project_number="123456789",
    location="us-central1",
    entry_group="s3-acme",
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
    native_type: str = "int64",
    type_class: str = "NumberType",
    *,
    nullable: bool = False,
    is_partitioning_key: bool = False,
) -> dict[str, Any]:
  result: dict[str, Any] = {
      "fieldPath": field_path,
      "nativeDataType": native_type,
      "type": {"type": {f"com.linkedin.schema.{type_class}": {}}},
      "nullable": nullable,
  }
  if is_partitioning_key:
    result["isPartitioningKey"] = True
  return result


def _bucket(
    name: str = "acme-lake",
    urn: str = _BUCKET_LAKE_URN,
    *,
    sub_type: str = "S3 bucket",
) -> model.Entity:
  return model.Entity(
      urn,
      "container",
      _with_instance({
          "containerProperties": {
              "name": name,
              "customProperties": {"bucket_name": name},
          },
          "subTypes": {"typeNames": [sub_type]},
      }),
  )


def _folder(
    name: str,
    urn: str,
    parent_urn: str,
    *,
    sub_type: str = "Folder",
) -> model.Entity:
  return model.Entity(
      urn,
      "container",
      _with_instance({
          "container": {"container": parent_urn},
          "containerProperties": {"name": name},
          "subTypes": {"typeNames": [sub_type]},
      }),
  )


def _dataset(
    urn: str = _ORDERS_URN,
    name: str = "orders",
    *,
    container: str | None = _FOLDER_SALES_URN,
    custom_properties: dict[str, str] | None = None,
    fields: list[dict[str, Any]] | None = None,
    include_schema: bool = True,
    tags: list[str] | None = None,
    extra_aspects: dict[str, Any] | None = None,
) -> model.Entity:
  dataset_props: dict[str, Any] = {"name": name, "description": ""}
  if custom_properties is not None:
    dataset_props["customProperties"] = custom_properties

  aspects: dict[str, Any] = {"datasetProperties": dataset_props}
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
    self.assertEqual(_PROFILE.source_type, "s3")
    self.assertEqual(_PROFILE.platform, "s3")
    self.assertIs(_PROFILE.category, lakehouse.MAPPING)
    self.assertEqual(
        _PROFILE.levels,
        (lakehouse.INSTANCE, lakehouse.BUCKET, lakehouse.FILESET),
    )
    self.assertEqual(_PROFILE.entry_source_system, "AMAZON_S3")
    self.assertEqual(_PROFILE.properties_system, "AMAZON_S3")
    self.assertEqual(_PROFILE.fqn_system, "s3")
    self.assertEqual(_PROFILE.key_setting, "platform_instance")
    self.assertTrue(_PROFILE.extractor_takes_key)

  def test_top_level_object_omits_own_fqn_only(self):
    top = _PROFILE.top_level("acme-s3", _SETTINGS)

    self.assertEqual(
        top,
        model.SourceObject(
            level=lakehouse.INSTANCE,
            name="acme-s3",
            native_type="INSTANCE",
            properties={},
            omit_own_fqn=True,
            region="us-east-1",
        ),
    )
    self.assertFalse(top.omit_fqn)

  def test_top_level_region_is_optional(self):
    top = _PROFILE.top_level("acme-s3", {"platform_instance": "acme-s3"})
    self.assertIsNone(top.region)


class ConvertTest(unittest.TestCase):

  def test_bucket_mapped_and_intermediate_folders_skipped(self):
    conversion = _convert(
        _bucket(),
        _folder("sales", _FOLDER_SALES_URN, _BUCKET_LAKE_URN),
    )

    self.assertEqual(conversion.problems, ())
    self.assertEqual(
        conversion.skipped,
        (model.Skipped(_FOLDER_SALES_URN, "intermediate folder container"),),
    )
    self.assertEqual(
        conversion.objects,
        (
            model.SourceObject(
                level=lakehouse.BUCKET,
                name="acme-lake",
                native_type="BUCKET",
                properties={},
                urn=_BUCKET_LAKE_URN,
                parent_urn=None,
                fqn=model.FqnForm("s3", ("acme-lake",)),
                region="us-east-1",
            ),
        ),
    )

  def test_partitioned_folder_fileset_omits_size_and_file_count(self):
    conversion = _convert(
        _bucket(),
        _folder("sales", _FOLDER_SALES_URN, _BUCKET_LAKE_URN),
        _dataset(
            custom_properties={
                "schema_inferred_from": (
                    "s3://acme-lake/sales/orders/year=2026/month=12/part-0001.parquet"
                ),
                "number_of_partitions": "1",
                "number_of_files": "1",
                "size_in_bytes": "9999",
            },
            fields=[
                _field("order_id", "int64", "NumberType", nullable=False),
                _field("item_skus", "list<string>", "ArrayType"),
                _field("year", "string", "StringType", is_partitioning_key=True),
                _field(
                    "month", "string", "StringType", is_partitioning_key=True
                ),
            ],
            extra_aspects={"partitionsSummary": {"count": 1}},
        ),
    )

    self.assertEqual(conversion.problems, ())
    fileset = conversion.objects[1]
    self.assertEqual(fileset.level, lakehouse.FILESET)
    self.assertEqual(fileset.name, "sales/orders")
    self.assertEqual(fileset.display_name, "orders")
    self.assertEqual(fileset.native_type, "FILESET")
    self.assertEqual(fileset.parent_urn, _BUCKET_LAKE_URN)
    self.assertIsNone(fileset.resource)
    self.assertEqual(fileset.resource_name, "sales/orders")
    self.assertEqual(fileset.fqn, model.FqnForm("s3", ("acme-lake", "sales/orders")))
    self.assertEqual(fileset.region, "us-east-1")
    self.assertIsNone(fileset.description)
    self.assertEqual(
        fileset.properties,
        {
            "schema_source": "INFERRED",
            "schema_inferred_from": (
                "s3://acme-lake/sales/orders/year=2026/month=12/part-0001.parquet"
            ),
        },
    )
    # Folder filesets must NOT carry sizeBytes or fileCount.
    self.assertEqual(
        fileset.aspects[lakehouse.STORAGE_ASPECT],
        {
            "service": "S3",
            "sourceUris": ["s3://acme-lake/sales/orders"],
            "format": "PARQUET",
        },
    )
    self.assertEqual(
        fileset.aspects[lakehouse.DATA_LAYOUT_ASPECT],
        {
            "locationFqn": "s3:acme-lake.sales/orders",
            "nativeFormat": "parquet",
            "partitionFields": [
                {"name": "year", "sourceColumn": "year"},
                {"name": "month", "sourceColumn": "month"},
            ],
        },
    )
    self.assertIsNotNone(fileset.schema)
    self.assertEqual(
        [(f.name, f.metadata_type, f.mode) for f in fileset.schema.fields],
        [
            ("order_id", "NUMBER", None),
            ("item_skus", "OTHER", "REPEATED"),
            ("year", "STRING", None),
            ("month", "STRING", None),
        ],
    )

  def test_single_file_csv_with_tags_size_and_file_count(self):
    conversion = _convert(
        _bucket("raw-landing", _BUCKET_RAW_URN),
        _folder("reference", _FOLDER_REF_URN, _BUCKET_RAW_URN),
        _dataset(
            urn=_COUNTRIES_URN,
            name="countries.csv",
            container=_FOLDER_REF_URN,
            custom_properties={
                "schema_inferred_from": "s3://raw-landing/reference/countries.csv",
                "number_of_files": "1",
                "size_in_bytes": "101",
            },
            fields=[
                _field("country_code", "string", "StringType"),
                _field("population", "integer", "NumberType"),
            ],
            tags=["sensitivity:public", "Team:Core Analytics"],
        ),
    )

    self.assertEqual(conversion.problems, ())
    fileset = conversion.objects[1]
    self.assertEqual(fileset.name, "reference/countries.csv")
    self.assertEqual(fileset.display_name, "countries.csv")
    self.assertIsNone(fileset.resource)
    self.assertEqual(fileset.resource_name, "reference/countries.csv")
    self.assertEqual(
        fileset.aspects[lakehouse.STORAGE_ASPECT],
        {
            "service": "S3",
            "sourceUris": ["s3://raw-landing/reference/countries.csv"],
            "format": "CSV",
            "sizeBytes": 101,
        },
    )
    self.assertEqual(
        fileset.aspects[lakehouse.DATA_LAYOUT_ASPECT],
        {
            "locationFqn": "s3:raw-landing.`reference/countries.csv`",
            "nativeFormat": "csv",
            "fileCount": 1,
        },
    )
    self.assertEqual(
        fileset.aspects[lakehouse.BUSINESS_TAGS_ASPECT],
        {
            "tags": [
                {"tagKey": "sensitivity", "tagValue": "public"},
                {"tagKey": "Team", "tagValue": "Core Analytics"},
            ]
        },
    )
    self.assertEqual(fileset.labels, {"sensitivity": "public"})

  def test_json_dotted_paths_split_into_nested_structs(self):
    conversion = _convert(
        _bucket("raw-landing", _BUCKET_RAW_URN),
        _folder("events", _FOLDER_EVENTS_URN, _BUCKET_RAW_URN),
        _dataset(
            urn=_CLICKS_URN,
            name="click_sample.json",
            container=_FOLDER_EVENTS_URN,
            custom_properties={
                "schema_inferred_from": "s3://raw-landing/events/click_sample.json",
                "number_of_files": "1",
                "size_in_bytes": "275",
            },
            fields=[
                _field("event_id", "str", "StringType"),
                _field("user.id", "str", "StringType"),
                _field("user.plan", "str", "StringType"),
                _field("user", "dict", "RecordType"),
            ],
        ),
    )

    self.assertEqual(conversion.problems, ())
    fileset = conversion.objects[1]
    self.assertEqual(fileset.aspects[lakehouse.STORAGE_ASPECT]["format"], "JSON")
    self.assertEqual(fileset.aspects[lakehouse.DATA_LAYOUT_ASPECT]["nativeFormat"], "json")
    schema = fileset.schema
    self.assertIsNotNone(schema)
    by_name = {f.name: f for f in schema.fields}
    self.assertCountEqual(by_name.keys(), ["event_id", "user"])
    self.assertEqual(by_name["user"].metadata_type, "STRUCT")
    self.assertEqual(
        [c.name for c in by_name["user"].fields], ["id", "plan"]
    )

  def test_compressed_extension_strips_compression_suffix(self):
    conversion = _convert(
        _bucket("raw-landing", _BUCKET_RAW_URN),
        _dataset(
            urn="urn:li:dataset:(urn:li:dataPlatform:s3,acme-s3.raw-landing/logs.jsonl.gz,PROD)",
            name="logs.jsonl.gz",
            container=_BUCKET_RAW_URN,
            custom_properties={
                "schema_inferred_from": "s3://raw-landing/logs.jsonl.gz",
                "number_of_files": "1",
                "size_in_bytes": "512",
            },
            fields=[
                _field("meta.host", "str", "StringType"),
            ],
        ),
    )

    self.assertEqual(conversion.problems, ())
    fileset = conversion.objects[1]
    self.assertEqual(fileset.name, "logs.jsonl.gz")
    self.assertEqual(fileset.aspects[lakehouse.STORAGE_ASPECT]["format"], "JSON")
    self.assertEqual(fileset.aspects[lakehouse.DATA_LAYOUT_ASPECT]["nativeFormat"], "jsonl")
    self.assertEqual(fileset.schema.fields[0].name, "meta")
    self.assertEqual(fileset.schema.fields[0].fields[0].name, "host")

  def test_empty_file_or_empty_schema_omits_schema_aspect(self):
    conversion = _convert(
        _bucket("raw-landing", _BUCKET_RAW_URN),
        _dataset(
            urn="urn:li:dataset:(urn:li:dataPlatform:s3,acme-s3.raw-landing/zero.csv,PROD)",
            name="zero.csv",
            container=_BUCKET_RAW_URN,
            custom_properties={"number_of_files": "1", "size_in_bytes": "0"},
            fields=[],
        ),
    )

    self.assertEqual(conversion.problems, ())
    fileset = conversion.objects[1]
    self.assertIsNone(fileset.schema)
    self.assertEqual(fileset.properties, {})
    self.assertEqual(fileset.aspects[lakehouse.STORAGE_ASPECT]["sizeBytes"], 0)
    self.assertEqual(fileset.aspects[lakehouse.DATA_LAYOUT_ASPECT]["fileCount"], 1)
    self.assertEqual(fileset.aspects[lakehouse.STORAGE_ASPECT]["format"], "CSV")

  def test_empty_folder_segment_preserved_in_path(self):
    f1 = "urn:li:container:f-a"
    f2 = "urn:li:container:f-empty"
    conversion = _convert(
        _bucket("raw-landing", _BUCKET_RAW_URN),
        _folder("a", f1, _BUCKET_RAW_URN),
        _folder("", f2, f1),
        _dataset(
            urn="urn:li:dataset:(urn:li:dataPlatform:s3,acme-s3.raw-landing/a//b.csv,PROD)",
            name="b.csv",
            container=f2,
            custom_properties={
                "schema_inferred_from": "s3://raw-landing/a//b.csv",
                "number_of_files": "1",
                "size_in_bytes": "10",
            },
        ),
    )

    self.assertEqual(conversion.problems, ())
    fileset = conversion.objects[1]
    self.assertEqual(fileset.name, "a//b.csv")
    self.assertEqual(fileset.display_name, "b.csv")
    self.assertIsNone(fileset.resource)
    self.assertEqual(fileset.resource_name, "a//b.csv")

  def test_non_catalog_entities_are_skipped(self):
    tag_entity = model.Entity("urn:li:tag:env:prod", "tag", {})
    conversion = _convert(_bucket(), tag_entity)

    self.assertEqual(conversion.problems, ())
    self.assertEqual(
        conversion.skipped,
        (model.Skipped("urn:li:tag:env:prod", "tag entity"),),
    )

  def test_problems_are_reported(self):
    cases = {
        "emit_folders_only": (
            [_bucket()],
            {
                **_SETTINGS,
                "path_specs": [
                    {"include": "s3://acme-lake/*/", "emit_folders_only": True}
                ],
            },
        ),
        "entities of type 'dataFlow'": (
            [model.Entity("urn:li:dataFlow:(s3,job,PROD)", "dataFlow", {})],
            _SETTINGS,
        ),
        r"sub-types \['Database'\]": (
            [_bucket(sub_type="Database")],
            _SETTINGS,
        ),
        "has no name": (
            [_bucket(name="")],
            _SETTINGS,
        ),
        "names no parent container": (
            [_bucket(), _dataset(container=None)],
            _SETTINGS,
        ),
        "does not reach an S3 bucket": (
            [
                _folder("orphan", _FOLDER_SALES_URN, "urn:li:container:missing"),
                _dataset(container=_FOLDER_SALES_URN),
            ],
            _SETTINGS,
        ),
        "has no list of fields": (
            [
                _bucket(),
                _folder("sales", _FOLDER_SALES_URN, _BUCKET_LAKE_URN),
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
    self.text = (_RECIPES / "s3.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_recipe_check_and_sets_all_profile_settings(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.profile.source_type, "s3")
    self.assertEqual(checked.key, "acme-s3")
    self.assertCountEqual(checked.settings, _PROFILE.recipe_settings)
    self.assertEqual(checked.settings["aws_config.aws_region"], "us-east-1")

  def test_template_has_no_sink_transformers_creds_or_datahub_name(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    aws_cfg = self.config["aws_config"]
    self.assertNotIn("aws_access_key_id", aws_cfg)
    self.assertNotIn("aws_secret_access_key", aws_cfg)
    self.assertNotIn("aws_session_token", aws_cfg)
    self.assertNotIn("datahub", self.text.lower())

  def test_required_add_partition_columns_rule(self):
    missing = copy.deepcopy(self.recipe)
    del missing["source"]["config"]["add_partition_columns_to_schema"]
    with self.assertRaisesRegex(
        errors.RefusalError,
        r"does not set source\.config\.add_partition_columns_to_schema",
    ):
      recipe_lib.check(missing, _PROFILES)

    wrong = copy.deepcopy(self.recipe)
    wrong["source"]["config"]["add_partition_columns_to_schema"] = False
    with self.assertRaisesRegex(
        errors.RefusalError,
        r"source\.config\.add_partition_columns_to_schema is False",
    ):
      recipe_lib.check(wrong, _PROFILES)

  def test_forbidden_platform_setting_refused(self):
    recipe = copy.deepcopy(self.recipe)
    recipe["source"]["config"]["platform"] = "gcs"
    with self.assertRaisesRegex(
        errors.RefusalError, r"sets source\.config\.platform"
    ):
      recipe_lib.check(recipe, _PROFILES)

  def test_optional_rules_refuse_disallowed_values_and_allow_omission(self):
    for setting in (
        "convert_urns_to_lowercase",
        "use_s3_content_type",
        "use_s3_bucket_tags",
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

    with self.subTest(disallowed="profiling.enabled"):
      recipe = copy.deepcopy(self.recipe)
      recipe["source"]["config"]["profiling"] = {"enabled": True}
      with self.assertRaisesRegex(
          errors.RefusalError, r"source\.config\.profiling\.enabled is True"
      ):
        recipe_lib.check(recipe, _PROFILES)


class EndToEndBuildTest(unittest.TestCase):

  def test_build_import_items_fqns_and_no_datahub_leak(self):
    output = entities_lib.DatahubOutput(
        entities=(
            _bucket(),
            _folder("sales", _FOLDER_SALES_URN, _BUCKET_LAKE_URN),
            _dataset(
                custom_properties={
                    "schema_inferred_from": (
                        "s3://acme-lake/sales/orders/year=2026/part-0001.parquet"
                    ),
                    "number_of_partitions": "1",
                },
                fields=[
                    _field("order_id", "int64", "NumberType"),
                    _field("year", "string", "StringType", is_partitioning_key=True),
                ],
            ),
            _bucket("raw-landing", _BUCKET_RAW_URN),
            _folder("reference", _FOLDER_REF_URN, _BUCKET_RAW_URN),
            _dataset(
                urn=_COUNTRIES_URN,
                name="countries.csv",
                container=_FOLDER_REF_URN,
                custom_properties={
                    "schema_inferred_from": "s3://raw-landing/reference/countries.csv",
                    "number_of_files": "1",
                    "size_in_bytes": "101",
                },
                tags=["sensitivity:public"],
            ),
            model.Entity("urn:li:tag:sensitivity:public", "tag", {}),
        ),
        records=20,
        repeated_aspects=0,
        run_id="s3-test-run",
        last_observed_ms=1700000000000,
    )

    converted = convert_lib.convert(
        _PROFILE, "acme-s3", _SETTINGS, output, allow_empty=False
    )
    items = import_items.build(_PROFILE, converted, _TARGET)
    by_id = {
        item["entry"]["name"].split("/entries/", 1)[1]: item for item in items
    }

    self.assertCountEqual(
        by_id.keys(),
        [
            "instance/acme-s3",
            "instance/acme-s3/buckets/acme-lake",
            "instance/acme-s3/buckets/acme-lake/filesets/sales~2Forders",
            "instance/acme-s3/buckets/raw-landing",
            "instance/acme-s3/buckets/raw-landing/filesets/reference~2Fcountries.csv",
        ],
    )
    self.assertEqual(
        by_id["instance/acme-s3"]["entry"]["entrySource"]["resource"],
        "projects/123456789/instances/acme-s3",
    )
    self.assertNotIn("fullyQualifiedName", by_id["instance/acme-s3"]["entry"])
    self.assertEqual(
        by_id["instance/acme-s3/buckets/acme-lake"]["entry"]["fullyQualifiedName"],
        "s3:acme-lake",
    )
    self.assertEqual(
        by_id["instance/acme-s3/buckets/acme-lake"]["entry"]["entrySource"][
            "resource"
        ],
        "projects/123456789/instances/acme-s3/buckets/acme-lake",
    )
    orders_entry = by_id[
        "instance/acme-s3/buckets/acme-lake/filesets/sales~2Forders"
    ]["entry"]
    self.assertEqual(
        orders_entry["fullyQualifiedName"],
        "s3:acme-lake.sales/orders",
    )
    self.assertEqual(orders_entry["entrySource"]["displayName"], "orders")
    self.assertEqual(
        orders_entry["entrySource"]["resource"],
        "projects/123456789/instances/acme-s3/buckets/acme-lake/filesets/sales/orders",
    )
    countries_entry = by_id[
        "instance/acme-s3/buckets/raw-landing/filesets/reference~2Fcountries.csv"
    ]["entry"]
    self.assertEqual(
        countries_entry["fullyQualifiedName"],
        "s3:raw-landing.`reference/countries.csv`",
    )
    self.assertEqual(
        countries_entry["entrySource"]["displayName"], "countries.csv"
    )
    self.assertEqual(
        countries_entry["entrySource"]["resource"],
        "projects/123456789/instances/acme-s3/buckets/raw-landing/filesets/reference/countries.csv",
    )

    serialized = json.dumps(items)
    self.assertNotIn("urn:li:", serialized)
    self.assertNotIn("datahub", serialized.lower())

  def test_build_import_items_preserves_multi_segment_resource_path(self):
    sub_urn = "urn:li:container:s3-folder-sub"
    deep_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:s3,"
        "acme-s3.raw-landing/reference/2026/countries.csv,PROD)"
    )
    output = entities_lib.DatahubOutput(
        entities=(
            _bucket("raw-landing", _BUCKET_RAW_URN),
            _folder("reference", _FOLDER_REF_URN, _BUCKET_RAW_URN),
            _folder("2026", sub_urn, _FOLDER_REF_URN),
            _dataset(
                urn=deep_urn,
                name="countries.csv",
                container=sub_urn,
                custom_properties={
                    "schema_inferred_from": (
                        "s3://raw-landing/reference/2026/countries.csv"
                    ),
                    "number_of_files": "1",
                    "size_in_bytes": "101",
                },
            ),
        ),
        records=10,
        repeated_aspects=0,
        run_id="s3-test-run",
        last_observed_ms=1700000000000,
    )
    target = import_items.Target(
        project_number="123456789",
        location="us-central1",
        entry_group="s3-acme",
        project_id="acme-proj",
    )
    converted = convert_lib.convert(
        _PROFILE, "acme-s3", _SETTINGS, output, allow_empty=False
    )
    items = import_items.build(_PROFILE, converted, target)
    fileset_entry = items[-1]["entry"]
    self.assertEqual(
        fileset_entry["entrySource"]["displayName"], "countries.csv"
    )
    self.assertEqual(
        fileset_entry["entrySource"]["resource"],
        "projects/acme-proj/instances/acme-s3/buckets/raw-landing/filesets/reference/2026/countries.csv",
    )

  def test_partitions_summary_used_redaction_folder_hardening_and_empty_schema(self):
    part_ds = _dataset(
        custom_properties={
            "schema_inferred_from": (
                "s3://AKIA:SECRET@acme-lake/sales/orders/part-0.parquet?sig=1#x"
            ),
        },
        extra_aspects={"partitionsSummary": {"partitionCount": 4}},
    )
    sales_folder = _folder("sales", _FOLDER_SALES_URN, _BUCKET_LAKE_URN)
    output = entities_lib.DatahubOutput(
        entities=(_bucket(), sales_folder, part_ds),
        records=3,
        repeated_aspects=0,
        run_id="s3-part-test",
        last_observed_ms=1700000000000,
    )
    converted = convert_lib.convert(
        _PROFILE, "acme-s3", _SETTINGS, output, allow_empty=False
    )
    self.assertEqual(dict(converted.unused_aspects), {})
    self.assertEqual(
        converted.objects[1].properties["schema_inferred_from"],
        "s3://acme-lake/sales/orders/part-0.parquet",
    )

    empty_ds = _dataset(
        include_schema=False,
        custom_properties={
            "schema_inferred_from": "s3://acme-lake/sales/orders/empty.parquet"
        },
    )
    empty_res = _PROFILE.convert((_bucket(), sales_folder, empty_ds), _SETTINGS)
    self.assertEqual(empty_res.problems, ())
    self.assertEqual(empty_res.objects[1].properties, {})

    cyc1 = model.Entity(
        "urn:li:container:cyc1",
        "container",
        {
            "subTypes": {"typeNames": ["Folder"]},
            "containerProperties": {"name": "a"},
            "container": {"container": "urn:li:container:cyc2"},
        },
    )
    cyc2 = model.Entity(
        "urn:li:container:cyc2",
        "container",
        {
            "subTypes": {"typeNames": ["Folder"]},
            "containerProperties": {"name": "b"},
            "container": {"container": "urn:li:container:cyc1"},
        },
    )
    self.assertTrue(
        _PROFILE.convert(
            (_bucket(), cyc1, cyc2, _dataset(container=cyc1.urn)), _SETTINGS
        ).problems
    )

    broken_folder = model.Entity(
        "urn:li:container:broken",
        "container",
        {
            "subTypes": {"typeNames": ["Folder"]},
            "container": {"container": _BUCKET_LAKE_URN},
        },
    )
    self.assertTrue(
        _PROFILE.convert(
            (_bucket(), broken_folder, _dataset(container=broken_folder.urn)),
            _SETTINGS,
        ).problems
    )

    recipe = yaml.safe_load((_RECIPES / "s3.yaml").read_text(encoding="utf-8"))
    recipe["source"]["config"]["aws_config"].update({
        "aws_access_key_id": "AKIA-SECRET",
        "aws_secret_access_key": "AWS-SECRET",
        "aws_endpoint_url": "https://user:ep-secret@s3.internal:9000",
    })
    recipe["source"]["config"]["path_specs"] = [
        {"include": "s3://user:ps-secret@acme-lake/sales/{table}"}
    ]
    secrets = redaction.secret_texts(recipe, _PROFILE)
    for secret in ("AKIA-SECRET", "AWS-SECRET", "ep-secret", "ps-secret"):
      self.assertIn(secret, secrets)

  def test_normal_warnings_accepted_and_other_warnings_refused(self):
    normal = extraction.Extraction(
        warnings=(
            extraction.LogEntry(
                "Failed to extract schema from file",
                "Schema may be missed for dataset because of failure when"
                " extracting schema from file",
            ),
            extraction.LogEntry(None, "Could not infer schema for file"),
            extraction.LogEntry(None, "File has unsupported extension"),
        ),
        warning_total=3,
        records_written=10,
    )
    lines = extraction.check(normal, _PROFILE.normal_warnings)
    self.assertEqual(len(lines), 3)

    unexpected = extraction.Extraction(
        warnings=(extraction.LogEntry(None, "Missing bucket"),),
        warning_total=1,
        records_written=5,
    )
    with self.assertRaisesRegex(
        errors.RefusalError, "warning that is not known to be harmless"
    ):
      extraction.check(unexpected, _PROFILE.normal_warnings)


if __name__ == "__main__":
  unittest.main()
