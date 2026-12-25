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

"""Unit tests for the lakehouse category mapping, core hooks, and shared helpers."""

import unittest

from kc_connector.categories import lakehouse
from kc_connector.core import convert
from kc_connector.core import entities as entities_lib
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.profiles import lakehouse_common


class LakehouseCategoryTest(unittest.TestCase):

  def test_mapping_declares_all_levels_and_aspects(self):
    mapping = lakehouse.MAPPING
    self.assertEqual(mapping.name, "lakehouse")
    self.assertEqual(mapping.properties_aspect, "source-metadata")
    self.assertEqual(mapping.schema_aspect, "schema")
    self.assertEqual(
        mapping.extra_aspects,
        ("table-details", "data-layout", "table-snapshot", "business-tags"),
    )
    self.assertEqual(mapping.system_aspects, ("storage", "contacts"))
    self.assertTrue(mapping.resource_with_project)
    self.assertEqual(mapping.levels[0].resource_segment, "instances")
    level_names = [lvl.name for lvl in mapping.levels]
    self.assertEqual(
        level_names,
        [
            "instance",
            "catalog",
            "subcatalog",
            "namespace",
            "table",
            "view",
            "bucket",
            "fileset",
        ],
    )

  def test_active_levels_for_all_plane_shapes(self):
    # Catalog plane: Hive Metastore / Glue / Iceberg
    hms_levels = lakehouse.MAPPING.active_levels(
        (lakehouse.INSTANCE, lakehouse.NAMESPACE, lakehouse.TABLE, lakehouse.VIEW)
    )
    self.assertEqual(len(hms_levels), 4)
    # 2-level catalog plane: Fabric OneLake
    fabric_levels = lakehouse.MAPPING.active_levels((
        lakehouse.INSTANCE,
        lakehouse.CATALOG,
        lakehouse.SUBCATALOG,
        lakehouse.NAMESPACE,
        lakehouse.TABLE,
        lakehouse.VIEW,
    ))
    self.assertEqual(len(fabric_levels), 6)
    # Storage plane: S3 / ABS
    s3_levels = lakehouse.MAPPING.active_levels(
        (lakehouse.INSTANCE, lakehouse.BUCKET, lakehouse.FILESET)
    )
    self.assertEqual(len(s3_levels), 3)
    # Path-based tables: Delta Lake
    delta_levels = lakehouse.MAPPING.active_levels(
        (lakehouse.INSTANCE, lakehouse.TABLE)
    )
    self.assertEqual(len(delta_levels), 2)


class LocationAndFqnHelpersTest(unittest.TestCase):

  def test_s3_uri_normalization_and_fqn(self):
    self.assertEqual(
        lakehouse_common.location_fqn_from_uri("s3://acme-lake/sales/orders/"),
        "s3:acme-lake.sales/orders",
    )
    self.assertEqual(
        lakehouse_common.location_fqn_from_uri("s3a://acme-lake/sales/orders"),
        "s3:acme-lake.sales/orders",
    )
    self.assertEqual(
        lakehouse_common.location_fqn_from_uri("s3n://acme-lake/sales/orders.parquet"),
        "s3:acme-lake.`sales/orders.parquet`",
    )
    self.assertEqual(
        lakehouse_common.location_fqn_from_uri("s3://acme-lake/"),
        "s3:acme-lake",
    )

  def test_abs_uri_normalization_and_fqn(self):
    self.assertEqual(
        lakehouse_common.location_fqn_from_uri(
            "abfss://raw@myaccount.dfs.core.windows.net/sales/orders/"
        ),
        "abs:myaccount.raw.sales/orders",
    )
    self.assertEqual(
        lakehouse_common.location_fqn_from_uri(
            "https://myaccount.blob.core.windows.net/raw/sales/orders.parquet"
        ),
        "abs:myaccount.raw.`sales/orders.parquet`",
    )
    self.assertEqual(
        lakehouse_common.storage_service_from_uri(
            "https://myaccount.blob.core.windows.net/raw/events"
        ),
        "ABS",
    )

  def test_local_file_has_service_but_no_fqn(self):
    self.assertEqual(
        lakehouse_common.storage_service_from_uri("file:///tmp/delta/orders"),
        "FILE",
    )
    self.assertIsNone(
        lakehouse_common.location_fqn_from_uri("file:///tmp/delta/orders")
    )

  def test_normalize_host_port_omits_loopback(self):
    self.assertEqual(
        lakehouse_common.normalize_host_port("hms.prod.internal", default_port=9083),
        "hms.prod.internal:9083",
    )
    self.assertEqual(
        lakehouse_common.normalize_host_port("thrift://hms.prod.internal:9084", default_port=9083),
        "hms.prod.internal:9084",
    )
    self.assertIsNone(
        lakehouse_common.normalize_host_port("localhost:9083", default_port=9083)
    )
    self.assertIsNone(
        lakehouse_common.normalize_host_port("127.0.0.1:9083", default_port=9083)
    )


