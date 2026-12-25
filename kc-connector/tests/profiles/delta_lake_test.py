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

"""Tests of the Delta Lake (`delta-lake`) profile."""

from collections.abc import Mapping
import copy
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
from kc_connector.profiles import delta_lake
import yaml

_PROFILE = delta_lake.DeltaLakeProfile()
_PROFILES = {"delta-lake": _PROFILE}
_RECIPES = pathlib.Path(kc_connector.__file__).parent / "recipes"
_PLATFORM_INSTANCE = "lake-prod"
_S3_SETTINGS = {
    "platform_instance": _PLATFORM_INSTANCE,
    "base_path": "s3://acme-lake/warehouse",
}
_LOCAL_SETTINGS = {
    "platform_instance": _PLATFORM_INSTANCE,
    "base_path": "/data/warehouse",
}
_INSTANCE_URN = model.platform_instance_urn("delta-lake", _PLATFORM_INSTANCE)
_PLATFORM_URN = model.platform_urn("delta-lake")

_FOLDER_URN = "urn:li:container:delta-folder-sales"
_TABLE_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:delta-lake,"
    "lake-prod.acme-lake/warehouse/sales/orders,PROD)"
)
_TARGET = import_items.Target(
    project_number="123456789",
    location="us-central1",
    entry_group="delta-lake-poc",
)


def _folder(
    name: str = "sales",
    urn: str = _FOLDER_URN,
    *,
    sub_type: str = "Folder",
    parent: str | None = None,
) -> model.Entity:
  aspects: dict[str, Any] = {
      "dataPlatformInstance": {
          "platform": _PLATFORM_URN,
          "instance": _INSTANCE_URN,
      },
      "containerProperties": {"name": name},
      "subTypes": {"typeNames": [sub_type]},
  }
  if parent is not None:
    aspects["container"] = {"container": parent}
  return model.Entity(urn, "container", aspects)


def _field(
    field_path: str = "[version=2.0].[type=long].order_id",
    native_type: str = "long",
    type_class: str = "NumberType",
    *,
    pegasus_prefix: bool = True,
    nullable: bool = True,
) -> dict[str, Any]:
  prefix = (
      "com.linkedin.pegasus2avro.schema."
      if pegasus_prefix
      else "com.linkedin.schema."
  )
  return {
      "fieldPath": field_path,
      "nativeDataType": native_type,
      "type": {"type": {f"{prefix}{type_class}": {}}},
      "nullable": nullable,
  }


def _dataset(
    urn: str = _TABLE_URN,
    name: str = "orders",
    *,
    description: str | None = "Daily sales orders.",
    custom_properties: dict[str, str] | None = None,
    fields: list[dict[str, Any]] | None = None,
    include_schema: bool = True,
    include_props: bool = True,
    extra_aspects: dict[str, Any] | None = None,
) -> model.Entity:
  aspects: dict[str, Any] = {
      "container": {"container": _FOLDER_URN},
  }
  if include_props:
    dataset_props: dict[str, Any] = {
        "name": name,
        "customProperties": (
            {
                "partition_columns": "['order_date']",
                "table_creation_time": "1797232243679",
                "id": "01ab454e-0f89-4bb3-bc9c-fb5d76f0c82c",
                "version": "1",
                "location": "s3://acme-lake/warehouse",
                "number_of_files": "3",
            }
            if custom_properties is None
            else custom_properties
        ),
    }
    if description is not None:
      dataset_props["description"] = description
    aspects["datasetProperties"] = dataset_props
  if include_schema:
    aspects["schemaMetadata"] = {
        "fields": [_field()] if fields is None else fields
    }
  if extra_aspects:
    aspects.update(extra_aspects)
  return model.Entity(urn, "dataset", aspects)


def _convert(
    *entities: model.Entity, settings: Mapping[str, Any] | None = None
) -> model.Conversion:
  return _PROFILE.convert(
      list(entities), _S3_SETTINGS if settings is None else settings
  )


