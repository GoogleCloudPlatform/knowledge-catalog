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

"""Tests of the Azure Blob Storage (`abs`) profile."""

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
from kc_connector.profiles import abs as abs_profile
import yaml

_PROFILE = abs_profile.AbsProfile()
_PROFILES = {"abs": _PROFILE}
_RECIPES = pathlib.Path(kc_connector.__file__).parent / "recipes"
_SETTINGS = {
    "platform_instance": "azure-lake-prod",
    "azure_config.account_name": "devstoreaccount1",
}
_INSTANCE_URN = model.platform_instance_urn("abs", "azure-lake-prod")
_PLATFORM_URN = model.platform_urn("abs")

_BUCKET_URN = "urn:li:container:abs-container-lake-raw"
_FOLDER_REF_URN = "urn:li:container:abs-folder-ref"
_FOLDER_RAW_URN = "urn:li:container:abs-folder-raw"
_FOLDER_DEEP_URN = "urn:li:container:abs-folder-deep"
_EVENTS_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:abs,"
    "azure-lake-prod.lake-raw/events,PROD)"
)
_CSV_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:abs,"
    "azure-lake-prod.lake-raw/ref/countries.csv,PROD)"
)
_JSON_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:abs,"
    "azure-lake-prod.lake-raw/raw/users.json,PROD)"
)
_EMPTY_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:abs,"
    "azure-lake-prod.lake-raw/empty/zero.csv,PROD)"
)
_TARGET = import_items.Target(
    project_number="123456789",
    location="us-central1",
    entry_group="kc-connector-abs-poc",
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
    field_path: str = "id",
    native_type: str = "int64",
    type_class: str = "NumberType",
    nullable: bool = False,
    is_partition: bool = False,
) -> dict[str, Any]:
  result: dict[str, Any] = {
      "fieldPath": field_path,
      "nativeDataType": native_type,
      "type": {"type": {f"com.linkedin.schema.{type_class}": {}}},
      "nullable": nullable,
  }
  if is_partition:
    result["isPartitioningKey"] = True
  return result


def _container(
    name: str = "lake-raw",
    urn: str = _BUCKET_URN,
    *,
    sub_type: str = "ABS container",
    parent_urn: str | None = None,
) -> model.Entity:
  aspects: dict[str, Any] = {
      "containerProperties": {"name": name},
      "subTypes": {"typeNames": [sub_type]},
  }
  if parent_urn is not None:
    aspects["container"] = {"container": parent_urn}
  return model.Entity(urn, "container", _with_instance(aspects))


def _dataset(
    urn: str = _EVENTS_URN,
    name: str = "events",
    *,
    container: str | None = _BUCKET_URN,
    description: str = "",
    custom_properties: dict[str, str] | None = None,
    fields: list[dict[str, Any]] | None = None,
    include_schema: bool = True,
    tags: list[str] | None = None,
) -> model.Entity:
  dataset_props: dict[str, Any] = {"name": name, "description": description}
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
  return model.Entity(urn, "dataset", _with_instance(aspects))


def _convert(
    *entities: model.Entity, settings: dict[str, Any] | None = None
) -> model.Conversion:
  return _PROFILE.convert(
      list(entities), _SETTINGS if settings is None else settings
  )


class TopLevelTest(unittest.TestCase):

  def test_profile_constants(self):
    self.assertEqual(_PROFILE.source_type, "abs")
    self.assertEqual(_PROFILE.platform, "abs")
    self.assertIs(_PROFILE.category, lakehouse.MAPPING)
    self.assertEqual(
        _PROFILE.levels,
        (lakehouse.INSTANCE, lakehouse.BUCKET, lakehouse.FILESET),
    )
    self.assertEqual(_PROFILE.entry_source_system, "AZURE_BLOB_STORAGE")
    self.assertEqual(_PROFILE.properties_system, "AZURE_BLOB_STORAGE")
    self.assertEqual(_PROFILE.fqn_system, "abs")
    self.assertEqual(_PROFILE.key_setting, "platform_instance")
    self.assertTrue(_PROFILE.extractor_takes_key)

  def test_top_level_object_uses_account_name_for_fqn(self):
    top = _PROFILE.top_level("azure-lake-prod", _SETTINGS)

    self.assertEqual(
        top,
        model.SourceObject(
            level=lakehouse.INSTANCE,
            name="azure-lake-prod",
            native_type="ACCOUNT",
            properties={},
            fqn_name="devstoreaccount1",
            omit_fqn=False,
        ),
    )


