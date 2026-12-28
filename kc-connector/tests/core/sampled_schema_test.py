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

"""Tests of the schema that profiles build from sampled fields.

The rules here are not those of a real source: the tests of each profile cover
its own rules.
"""

import types
import unittest

from kc_connector.core import model
from kc_connector.core import schema_tree
from kc_connector.profiles import sampled_schema

_RULES = sampled_schema.Rules(
    metadata_types={
        "text": "STRING",
        "count": "NUMBER",
        "group": "STRUCT",
        "Blob": "BYTES",
    },
    repeated_type="many",
    # `either` is in no rule of `metadata_types`.
    parent_types=frozenset({"group", "many", "either"}),
    required_field="key",
)
_RULES_WITHOUT_REQUIRED_FIELD = sampled_schema.Rules(
    metadata_types={"text": "STRING"},
    repeated_type="many",
    parent_types=frozenset({"group"}),
)


def _field(path, native_type="text", nullable=False):
  return {
      "fieldPath": path,
      "nullable": nullable,
      "nativeDataType": native_type,
      "type": {"type": {"com.linkedin.schema.StringType": {}}},
  }


def _without(field, key):
  return {k: v for k, v in field.items() if k != key}


def _build(*fields, rules=_RULES) -> model.Schema:
  return sampled_schema.build(list(fields), rules)


def _names(fields):
  """Returns {name of a field: the same for the fields below it}."""
  return {field.name: _names(field.fields) for field in fields}


def _paths(fields, prefix=""):
  """Returns the names of all fields, each after the names above it."""
  paths = []
  for field in fields:
    paths.append(prefix + field.name)
    paths.extend(_paths(field.fields, prefix + field.name + "."))
  return paths