class AspectAndSchemaHelpersTest(unittest.TestCase):

  def test_view_sql_keys_are_always_blocked_from_properties(self):
    props = lakehouse_common.filter_allowlisted_properties(
        {
            "table_type": "VIRTUAL_VIEW",
            "view_definition": "SELECT secret FROM users",
            "viewExpandedText": "SELECT * FROM t",
            "spark.sql.sources.provider": "iceberg",
        },
        allowlist=frozenset({
            "view_definition",
            "viewExpandedText",
            "spark.sql.sources.provider",
        }),
    )
    self.assertEqual(props, {"spark.sql.sources.provider": "iceberg"})

  def test_parse_schema_handles_v2_paths_and_empty_fields(self):
    empty_schema, err = lakehouse_common.parse_schema({"fields": []})
    self.assertIsNone(empty_schema)
    self.assertIsNone(err)

    schema, err = lakehouse_common.parse_schema(
        {
            "fields": [
                {
                    "fieldPath": "[version=2.0].[type=long].order_id",
                    "type": {"type": {"com.linkedin.schema.NumberType": {}}},
                    "nativeDataType": "bigint",
                    "nullable": False,
                    "description": "Primary order ID",
                },
                {
                    "fieldPath": (
                        "[version=2.0].[type=struct].customer"
                        ".[type=string].email"
                    ),
                    "type": {"type": {"com.linkedin.schema.StringType": {}}},
                    "nativeDataType": "string",
                    "nullable": True,
                },
                {
                    "fieldPath": (
                        "[version=2.0].[type=map].[type=random_uuid_123].attrs"
                        ".[type=string].key"
                    ),
                    "type": {"type": {"com.linkedin.schema.StringType": {}}},
                    "nativeDataType": "string",
                    "nullable": True,
                },
            ]
        },
        trust_nullable=True,
    )
    self.assertIsNone(err)
    self.assertIsNotNone(schema)
    self.assertEqual(
        [f.name for f in schema.fields], ["order_id", "customer", "attrs"]
    )
    self.assertEqual(schema.fields[0].mode, "REQUIRED")
    self.assertEqual(schema.fields[0].metadata_type, "NUMBER")
    self.assertEqual(schema.fields[1].metadata_type, "STRUCT")
    self.assertEqual(schema.fields[1].fields[0].name, "email")
    self.assertEqual(schema.fields[1].fields[0].mode, "NULLABLE")
    self.assertEqual(schema.fields[2].fields[0].name, "key")

  def test_parse_schema_does_not_infer_required_when_nullable_untrusted(self):
    schema, err = lakehouse_common.parse_schema(
        {
            "fields": [
                {
                    "fieldPath": "id",
                    "type": {"type": {"com.linkedin.schema.NumberType": {}}},
                    "nativeDataType": "int",
                    "nullable": False,
                }
            ]
        },
        trust_nullable=False,
    )
    self.assertIsNone(err)
    self.assertIsNotNone(schema)
    self.assertIsNone(schema.fields[0].mode)

  def test_walk_to_ancestor_finds_bucket_past_folders(self):
    bucket = model.Entity(
        "urn:li:container:b1",
        "container",
        {
            "subTypes": {"typeNames": ["S3 bucket"]},
            "containerProperties": {"name": "acme-lake"},
        },
    )
    folder1 = model.Entity(
        "urn:li:container:f1",
        "container",
        {
            "subTypes": {"typeNames": ["Folder"]},
            "containerProperties": {"name": "sales"},
            "container": {"container": "urn:li:container:b1"},
        },
    )
    folder2 = model.Entity(
        "urn:li:container:f2",
        "container",
        {
            "subTypes": {"typeNames": ["Folder"]},
            "containerProperties": {"name": "orders"},
            "container": {"container": "urn:li:container:f1"},
        },
    )
    by_urn = {e.urn: e for e in (bucket, folder1, folder2)}
    found = lakehouse_common.walk_to_ancestor(
        "urn:li:container:f2",
        by_urn,
        lambda e: "s3 bucket" in lakehouse_common.subtypes_lower(e),
    )
    self.assertIs(found, bucket)

  def test_walk_to_ancestor_stops_on_cycle_and_depth_limit(self):
    c1 = model.Entity(
        "urn:li:container:c1",
        "container",
        {"container": {"container": "urn:li:container:c2"}},
    )
    c2 = model.Entity(
        "urn:li:container:c2",
        "container",
        {"container": {"container": "urn:li:container:c1"}},
    )
    self.assertIsNone(
        lakehouse_common.walk_to_ancestor(
            c1.urn, {c1.urn: c1, c2.urn: c2}, lambda _: False
        )
    )
    chain = {}
    for i in range(70):
      parent = f"urn:li:container:n{i + 1}" if i < 69 else None
      aspects = {"container": {"container": parent}} if parent else {}
      chain[f"urn:li:container:n{i}"] = model.Entity(
          f"urn:li:container:n{i}", "container", aspects
      )
    self.assertIsNone(
        lakehouse_common.walk_to_ancestor(
            "urn:li:container:n0",
            chain,
            lambda e: e.urn == "urn:li:container:n69",
        )
    )

  def test_normalize_host_port_strips_credentials_and_blocks_loopback(self):
    self.assertIsNone(
        lakehouse_common.normalize_host_port("user:pass@localhost:9083")
    )
    self.assertIsNone(
        lakehouse_common.normalize_host_port("user@localhost:9083")
    )
    self.assertIsNone(
        lakehouse_common.normalize_host_port("thrift://user:pass@127.0.0.1:9083")
    )
    self.assertEqual(
        lakehouse_common.normalize_host_port("user:pass@hms.example.com:9083"),
        "hms.example.com:9083",
    )
    self.assertEqual(
        lakehouse_common.normalize_host_port("2001:db8::1", default_port=9083),
        "[2001:db8::1]:9083",
    )
    self.assertIsNone(lakehouse_common.normalize_host_port("hms.example.com/p"))
    self.assertIsNone(lakehouse_common.normalize_host_port("hms example.com"))
    self.assertIsNone(lakehouse_common.normalize_host_port(r"hms\evil.com"))
    self.assertIsNone(lakehouse_common.normalize_host_port("http://[bad/a"))

  def test_uri_sanitization_and_fqn_credential_stripping(self):
    self.assertEqual(
        lakehouse_common.sanitize_uri(
            "https://user:pass@acct.blob.core.windows.net/c/f?sv=1&sig=secret#x"
        ),
        "https://acct.blob.core.windows.net/c/f",
    )
    self.assertEqual(
        lakehouse_common.sanitize_uri(
            "abfss://raw@acct.dfs.core.windows.net/sales?sig=secret"
        ),
        "abfss://raw@acct.dfs.core.windows.net/sales",
    )
    self.assertEqual(
        lakehouse_common.sanitize_uri("s3n://AKIA:SECRET@my-bucket/p?x=1"),
        "s3n://my-bucket/p",
    )
    self.assertIsNone(lakehouse_common.sanitize_uri("s3://[bad/a"))
    self.assertEqual(
        lakehouse_common.location_fqn_from_uri(
            "s3n://AKIA:SECRET@my-bucket/sales/orders"
        ),
        "s3:my-bucket.sales/orders",
    )
    self.assertIsNone(
        lakehouse_common.location_fqn_from_uri(
            "hdfs://user:pass@localhost:8020/warehouse/orders"
        )
    )
    self.assertEqual(
        lakehouse_common.location_fqn_from_uri(
            "hdfs://user:pass@nn.example.com:8020/warehouse/orders"
        ),
        "hdfs:`nn.example.com:8020`.warehouse/orders",
    )
    self.assertIsNone(
        lakehouse_common.location_fqn_from_uri(
            "abfss://user:pass@acct.dfs.core.windows.net/sales"
        )
    )
    self.assertEqual(
        lakehouse_common.sanitize_uri(
            "abfs://user%3Apass@acct.dfs.core.windows.net/sales"
        ),
        "abfs://acct.dfs.core.windows.net/sales",
    )
    self.assertIsNone(
        lakehouse_common.location_fqn_from_uri(
            "abfs://user%3Apass@acct.dfs.core.windows.net/sales"
        )
    )
    self.assertIsNone(
        lakehouse_common.sanitize_uri(
            "jdbc:hive2://user:pass@host:10000/default;password=secret"
        )
    )
    self.assertIsNone(lakehouse_common.sanitize_uri("s3://AKIA:SECRET@/path"))
    self.assertIsNone(lakehouse_common.sanitize_uri("//user:pass@host/path"))
    self.assertIsNone(lakehouse_common.sanitize_uri("s3://bucket/a\nb"))
    self.assertEqual(
        lakehouse_common.location_fqn_from_uri(
            "s3://acme/sales/orders/?sig=secret"
        ),
        "s3:acme.sales/orders",
    )
    self.assertIsNone(lakehouse_common.storage_service_from_uri("s3://[bad/a"))

  def test_parse_non_negative_int_and_negative_count_guards(self):
    self.assertEqual(lakehouse_common.parse_non_negative_int(0), 0)
    self.assertEqual(lakehouse_common.parse_non_negative_int(" 42 "), 42)
    for bad in (-1, "-1", True, False, "abc", None, ""):
      self.assertIsNone(lakehouse_common.parse_non_negative_int(bad))
    self.assertIsNone(
        lakehouse_common.build_storage_aspect(size_bytes=-1, num_items=-1)
    )
    self.assertIsNone(lakehouse_common.build_data_layout_aspect(file_count=-1))

  def test_aspect_builders_and_bool_guards(self):
    storage = lakehouse_common.build_storage_aspect(
        source_uris=["  s3://AKIA:SECRET@b/p?sig=1#f  "],
        file_format="PARQUET",
        size_bytes=True,
        num_items=False,
    )
    self.assertEqual(
        storage,
        {"service": "S3", "sourceUris": ["s3://b/p"], "format": "PARQUET"},
    )
    details = lakehouse_common.build_table_details_aspect(
        table_format="ICEBERG",
        native_table_format="ICEBERG",
        table_type="EXTERNAL",
        native_table_type="EXTERNAL_TABLE",
    )
    self.assertEqual(
        details,
        {
            "tableFormat": "ICEBERG",
            "nativeTableFormat": "ICEBERG",
            "tableType": "EXTERNAL",
            "nativeTableType": "EXTERNAL_TABLE",
        },
    )
    layout = lakehouse_common.build_data_layout_aspect(
        location_fqn="s3:b.p",
        native_format="parquet",
        partition_fields=(
            lakehouse_common.PartitionField("dt", "dt", "identity"),
        ),
        file_count=True,
    )
    self.assertEqual(
        layout,
        {
            "locationFqn": "s3:b.p",
            "nativeFormat": "parquet",
            "partitionFields": [
                {"name": "dt", "sourceColumn": "dt", "transform": "identity"}
            ],
        },
    )
    snap = lakehouse_common.build_table_snapshot_aspect(
        format_version="2",
        current_snapshot_id="123",
        table_uuid="u-1",
        metadata_location="s3://AKIA:SECRET@b/meta.json?sig=1",
    )
    self.assertEqual(
        snap,
        {
            "formatVersion": "2",
            "currentSnapshotId": "123",
            "tableUuid": "u-1",
            "metadataLocation": "s3://b/meta.json",
        },
    )
    self.assertIsNotNone(
        lakehouse_common.contacts_aspect({
            "ownership": {
                "owners": [{"owner": "urn:li:corpuser:alice@example.com"}]
            }
        })
    )
    tags, labels = lakehouse_common.business_tags_and_labels({
        "globalTags": {
            "tags": [
                {"tag": "urn:li:tag:env:prod"},
                {"tag": "urn:li:tag:env:prod"},
            ]
        }
    })
    self.assertEqual(tags, {"tags": [{"tagKey": "env", "tagValue": "prod"}]})
    self.assertEqual(labels, {"env": "prod"})

  def test_parse_schema_guards_malformed_types_and_promotes_parent_struct(self):
    _, err_multi = lakehouse_common.parse_schema({
        "fields": [{
            "fieldPath": "a",
            "type": {"type": {"com.linkedin.schema.StringType": {}, "x": {}}},
        }]
    })
    self.assertIsNotNone(err_multi)
    _, err_empty = lakehouse_common.parse_schema({
        "fields": [{
            "fieldPath": "a",
            "type": {"type": {"com.linkedin.schema.": {}}},
        }]
    })
    self.assertIsNotNone(err_empty)
    schema, err = lakehouse_common.parse_schema(
        {
            "fields": [
                {
                    "fieldPath": "parent",
                    "type": {"type": {"com.linkedin.schema.StringType": {}}},
                    "nativeDataType": "string",
                },
                {
                    "fieldPath": "parent.child",
                    "type": {"type": {"com.linkedin.schema.StringType": {}}},
                    "nativeDataType": "string",
                },
            ]
        },
        split_dotted_paths=True,
    )
    self.assertIsNone(err)
    self.assertIsNotNone(schema)
    self.assertEqual(schema.fields[0].metadata_type, "STRUCT")