class ConvertTest(unittest.TestCase):

  def test_container_and_partitioned_folder_fileset(self):
    conversion = _convert(
        _container(),
        _dataset(
            urn=_EVENTS_URN,
            name="events",
            container=_BUCKET_URN,
            custom_properties={
                "schema_inferred_from": (
                    "https://devstoreaccount1.blob.core.windows.net/"
                    "lake-raw/events/year=2025/month=02/part-00000.parquet"
                ),
            },
            fields=[
                _field("event_id", "int64", "NumberType", nullable=False),
                _field("year", "string", "StringType", is_partition=True),
                _field("month", "string", "StringType", is_partition=True),
            ],
        ),
    )

    self.assertEqual(conversion.problems, ())
    self.assertEqual(conversion.skipped, ())
    self.assertEqual(len(conversion.objects), 2)

    bucket, fileset = conversion.objects
    self.assertEqual(bucket.level, lakehouse.BUCKET)
    self.assertEqual(bucket.name, "lake-raw")
    self.assertEqual(bucket.native_type, "CONTAINER")

    self.assertEqual(fileset.level, lakehouse.FILESET)
    self.assertEqual(fileset.name, "events")
    self.assertEqual(fileset.display_name, "events")
    self.assertEqual(fileset.native_type, "FILESET")
    self.assertEqual(fileset.parent_urn, _BUCKET_URN)
    self.assertIsNone(fileset.resource)
    self.assertEqual(fileset.resource_name, "events")
    self.assertIsNone(fileset.description)
    self.assertEqual(
        fileset.properties,
        {
            "schema_source": "INFERRED",
            "schema_inferred_from": (
                "https://devstoreaccount1.blob.core.windows.net/"
                "lake-raw/events/year=2025/month=02/part-00000.parquet"
            ),
        },
    )
    # Folder fileset must NOT carry sizeBytes or fileCount.
    self.assertEqual(
        fileset.aspects[lakehouse.STORAGE_ASPECT],
        {
            "service": "ABS",
            "sourceUris": [
                "https://devstoreaccount1.blob.core.windows.net/lake-raw/events"
            ],
            "format": "PARQUET",
        },
    )
    self.assertEqual(
        fileset.aspects[lakehouse.DATA_LAYOUT_ASPECT],
        {
            "locationFqn": "abs:devstoreaccount1.lake-raw.events",
            "nativeFormat": "parquet",
            "partitionFields": [
                {"name": "year", "sourceColumn": "year"},
                {"name": "month", "sourceColumn": "month"},
            ],
        },
    )
    # trust_nullable=False: never infer REQUIRED.
    self.assertIsNotNone(fileset.schema)
    for f in fileset.schema.fields:
      self.assertIsNone(f.mode)

  def test_folder_fileset_with_sampling_off_omits_size_and_file_count(self):
    conversion = _convert(
        _container(),
        _dataset(
            urn=_EVENTS_URN,
            name="events",
            container=_BUCKET_URN,
            custom_properties={
                "schema_inferred_from": (
                    "https://devstoreaccount1.blob.core.windows.net/"
                    "lake-raw/events/year=2025/month=02/part-00000.parquet"
                ),
                "number_of_files": "2",
                "size_in_bytes": "4096",
            },
        ),
    )

    fileset = conversion.objects[1]
    self.assertNotIn("sizeBytes", fileset.aspects[lakehouse.STORAGE_ASPECT])
    self.assertNotIn("fileCount", fileset.aspects[lakehouse.DATA_LAYOUT_ASPECT])

  def test_single_blob_csv_with_folder_skipped_and_tags(self):
    conversion = _convert(
        _container(),
        _container("ref", _FOLDER_REF_URN, sub_type="Folder", parent_urn=_BUCKET_URN),
        _dataset(
            urn=_CSV_URN,
            name="countries.csv",
            container=_FOLDER_REF_URN,
            custom_properties={
                "schema_inferred_from": (
                    "https://devstoreaccount1.blob.core.windows.net/"
                    "lake-raw/ref/countries.csv"
                ),
                "number_of_files": "1",
                "size_in_bytes": "68",
                "blob_secret": "do-not-leak",
            },
            fields=[
                _field("code", "string", "StringType"),
                _field("population", "integer", "NumberType"),
            ],
            tags=["env:prod", "domain:reference", "Invalid Tag:Mixed Value!"],
        ),
        model.Entity("urn:li:tag:env:prod", "tag", {"tagKey": {"name": "env:prod"}}),
    )

    self.assertEqual(conversion.problems, ())
    self.assertEqual(
        conversion.skipped,
        (
            model.Skipped(_FOLDER_REF_URN, "intermediate folder container"),
            model.Skipped("urn:li:tag:env:prod", "tag entity"),
        ),
    )
    fileset = conversion.objects[1]
    self.assertEqual(fileset.name, "ref/countries.csv")
    self.assertEqual(fileset.display_name, "countries.csv")
    self.assertEqual(fileset.parent_urn, _BUCKET_URN)
    self.assertIsNone(fileset.resource)
    self.assertEqual(fileset.resource_name, "ref/countries.csv")
    self.assertNotIn("blob_secret", fileset.properties)
    self.assertEqual(
        fileset.aspects[lakehouse.STORAGE_ASPECT],
        {
            "service": "ABS",
            "sourceUris": [
                "https://devstoreaccount1.blob.core.windows.net/"
                "lake-raw/ref/countries.csv"
            ],
            "format": "CSV",
            "sizeBytes": 68,
        },
    )
    self.assertEqual(
        fileset.aspects[lakehouse.DATA_LAYOUT_ASPECT],
        {
            "locationFqn": "abs:devstoreaccount1.lake-raw.`ref/countries.csv`",
            "nativeFormat": "csv",
            "fileCount": 1,
        },
    )
    self.assertIn(lakehouse.BUSINESS_TAGS_ASPECT, fileset.aspects)
    self.assertEqual(
        dict(fileset.labels), {"env": "prod", "domain": "reference"}
    )

  def test_nested_folders_build_full_path_and_json_splits_dotted_paths(self):
    conversion = _convert(
        _container(),
        _container("raw", _FOLDER_RAW_URN, sub_type="Folder", parent_urn=_BUCKET_URN),
        _container("v2", _FOLDER_DEEP_URN, sub_type="Folder", parent_urn=_FOLDER_RAW_URN),
        _dataset(
            urn=_JSON_URN,
            name="users.json",
            container=_FOLDER_DEEP_URN,
            custom_properties={
                "schema_inferred_from": (
                    "https://devstoreaccount1.blob.core.windows.net/"
                    "lake-raw/raw/v2/users.json"
                ),
                "number_of_files": "1",
                "size_in_bytes": "135",
            },
            fields=[
                _field("id", "int", "NumberType"),
                _field("profile", "dict", "RecordType"),
                _field("profile.age", "int", "NumberType"),
                _field("profile.name", "str", "StringType"),
            ],
        ),
    )

    self.assertEqual(conversion.problems, ())
    self.assertEqual(len(conversion.skipped), 2)
    fileset = conversion.objects[1]
    self.assertEqual(fileset.name, "raw/v2/users.json")
    self.assertEqual(fileset.display_name, "users.json")
    self.assertEqual(fileset.parent_urn, _BUCKET_URN)
    self.assertEqual(fileset.aspects[lakehouse.STORAGE_ASPECT]["format"], "JSON")
    self.assertIsNotNone(fileset.schema)
    field_by_name = {f.name: f for f in fileset.schema.fields}
    self.assertIn("profile", field_by_name)
    self.assertEqual(field_by_name["profile"].metadata_type, "STRUCT")
    self.assertEqual(
        [c.name for c in field_by_name["profile"].fields], ["age", "name"]
    )

  def test_zero_byte_blob_and_empty_schema_omit_schema_aspect(self):
    empty_folder = _container(
        "empty", "urn:li:container:empty", sub_type="Folder", parent_urn=_BUCKET_URN
    )
    corrupt_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:abs,"
        "azure-lake-prod.lake-raw/empty/corrupt.parquet,PROD)"
    )
    conversion = _convert(
        _container(),
        empty_folder,
        _dataset(
            urn=_EMPTY_URN,
            name="zero.csv",
            container=empty_folder.urn,
            custom_properties={"number_of_files": "1", "size_in_bytes": "0"},
            include_schema=False,
        ),
        _dataset(
            urn=corrupt_urn,
            name="corrupt.parquet",
            container=empty_folder.urn,
            custom_properties={
                "schema_inferred_from": (
                    "https://devstoreaccount1.blob.core.windows.net/"
                    "lake-raw/empty/corrupt.parquet"
                ),
                "number_of_files": "1",
                "size_in_bytes": "18",
            },
            fields=[],
        ),
    )

    self.assertEqual(conversion.problems, ())
    _, zero_obj, corrupt_obj = conversion.objects
    self.assertIsNone(zero_obj.schema)
    self.assertEqual(zero_obj.properties, {})
    self.assertEqual(zero_obj.aspects[lakehouse.STORAGE_ASPECT]["sizeBytes"], 0)
    self.assertEqual(zero_obj.aspects[lakehouse.STORAGE_ASPECT]["format"], "CSV")
    self.assertEqual(zero_obj.aspects[lakehouse.DATA_LAYOUT_ASPECT]["fileCount"], 1)

    self.assertIsNone(corrupt_obj.schema)
    # Dangling schema_inferred_from must not be kept when schema is empty.
    self.assertEqual(corrupt_obj.properties, {})
    self.assertEqual(corrupt_obj.aspects[lakehouse.STORAGE_ASPECT]["format"], "PARQUET")

  def test_problems_on_missing_account_or_unknown_entities(self):
    no_account = _convert(_container(), settings={"platform_instance": "azure-lake-prod"})
    self.assertTrue(no_account.problems)
    self.assertIn("account_name", no_account.problems[0].message)

    unknown_container = _convert(_container(sub_type="Database"))
    self.assertTrue(unknown_container.problems)

    orphan_dataset = _convert(_dataset(container=None))
    self.assertTrue(orphan_dataset.problems)

    unknown_entity = _convert(model.Entity("urn:li:chart:1", "chart", {}))
    self.assertTrue(unknown_entity.problems)


