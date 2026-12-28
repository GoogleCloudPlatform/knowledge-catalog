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

"""Tests of the Neo4j profile, recipe template, and golden output.

They cover its mapping (including the synthetic `default` database), its schema
building, URN reserved-character decoding, description handling, recipe checks,
and redaction.

The golden tests convert DataHub output recorded from a real Neo4j 5.26 server
with APOC and `acryl-datahub==1.7.0.17` over TLS (`neo4j+s://`) and compare the
import file byte for byte.
"""

from collections.abc import Mapping
import copy
import json
import pathlib
import tempfile
from typing import Any
import unittest

import yaml

import kc_connector
from kc_connector import profiles
from kc_connector.core import entities
from kc_connector.core import errors
from kc_connector.core import extraction
from kc_connector.core import gcp
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.core import run as run_lib
from kc_connector.profiles import neo4j
from tests import testing_support

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"
_NEO4J_OUTPUT = testing_support.TESTDATA / "neo4j" / "datahub_output.json"
_NEO4J_GOLDEN = testing_support.TESTDATA / "neo4j" / "kc_import.golden.jsonl"
_NEO4J_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "neo4j",
        "config": {
            "uri": "neo4j+s://neo4j.example.com:7687",
            "username": "neo4j_reader",
            "password": "not-a-real-neo4j-password",
            "platform_instance": "graph-prod",
            "env": "PROD",
            "stateful_ingestion": {"enabled": False},
        },
    },
    "pipeline_name": "kc-neo4j-graph-prod",
}

_PROFILE = neo4j.Neo4jProfile()
_PROFILES = profiles.by_source_type()
_SETTINGS = {"platform_instance": "graph-prod"}
_ENTRY_GROUP = gcp.EntryGroup(
    testing_support.PROJECT, "us-central1", "neo4j-graph-prod"
)
_NODE_URN = "urn:li:dataset:(urn:li:dataPlatform:neo4j,graph-prod.Person,PROD)"
_REL_URN = "urn:li:dataset:(urn:li:dataPlatform:neo4j,graph-prod.ACTED_IN,PROD)"


def _neo4j_recipe() -> dict[str, Any]:
  return copy.deepcopy(_NEO4J_RECIPE)


def _neo4j_records() -> list[dict[str, Any]]:
  return json.loads(_NEO4J_OUTPUT.read_text(encoding="utf-8"))


def _dataset(
    urn: str = _NODE_URN,
    sub_type: str = "Neo4j Node",
    **aspects: Any,
) -> model.Entity:
  aspects.setdefault("subTypes", {"typeNames": [sub_type]})
  aspects.setdefault("datasetProperties", {"customProperties": {}, "tags": []})
  return model.Entity(urn, "dataset", aspects)


def _field(
    path: str,
    native_type: str = "string",
    *,
    nullable: bool = False,
    description: str | None = None,
) -> dict[str, Any]:
  return {
      "fieldPath": path,
      "nullable": nullable,
      "description": native_type if description is None else description,
      "nativeDataType": native_type,
      "type": {"type": {"com.linkedin.schema.StringType": {}}},
  }


def _convert(
    *entity_list: model.Entity, settings: dict[str, Any] | None = None
) -> model.Conversion:
  return _PROFILE.convert(
      entity_list, _SETTINGS if settings is None else settings
  )


def _only_dataset(entity: model.Entity) -> model.SourceObject:
  conversion = _convert(entity)
  if conversion.problems or conversion.skipped:
    raise AssertionError(f"not mapped cleanly: {conversion}")
  default_db, dataset = conversion.objects
  if not default_db.synthetic or default_db.name != "default":
    raise AssertionError(f"expected synthetic default db first: {default_db}")
  return dataset


def _schema(*fields: dict[str, Any]) -> model.Schema | None:
  return _only_dataset(
      _dataset(schemaMetadata={"fields": list(fields)})
  ).schema


def _entries_by_id(output: pathlib.Path) -> dict[str, dict[str, Any]]:
  entries: dict[str, dict[str, Any]] = {}
  for line in output.read_text(encoding="utf-8").splitlines():
    entry = json.loads(line)["entry"]
    entry_id = import_items.entry_id_from_name(entry["name"])
    if entry_id is None:
      raise AssertionError(f"unexpected entry name: {entry['name']!r}")
    entries[entry_id] = entry
  return entries