class TopLevelAndConstantsTest(unittest.TestCase):

  def test_profile_constants(self):
    self.assertEqual(_PROFILE.source_type, "delta-lake")
    self.assertEqual(_PROFILE.platform, "delta-lake")
    self.assertIs(_PROFILE.category, lakehouse.MAPPING)
    self.assertEqual(_PROFILE.levels, (lakehouse.INSTANCE, lakehouse.TABLE))
    self.assertEqual(_PROFILE.entry_source_system, "DELTA_LAKE")
    self.assertEqual(_PROFILE.properties_system, "DELTA_LAKE")
    self.assertEqual(_PROFILE.fqn_system, "s3")
    self.assertEqual(_PROFILE.key_setting, "platform_instance")
    self.assertTrue(_PROFILE.extractor_takes_key)
    self.assertEqual(_PROFILE.normal_warnings, ())
    self.assertIn("dataset", _PROFILE.instance_less_entity_types)

  def test_top_level_object_omits_own_fqn(self):
    top = _PROFILE.top_level("lake-prod", _S3_SETTINGS)

    self.assertEqual(
        top,
        model.SourceObject(
            level=lakehouse.INSTANCE,
            name="lake-prod",
            native_type="INSTANCE",
            properties={},
            omit_own_fqn=True,
        ),
    )


class RecipeTemplateAndRulesTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "delta-lake.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_recipe_check(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.key, "lake-prod")
    self.assertEqual(checked.settings["base_path"], "s3://acme-lake/warehouse")
    self.assertEqual(checked.settings["platform_instance"], "lake-prod")

  def test_template_has_no_sink_no_transformers_and_no_credentials(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertNotIn("relative_path", self.config)
    self.assertIs(self.config["require_files"], True)
    self.assertIs(self.config["s3"]["use_s3_bucket_tags"], False)
    self.assertIs(self.config["s3"]["use_s3_object_tags"], False)
    self.assertIs(self.config["stateful_ingestion"]["enabled"], False)

  def test_template_calls_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn("A recipe tells the extractor where to scan", self.text)

  def test_refuses_relative_path(self):
    bad = copy.deepcopy(self.recipe)
    bad["source"]["config"]["relative_path"] = "sales"

    with self.assertRaisesRegex(errors.RefusalError, "relative_path"):
      recipe_lib.check(bad, _PROFILES)

  def test_refuses_require_files_false_or_missing(self):
    for mutation in ("false", "missing"):
      with self.subTest(mutation=mutation):
        bad = copy.deepcopy(self.recipe)
        if mutation == "false":
          bad["source"]["config"]["require_files"] = False
        else:
          del bad["source"]["config"]["require_files"]
        with self.assertRaisesRegex(errors.RefusalError, "require_files"):
          recipe_lib.check(bad, _PROFILES)

  def test_refuses_s3_tags_enabled(self):
    for setting in ("use_s3_bucket_tags", "use_s3_object_tags"):
      with self.subTest(setting=setting):
        bad = copy.deepcopy(self.recipe)
        bad["source"]["config"]["s3"][setting] = True
        with self.assertRaisesRegex(errors.RefusalError, setting):
          recipe_lib.check(bad, _PROFILES)

  def test_accepts_local_or_azure_recipe_without_s3_block(self):
    local_recipe = {
        "source": {
            "type": "delta-lake",
            "config": {
                "base_path": "/data/warehouse",
                "platform_instance": "local-lake",
                "require_files": True,
                "stateful_ingestion": {"enabled": False},
            },
        }
    }
    checked = recipe_lib.check(local_recipe, _PROFILES)
    self.assertEqual(checked.key, "local-lake")
    self.assertEqual(checked.settings["base_path"], "/data/warehouse")


class ConvertTest(unittest.TestCase):

  def test_folder_containers_skipped_and_table_under_instance(self):
    conversion = _convert(_folder("acme-lake", "urn:li:container:c1"), _folder("sales", "urn:li:container:c2"), _dataset())

    self.assertEqual(conversion.problems, ())
    self.assertEqual(
        conversion.skipped,
        (
            model.Skipped("urn:li:container:c1", "folder container"),
            model.Skipped("urn:li:container:c2", "folder container"),
        ),
    )
    self.assertEqual(len(conversion.objects), 1)
    obj = conversion.objects[0]
    self.assertEqual(obj.level, lakehouse.TABLE)
    self.assertIsNone(obj.parent_urn)
    self.assertEqual(obj.name, "acme-lake/warehouse/sales/orders")
    self.assertEqual(obj.display_name, "orders")
    self.assertIsNone(obj.resource)
    self.assertEqual(obj.resource_name, "acme-lake/warehouse/sales/orders")
    self.assertEqual(obj.native_type, "TABLE")
    self.assertEqual(obj.description, "Daily sales orders.")
    self.assertEqual(obj.properties, {"schema_source": "DECLARED"})
    self.assertEqual(
        obj.fqn,
        model.FqnForm("s3", ("acme-lake", "warehouse/sales/orders")),
    )
    self.assertFalse(obj.omit_fqn)

    self.assertEqual(
        obj.aspects[lakehouse.TABLE_DETAILS_ASPECT],
        {"tableFormat": "DELTA", "nativeTableFormat": "DELTA"},
    )
    self.assertEqual(
        obj.aspects[lakehouse.STORAGE_ASPECT],
        {
            "service": "S3",
            "sourceUris": ["s3://acme-lake/warehouse/sales/orders"],
        },
    )
    self.assertEqual(
        obj.aspects[lakehouse.DATA_LAYOUT_ASPECT],
        {
            "locationFqn": "s3:acme-lake.warehouse/sales/orders",
            "partitionFields": [
                {"name": "order_date", "sourceColumn": "order_date"}
            ],
            "fileCount": 3,
        },
    )
    self.assertEqual(
        obj.aspects[lakehouse.TABLE_SNAPSHOT_ASPECT],
        {
            "currentSnapshotId": "1",
            "tableUuid": "01ab454e-0f89-4bb3-bc9c-fb5d76f0c82c",
        },
    )

  def test_s3a_and_s3n_normalize_to_s3_fqn(self):
    for scheme in ("s3a", "s3n"):
      with self.subTest(scheme=scheme):
        conversion = _convert(
            _dataset(),
            settings={
                "platform_instance": _PLATFORM_INSTANCE,
                "base_path": f"{scheme}://acme-lake/warehouse",
            },
        )
        self.assertEqual(conversion.problems, ())
        obj = conversion.objects[0]
        self.assertEqual(
            obj.fqn,
            model.FqnForm("s3", ("acme-lake", "warehouse/sales/orders")),
        )
        self.assertEqual(
            obj.aspects[lakehouse.STORAGE_ASPECT],
            {
                "service": "S3",
                "sourceUris": [f"{scheme}://acme-lake/warehouse/sales/orders"],
            },
        )
        self.assertEqual(
            obj.aspects[lakehouse.DATA_LAYOUT_ASPECT]["locationFqn"],
            "s3:acme-lake.warehouse/sales/orders",
        )

  def test_azure_abfss_https_and_az_paths(self):
    azure_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:delta-lake,"
        "lake-prod.warehouse/sales/orders,PROD)"
    )
    cases = [
        (
            "abfss",
            {
                "platform_instance": _PLATFORM_INSTANCE,
                "base_path": (
                    "abfss://warehouse@acmeacct.dfs.core.windows.net/sales"
                ),
            },
            "abfss://warehouse@acmeacct.dfs.core.windows.net/sales/orders",
        ),
        (
            "https",
            {
                "platform_instance": _PLATFORM_INSTANCE,
                "base_path": (
                    "https://acmeacct.blob.core.windows.net/warehouse/sales"
                ),
            },
            "https://acmeacct.blob.core.windows.net/warehouse/sales/orders",
        ),
        (
            "az",
            {
                "platform_instance": _PLATFORM_INSTANCE,
                "base_path": "az://warehouse/sales",
                "azure.account_name": "acmeacct",
            },
            "https://acmeacct.blob.core.windows.net/warehouse/sales/orders",
        ),
    ]
    for label, settings, expected_uri in cases:
      with self.subTest(label=label):
        conversion = _convert(_dataset(urn=azure_urn), settings=settings)
        self.assertEqual(conversion.problems, ())
        obj = conversion.objects[0]
        self.assertEqual(
            obj.fqn,
            model.FqnForm("abs", ("acmeacct", "warehouse", "sales/orders")),
        )
        self.assertFalse(obj.omit_fqn)
        self.assertEqual(
            obj.aspects[lakehouse.STORAGE_ASPECT],
            {"service": "ABS", "sourceUris": [expected_uri]},
        )
        self.assertEqual(
            obj.aspects[lakehouse.DATA_LAYOUT_ASPECT]["locationFqn"],
            "abs:acmeacct.warehouse.sales/orders",
        )

  def test_local_path_omits_fqn_and_sets_file_storage(self):
    local_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:delta-lake,"
        "lake-prod.data/warehouse/sales/orders,PROD)"
    )
    for base_path in ("/data/warehouse", "file:///data/warehouse"):
      with self.subTest(base_path=base_path):
        conversion = _convert(
            _dataset(urn=local_urn),
            settings={
                "platform_instance": _PLATFORM_INSTANCE,
                "base_path": base_path,
            },
        )
        self.assertEqual(conversion.problems, ())
        obj = conversion.objects[0]
        self.assertIsNone(obj.fqn)
        self.assertTrue(obj.omit_fqn)
        self.assertEqual(
            obj.aspects[lakehouse.STORAGE_ASPECT],
            {
                "service": "FILE",
                "sourceUris": ["file:///data/warehouse/sales/orders"],
            },
        )
        self.assertNotIn(
            "locationFqn", obj.aspects[lakehouse.DATA_LAYOUT_ASPECT]
        )

  def test_special_characters_unquoted_from_urn(self):
    special_urn = (
        "urn:li:dataset:(urn:li:dataPlatform:delta-lake,"
        "lake-prod.acme-lake/raw/events.v2 %28prod%29,PROD)"
    )
    conversion = _convert(
        _dataset(urn=special_urn, name="events.v2 (prod)")
    )

    self.assertEqual(conversion.problems, ())
    obj = conversion.objects[0]
    self.assertEqual(obj.name, "acme-lake/raw/events.v2 (prod)")
    self.assertEqual(obj.display_name, "events.v2 (prod)")
    self.assertIsNone(obj.resource)
    self.assertEqual(obj.resource_name, "acme-lake/raw/events.v2 (prod)")
    self.assertEqual(
        obj.aspects[lakehouse.DATA_LAYOUT_ASPECT]["locationFqn"],
        "s3:acme-lake.`raw/events.v2 (prod)`",
    )

  def test_pegasus2avro_nested_struct_and_array_schema(self):
    fields = [
        _field("[version=2.0].[type=string].customer_id", "string", "StringType", nullable=False),
        _field("[version=2.0].[type=struct].[type=array].[type=string].tags", "array<string>", "ArrayType"),
        _field(
            "[version=2.0].[type=struct].[type=array].[type=struct].scores",
            "array<struct<category:string,value:integer>>",
            "ArrayType",
        ),
        _field(
            "[version=2.0].[type=struct].[type=array].[type=struct].scores.[type=string].category",
            "string",
            "StringType",
        ),
        _field(
            "[version=2.0].[type=struct].[type=array].[type=struct].scores.[type=int].value",
            "integer",
            "NumberType",
        ),
        _field(
            "[version=2.0].[type=struct].[type=struct].address",
            "struct<city:string>",
            "RecordType",
        ),
        _field(
            "[version=2.0].[type=struct].[type=struct].address.[type=string].city",
            "string",
            "StringType",
        ),
    ]
    conversion = _convert(_dataset(fields=fields))

    self.assertEqual(conversion.problems, ())
    schema = conversion.objects[0].schema
    assert schema is not None
    by_name = {f.name: f for f in schema.fields}
    self.assertEqual(by_name["customer_id"].metadata_type, "STRING")
    # Never infer REQUIRED from nullable=False.
    self.assertIsNone(by_name["customer_id"].mode)
    self.assertEqual(by_name["tags"].mode, "REPEATED")
    self.assertEqual(by_name["tags"].metadata_type, "OTHER")
    self.assertEqual(by_name["scores"].mode, "REPEATED")
    self.assertEqual(by_name["scores"].metadata_type, "STRUCT")
    self.assertEqual(
        {c.name: c.metadata_type for c in by_name["scores"].fields},
        {"category": "STRING", "value": "NUMBER"},
    )
    self.assertEqual(by_name["address"].metadata_type, "STRUCT")
    self.assertEqual(by_name["address"].fields[0].name, "city")

  def test_empty_schema_is_omitted(self):
    conversion = _convert(_dataset(fields=[]))

    self.assertEqual(conversion.problems, ())
    obj = conversion.objects[0]
    self.assertIsNone(obj.schema)
    self.assertEqual(obj.properties, {})

  def test_partition_columns_strict_parsing(self):
    cases = [
        ("['order_date', 'region']", [
            {"name": "order_date", "sourceColumn": "order_date"},
            {"name": "region", "sourceColumn": "region"},
        ]),
        ("['order_date', 'order_date']", [
            {"name": "order_date", "sourceColumn": "order_date"},
        ]),
        ("[]", None),
        ("not a python list", None),
        ("[1, 2]", None),
        ("['']", None),
    ]
    for raw, expected in cases:
      with self.subTest(raw=raw):
        conversion = _convert(
            _dataset(
                custom_properties={
                    "partition_columns": raw,
                    "id": "uuid-1",
                    "version": "0",
                    "number_of_files": "2",
                }
            )
        )
        self.assertEqual(conversion.problems, ())
        layout = conversion.objects[0].aspects[lakehouse.DATA_LAYOUT_ASPECT]
        if expected is None:
          self.assertNotIn("partitionFields", layout)
        else:
          self.assertEqual(layout["partitionFields"], expected)

  def test_non_catalog_entities_skipped_and_errors_reported(self):
    tag = model.Entity("urn:li:tag:pii", "tag", {})
    bad_container = _folder("weird", "urn:li:container:bad", sub_type="Bucket")
    unknown = model.Entity("urn:li:chart:(delta-lake,c1)", "chart", {})
    wrong_inst_ds = _dataset(
        urn="urn:li:dataset:(urn:li:dataPlatform:delta-lake,other-inst.b/t,PROD)"
    )

    conversion = _convert(tag, bad_container, unknown, wrong_inst_ds)

    self.assertEqual(
        conversion.skipped, (model.Skipped("urn:li:tag:pii", "tag entity"),)
    )
    self.assertEqual(len(conversion.problems), 3)

  def test_missing_base_path_or_dataset_properties_is_problem(self):
    conv_no_base = _convert(
        _dataset(), settings={"platform_instance": _PLATFORM_INSTANCE}
    )
    self.assertTrue(
        any("base_path" in p.message for p in conv_no_base.problems)
    )

    conv_no_props = _convert(_dataset(include_props=False))
    self.assertTrue(
        any("datasetProperties" in p.message for p in conv_no_props.problems)
    )