class EndToEndPipelineTest(unittest.TestCase):

  def test_patch_records_and_import_items_fqns_and_ids(self):
    records = [
        {
            "entityType": "container",
            "entityUrn": _BUCKET_URN,
            "changeType": "UPSERT",
            "aspectName": "containerProperties",
            "aspect": {"json": {"name": "lake-raw"}},
            "systemMetadata": {"runId": "r1", "lastObserved": 1700000000000},
        },
        {
            "entityType": "container",
            "entityUrn": _BUCKET_URN,
            "changeType": "UPSERT",
            "aspectName": "subTypes",
            "aspect": {"json": {"typeNames": ["ABS container"]}},
            "systemMetadata": {"runId": "r1", "lastObserved": 1700000000000},
        },
        {
            "entityType": "container",
            "entityUrn": _BUCKET_URN,
            "changeType": "UPSERT",
            "aspectName": "dataPlatformInstance",
            "aspect": {"json": {"platform": _PLATFORM_URN, "instance": _INSTANCE_URN}},
            "systemMetadata": {"runId": "r1", "lastObserved": 1700000000000},
        },
        {
            "entityType": "container",
            "entityUrn": _FOLDER_REF_URN,
            "changeType": "UPSERT",
            "aspectName": "containerProperties",
            "aspect": {"json": {"name": "ref"}},
            "systemMetadata": {"runId": "r1", "lastObserved": 1700000000000},
        },
        {
            "entityType": "container",
            "entityUrn": _FOLDER_REF_URN,
            "changeType": "UPSERT",
            "aspectName": "subTypes",
            "aspect": {"json": {"typeNames": ["Folder"]}},
            "systemMetadata": {"runId": "r1", "lastObserved": 1700000000000},
        },
        {
            "entityType": "container",
            "entityUrn": _FOLDER_REF_URN,
            "changeType": "UPSERT",
            "aspectName": "container",
            "aspect": {"json": {"container": _BUCKET_URN}},
            "systemMetadata": {"runId": "r1", "lastObserved": 1700000000000},
        },
        {
            "entityType": "container",
            "entityUrn": _FOLDER_REF_URN,
            "changeType": "UPSERT",
            "aspectName": "dataPlatformInstance",
            "aspect": {"json": {"platform": _PLATFORM_URN, "instance": _INSTANCE_URN}},
            "systemMetadata": {"runId": "r1", "lastObserved": 1700000000000},
        },
        {
            "entityType": "dataset",
            "entityUrn": _CSV_URN,
            "changeType": "UPSERT",
            "aspectName": "datasetProperties",
            "aspect": {
                "json": {
                    "name": "countries.csv",
                    "description": "",
                    "customProperties": {
                        "schema_inferred_from": (
                            "https://devstoreaccount1.blob.core.windows.net/"
                            "lake-raw/ref/countries.csv"
                        ),
                        "number_of_files": "1",
                        "size_in_bytes": "68",
                    },
                }
            },
            "systemMetadata": {"runId": "r1", "lastObserved": 1700000000000},
        },
        # PATCH record emitted by DataHub's AutoPatchLastModifiedProcessor.
        {
            "entityType": "dataset",
            "entityUrn": _CSV_URN,
            "changeType": "PATCH",
            "aspectName": "datasetProperties",
            "aspect": {
                "json": [
                    {
                        "op": "add",
                        "path": "/lastModified",
                        "value": {"time": 1700000000000},
                    }
                ]
            },
            "systemMetadata": {"runId": "r1", "lastObserved": 1700000000000},
        },
        {
            "entityType": "dataset",
            "entityUrn": _CSV_URN,
            "changeType": "UPSERT",
            "aspectName": "container",
            "aspect": {"json": {"container": _FOLDER_REF_URN}},
            "systemMetadata": {"runId": "r1", "lastObserved": 1700000000000},
        },
        {
            "entityType": "dataset",
            "entityUrn": _CSV_URN,
            "changeType": "UPSERT",
            "aspectName": "dataPlatformInstance",
            "aspect": {"json": {"platform": _PLATFORM_URN, "instance": _INSTANCE_URN}},
            "systemMetadata": {"runId": "r1", "lastObserved": 1700000000000},
        },
        {
            "entityType": "dataset",
            "entityUrn": _CSV_URN,
            "changeType": "UPSERT",
            "aspectName": "schemaMetadata",
            "aspect": {"json": {"fields": [_field("code", "string", "StringType")]}},
            "systemMetadata": {"runId": "r1", "lastObserved": 1700000000000},
        },
    ]

    output = entities_lib.parse(records)
    converted = convert_lib.convert(
        _PROFILE, "azure-lake-prod", _SETTINGS, output, allow_empty=False
    )
    items = import_items.build(_PROFILE, converted, _TARGET)

    self.assertEqual(len(items), 3)
    by_id = {
        import_items.entry_id_from_name(item["entry"]["name"]): item["entry"]
        for item in items
    }
    self.assertEqual(
        set(by_id.keys()),
        {
            "instance/azure-lake-prod",
            "instance/azure-lake-prod/buckets/lake-raw",
            "instance/azure-lake-prod/buckets/lake-raw/filesets/ref~2Fcountries.csv",
        },
    )
    self.assertEqual(
        by_id["instance/azure-lake-prod"]["fullyQualifiedName"],
        "abs:devstoreaccount1",
    )
    self.assertEqual(
        by_id["instance/azure-lake-prod/buckets/lake-raw"]["fullyQualifiedName"],
        "abs:devstoreaccount1.lake-raw",
    )
    self.assertEqual(
        by_id["instance/azure-lake-prod"]["entrySource"]["resource"],
        "projects/123456789/instances/azure-lake-prod",
    )
    self.assertEqual(
        by_id["instance/azure-lake-prod/buckets/lake-raw"]["entrySource"][
            "resource"
        ],
        "projects/123456789/instances/azure-lake-prod/buckets/lake-raw",
    )
    fileset_entry = by_id[
        "instance/azure-lake-prod/buckets/lake-raw/filesets/ref~2Fcountries.csv"
    ]
    self.assertEqual(
        fileset_entry["fullyQualifiedName"],
        "abs:devstoreaccount1.lake-raw.`ref/countries.csv`",
    )
    self.assertEqual(fileset_entry["entrySource"]["displayName"], "countries.csv")
    self.assertEqual(
        fileset_entry["entrySource"]["resource"],
        "projects/123456789/instances/azure-lake-prod/buckets/lake-raw/filesets/ref/countries.csv",
    )