class TopLevelTest(unittest.TestCase):

  def test_instance_from_the_recipe(self):
    self.assertEqual(
        _PROFILE.top_level("graph-prod", _SETTINGS),
        model.SourceObject(
            level="instance",
            name="graph-prod",
            native_type="INSTANCE",
            properties={},
        ),
    )

  def test_scope_uses_only_instance_database_schema_and_two_aspects(self):
    target = import_items.Target(
        testing_support.PROJECT_NUMBER, "us-central1", "neo4j-graph-prod"
    )
    self.assertEqual(
        import_items.entry_type_names(
            _PROFILE.category, target, levels=_PROFILE.levels
        ),
        [
            "projects/dataplex-connector-types/locations/global/entryTypes/"
            "database-instance",
            "projects/dataplex-connector-types/locations/global/entryTypes/"
            "database-database",
            "projects/dataplex-connector-types/locations/global/entryTypes/"
            "database-schema",
        ],
    )
    self.assertEqual(
        import_items.aspect_type_names(
            _PROFILE.category, target, levels=_PROFILE.levels
        ),
        [
            "projects/dataplex-connector-types/locations/global/aspectTypes/"
            "source-metadata",
            "projects/dataplex-types/locations/global/aspectTypes/schema",
        ],
    )


class ConvertTest(unittest.TestCase):

  def test_node_maps_under_synthetic_default_database(self):
    conversion = _convert(_dataset(_NODE_URN, "Neo4j Node"))

    self.assertEqual(conversion.problems, ())
    self.assertEqual(conversion.skipped, ())
    default_db, node = conversion.objects
    self.assertEqual(
        default_db,
        model.SourceObject(
            level="database",
            name="default",
            native_type="DATABASE",
            properties={},
            urn="synthetic:neo4j:database:default",
            parent_urn=None,
            synthetic=True,
        ),
    )
    self.assertEqual(
        node,
        model.SourceObject(
            level="schema",
            name="Person",
            native_type="NODE",
            properties={},
            urn=_NODE_URN,
            parent_urn=default_db.urn,
            schema=None,
            description=None,
            fqn_subtype="node",
        ),
    )

  def test_relationship_maps_with_relationship_subtype(self):
    rel = _only_dataset(_dataset(_REL_URN, "Neo4j Relationship"))

    self.assertEqual(rel.level, "schema")
    self.assertEqual(rel.name, "ACTED_IN")
    self.assertEqual(rel.native_type, "RELATIONSHIP")
    self.assertEqual(rel.fqn_subtype, "relationship")
    self.assertEqual(rel.parent_urn, "synthetic:neo4j:database:default")

  def test_empty_entities_emit_no_synthetic_database(self):
    conversion = _convert()

    self.assertEqual(conversion.objects, ())
    self.assertEqual(conversion.problems, ())

  def test_urn_reserved_characters_decoded_while_literal_percent_kept(self):
    cases = {
        "Tag %28RELATIONSHIP%29": "Tag (RELATIONSHIP)",
        "A%2CB": "A,B",
        "A%2cb": "A,b",
        "Unit%E2%90%9FLabel": "Unit\u241fLabel",
        "Unit%e2%90%9fLabel": "Unit\u241fLabel",
        "100%Pure": "100%Pure",
        "Keep%2FSlash": "Keep%2FSlash",
        "Team/Region": "Team/Region",
        "User.v2": "User.v2",
    }
    for encoded, expected in cases.items():
      with self.subTest(encoded=encoded):
        urn = (
            "urn:li:dataset:(urn:li:dataPlatform:neo4j,"
            f"graph-prod.{encoded},PROD)"
        )
        obj = _only_dataset(_dataset(urn, "Neo4j Relationship"))
        self.assertEqual(obj.name, expected)

  def test_node_description_lines_are_sorted_deterministically(self):
    entity = _dataset(
        _NODE_URN,
        "Neo4j Node",
        datasetProperties={
            "description": (
                "(Person)-[REVIEWED]->(Movie)\n"
                "\n"
                "  (Person)-[ACTED_IN]->(Movie)  \n"
                "(Person)-[DIRECTED]->(Movie)"
            )
        },
    )

    obj = _only_dataset(entity)

    self.assertEqual(
        obj.description,
        "(Person)-[ACTED_IN]->(Movie)\n"
        "(Person)-[DIRECTED]->(Movie)\n"
        "(Person)-[REVIEWED]->(Movie)",
    )

  def test_blank_or_non_string_node_description_is_omitted(self):
    for raw in ("", "  \n  ", None, 123):
      with self.subTest(raw=raw):
        obj = _only_dataset(
            _dataset(
                _NODE_URN,
                "Neo4j Node",
                datasetProperties={"description": raw},
            )
        )
        self.assertIsNone(obj.description)

  def test_non_mapping_dataset_properties_is_ignored_safely(self):
    obj = _only_dataset(
        _dataset(_NODE_URN, "Neo4j Node", datasetProperties="not-a-mapping")
    )

    self.assertIsNone(obj.description)

  def test_relationship_description_is_always_omitted(self):
    # Upstream Neo4jSource.get_rel_descriptions() reverses direction and drops
    # self-loops; Neo4jProfile omits relationship descriptions entirely.
    entity = _dataset(
        _REL_URN,
        "Neo4j Relationship",
        datasetProperties={"description": "(Movie)-[ACTED_IN]->(Person)"},
    )

    obj = _only_dataset(entity)

    self.assertIsNone(obj.description)

  def test_unmappable_entities_are_problems(self):
    cases = {
        "not known to come from": model.Entity(
            "urn:li:container:abc", "container", {}
        ),
        "sub-types None": _dataset(subTypes={}),
        "sub-types None (non-mapping)": _dataset(subTypes="Neo4j Node"),
        r"sub-types \['Table'\]": _dataset(subTypes={"typeNames": ["Table"]}),
        r"sub-types \['Neo4j Node', 'Neo4j Relationship'\]": _dataset(
            subTypes={"typeNames": ["Neo4j Node", "Neo4j Relationship"]}
        ),
        "could not parse": _dataset(
            "urn:li:dataset:(urn:li:dataPlatform:other,graph-prod.Person,PROD)"
        ),
        "could not parse (wrong instance)": _dataset(
            "urn:li:dataset:(urn:li:dataPlatform:neo4j,other.Person,PROD)"
        ),
        "could not parse (missing env)": _dataset(
            "urn:li:dataset:(urn:li:dataPlatform:neo4j,graph-prod.Person)"
        ),
        "could not parse (empty name)": _dataset(
            "urn:li:dataset:(urn:li:dataPlatform:neo4j,graph-prod.,PROD)"
        ),
    }
    for label, entity in cases.items():
      pattern = label.split(" (")[0]
      with self.subTest(label=label):
        conversion = _convert(entity)
        self.assertEqual(conversion.objects, ())
        self.assertEqual(len(conversion.problems), 1)
        self.assertEqual(conversion.problems[0].urn, entity.urn)
        self.assertRegex(conversion.problems[0].message, pattern)

  def test_missing_platform_instance_in_settings_is_a_problem(self):
    conversion = _convert(_dataset(), settings={})

    self.assertEqual(conversion.objects, ())
    self.assertEqual(len(conversion.problems), 1)
    self.assertIn(
        "platform_instance is required", conversion.problems[0].message
    )

  def test_recorded_output_maps_without_problems(self):
    output = entities.parse(_neo4j_records())

    conversion = _PROFILE.convert(output.entities, _SETTINGS)

    self.assertEqual(conversion.problems, ())
    self.assertEqual(conversion.skipped, ())
    # 1 synthetic default database + 8 node labels + 10 relationship types.
    self.assertEqual(len(conversion.objects), 19)
    self.assertTrue(conversion.objects[0].synthetic)
    self.assertEqual(conversion.objects[0].name, "default")
    nodes = sorted(
        obj.name for obj in conversion.objects if obj.native_type == "NODE"
    )
    rels = sorted(
        obj.name
        for obj in conversion.objects
        if obj.native_type == "RELATIONSHIP"
    )
    self.assertEqual(
        nodes,
        [
            "Genre",
            "Movie",
            "Person",
            "Review",
            "Studio",
            "Tag",
            "Team/Region",
            "User.v2",
        ],
    )
    self.assertEqual(
        rels,
        [
            "ACTED_IN",
            "APPLIED_TO",
            "DIRECTED",
            "FOLLOWS",
            "HAS_GENRE",
            "OPERATES_IN",
            "PRODUCED_BY",
            "RATED/V2",
            "REVIEWED",
            "Tag (RELATIONSHIP)",
        ],
    )


