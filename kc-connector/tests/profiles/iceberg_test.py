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

"""Tests of the Apache Iceberg (`iceberg`) profile."""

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
from kc_connector.profiles import iceberg
import yaml

_PROFILE = iceberg.IcebergProfile()
_PROFILES = {"iceberg": _PROFILE}
_RECIPES = pathlib.Path(kc_connector.__file__).parent / "recipes"
_SETTINGS = {"platform_instance": "analytics-prod"}
_INSTANCE_URN = model.platform_instance_urn("iceberg", "analytics-prod")
_PLATFORM_URN = model.platform_urn("iceberg")

_NS_URN = "urn:li:container:iceberg-ns-sales"
_TABLE_URN = (
    "urn:li:dataset:(urn:li:dataPlatform:iceberg,"
    "analytics-prod.sales.orders,PROD)"
)
_TARGET = import_items.Target(
    project_number="123456789",
    location="us-central1",
    entry_group="iceberg-analytics",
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
    field_path: str = "[version=2.0].[type=struct].[type=long].order_id",
    native_type: str = "long",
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


def _namespace(
    name: str = "sales",
    urn: str = _NS_URN,
    *,
    description: str | None = None,
    sub_type: str = "Namespace",
    custom_properties: dict[str, str] | None = None,
) -> model.Entity:
  props: dict[str, Any] = {"name": name, "qualifiedName": name}
  if description is not None:
    props["description"] = description
  if custom_properties is not None:
    props["customProperties"] = custom_properties
  return model.Entity(
      urn,
      "container",
      _with_instance({
          "containerProperties": props,
          "subTypes": {"typeNames": [sub_type]},
      }),
  )


def _table(
    urn: str = _TABLE_URN,
    name: str = "orders",
    *,
    sub_type: str = "Table",
    container: str | None = _NS_URN,
    description: str | None = None,
    custom_properties: dict[str, str] | None = None,
    fields: list[dict[str, Any]] | None = None,
    include_schema: bool = True,
    owners: list[str] | None = None,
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
    self.assertEqual(_PROFILE.source_type, "iceberg")
    self.assertEqual(_PROFILE.platform, "iceberg")
    self.assertIs(_PROFILE.category, lakehouse.MAPPING)
    self.assertEqual(
        _PROFILE.levels,
        (lakehouse.INSTANCE, lakehouse.NAMESPACE, lakehouse.TABLE),
    )
    self.assertEqual(_PROFILE.entry_source_system, "ICEBERG")
    self.assertEqual(_PROFILE.properties_system, "ICEBERG")
    self.assertEqual(_PROFILE.fqn_system, "iceberg")
    self.assertEqual(_PROFILE.key_setting, "platform_instance")
    self.assertTrue(_PROFILE.extractor_takes_key)

  def test_top_level_object(self):
    top = _PROFILE.top_level("analytics-prod", _SETTINGS)

    self.assertEqual(
        top,
        model.SourceObject(
            level=lakehouse.INSTANCE,
            name="analytics-prod",
            native_type="CATALOG",
            properties={},
        ),
    )


class ConvertTest(unittest.TestCase):

  def test_namespace_container_maps_to_namespace(self):
    conversion = _convert(_namespace(name="sales", description="Sales ns"))

    self.assertEqual(conversion.problems, ())
    self.assertEqual(conversion.skipped, ())
    self.assertEqual(
        conversion.objects,
        (
            model.SourceObject(
                level=lakehouse.NAMESPACE,
                name="sales",
                native_type="NAMESPACE",
                properties={},
                urn=_NS_URN,
                parent_urn=None,
                description="Sales ns",
            ),
        ),
    )

  def test_table_full_aspects_partitions_and_snapshot(self):
    partition_spec = json.dumps([
        {
            "name": "region",
            "transform": "identity",
            "source": "region",
            "source-id": 2,
            "source-type": "string",
            "field-id": 1000,
        },
        {
            "name": "created_at_day",
            "transform": "day",
            "source": "created_at",
            "source-id": 3,
            "source-type": "timestamptz",
            "field-id": 1001,
        },
        {
            "name": "order_id_bucket",
            "transform": "bucket[16]",
            "source": "order_id",
            "source-id": 1,
            "source-type": "long",
            "field-id": 1002,
        },
    ])
    conversion = _convert(
        _namespace(),
        _table(
            description="Customer orders table.",
            custom_properties={
                "comment": "Customer orders table.",
                "owner": "data-platform@example.com",
                "location": "s3a://acme-lake/sales/orders/",
                "format-version": "2",
                "partition-spec": partition_spec,
                "snapshot-id": "8264928070598673257",
                "manifest-list": "s3a://acme-lake/sales/orders/metadata/snap.avro",
                "write.format.default": "parquet",
                "secret.internal.token": "do-not-leak",
            },
            owners=["data-platform@example.com"],
            fields=[
                _field(
                    "[version=2.0].[type=struct].[type=long].order_id",
                    "long",
                    "NumberType",
                    nullable=False,
                    description="Primary order ID",
                ),
                _field(
                    "[version=2.0].[type=struct].[type=string].region",
                    "string",
                    "StringType",
                    nullable=True,
                ),
            ],
        ),
    )

    self.assertEqual(conversion.problems, ())
    table_obj = conversion.objects[1]
    self.assertEqual(table_obj.level, lakehouse.TABLE)
    self.assertEqual(table_obj.name, "orders")
    self.assertEqual(table_obj.native_type, "TABLE")
    self.assertEqual(table_obj.description, "Customer orders table.")
    # Only schema_source is kept; arbitrary properties and secrets are dropped.
    self.assertEqual(table_obj.properties, {"schema_source": "DECLARED"})
    self.assertEqual(
        table_obj.aspects[lakehouse.TABLE_DETAILS_ASPECT],
        {"tableFormat": "ICEBERG", "nativeTableFormat": "ICEBERG"},
    )
    self.assertEqual(
        table_obj.aspects[lakehouse.STORAGE_ASPECT],
        {
            "service": "S3",
            "sourceUris": ["s3a://acme-lake/sales/orders/"],
        },
    )
    self.assertEqual(
        table_obj.aspects[lakehouse.DATA_LAYOUT_ASPECT],
        {
            "locationFqn": "s3:acme-lake.sales/orders",
            "partitionFields": [
                {
                    "name": "region",
                    "sourceColumn": "region",
                    "transform": "identity",
                },
                {
                    "name": "created_at_day",
                    "sourceColumn": "created_at",
                    "transform": "day",
                },
                {
                    "name": "order_id_bucket",
                    "sourceColumn": "order_id",
                    "transform": "bucket[16]",
                },
            ],
        },
    )
    self.assertEqual(
        table_obj.aspects[lakehouse.TABLE_SNAPSHOT_ASPECT],
        {
            "formatVersion": "2",
            "currentSnapshotId": "8264928070598673257",
        },
    )
    self.assertEqual(
        table_obj.aspects[lakehouse.CONTACTS_ASPECT],
        {
            "identities": [{
                "role": "owner",
                "name": "data-platform@example.com",
                "id": "data-platform@example.com",
            }]
        },
    )
    # Iceberg trusts real nullability: nullable=False -> REQUIRED, True -> NULLABLE.
    assert table_obj.schema is not None
    self.assertEqual(
        [(f.name, f.mode, f.metadata_type) for f in table_obj.schema.fields],
        [
            ("order_id", "REQUIRED", "NUMBER"),
            ("region", "NULLABLE", "STRING"),
        ],
    )

  def test_file_uri_omits_location_fqn_and_empty_table_omits_snapshot_id(self):
    conversion = _convert(
        _namespace(),
        _table(
            name="empty_staging",
            custom_properties={
                "location": "file:///tmp/warehouse/sales/empty_staging",
                "format-version": "2",
                "partition-spec": "[]",
            },
        ),
    )

    self.assertEqual(conversion.problems, ())
    table_obj = conversion.objects[1]
    self.assertEqual(
        table_obj.aspects[lakehouse.STORAGE_ASPECT],
        {
            "service": "FILE",
            "sourceUris": ["file:///tmp/warehouse/sales/empty_staging"],
        },
    )
    # Neither locationFqn (file://) nor partitionFields ([]) -> data-layout omitted.
    self.assertNotIn(lakehouse.DATA_LAYOUT_ASPECT, table_obj.aspects)
    # No snapshot-id -> only formatVersion in table-snapshot.
    self.assertEqual(
        table_obj.aspects[lakehouse.TABLE_SNAPSHOT_ASPECT],
        {"formatVersion": "2"},
    )
    self.assertNotIn(lakehouse.CONTACTS_ASPECT, table_obj.aspects)

  def test_failed_partition_spec_none_string_omits_partition_fields(self):
    conversion = _convert(
        _namespace(),
        _table(
            custom_properties={
                "location": "gs://acme-bucket/sales/orders",
                "format-version": "2",
                "partition-spec": "None",
            },
        ),
    )

    self.assertEqual(conversion.problems, ())
    table_obj = conversion.objects[1]
    self.assertEqual(
        table_obj.aspects[lakehouse.DATA_LAYOUT_ASPECT],
        {"locationFqn": "gcs:acme-bucket.sales/orders"},
    )
    self.assertEqual(
        table_obj.aspects[lakehouse.STORAGE_ASPECT],
        {
            "service": "GCS",
            "sourceUris": ["gs://acme-bucket/sales/orders"],
        },
    )

  def test_malformed_partition_spec_ignored_safely(self):
    conversion = _convert(
        _namespace(),
        _table(
            custom_properties={
                "location": "file:///tmp/warehouse/sales/orders",
                "partition-spec": "{not-valid-json",
            },
        ),
    )

    self.assertEqual(conversion.problems, ())
    table_obj = conversion.objects[1]
    self.assertNotIn(lakehouse.DATA_LAYOUT_ASPECT, table_obj.aspects)

  def test_owner_fallback_from_custom_property(self):
    conversion = _convert(
        _namespace(),
        _table(
            custom_properties={
                "owner": "analytics-lead",
                "format-version": "2",
            },
            owners=None,
        ),
    )

    self.assertEqual(conversion.problems, ())
    table_obj = conversion.objects[1]
    self.assertEqual(
        table_obj.aspects[lakehouse.CONTACTS_ASPECT],
        {"identities": [{"role": "owner", "name": "analytics-lead"}]},
    )

  def test_nested_struct_list_and_map_with_random_type_token(self):
    fields = [
        _field(
            "[version=2.0].[type=struct].[type=struct].shipping_address",
            "struct<11: street: required string, 12: zip: optional string>",
            "RecordType",
            nullable=True,
        ),
        _field(
            "[version=2.0].[type=struct].[type=struct].shipping_address."
            "[type=string].street",
            "string",
            "StringType",
            nullable=False,
        ),
        _field(
            "[version=2.0].[type=struct].[type=struct].shipping_address."
            "[type=string].zip",
            "string",
            "StringType",
            nullable=True,
        ),
        _field(
            "[version=2.0].[type=struct].[type=array].[type=string].tags",
            "list<string>",
            "ArrayType",
            nullable=True,
        ),
        _field(
            "[version=2.0].[type=struct].[type=array]."
            "[type=__map_entry_b7587209a0cc4b64bee3eedc0bd0a411].attributes",
            "map<string, string>",
            "ArrayType",
            nullable=True,
        ),
        _field(
            "[version=2.0].[type=struct].[type=array]."
            "[type=__map_entry_b7587209a0cc4b64bee3eedc0bd0a411].attributes."
            "[type=string].key",
            "string",
            "StringType",
            nullable=False,
        ),
        _field(
            "[version=2.0].[type=struct].[type=array]."
            "[type=__map_entry_b7587209a0cc4b64bee3eedc0bd0a411].attributes."
            "[type=string].value",
            "string",
            "StringType",
            nullable=True,
        ),
    ]
    conversion = _convert(_namespace(), _table(fields=fields))

    self.assertEqual(conversion.problems, ())
    schema = conversion.objects[1].schema
    assert schema is not None
    by_name = {f.name: f for f in schema.fields}
    self.assertEqual(set(by_name), {"shipping_address", "tags", "attributes"})

    addr = by_name["shipping_address"]
    self.assertEqual(addr.metadata_type, "STRUCT")
    self.assertEqual(addr.mode, "NULLABLE")
    self.assertEqual(
        [(c.name, c.mode) for c in addr.fields],
        [("street", "REQUIRED"), ("zip", "NULLABLE")],
    )

    tags = by_name["tags"]
    self.assertEqual(tags.metadata_type, "OTHER")
    self.assertEqual(tags.mode, "REPEATED")
    self.assertEqual(tags.fields, ())

    attrs = by_name["attributes"]
    self.assertEqual(attrs.metadata_type, "STRUCT")
    self.assertEqual(attrs.mode, "REPEATED")
    self.assertEqual(
        [(c.name, c.mode) for c in attrs.fields],
        [("key", "REQUIRED"), ("value", "NULLABLE")],
    )

  def test_empty_schema_omits_schema_aspect_and_schema_source(self):
    conversion = _convert(_namespace(), _table(fields=[]))

    self.assertEqual(conversion.problems, ())
    table_obj = conversion.objects[1]
    self.assertIsNone(table_obj.schema)
    self.assertEqual(table_obj.properties, {})

  def test_non_catalog_entities_are_skipped(self):
    tag = model.Entity("urn:li:tag:pii", "tag", {})
    user = model.Entity("urn:li:corpuser:alice", "corpuser", {})
    conversion = _convert(_namespace(), tag, user)

    self.assertEqual(conversion.problems, ())
    self.assertEqual(len(conversion.objects), 1)
    self.assertEqual(
        [(s.urn, s.rule) for s in conversion.skipped],
        [("urn:li:tag:pii", "tag entity"), ("urn:li:corpuser:alice", "corpuser entity")],
    )

  def test_problems_reported_for_invalid_entities(self):
    cases = [
        (
            "wrong container subtype",
            _namespace(sub_type="Database"),
        ),
        (
            "namespace without name",
            model.Entity(
                _NS_URN,
                "container",
                _with_instance({
                    "containerProperties": {},
                    "subTypes": {"typeNames": ["Namespace"]},
                }),
            ),
        ),
        (
            "wrong dataset subtype",
            _table(sub_type="View"),
        ),
        (
            "table without parent container",
            _table(container=None),
        ),
        (
            "table without datasetProperties",
            model.Entity(
                _TABLE_URN,
                "dataset",
                _with_instance({
                    "subTypes": {"typeNames": ["Table"]},
                    "container": {"container": _NS_URN},
                }),
            ),
        ),
        (
            "unknown entity type",
            model.Entity("urn:li:dataFlow:(iceberg,job,PROD)", "dataFlow", {}),
        ),
    ]
    for label, bad_entity in cases:
      with self.subTest(case=label):
        conversion = _convert(bad_entity)
        self.assertEqual(len(conversion.problems), 1)


class EndToEndImportItemsTest(unittest.TestCase):

  def test_builds_import_items_with_iceberg_fqns_and_special_table_name(self):
    ns = _namespace(name="analytics", urn="urn:li:container:ns-analytics")
    special_table = _table(
        urn="urn:li:dataset:(urn:li:dataPlatform:iceberg,analytics-prod.analytics.events-v2.0,PROD)",
        name="events-v2.0",
        container="urn:li:container:ns-analytics",
        custom_properties={
            "location": "s3://acme-lake/analytics/events-v2.0",
            "format-version": "2",
            "partition-spec": "[]",
        },
    )
    dh_output = entities_lib.DatahubOutput(
        entities=(ns, special_table),
        records=10,
        repeated_aspects=0,
        run_id="test-run",
        last_observed_ms=1700000000000,
    )
    converted = convert_lib.convert(
        _PROFILE, "analytics-prod", _SETTINGS, dh_output, allow_empty=False
    )
    items = import_items.build(_PROFILE, converted, _TARGET)

    self.assertEqual(len(items), 3)
    by_id = {
        item["entry"]["name"].split("/entries/")[-1]: item for item in items
    }
    self.assertEqual(
        by_id["instance/analytics-prod"]["entry"]["fullyQualifiedName"],
        "iceberg:analytics-prod",
    )
    self.assertEqual(
        by_id["instance/analytics-prod/namespaces/analytics"]["entry"][
            "fullyQualifiedName"
        ],
        "iceberg:analytics-prod.analytics",
    )
    table_entry = by_id[
        "instance/analytics-prod/namespaces/analytics/tables/events-v2.0"
    ]["entry"]
    self.assertEqual(
        table_entry["fullyQualifiedName"],
        "iceberg:analytics-prod.analytics.`events-v2.0`",
    )
    self.assertEqual(table_entry["entrySource"]["system"], "ICEBERG")
    self.assertEqual(
        table_entry["entrySource"]["resource"],
        "projects/123456789/instances/analytics-prod/namespaces/analytics/tables/events-v2.0",
    )

  def test_project_id_target_and_uri_sanitization_and_owner_email(self):
    ns = _namespace(urn="urn:li:container:ns-email", name="sales")
    tbl = _table(
        urn="urn:li:dataset:(urn:li:dataPlatform:iceberg,analytics-prod.sales.t,PROD)",
        name="t",
        container=ns.urn,
        custom_properties={
            "location": "s3://AKIA:SECRET@acme-lake/sales/t?sig=secret",
            "owner": "alice@example.com",
            "partition-spec": "[" * 2000 + "]" * 2000,
        },
    )
    output = entities_lib.DatahubOutput(
        entities=(ns, tbl),
        records=2,
        repeated_aspects=0,
        run_id="run-sec",
        last_observed_ms=1700000000000,
    )
    converted = convert_lib.convert(
        _PROFILE, "analytics-prod", _SETTINGS, output, allow_empty=False
    )
    target = import_items.Target(
        "123456789", "us-central1", "eg", project_id="my-gcp-project"
    )
    items = import_items.build(_PROFILE, converted, target)
    serialized = json.dumps(items)
    self.assertNotIn("AKIA", serialized)
    self.assertNotIn("sig=secret", serialized)
    table_obj = converted.objects[1]
    self.assertEqual(
        table_obj.aspects[lakehouse.CONTACTS_ASPECT],
        {
            "identities": [{
                "role": "owner",
                "name": "alice@example.com",
                "id": "alice@example.com",
            }]
        },
    )
    self.assertEqual(
        table_obj.aspects[lakehouse.STORAGE_ASPECT]["sourceUris"],
        ["s3://acme-lake/sales/t"],
    )
    table_entry = items[-1]["entry"]
    self.assertEqual(
        table_entry["entrySource"]["resource"],
        "projects/my-gcp-project/instances/analytics-prod/namespaces/sales/tables/t",
    )


class RecipeAndWarningsTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "iceberg.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_recipe_check(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.key, "analytics-prod")
    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_has_no_sink_no_transformers_no_datahub_wording(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertNotIn("datahub", self.text.lower())
    self.assertIs(self.config["profiling"]["enabled"], False)
    self.assertNotIn("convert_urns_to_lowercase", self.config)
    self.assertIs(self.config["stateful_ingestion"]["enabled"], False)
    self.assertTrue(
        self.config["catalog"]["analytics"]["uri"].startswith("https://")
    )
    self.assertEqual(
        self.config["catalog"]["analytics"]["credential"],
        "${ICEBERG_CREDENTIAL}",
    )

  def test_catalog_secrets_are_redacted(self):
    recipe = copy.deepcopy(self.recipe)
    recipe["source"]["config"]["catalog"]["analytics"].update({
        "uri": "https://user:uri-secret@iceberg.example.com",
        "credential": "client:cred-secret",
        "token": "bearer-secret",
    })
    secrets = redaction.secret_texts(recipe, _PROFILE)
    self.assertIn("client:cred-secret", secrets)
    self.assertIn("bearer-secret", secrets)
    self.assertIn("https://user:uri-secret@iceberg.example.com", secrets)
    self.assertNotIn("analytics-prod", secrets)

  def test_recipe_rejects_profiling_enabled(self):
    bad = copy.deepcopy(self.recipe)
    bad["source"]["config"]["profiling"]["enabled"] = True

    with self.assertRaises(errors.RefusalError):
      recipe_lib.check(bad, _PROFILES)

  def test_partition_extraction_warning_is_accepted_and_others_refused(self):
    normal = extraction.Extraction(
        warnings=(
            extraction.LogEntry(
                title="Failed to extract partition information",
                message=(
                    "Failed to extract partition information for a table. Table"
                    " metadata will be ingested without it."
                ),
                contexts=("sales.orders",),
            ),
        ),
        warning_total=1,
        records_written=10,
    )
    accepted = extraction.check(normal, _PROFILE.normal_warnings)
    self.assertEqual(len(accepted), 1)

    fatal = extraction.Extraction(
        warnings=(
            extraction.LogEntry(
                title="Manifest file not found",
                message=(
                    "Couldn't find manifest file to read for the table,"
                    " skipping it."
                ),
                contexts=("sales.broken",),
            ),
        ),
        warning_total=1,
        records_written=10,
    )
    with self.assertRaises(errors.RefusalError):
      extraction.check(fatal, _PROFILE.normal_warnings)


if __name__ == "__main__":
  unittest.main()