class RecipeAndWarningsTest(unittest.TestCase):

  def test_recipe_template_passes_check_and_has_no_secrets(self):
    text = (_RECIPES / "abs.yaml").read_text(encoding="utf-8")
    recipe = yaml.safe_load(text)
    checked = recipe_lib.check(recipe, _PROFILES)

    self.assertEqual(checked.key, "azure-lake-prod")
    self.assertCountEqual(checked.settings, _PROFILE.recipe_settings)
    self.assertNotIn("sink", recipe)
    self.assertNotIn("transformers", recipe)
    self.assertNotIn("convert_urns_to_lowercase", recipe["source"]["config"])
    self.assertNotIn("datahub", text.lower())
    self.assertEqual(
        recipe["source"]["config"]["azure_config"]["account_key"],
        "${AZURE_STORAGE_ACCOUNT_KEY}",
    )

  def test_recipe_rules_enforce_required_and_forbidden_settings(self):
    text = (_RECIPES / "abs.yaml").read_text(encoding="utf-8")
    base = yaml.safe_load(text)

    bad_partition = yaml.safe_load(text)
    bad_partition["source"]["config"]["add_partition_columns_to_schema"] = False
    with self.assertRaises(errors.RefusalError):
      recipe_lib.check(bad_partition, _PROFILES)

    bad_profiling = yaml.safe_load(text)
    bad_profiling["source"]["config"]["profiling"] = {"enabled": True}
    with self.assertRaises(errors.RefusalError):
      recipe_lib.check(bad_profiling, _PROFILES)

    bad_container_props = yaml.safe_load(text)
    bad_container_props["source"]["config"]["use_abs_container_properties"] = True
    with self.assertRaises(errors.RefusalError):
      recipe_lib.check(bad_container_props, _PROFILES)

    bad_blob_props = yaml.safe_load(text)
    bad_blob_props["source"]["config"]["use_abs_blob_properties"] = True
    with self.assertRaises(errors.RefusalError):
      recipe_lib.check(bad_blob_props, _PROFILES)

    bad_platform = yaml.safe_load(text)
    bad_platform["source"]["config"]["platform"] = "custom"
    with self.assertRaises(errors.RefusalError):
      recipe_lib.check(bad_platform, _PROFILES)

    missing_partition = yaml.safe_load(text)
    del missing_partition["source"]["config"]["add_partition_columns_to_schema"]
    with self.assertRaises(errors.RefusalError):
      recipe_lib.check(missing_partition, _PROFILES)

    # Sanity check base still passes.
    recipe_lib.check(base, _PROFILES)

  def test_secrets_redacted_and_non_secrets_printable(self):
    recipe = yaml.safe_load((_RECIPES / "abs.yaml").read_text(encoding="utf-8"))
    recipe["source"]["config"]["azure_config"].update({
        "account_name": "acctprod1",
        "container_name": "lake-raw",
        "account_key": "acct-key-secret",
        "sas_token": "sv=2024&sig=sas-secret",
        "client_secret": "sp-secret",
        "connection_string": "DefaultEndpointsProtocol=https;AccountKey=conn-secret",
    })
    secrets = redaction.secret_texts(recipe, _PROFILE)
    for secret in (
        "acct-key-secret",
        "sv=2024&sig=sas-secret",
        "sp-secret",
        "DefaultEndpointsProtocol=https;AccountKey=conn-secret",
    ):
      self.assertIn(secret, secrets)
    self.assertNotIn("acctprod1", secrets)
    self.assertNotIn("lake-raw", secrets)

  def test_folder_hardening_account_validation_extensions_and_project_id(self):
    bad_acct = _PROFILE.convert(
        (_container(),),
        {"platform_instance": "azure-lake-prod", "azure_config.account_name": "bad/acct"},
    )
    self.assertTrue(bad_acct.problems)

    broken_folder = model.Entity(
        "urn:li:container:broken-folder",
        "container",
        {
            "subTypes": {"typeNames": ["Folder"]},
            "container": {"container": _BUCKET_URN},
        },
    )
    ds_broken = _dataset(container=broken_folder.urn)
    res_broken = _PROFILE.convert(
        (_container(), broken_folder, ds_broken), _SETTINGS
    )
    self.assertTrue(res_broken.problems)

    cyc1 = _container(
        name="c1",
        urn="urn:li:container:cyc1",
        sub_type="Folder",
        parent_urn="urn:li:container:cyc2",
    )
    cyc2 = _container(
        name="c2",
        urn="urn:li:container:cyc2",
        sub_type="Folder",
        parent_urn="urn:li:container:cyc1",
    )
    self.assertTrue(
        _PROFILE.convert(
            (_container(), cyc1, cyc2, _dataset(container=cyc1.urn)), _SETTINGS
        ).problems
    )

    deep_folders = [_container()]
    prev = _BUCKET_URN
    for i in range(66):
      urn = f"urn:li:container:deep-{i}"
      deep_folders.append(
          _container(name=f"d{i}", urn=urn, sub_type="Folder", parent_urn=prev)
      )
      prev = urn
    deep_folders.append(_dataset(container=prev))
    self.assertTrue(_PROFILE.convert(tuple(deep_folders), _SETTINGS).problems)

    self.assertEqual(abs_profile._file_extension("events.json.gz"), "json")
    self.assertIsNone(abs_profile._file_extension("archive.gz"))
    self.assertIsNone(abs_profile._file_extension("https://[bad/a"))

    folder = _container(
        name="raw",
        urn=_FOLDER_RAW_URN,
        sub_type="Folder",
        parent_urn=_BUCKET_URN,
    )
    dotted_folder_ds = _dataset(
        name="events.v2",
        container=folder.urn,
        include_schema=False,
        custom_properties={"number_of_files": "3", "size_in_bytes": "1024"},
    )
    res_dotted = _PROFILE.convert(
        (_container(), folder, dotted_folder_ds), _SETTINGS
    )
    self.assertEqual(res_dotted.problems, ())
    self.assertNotIn("format", res_dotted.objects[1].aspects[lakehouse.STORAGE_ASPECT])

    sas_ds = _dataset(
        container=folder.urn,
        custom_properties={
            "schema_inferred_from": (
                "https://user:pass@devstoreaccount1.blob.core.windows.net/"
                "lake-raw/raw/orders/p.parquet?sv=1&sig=secret#frag"
            ),
            "number_of_files": "1",
            "size_in_bytes": "100",
        }
    )
    output = entities_lib.DatahubOutput(
        entities=(_container(), folder, sas_ds),
        records=3,
        repeated_aspects=0,
        run_id="abs-sec",
        last_observed_ms=1700000000000,
    )
    converted = convert_lib.convert(
        _PROFILE, "azure-lake-prod", _SETTINGS, output, allow_empty=False
    )
    self.assertEqual(
        converted.objects[1].properties["schema_inferred_from"],
        "https://devstoreaccount1.blob.core.windows.net/lake-raw/raw/orders/p.parquet",
    )
    target = import_items.Target(
        "123456789", "us-central1", "eg", project_id="my-gcp-project"
    )
    items = import_items.build(_PROFILE, converted, target)
    self.assertTrue(
        items[-1]["entry"]["entrySource"]["resource"].startswith(
            "projects/my-gcp-project/instances/azure-lake-prod/"
        )
    )

  def test_normal_warning_accepted_and_unknown_warning_refused(self):
    ok = extraction.Extraction(
        warnings=(
            extraction.LogEntry(
                title=None,
                message="Could not infer schema for file",
                contexts=("https://devstoreaccount1.blob.core.windows.net/lake-raw/x.parquet",),
            ),
        ),
        warning_total=1,
        records_written=10,
    )
    accepted = extraction.check(ok, _PROFILE.normal_warnings)
    self.assertEqual(len(accepted), 1)

    bad = extraction.Extraction(
        warnings=(
            extraction.LogEntry(
                title="Missing bucket",
                message="No bucket found lake-raw",
            ),
        ),
        warning_total=1,
        records_written=1,
    )
    with self.assertRaises(errors.RefusalError):
      extraction.check(bad, _PROFILE.normal_warnings)


if __name__ == "__main__":
  unittest.main()