class SchemaTest(unittest.TestCase):

  def test_empty_field_list_omits_schema_aspect_and_schema_source(self):
    obj = _only_dataset(_dataset(schemaMetadata={"fields": []}))

    self.assertIsNone(obj.schema)
    self.assertEqual(obj.properties, {})

  def test_absent_schema_aspect_omits_schema_and_schema_source(self):
    obj = _only_dataset(_dataset())

    self.assertIsNone(obj.schema)
    self.assertEqual(obj.properties, {})

  def test_types_and_modes(self):
    cases = {
        "boolean": ("BOOLEAN", "NULLABLE"),
        "integer": ("NUMBER", "NULLABLE"),
        "float": ("NUMBER", "NULLABLE"),
        "string": ("STRING", "NULLABLE"),
        "date": ("DATETIME", "NULLABLE"),
        "local_time": ("DATETIME", "NULLABLE"),
        "local_date_time": ("DATETIME", "NULLABLE"),
        "time": ("DATETIME", "NULLABLE"),
        "zoned_time": ("DATETIME", "NULLABLE"),
        "date_time": ("TIMESTAMP", "NULLABLE"),
        "zoned_date_time": ("TIMESTAMP", "NULLABLE"),
        "duration": ("OTHER", "NULLABLE"),
        "point": ("GEOSPATIAL", "NULLABLE"),
        "list": ("OTHER", "REPEATED"),
        "node": ("STRING", "NULLABLE"),
        "relationship": ("STRING", "NULLABLE"),
        "DATE_TIME": ("TIMESTAMP", "NULLABLE"),
        "FUTURE_TYPE": ("OTHER", "NULLABLE"),
    }
    for native_type, (metadata_type, mode) in cases.items():
      with self.subTest(native_type=native_type):
        schema = _schema(_field("prop", native_type, nullable=False))
        self.assertIsNotNone(schema)
        (field,) = schema.fields
        self.assertEqual(
            field,
            model.SchemaField(
                name="prop",
                data_type=native_type.lower(),
                metadata_type=metadata_type,
                mode=mode,
                annotations={},
                fields=(),
                description=None,
            ),
        )

  def test_fields_are_sorted_by_code_point_order(self):
    schema = _schema(
        _field("zeta"), _field("Alpha"), _field("beta"), _field("1num")
    )

    self.assertEqual(
        [f.name for f in schema.fields], ["1num", "Alpha", "beta", "zeta"]
    )

  def test_boilerplate_field_description_is_omitted(self):
    schema = _schema(
        _field("name", "string", description="string"),
        _field("ref", "node", description="NODE"),
    )

    for field in schema.fields:
      self.assertIsNone(field.description)

  def test_rejected_field_names_are_omitted_and_recorded(self):
    obj = _only_dataset(
        _dataset(
            schemaMetadata={
                "fields": [
                    _field("good"),
                    _field("bad@email"),
                    _field("rate*multiplier"),
                    _field(""),
                ]
            }
        )
    )

    self.assertEqual([f.name for f in obj.schema.fields], ["good"])
    self.assertEqual(
        obj.schema.omitted_paths, ("", "bad@email", "rate*multiplier")
    )
    self.assertEqual(obj.properties, {"schema_source": "INFERRED"})

  def test_all_fields_omitted_omits_schema_and_records_omitted_fields(self):
    obj = _only_dataset(
        _dataset(
            schemaMetadata={
                "fields": [_field("bad@email"), _field("rate*multiplier")]
            }
        )
    )

    self.assertIsNone(obj.schema)
    self.assertEqual(
        obj.omitted_schema_fields, ("bad@email", "rate*multiplier")
    )
    self.assertEqual(obj.properties, {})

  def test_malformed_schema_aspect_is_a_problem(self):
    good = _field("z")
    cases = (
        ("not a JSON object", ["not-a-dict"]),
        ("no list of fields", {}),
        ("no list of fields", {"fields": {"a": good}}),
        ("field 2 .* is not a JSON object", {"fields": [good, "bad"]}),
        ("field 2 .* has no fieldPath", {"fields": [good, {"fieldPath": 1}]}),
        (
            "field 2 .* has no nativeDataType",
            {"fields": [good, {"fieldPath": "a"}]},
        ),
        (
            "field 2 .* has no nativeDataType",
            {"fields": [good, {"fieldPath": "a", "nativeDataType": ""}]},
        ),
    )
    for pattern, schema_metadata in cases:
      with self.subTest(pattern=pattern, schema_metadata=schema_metadata):
        conversion = _convert(_dataset(schemaMetadata=schema_metadata))
        self.assertEqual(conversion.objects, ())
        self.assertEqual(len(conversion.problems), 1)
        self.assertRegex(conversion.problems[0].message, pattern)


class RecipeTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.recipe = _neo4j_recipe()
    self.config = self.recipe["source"]["config"]

  def test_recipe_of_the_golden_test_passes(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.profile.source_type, "neo4j")
    self.assertEqual(checked.key, "graph-prod")
    self.assertEqual(checked.settings, {"platform_instance": "graph-prod"})

  def test_stateful_ingestion_enabled_is_refused(self):
    self.config["stateful_ingestion"] = {"enabled": True}

    with self.assertRaisesRegex(errors.RefusalError, "stateful_ingestion"):
      recipe_lib.check(self.recipe, _PROFILES)

  def test_connection_settings_are_kept_secret(self):
    secrets = redaction.secret_texts(self.recipe, _PROFILE)

    self.assertCountEqual(
        secrets,
        [
            "neo4j+s://neo4j.example.com:7687",
            "neo4j.example.com:7687",
            "neo4j.example.com",
            "7687",
            "neo4j_reader",
            "not-a-real-neo4j-password",
        ],
    )
    self.assertNotIn("graph-prod", secrets)
    self.assertNotIn("PROD", secrets)

  def test_connection_error_redacts_host_port_and_embedded_uri_credentials(
      self,
  ):
    self.config["uri"] = (
        "neo4j+s://embed_user:embed_pass@neo4j.internal.example:7687"
    )
    secrets = redaction.secret_texts(self.recipe, _PROFILE)

    # The Neo4j Bolt driver strips the scheme in DNS resolution errors.
    raw = (
        "ServiceUnavailable: Failed to DNS resolve address"
        " neo4j.internal.example:7687 for user embed_user:embed_pass"
        " (password embed_pass, host neo4j.internal.example, port 7687)"
    )
    redacted = redaction.redact(raw, secrets)

    for leaked in (
        "neo4j.internal.example",
        "7687",
        "embed_user:embed_pass",
        "embed_pass",
    ):
      self.assertNotIn(leaked, redacted)
    self.assertIn("address ***", redacted)