class BuildTest(unittest.TestCase):

  def test_schema_without_fields(self):
    self.assertEqual(_build(), model.Schema(()))

  def test_type_label_is_kept_and_mapped_by_the_rules(self):
    cases = {
        "text": "STRING",
        "count": "NUMBER",
        "Blob": "BYTES",
        # A label matches a rule in the same case only.
        "blob": "OTHER",
        "of no rule": "OTHER",
    }
    for native_type, metadata_type in cases.items():
      with self.subTest(native_type=native_type):
        (field,) = _build(_field("f", native_type)).fields

        self.assertEqual(
            field,
            model.SchemaField(
                name="f",
                data_type=native_type,
                metadata_type=metadata_type,
                mode="NULLABLE",
                annotations={},
            ),
        )

  def test_field_with_fields_below_it_is_a_struct(self):
    (parent,) = _build(_field("a", "either"), _field("a.b", "count")).fields

    self.assertEqual(
        (parent.data_type, parent.metadata_type), ("either", "STRUCT")
    )
    self.assertEqual(
        [(f.name, f.metadata_type) for f in parent.fields], [("b", "NUMBER")]
    )

  def test_field_of_a_parent_type_without_fields_below_it_is_no_struct(self):
    (field,) = _build(_field("a", "either")).fields

    self.assertEqual((field.metadata_type, field.fields), ("OTHER", ()))

  def test_field_of_every_parent_type_holds_the_fields_below_it(self):
    for native_type in ("group", "many", "either"):
      with self.subTest(native_type=native_type):
        schema = _build(_field("a.b"), _field("a", native_type))

        self.assertEqual(_names(schema.fields), {"a": {"b": {}}})

  def test_field_of_another_type_holds_no_fields(self):
    # `GROUP` is not `group`: a label matches in the same case only.
    for native_type in ("text", "count", "of no rule", "GROUP"):
      for paths in (("a", "a.b"), ("a.b", "a")):
        with self.subTest(native_type=native_type, paths=paths):
          schema = _build(
              *(_field(path, native_type) for path in paths),
              rules=_RULES_WITHOUT_REQUIRED_FIELD,
          )

          self.assertEqual(_names(schema.fields), {"a": {}, "a.b": {}})
          self.assertEqual(schema.omitted_paths, ())

  def test_field_that_holds_no_fields_keeps_its_own_type(self):
    scalar, dotted = _build(_field("a", "text"), _field("a.b", "count")).fields

    self.assertEqual(
        (scalar.name, scalar.data_type, scalar.metadata_type),
        ("a", "text", "STRING"),
    )
    self.assertEqual(
        (dotted.name, dotted.data_type, dotted.metadata_type),
        ("a.b", "count", "NUMBER"),
    )

  def test_field_of_another_type_is_skipped_for_one_that_holds_fields(self):
    schema = _build(_field("m.a.b"), _field("m.a"), _field("m", "group"))

    self.assertEqual(_names(schema.fields), {"m": {"a.b": {}, "a": {}}})

  def test_repeated_path_holds_fields_if_any_of_its_listings_can(self):
    for native_types in (("text", "group"), ("group", "text")):
      with self.subTest(native_types=native_types):
        (parent,) = _build(
            _field("a", native_types[0]),
            _field("a.b"),
            _field("a", native_types[1]),
        ).fields

        self.assertEqual(_names([parent]), {"a": {"b": {}}})
        # The last listing of the path gives the type label.
        self.assertEqual(
            (parent.data_type, parent.metadata_type),
            (native_types[1], "STRUCT"),
        )

  def test_repeated_path_of_which_no_listing_can_hold_fields_holds_none(self):
    schema = _build(_field("a", "text"), _field("a.b"), _field("a", "count"))

    self.assertEqual(_names(schema.fields), {"a": {}, "a.b": {}})
    self.assertEqual(
        {field.name: field.data_type for field in schema.fields},
        {"a": "count", "a.b": "text"},
    )

  def test_order_of_a_repeated_path_does_not_move_the_fields_below_it(self):
    # A record has the key `a.b` next to a field `b` of `a` that holds `c`.
    parent, child = _field("a", "group"), _field("a.b.c", "count")
    holds_fields, scalar = _field("a.b", "group"), _field("a.b", "text")
    cases = {
        "scalar last": (parent, holds_fields, child, scalar),
        "scalar first": (parent, scalar, holds_fields, child),
        "scalar before the parent": (scalar, child, holds_fields, parent),
    }
    for name, fields in cases.items():
      with self.subTest(name=name):
        schema = _build(*fields)

        self.assertEqual(_names(schema.fields), {"a": {"b": {"c": {}}}})
        self.assertEqual(schema.omitted_paths, ())

  def test_scalar_last_in_a_repeated_path_keeps_the_fields_below_it(self):
    (a,) = _build(
        _field("a", "group"),
        _field("a.b", "group"),
        _field("a.b.c", "count"),
        _field("a.b", "text"),
    ).fields

    self.assertEqual(
        a.fields,
        (
            model.SchemaField(
                name="b",
                data_type="text",
                metadata_type="STRUCT",
                mode="NULLABLE",
                annotations={},
                fields=(
                    model.SchemaField(
                        name="c",
                        data_type="count",
                        metadata_type="NUMBER",
                        mode="NULLABLE",
                        annotations={},
                    ),
                ),
            ),
        ),
    )

  def test_field_of_the_repeated_type_is_repeated(self):
    scalars, structs = _build(
        _field("scalars", "many"),
        _field("structs", "many"),
        _field("structs.f"),
    ).fields

    self.assertEqual(
        (scalars.data_type, scalars.metadata_type, scalars.mode),
        ("many", "OTHER", "REPEATED"),
    )
    self.assertEqual(
        (structs.data_type, structs.metadata_type, structs.mode),
        ("many", "STRUCT", "REPEATED"),
    )

  def test_label_in_another_case_is_not_the_repeated_type(self):
    (field,) = _build(_field("f", "MANY")).fields

    self.assertEqual((field.data_type, field.mode), ("MANY", "NULLABLE"))

  def test_field_listed_before_the_field_that_holds_it_is_nested(self):
    (parent,) = _build(_field("a.b", "count"), _field("a", "group")).fields

    self.assertEqual(
        parent,
        model.SchemaField(
            name="a",
            data_type="group",
            metadata_type="STRUCT",
            mode="NULLABLE",
            annotations={},
            fields=(
                model.SchemaField(
                    name="b",
                    data_type="count",
                    metadata_type="NUMBER",
                    mode="NULLABLE",
                    annotations={},
                ),
            ),
        ),
    )

  def test_path_below_no_listed_field_is_one_field_with_the_whole_name(self):
    schema = _build(_field("a.b", "count"), _field("c.d.e"))

    self.assertEqual(
        schema,
        model.Schema((
            model.SchemaField(
                name="a.b",
                data_type="count",
                metadata_type="NUMBER",
                mode="NULLABLE",
                annotations={},
            ),
            model.SchemaField(
                name="c.d.e",
                data_type="text",
                metadata_type="STRING",
                mode="NULLABLE",
                annotations={},
            ),
        )),
    )

  def test_name_below_a_listed_field_keeps_its_dots(self):
    (parent,) = _build(_field("m.a.b"), _field("m", "group")).fields

    self.assertEqual(parent.name, "m")
    self.assertEqual([f.name for f in parent.fields], ["a.b"])
    self.assertEqual(parent.fields[0].fields, ())

  def test_field_is_nested_below_the_listed_field_with_the_longest_path(self):
    # Every listed field can hold fields.
    cases = {
        # Every field on the way down is listed.
        ("m.a.b", "m.a", "m"): {"m": {"a": {"b": {}}}},
        # `m.a` is not listed, so `a.b` is a name; `m.a.b` holds `c`.
        ("m.a.b.c", "m.a.b", "m"): {"m": {"a.b": {"c": {}}}},
        # `a.b` is listed and `a` is not: `a.b` is a top-level name.
        ("a.b.c", "a.b"): {"a.b": {"c": {}}},
        # No field is listed between `m.a` and `m.a.b.c`.
        ("m.a.b.c", "m.a", "m"): {"m": {"a": {"b.c": {}}}},
        ("m.a.b.c", "m"): {"m": {"a.b.c": {}}},
    }
    for paths, names in cases.items():
      with self.subTest(paths=paths):
        schema = _build(*(_field(path, "group") for path in paths))

        self.assertEqual(_names(schema.fields), names)
        self.assertEqual(schema.omitted_paths, ())

  def test_listed_field_holds_only_paths_that_continue_it_after_a_dot(self):
    schema = _build(
        _field("a", "group"), _field("ab.c"), _field("a_b"), _field("b.a")
    )

    self.assertEqual(
        _names(schema.fields), {"a": {}, "ab.c": {}, "a_b": {}, "b.a": {}}
    )

  def test_no_field_is_added_that_datahub_does_not_list(self):
    paths = ("a.b", "m.c.d", "m", "x.y.z", "x.y", "s.t", "s")

    schema = _build(
        *(_field(path, "text" if path == "s" else "group") for path in paths)
    )

    self.assertCountEqual(_paths(schema.fields), paths)
    self.assertEqual(
        _names(schema.fields),
        {"a.b": {}, "m": {"c.d": {}}, "x.y": {"z": {}}, "s.t": {}, "s": {}},
    )

  def test_name_that_only_contains_the_required_field_is_not_required(self):
    schema = _build(
        _field("key.b", nullable=False), _field("a.key", nullable=False)
    )

    self.assertEqual(
        [(f.name, f.mode) for f in schema.fields],
        [("key.b", "NULLABLE"), ("a.key", "NULLABLE")],
    )

  def test_only_the_top_level_non_nullable_required_field_is_required(self):
    schema = _build(
        _field("key", nullable=False),
        _field("other", nullable=False),
        _field("doc", "group"),
        _field("doc.key", nullable=False),
    )

    self.assertEqual(
        [f.mode for f in schema.fields], ["REQUIRED", "NULLABLE", "NULLABLE"]
    )
    self.assertEqual(schema.fields[2].fields[0].mode, "NULLABLE")

  def test_name_in_another_case_is_not_the_required_field(self):
    (field,) = _build(_field("KEY", nullable=False)).fields

    self.assertEqual(field.mode, "NULLABLE")

  def test_nullable_required_field_is_not_required(self):
    (field,) = _build(_field("key", nullable=True)).fields

    self.assertEqual(field.mode, "NULLABLE")

  def test_required_field_of_the_repeated_type_is_repeated(self):
    (field,) = _build(_field("key", "many", nullable=False)).fields

    self.assertEqual(field.mode, "REPEATED")

  def test_no_field_is_required_without_a_required_field(self):
    schema = _build(
        _field("key", nullable=False),
        _field("_id", nullable=False),
        rules=_RULES_WITHOUT_REQUIRED_FIELD,
    )

    self.assertEqual([f.mode for f in schema.fields], ["NULLABLE", "NULLABLE"])

  def test_fields_keep_the_order_of_datahub(self):
    schema = _build(
        _field("z"), _field("a.c"), _field("m"), _field("a", "group")
    )

    self.assertEqual([f.name for f in schema.fields], ["z", "m", "a"])

  def test_paths_that_knowledge_catalog_rejects_are_left_out(self):
    schema = _build(
        _field("ok"),
        _field("m", "group"),
        _field("m."),
        _field("@ver"),
        _field(""),
    )

    self.assertEqual([f.name for f in schema.fields], ["ok", "m"])
    self.assertEqual(schema.omitted_paths, ("m.", "@ver", ""))

  def test_names_with_leading_trailing_or_repeated_dots_are_kept(self):
    dotted = ("a.", ".a", "a..b", ".", "a.b.")

    schema = _build(_field("a"), _field(""), *(_field(path) for path in dotted))

    # `a` and `""` are scalars, so `a.`, `.a`, and `.` are top-level fields.
    self.assertEqual(
        _names(schema.fields), {"a": {}, **{path: {} for path in dotted}}
    )
    self.assertEqual(schema.omitted_paths, ("",))

  def test_nested_names_with_leading_trailing_or_repeated_dots_are_kept(self):
    schema = _build(
        _field("m", "group"),
        _field("m."),
        _field("m.a."),
        _field("m..b"),
        _field("m.."),
        _field("m.a..b"),
        _field("p.", "group"),
        _field("p..c"),
        _field(".", "group"),
        _field("..d"),
    )

    # `m.` is a scalar (not a parent), so `m.` is omitted as an empty child of
    # `m`, while `m..b` and `m..` stay as `.b` and `.` below `m`.
    self.assertEqual(
        _names(schema.fields),
        {
            "m": {"a.": {}, ".b": {}, ".": {}, "a..b": {}},
            "p.": {"c": {}},
            ".": {"d": {}},
        },
    )
    self.assertEqual(schema.omitted_paths, ("m.",))

  def test_empty_nested_name_and_fields_below_it_are_left_out(self):
    schema = _build(
        _field("m", "group"),
        _field("m.", "group"),
        _field("m..b"),
        _field("m.a", "group"),
        _field("m.a."),
        _field("p.", "group"),
        _field("p.."),
        _field("", "group"),
        _field(".x"),
        _field("."),
        _field("ok"),
    )

    self.assertEqual(
        _names(schema.fields), {"m": {"a": {}}, "p.": {}, "ok": {}}
    )
    self.assertEqual(
        schema.omitted_paths, ("m.", "m..b", "m.a.", "p..", "", ".x", ".")
    )

  def test_name_with_a_rejected_character_is_left_out(self):
    rejected = ("a.@b", "*a.b", "m.a.@b", "m.*")

    schema = _build(_field("m", "group"), *(_field(path) for path in rejected))

    self.assertEqual(_names(schema.fields), {"m": {}})
    self.assertEqual(schema.omitted_paths, rejected)

  def test_field_below_a_rejected_field_is_left_out(self):
    schema = _build(_field("@m.a"), _field("@m", "group"), _field("ok"))

    self.assertEqual(_names(schema.fields), {"ok": {}})
    self.assertEqual(schema.omitted_paths, ("@m.a", "@m"))

  def test_field_below_a_rejected_repeated_path_is_left_out(self):
    schema = _build(
        _field("@m", "text"),
        _field("@m.a"),
        _field("@m", "group"),
        _field("ok"),
    )

    self.assertEqual(_names(schema.fields), {"ok": {}})
    self.assertEqual(schema.omitted_paths, ("@m", "@m.a", "@m"))

  def test_repeated_path_is_one_field(self):
    schema = _build(_field("a.b", "text"), _field("a.b", "count"))

    self.assertEqual(
        [(f.name, f.data_type) for f in schema.fields], [("a.b", "count")]
    )

  def test_fields_beyond_the_limit_are_left_out(self):
    fields = [_field(f"f{i}") for i in range(schema_tree.MAX_FIELDS + 1)]

    schema = _build(*fields)

    self.assertEqual(len(schema.fields), schema_tree.MAX_FIELDS)
    self.assertEqual(schema.omitted_paths, (f"f{schema_tree.MAX_FIELDS}",))

  def test_name_with_dots_counts_as_one_field_towards_the_limit(self):
    fields = [_field(f"f{i}") for i in range(schema_tree.MAX_FIELDS - 1)]

    schema = _build(*fields, _field("a.b"), _field("last"))

    self.assertEqual(schema.fields[-1].name, "a.b")
    self.assertEqual(schema.omitted_paths, ("last",))

  def test_field_and_the_field_that_holds_it_are_left_out_together(self):
    fields = [_field(f"f{i}") for i in range(schema_tree.MAX_FIELDS - 1)]
    for paths in (("a.b", "a"), ("a", "a.b")):
      with self.subTest(paths=paths):
        schema = _build(*fields, *(_field(path, "group") for path in paths))

        # One more field fits. `a` fits alone; `a.b` does not fit without `a`.
        self.assertEqual(len(_paths(schema.fields)), schema_tree.MAX_FIELDS)
        self.assertEqual(schema.omitted_paths, ("a.b",))

  def test_repeated_path_counts_as_one_field_towards_the_limit(self):
    fields = [_field(f"f{i}") for i in range(schema_tree.MAX_FIELDS - 2)]
    cases = {
        "field below it first": ("a.b", "a", "a"),
        "field below it between": ("a", "a.b", "a"),
        "field below it last": ("a", "a", "a.b"),
    }
    for name, paths in cases.items():
      for native_types in (("text", "group"), ("group", "text")):
        with self.subTest(name=name, native_types=native_types):
          labels = iter(native_types)
          schema = _build(
              *fields,
              *(
                  _field(p, next(labels) if p == "a" else "count")
                  for p in paths
              ),
              _field("last"),
          )

          # `a` and `a.b` are the last two fields that fit.
          (b,) = schema.fields[-1].fields
          self.assertEqual(
              (schema.fields[-1].name, schema.fields[-1].data_type, b.name),
              ("a", native_types[1], "b"),
          )
          self.assertEqual(schema.omitted_paths, ("last",))

  def test_parent_types_that_are_not_a_frozenset_are_refused(self):
    # A tuple of one label that is written without its comma is the label:
    # as `parent_types` it would make a field labelled `gro` hold fields.
    for parent_types in ("group", ("group",), ["group"], {"group"}, None):
      with self.subTest(parent_types=parent_types):
        with self.assertRaisesRegex(ValueError, "not a frozenset"):
          sampled_schema.Rules(
              metadata_types={},
              repeated_type="many",
              parent_types=parent_types,
          )

  def test_malformed_fields_raise(self):
    good = _field("f")
    two_type_classes = {
        "com.linkedin.schema.StringType": {},
        "com.linkedin.schema.NumberType": {},
    }
    cases = (
        ("no list of fields", None),
        ("no list of fields", {"f": good}),
        ("no list of fields", (good,)),
        ("field 2 .* is not a JSON object", [good, "f"]),
        ("field 1 .* has no fieldPath", [_without(good, "fieldPath")]),
        ("field 1 .* has no fieldPath", [{**good, "fieldPath": 1}]),
        # The first fact that is missing is the one reported.
        (
            "field 1 .* has no fieldPath",
            [_without(_without(good, "fieldPath"), "nativeDataType")],
        ),
        (
            "field 2 .* has no nativeDataType",
            [good, _without(good, "nativeDataType")],
        ),
        ("field 1 .* has no nativeDataType", [{**good, "nativeDataType": ""}]),
        ("field 1 .* has no nativeDataType", [{**good, "nativeDataType": 7}]),
        ("field 1 .* has no nullable flag", [_without(good, "nullable")]),
        ("field 1 .* has no nullable flag", [{**good, "nullable": "false"}]),
        ("field 1 .* has no nullable flag", [{**good, "nullable": None}]),
        ("field 1 .* has no nullable flag", [{**good, "nullable": 0}]),
        ("field 1 .* has no type", [_without(good, "type")]),
        ("field 1 .* has no type", [{**good, "type": "string"}]),
        ("field 1 .* has no type", [{**good, "type": {"type": {}}}]),
        ("field 1 .* has no type", [{**good, "type": {"type": ["x"]}}]),
        ("field 1 .* has no type", [{**good, "type": {"type": "s"}}]),
        (
            "field 1 .* has no type",
            [{**good, "type": {"type": two_type_classes}}],
        ),
    )
    for message, datahub_fields in cases:
      with self.subTest(message=message, datahub_fields=datahub_fields):
        with self.assertRaisesRegex(
            sampled_schema.MalformedSchemaError, message
        ):
          sampled_schema.build(datahub_fields, _RULES)

  def test_deeply_nested_paths_beyond_max_depth_are_omitted(self):
    depth = 420
    fields = []
    prefix = []
    for i in range(depth):
      prefix.append(f"n{i}")
      native_type = "group" if i < depth - 1 else "text"
      fields.append(_field(".".join(prefix), native_type))

    schema = _build(*fields)

    self.assertEqual(len(schema.omitted_paths), depth - schema_tree.MAX_DEPTH)
    current = schema.fields[0]
    seen = 1
    while current.fields:
      (current,) = current.fields
      seen += 1
    self.assertEqual(seen, schema_tree.MAX_DEPTH)
    self.assertEqual(current.name, f"n{schema_tree.MAX_DEPTH - 1}")

  def test_field_conversion_handles_deep_node_tree_iteratively(self):
    depth = 1500
    leaf = schema_tree.Node(
        "key", sampled_schema._FieldFacts("text", False), ()
    )
    current = leaf
    for i in range(depth - 2, 0, -1):
      current = schema_tree.Node(
          f"n{i}", sampled_schema._FieldFacts("group", True), (current,)
      )
    sibling = schema_tree.Node(
        "sib", sampled_schema._FieldFacts("count", True), ()
    )
    root = schema_tree.Node(
        "key", sampled_schema._FieldFacts("group", False), (sibling, current)
    )

    converted = sampled_schema._field(root, _RULES, top_level=True)

    self.assertEqual(converted.name, "key")
    self.assertEqual(converted.mode, "REQUIRED")
    self.assertEqual(converted.metadata_type, "STRUCT")
    self.assertEqual([child.name for child in converted.fields], ["sib", "n1"])
    node = converted.fields[1]
    seen = 2
    while node.fields:
      (node,) = node.fields
      seen += 1
    self.assertEqual(seen, depth)
    # Nested `key` must not inherit top-level REQUIRED mode.
    self.assertEqual((node.name, node.mode), ("key", "NULLABLE"))

  def test_repeated_type_frozenset_and_validation(self):
    rules = sampled_schema.Rules(
        metadata_types={"list": "OTHER", "str_set": "STRING", "text": "STRING"},
        repeated_type=frozenset({"list", "str_set"}),
        parent_types=frozenset({"group"}),
    )
    schema = sampled_schema.build(
        [
            _field("items", "list"),
            _field("tags", "str_set"),
            _field("title", "text"),
        ],
        rules,
    )
    self.assertEqual(
        [(f.name, f.metadata_type, f.mode) for f in schema.fields],
        [
            ("items", "OTHER", "REPEATED"),
            ("tags", "STRING", "REPEATED"),
            ("title", "STRING", "NULLABLE"),
        ],
    )

    no_repeated_rules = sampled_schema.Rules(
        metadata_types={"list": "OTHER"},
        repeated_type=frozenset(),
        parent_types=frozenset(),
    )
    no_repeated = sampled_schema.build(
        [_field("items", "list")], no_repeated_rules
    )
    self.assertEqual(no_repeated.fields[0].mode, "NULLABLE")

    for bad in (
        "",
        frozenset({""}),
        frozenset({"list", ""}),
        ["list"],
        ("list",),
        {"list"},
        None,
        frozenset({1}),
    ):
      with self.subTest(bad=bad):
        with self.assertRaisesRegex(ValueError, "repeated type"):
          sampled_schema.Rules(
              metadata_types={},
              repeated_type=bad,
              parent_types=frozenset(),
          )

  def test_keep_first_duplicate_keeps_first_listing_and_parent_nesting(self):
    rules = sampled_schema.Rules(
        metadata_types={"text": "STRING", "count": "NUMBER", "group": "STRUCT"},
        repeated_type="many",
        parent_types=frozenset({"group"}),
        keep_first_duplicate=True,
    )
    schema = sampled_schema.build(
        [
            _field("a.b", "text", nullable=False),
            _field("first_sib", "count"),
            _field("a", "group"),
            _field("a.b", "count", nullable=True),
            _field("first_sib", "text"),
            _field("p", "text"),
            _field("p", "group"),
            _field("p.child", "count"),
            _field("q", "group"),
            _field("q", "text"),
            _field("q.child", "count"),
        ],
        rules,
    )
    # Sibling order keeps the first listing's position.
    self.assertEqual(
        [f.name for f in schema.fields], ["first_sib", "a", "p", "q"]
    )
    by_name = {f.name: f for f in schema.fields}
    self.assertEqual(schema.omitted_paths, ())
    self.assertEqual(by_name["first_sib"].data_type, "count")
    # `a.b` kept the first listing (`text`), nested under `Map` `a`.
    (b_child,) = by_name["a"].fields
    self.assertEqual(
        (b_child.name, b_child.data_type, b_child.metadata_type),
        ("b", "text", "STRING"),
    )
    # `p` kept the first listing's data_type (`text`) while nesting `child`.
    self.assertEqual(
        (by_name["p"].data_type, by_name["p"].metadata_type),
        ("text", "STRUCT"),
    )
    self.assertEqual([c.name for c in by_name["p"].fields], ["child"])
    # `q` listed as parent first keeps `group` and nests `child`.
    self.assertEqual(
        (by_name["q"].data_type, by_name["q"].metadata_type),
        ("group", "STRUCT"),
    )
    self.assertEqual([c.name for c in by_name["q"].fields], ["child"])

  def test_keep_first_duplicate_handles_invalid_and_empty_duplicates(self):
    rules = sampled_schema.Rules(
        metadata_types={"text": "STRING", "group": "STRUCT"},
        repeated_type="many",
        parent_types=frozenset({"group"}),
        keep_first_duplicate=True,
    )
    schema = sampled_schema.build(
        [
            _field("", "text"),
            _field("", "text"),
            _field("@bad", "text"),
            _field("@bad", "text"),
            _field("m", "group"),
            _field("m.", "text"),
            _field("m.", "group"),
            _field("m..b", "text"),
            _field("ok", "text"),
        ],
        rules,
    )
    self.assertEqual([f.name for f in schema.fields], ["m", "ok"])
    self.assertEqual(schema.fields[0].fields, ())
    self.assertEqual(schema.omitted_paths, ("", "@bad", "m.", "m..b"))

  def test_per_table_required_fields_and_primary_key(self):
    schema = sampled_schema.build(
        [
            _field("key", "text", nullable=False),
            _field("pk", "text", nullable=False),
            _field("sk", "count", nullable=False),
            _field("nullable_key", "text", nullable=True),
            _field("nested", "group"),
            _field("nested.pk", "text", nullable=False),
        ],
        _RULES,
        required_fields=("pk", "sk", "nullable_key"),
        primary_key=("pk", "sk"),
    )
    self.assertEqual(schema.primary_key, ("pk", "sk"))
    by_name = {f.name: f for f in schema.fields}
    # Both `rules.required_field` ("key") and per-table `required_fields` apply.
    self.assertEqual(by_name["key"].mode, "REQUIRED")
    self.assertEqual(by_name["pk"].mode, "REQUIRED")
    self.assertEqual(by_name["sk"].mode, "REQUIRED")
    self.assertEqual(by_name["nullable_key"].mode, "NULLABLE")
    self.assertEqual(by_name["nested"].fields[0].mode, "NULLABLE")

    # Dropping any primary_key column drops schema.primary_key entirely.
    omitted_pk = sampled_schema.build(
        [
            _field("bad@pk", "text", nullable=False),
            _field("sk", "count", nullable=False),
        ],
        _RULES_WITHOUT_REQUIRED_FIELD,
        required_fields=("bad@pk", "sk"),
        primary_key=("bad@pk", "sk"),
    )
    self.assertEqual(omitted_pk.primary_key, ())
    self.assertEqual(omitted_pk.omitted_paths, ("bad@pk",))
    self.assertEqual(omitted_pk.fields[0].mode, "REQUIRED")

    with self.assertRaisesRegex(ValueError, "required_fields"):
      sampled_schema.build([], _RULES, required_fields="pk")
    with self.assertRaisesRegex(ValueError, "primary_key"):
      sampled_schema.build([], _RULES, primary_key="pk")
    with self.assertRaisesRegex(ValueError, "duplicate"):
      sampled_schema.build(
          [_field("pk", "text", nullable=False)],
          _RULES,
          primary_key=("pk", "pk"),
      )

  def test_build_accepts_non_dict_mapping_fields_and_type_wrappers(self):
    readonly_field = types.MappingProxyType({
        "fieldPath": "id",
        "nullable": False,
        "nativeDataType": "text",
        "type": types.MappingProxyType({
            "type": types.MappingProxyType(
                {"com.linkedin.schema.StringType": types.MappingProxyType({})}
            )
        }),
    })
    schema = sampled_schema.build(
        [readonly_field],
        _RULES_WITHOUT_REQUIRED_FIELD,
        required_fields=("id",),
        primary_key=("id",),
    )
    self.assertEqual(schema.primary_key, ("id",))
    self.assertEqual(
        (
            schema.fields[0].name,
            schema.fields[0].metadata_type,
            schema.fields[0].mode,
        ),
        ("id", "STRING", "REQUIRED"),
    )


if __name__ == "__main__":
  unittest.main()