class EndToEndImportItemsTest(unittest.TestCase):

  def test_snapshot_plus_patch_pipeline_s3_and_local(self):
    raw_records = [
        {
            "entityType": "container",
            "entityUrn": _FOLDER_URN,
            "changeType": "UPSERT",
            "aspectName": "dataPlatformInstance",
            "aspect": {
                "json": {
                    "platform": _PLATFORM_URN,
                    "instance": _INSTANCE_URN,
                }
            },
            "systemMetadata": {"runId": "r1", "lastObserved": 1700000000000},
        },
        {
            "entityType": "container",
            "entityUrn": _FOLDER_URN,
            "changeType": "UPSERT",
            "aspectName": "subTypes",
            "aspect": {"json": {"typeNames": ["Folder"]}},
            "systemMetadata": {"runId": "r1", "lastObserved": 1700000000000},
        },
        {
            "proposedSnapshot": {
                "com.linkedin.pegasus2avro.metadata.snapshot.DatasetSnapshot": {
                    "urn": _TABLE_URN,
                    "aspects": [
                        {
                            "com.linkedin.pegasus2avro.dataset.DatasetProperties": {
                                "name": "orders",
                                "description": "Orders table",
                                "customProperties": {
                                    "partition_columns": "['order_date']",
                                    "id": "uuid-1234",
                                    "version": "2",
                                    "location": "s3://acme-lake/warehouse",
                                    "number_of_files": "5",
                                },
                            }
                        },
                        {
                            "com.linkedin.pegasus2avro.schema.SchemaMetadata": {
                                "fields": [_field()]
                            }
                        },
                    ],
                }
            },
            "systemMetadata": {"runId": "r1", "lastObserved": 1700000000000},
        },
        {
            "entityType": "dataset",
            "entityUrn": _TABLE_URN,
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
    ]

    dh_out = entities_lib.parse(raw_records)
    converted = convert_lib.convert(
        _PROFILE, _PLATFORM_INSTANCE, _S3_SETTINGS, dh_out, allow_empty=False
    )
    items = import_items.build(_PROFILE, converted, _TARGET)

    self.assertEqual(len(items), 2)
    instance_entry = items[0]["entry"]
    table_entry = items[1]["entry"]

    self.assertNotIn("fullyQualifiedName", instance_entry)
    self.assertEqual(
        instance_entry["entrySource"]["resource"],
        "projects/123456789/instances/lake-prod",
    )
    self.assertEqual(
        table_entry["fullyQualifiedName"],
        "s3:acme-lake.warehouse/sales/orders",
    )
    self.assertEqual(table_entry["entrySource"]["displayName"], "orders")
    self.assertEqual(
        table_entry["entrySource"]["resource"],
        "projects/123456789/instances/lake-prod/tables/acme-lake/warehouse/sales/orders",
    )
    self.assertEqual(table_entry["parentEntry"], instance_entry["name"])
    self.assertEqual(
        table_entry["entrySource"]["ancestors"],
        [{"name": instance_entry["name"], "type": instance_entry["entryType"]}],
    )
    src_meta = table_entry["aspects"][
        "dataplex-connector-types.global.source-metadata"
    ]["data"]
    self.assertEqual(
        src_meta["properties"],
        {"schema_source": "DECLARED", "schema_fields_omitted": "0"},
    )

    local_converted = convert_lib.convert(
        _PROFILE, _PLATFORM_INSTANCE, _LOCAL_SETTINGS, dh_out, allow_empty=False
    )
    local_target = import_items.Target(
        "123456789", "us-central1", "eg", project_id="my-gcp-project"
    )
    local_items = import_items.build(_PROFILE, local_converted, local_target)
    self.assertNotIn("fullyQualifiedName", local_items[1]["entry"])
    self.assertTrue(
        local_items[1]["entry"]["entrySource"]["resource"].startswith(
            "projects/my-gcp-project/instances/lake-prod/tables/"
        )
    )

  def test_hardening_credentials_nested_partitions_redaction_and_warnings(self):
    uri, _ = delta_lake._build_location_uri(
        "https://user:secret@minio.example.com:9000/warehouse",
        "sales/orders",
    )
    self.assertEqual(uri, "https://minio.example.com:9000/sales/orders")
    self.assertEqual(
        delta_lake._build_location_uri("https://[bad/a", "sales/orders"),
        (None, None),
    )
    self.assertEqual(
        delta_lake._parse_partition_columns("[" * 2000 + "]" * 2000),
        (),
    )

    recipe = yaml.safe_load(
        (_RECIPES / "delta-lake.yaml").read_text(encoding="utf-8")
    )
    recipe["source"]["config"].update({
        "base_path": "https://user:base-secret@minio.example.com/warehouse",
        "s3": {
            "aws_config": {
                "aws_access_key_id": "AKIA-SECRET",
                "aws_secret_access_key": "AWS-SECRET",
            }
        },
        "azure": {
            "account_key": "AZ-KEY-SECRET",
            "sas_token": "AZ-SAS-SECRET",
            "client_secret": "AZ-SP-SECRET",
        },
    })
    secrets = redaction.secret_texts(recipe, _PROFILE)
    for secret in (
        "AKIA-SECRET",
        "AWS-SECRET",
        "AZ-KEY-SECRET",
        "AZ-SAS-SECRET",
        "AZ-SP-SECRET",
    ):
      self.assertIn(secret, secrets)
    self.assertIn("user:base-secret", secrets)
    self.assertIn("base-secret", secrets)

    unexpected = extraction.Extraction(
        warnings=(extraction.LogEntry(None, "Failed to read delta log"),),
        warning_total=1,
        records_written=1,
    )
    with self.assertRaisesRegex(
        errors.RefusalError, "warning that is not known to be harmless"
    ):
      extraction.check(unexpected, _PROFILE.normal_warnings)


if __name__ == "__main__":
  unittest.main()