class RunTest(unittest.TestCase):
  """Whole runs on the recorded output, with stand-ins for what is outside."""

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.output = pathlib.Path(folder.name) / "kc_import.jsonl"
    self.lines: list[str] = []
    self.recipe = _neo4j_recipe()
    self.records = _neo4j_records()
    self.warnings: list[extraction.LogEntry] = []

  def run_connector(
      self,
      entry_group: gcp.EntryGroup = _ENTRY_GROUP,
      *,
      allow_empty: bool = False,
  ) -> testing_support.FakeHttp:
    http = testing_support.google_cloud()
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=entry_group,
            output=self.output,
            allow_empty=allow_empty,
        ),
        testing_support.environment(
            self.recipe,
            testing_support.FakeDatahub(self.records, warnings=self.warnings),
            http,
            self.lines,
        ),
    )
    return http

  def test_import_file_equals_the_golden_file(self):
    # Non-vacuous negative-control check: the recorded extraction actually
    # contains inverted relationship descriptions and boilerplate type-echo
    # field descriptions that the profile must omit.
    rel_urns = {
        r["entityUrn"]
        for r in self.records
        if r.get("aspectName") == "subTypes"
        and r["aspect"]["json"].get("typeNames") == ["Neo4j Relationship"]
    }
    self.assertTrue(
        any(
            r["entityUrn"] in rel_urns
            and r.get("aspectName") == "datasetProperties"
            and bool(r["aspect"]["json"].get("description"))
            for r in self.records
        )
    )
    self.assertTrue(
        any(
            r.get("aspectName") == "schemaMetadata"
            and any(
                bool(field.get("description"))
                for field in r["aspect"]["json"].get("fields", [])
            )
            for r in self.records
        )
    )

    self.run_connector()

    self.assertEqual(self.output.read_bytes(), _NEO4J_GOLDEN.read_bytes())
    self.assertIn("extractor output not used: 18 x status", self.lines)
    self.assertIn(
        "schema fields left out, because Knowledge Catalog rejects their"
        " names or takes no more than 10,000 fields in one schema: 3",
        self.lines,
    )
    entries = _entries_by_id(self.output)
    for entry in entries.values():
      meta = entry["aspects"][
          "dataplex-connector-types.global.source-metadata"
      ]["data"]
      if meta["nativeType"] == "RELATIONSHIP":
        self.assertNotIn("description", entry["entrySource"])
      schema = entry["aspects"].get("dataplex-types.global.schema")
      if schema is not None:
        for field in schema["data"]["fields"]:
          self.assertNotIn("description", field)

  def test_all_omitted_schema_fields_omits_schema_aspect_and_records_property(
      self,
  ):
    self.records = [
        testing_support.record(
            _NODE_URN,
            "dataPlatformInstance",
            testing_support.instance_aspect("neo4j", "graph-prod"),
            run_id="neo4j-all-omitted",
        ),
        testing_support.record(
            _NODE_URN,
            "subTypes",
            {"typeNames": ["Neo4j Node"]},
            run_id="neo4j-all-omitted",
        ),
        testing_support.record(
            _NODE_URN,
            "schemaMetadata",
            {"fields": [_field("bad@email"), _field("rate*multiplier")]},
            run_id="neo4j-all-omitted",
        ),
    ]

    self.run_connector()

    entries = _entries_by_id(self.output)
    person = entries["instance/graph-prod/databases/default/schemas/Person"]
    self.assertNotIn("dataplex-types.global.schema", person["aspects"])
    props = person["aspects"][
        "dataplex-connector-types.global.source-metadata"
    ]["data"]["properties"]
    self.assertEqual(
        props, {"schema_fields_omitted": "2 (bad@email, rate*multiplier)"}
    )
    self.assertIn(
        "schema fields left out, because Knowledge Catalog rejects their"
        " names or takes no more than 10,000 fields in one schema: 2",
        self.lines,
    )

  def test_reordered_fields_and_descriptions_give_identical_import_file(self):
    for record in self.records:
      if record["aspectName"] == "schemaMetadata":
        record["aspect"]["json"]["fields"].reverse()
      elif record["aspectName"] == "datasetProperties":
        desc = record["aspect"]["json"].get("description")
        if isinstance(desc, str):
          record["aspect"]["json"]["description"] = "\n".join(
              reversed(desc.splitlines())
          )

    self.run_connector()

    self.assertEqual(self.output.read_bytes(), _NEO4J_GOLDEN.read_bytes())

  def test_entry_source_resources_use_project_prefixed_hierarchy_paths(self):
    self.run_connector()

    entries = _entries_by_id(self.output)
    prefix = "projects/example-project/instances/graph-prod"
    self.assertIs(_PROFILE.resource_with_project, True)
    self.assertEqual(
        entries["instance/graph-prod"]["entrySource"]["resource"], prefix
    )
    self.assertEqual(
        entries["instance/graph-prod/databases/default"]["entrySource"][
            "resource"
        ],
        f"{prefix}/databases/default",
    )
    self.assertEqual(
        entries["instance/graph-prod/databases/default/schemas/Team~2FRegion"][
            "entrySource"
        ]["resource"],
        f"{prefix}/databases/default/schemas/Team/Region",
    )
    self.assertEqual(
        entries[
            "instance/graph-prod/databases/default/schemas/"
            "Tag~20~28RELATIONSHIP~29"
        ]["entrySource"]["resource"],
        f"{prefix}/databases/default/schemas/Tag (RELATIONSHIP)",
    )

  def test_entry_source_resources_use_numeric_project_when_passed(self):
    numeric_group = gcp.EntryGroup(
        testing_support.PROJECT_NUMBER, "us-central1", "neo4j-graph-prod"
    )
    http = self.run_connector(entry_group=numeric_group)

    self.assertEqual(http.sent("GET", "cloudresourcemanager"), [])
    entries = _entries_by_id(self.output)
    self.assertEqual(
        entries["instance/graph-prod"]["entrySource"]["resource"],
        "projects/123456789012/instances/graph-prod",
    )
    self.assertEqual(
        entries["instance/graph-prod/databases/default/schemas/Person"][
            "entrySource"
        ]["resource"],
        "projects/123456789012/instances/graph-prod/databases/default/schemas/"
        "Person",
    )

  def test_allow_empty_emits_only_instance_without_synthetic_database(self):
    self.records = []
    self.run_connector(allow_empty=True)

    entries = _entries_by_id(self.output)
    self.assertEqual(list(entries), ["instance/graph-prod"])
    self.assertEqual(
        entries["instance/graph-prod"]["entrySource"]["resource"],
        "projects/example-project/instances/graph-prod",
    )

  def test_extractor_warning_is_refused_and_secrets_are_redacted(self):
    self.warnings = [
        extraction.LogEntry(
            None,
            "Error processing Neo4j metadata",
            (
                "failed for neo4j+s://neo4j.example.com:7687"
                " (DNS resolve neo4j.example.com:7687) as neo4j_reader"
                " with not-a-real-neo4j-password",
            ),
        )
    ]

    with self.assertRaisesRegex(
        errors.RefusalError, "warning that is not known to be harmless"
    ) as raised:
      self.run_connector()

    self.assertFalse(self.output.exists())
    text = "\n".join(
        [str(raised.exception), *raised.exception.details, *self.lines]
    )
    self.assertNotIn("neo4j.example.com", text)
    self.assertNotIn("7687", text)
    self.assertNotIn("neo4j_reader", text)
    self.assertNotIn("not-a-real-neo4j-password", text)
    self.assertIn("***", text)

  def test_overlong_node_description_is_omitted_and_length_recorded(self):
    long_line = "(Person)-[REL_WITH_VERY_LONG_NAME]->(TargetLabel)\n"
    long_desc = long_line * 60
    self.assertGreater(len(long_desc), import_items.MAX_DESCRIPTION_CHARS)
    for record in self.records:
      if (
          record["entityUrn"] == _NODE_URN
          and record["aspectName"] == "datasetProperties"
      ):
        record["aspect"]["json"]["description"] = long_desc

    self.run_connector()

    entries = _entries_by_id(self.output)
    person = entries["instance/graph-prod/databases/default/schemas/Person"]
    self.assertNotIn("description", person["entrySource"])
    props = person["aspects"][
        "dataplex-connector-types.global.source-metadata"
    ]["data"]["properties"]
    self.assertIn("description_omitted_chars", props)

  def test_golden_file_has_no_urn_and_no_name_of_the_extractor(self):
    text = _NEO4J_GOLDEN.read_text(encoding="utf-8")

    self.assertNotIn("datahub", text.lower())
    self.assertNotIn("urn:li:", text)