class CoreHooksTest(unittest.TestCase):

  def test_omit_own_fqn_only_omits_top_and_preserves_child_fqn(self):
    class _StubS3Profile(model.Profile):
      source_type = "s3-stub"
      platform = "s3"
      category = lakehouse.MAPPING
      levels = (lakehouse.INSTANCE, lakehouse.BUCKET)
      entry_source_system = "AMAZON_S3"
      properties_system = "AMAZON_S3"
      fqn_system = "s3"
      key_setting = "platform_instance"
      recipe_settings = ()
      recipe_rules = ()
      normal_warnings = ()
      aspects_read = frozenset({"containerProperties"})

      def top_level(self, key, settings):
        return model.SourceObject(
            lakehouse.INSTANCE, key, "INSTANCE", {}, omit_own_fqn=True
        )

      def convert(self, entities, settings):
        objs = tuple(
            model.SourceObject(
                lakehouse.BUCKET,
                "acme-lake",
                "BUCKET",
                {},
                urn=e.urn,
                fqn=model.FqnForm("s3", ("acme-lake",)),
            )
            for e in entities
        )
        return model.Conversion(objects=objs)

    profile = _StubS3Profile()
    entity = model.Entity(
        "urn:li:container:b1",
        "container",
        {
            "dataPlatformInstance": {
                "platform": "urn:li:dataPlatform:s3",
                "instance": "urn:li:dataPlatformInstance:(urn:li:dataPlatform:s3,acme-s3)",
            }
        },
    )
    converted = convert.convert(
        profile,
        "acme-s3",
        {},
        entities_lib.DatahubOutput((entity,), 1, 0, "run-1", 1000),
        allow_empty=False,
    )
    target = import_items.Target("12345", "us-central1", "eg")
    items = import_items.build(profile, converted, target)
    self.assertNotIn("fullyQualifiedName", items[0]["entry"])
    self.assertEqual(items[1]["entry"]["fullyQualifiedName"], "s3:acme-lake")

  def test_extra_platforms_allows_fabric_workspace_platform(self):
    class _StubFabricProfile(model.Profile):
      source_type = "fabric-stub"
      platform = "fabric-onelake"
      extra_platforms = frozenset({"fabric"})
      category = lakehouse.MAPPING
      levels = (lakehouse.INSTANCE, lakehouse.CATALOG)
      entry_source_system = "FABRIC_ONELAKE"
      properties_system = "FABRIC_ONELAKE"
      fqn_system = "onelake"
      key_setting = "platform_instance"
      recipe_settings = ()
      recipe_rules = ()
      normal_warnings = ()
      aspects_read = frozenset({"containerProperties"})

      def top_level(self, key, settings):
        return model.SourceObject(lakehouse.INSTANCE, key, "TENANT", {})

      def convert(self, entities, settings):
        return model.Conversion(
            objects=tuple(
                model.SourceObject(
                    lakehouse.CATALOG, "ws-guid", "WORKSPACE", {}, urn=e.urn
                )
                for e in entities
            )
        )

    profile = _StubFabricProfile()
    ws_entity = model.Entity(
        "urn:li:container:ws1",
        "container",
        {
            "dataPlatformInstance": {
                "platform": "urn:li:dataPlatform:fabric",
                "instance": "urn:li:dataPlatformInstance:(urn:li:dataPlatform:fabric,fab-prod)",
            }
        },
    )
    converted = convert.convert(
        profile,
        "fab-prod",
        {},
        entities_lib.DatahubOutput((ws_entity,), 1, 0, "run-1", 1000),
        allow_empty=False,
    )
    self.assertEqual(len(converted.objects), 1)


if __name__ == "__main__":
  unittest.main()