class Neo4jRecipeTemplateTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.text = (_RECIPES / "neo4j.yaml").read_text(encoding="utf-8")
    self.recipe = yaml.safe_load(self.text)
    self.config = self.recipe["source"]["config"]

  def test_template_passes_the_recipe_check(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertEqual(checked.key, "graph-prod")

  def test_template_sets_every_setting_the_profile_reads(self):
    checked = recipe_lib.check(self.recipe, _PROFILES)

    self.assertCountEqual(checked.settings, checked.profile.recipe_settings)

  def test_template_has_no_sink_no_transformers_and_no_credential(self):
    self.assertNotIn("sink", self.recipe)
    self.assertNotIn("transformers", self.recipe)
    self.assertEqual(self.config["uri"], "neo4j+s://${NEO4J_HOST}:7687")
    self.assertEqual(self.config["username"], "${NEO4J_USER}")
    self.assertEqual(self.config["password"], "${NEO4J_PASSWORD}")

  def test_template_switches_off_stateful_ingestion(self):
    self.assertIs(self.config["stateful_ingestion"]["enabled"], False)

  def test_template_calls_the_extraction_library_the_extractor(self):
    self.assertNotIn("datahub", self.text.lower())
    self.assertIn("A recipe tells the extractor how to reach Neo4j", self.text)

  def test_golden_test_uses_the_settings_of_the_template(self):
    fixture = _neo4j_recipe()["source"]["config"]

    for setting in (
        *_PROFILE.recipe_settings,
        "env",
        "stateful_ingestion",
    ):
      with self.subTest(setting=setting):
        self.assertEqual(fixture[setting], self.config[setting])


if __name__ == "__main__":
  unittest.main()
