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

"""Builds a schema from the fields that DataHub infers from sampled records.

This is not a source profile: profiles share it. For some sources without a
declared schema, DataHub reads a sample of the records and lists fields that
it saw, each with:

  * a path whose parts are joined by dots, for example `address.city`;
  * DataHub's label of the field's type, for example `string`;
  * a `nullable` flag;
  * a type class.

A dot in a path does not say whether it separates a field from the field that
holds it or belongs to a field's own name. DataHub also lists a field that
holds other fields, with a type that says so. `build` therefore reads a path
as nested only below a field that DataHub lists with such a type, and keeps
any other dot in the field's name. It adds no field that DataHub does not
list.

If a source's extractor lists a nested field without the field that holds it,
the field is one top-level field named by its whole path.

A profile whose source DataHub reports in this form states what is specific
to the source in a `Rules` object and calls `build`.
"""

from collections.abc import Collection, Mapping
import dataclasses
from typing import Any

from kc_connector.core import model
from kc_connector.core import schema_tree

_STRUCT = "STRUCT"
_OTHER = "OTHER"
_NULLABLE = "NULLABLE"


class MalformedSchemaError(Exception):
  """DataHub's list of fields is not in the form that this module reads."""


@dataclasses.dataclass(frozen=True)
class Rules:
  """What is specific to one source in how its sampled schema is described.

  Type labels and the name of the required field match in the same case only:
  `ARRAY` is not `array`.

  Attributes:
    metadata_types: DataHub's type label of a field -> Knowledge Catalog type
      class. A label that is not here maps to `OTHER`; the label itself is
      always kept.
    repeated_type: DataHub's type label of a field that holds a list of values.
    parent_types: DataHub's type labels of the fields that can hold other
      fields. They include the label of a field that has several types, if the
      source has one: such a field can hold fields in some records. A field that
      DataHub lists with other labels only never gets nested fields.
    required_field: Name of the one top-level field that is `REQUIRED` when
      DataHub says that it is not nullable. None if the source has no such
      field: then no field is `REQUIRED`.

  Raises:
    ValueError: `parent_types` is not a frozenset.
  """

  metadata_types: Mapping[str, str]
  repeated_type: str
  parent_types: frozenset[str]
  required_field: str | None = None

  def __post_init__(self) -> None:
    # `("OBJECT")` is the text "OBJECT" and not a tuple; as `parent_types` it
    # would make a field with the label `OBJ` hold fields.
    if not isinstance(self.parent_types, frozenset):
      raise ValueError(
          f"The parent types of the rules are {self.parent_types!r}, which is"
          " not a frozenset."
      )


@dataclasses.dataclass(frozen=True)
class _FieldFacts:
  """What DataHub says about one field.

  Attributes:
    native_type: DataHub's label of the field's type.
    nullable: DataHub's `nullable` flag.
  """

  native_type: str
  nullable: bool


def build(datahub_fields: Any, rules: Rules) -> model.Schema:
  """Rebuilds the nested fields from DataHub's dotted field paths.

  A field can be nested below a field that DataHub lists with one of
  `rules.parent_types` and whose path, followed by a dot, starts the field's
  own path. Of these fields, the one with the longest path holds the field.
  What follows that dot is the field's name, with any dots in it. A field
  without such a listed field is a top-level field, and its whole path is its
  name: no field is added that DataHub does not list. For example, DataHub
  lists `a.b` and `m.c.d`:

    * It lists neither `a` nor `m`, or lists them with a type that is not in
      `rules.parent_types`: `a.b` and `m.c.d` are top-level fields.
    * It also lists `m` with a type in `rules.parent_types`: `c.d` is a field
      of `m`.
    * It lists `m` and `m.c` with such types: `d` is a field of `c`, which is
      a field of `m`.

  DataHub's list cannot tell a field `b` of a listed field `a` that can hold
  fields from another field whose own name is `a.b`: both are read as the
  field `b` of `a`.

  If DataHub lists a path more than once, the path is one field. The last
  listing gives its type label and its `nullable` flag. The field can hold
  other fields if any of the listings has one of `rules.parent_types`: the
  order of the listings then does not change where another field is nested.
  Such a field can have nested fields and the type label of a scalar.

  A field whose own name is empty — the empty path `""`, or a path that ends
  with a dot right after a listed parent such as `m.` below `m` — is left out,
  together with any field nested below it. Other leading, trailing, or
  repeated dots stay in the field's name, for example `a.`, `.a`, `a..b`, or
  `.`.

  Args:
    datahub_fields: The `fields` of DataHub's `schemaMetadata` aspect.
    rules: What is specific to the source.

  Returns:
    The schema.

  Raises:
    MalformedSchemaError: `datahub_fields` is not a list, or one of the fields
      lacks a path, a type label, a `nullable` flag or a type class. Nothing is
      made up for such a field. The message says what is wrong. A profile
      catches this error and reports it as a `model.Problem` of the dataset.
  """
  if not isinstance(datahub_fields, list):
    raise MalformedSchemaError("the dataset's schema has no list of fields")
  listed_fields = [
      _read_field(number, field)
      for number, field in enumerate(datahub_fields, start=1)
  ]
  # A path that is listed more than once can hold fields if any of its
  # listings can. `schema_tree.build` keeps the facts of the last listing.
  parent_paths = frozenset(
      path
      for path, facts in listed_fields
      if facts.native_type in rules.parent_types
  )
  flat_fields = [
      schema_tree.FlatField(
          segments=_segments(path, parent_paths), raw_path=path, payload=facts
      )
      for path, facts in listed_fields
  ]
  nodes, omitted = schema_tree.build(flat_fields)
  fields = tuple(_field(node, rules, top_level=True) for node in nodes)
  return model.Schema(fields, omitted)


def _read_field(number: int, field: Any) -> tuple[str, _FieldFacts]:
  """Reads one field of DataHub's schema.

  Args:
    number: The position of the field in DataHub's list, from 1.
    field: The field as DataHub wrote it.

  Returns:
    (the field's path as DataHub wrote it, what DataHub says about the field).

  Raises:
    MalformedSchemaError: The field lacks one of the facts.
  """
  where = f"field {number} of the dataset's schema"
  if not isinstance(field, dict):
    raise MalformedSchemaError(f"{where} is not a JSON object")
  path = field.get("fieldPath")
  native_type = field.get("nativeDataType")
  nullable = field.get("nullable")
  if not isinstance(path, str):
    raise MalformedSchemaError(f"{where} has no fieldPath")
  if not isinstance(native_type, str) or not native_type:
    raise MalformedSchemaError(f"{where} has no nativeDataType")
  if not isinstance(nullable, bool):
    raise MalformedSchemaError(f"{where} has no nullable flag")
  if not _has_type(field):
    raise MalformedSchemaError(f"{where} has no type")
  return path, _FieldFacts(native_type, nullable)


def _segments(path: str, parent_paths: Collection[str]) -> tuple[str, ...]:
  """Splits a path into the names from the top-level field down to the field.

  Args:
    path: The path of one field as DataHub wrote it.
    parent_paths: The paths of the fields that DataHub lists with a type that
      can hold other fields.

  Returns:
    The names, as `build` explains. The names joined by dots are `path`.
  """
  names_from_last = []
  while True:
    dot = path.rfind(".")
    while dot != -1 and path[:dot] not in parent_paths:
      dot = path.rfind(".", 0, dot)
    if dot == -1:
      # No listed field can hold this one: the dots that are left are in its
      # name.
      names_from_last.append(path)
      break
    names_from_last.append(path[dot + 1 :])
    path = path[:dot]
  return tuple(reversed(names_from_last))


def _has_type(field: Mapping[str, Any]) -> bool:
  """Whether a field of DataHub's schema has a type class.

  The class itself is not read: the type label says what the type is.

  Args:
    field: One field of DataHub's schema, for example with `type` = `{"type":
      {"com.linkedin.schema.StringType": {}}}`.

  Returns:
    True if the field has a type of this form.
  """
  outer = field.get("type")
  wrapper = outer.get("type") if isinstance(outer, dict) else None
  return isinstance(wrapper, dict) and len(wrapper) == 1


def _build_schema_field(
    node: schema_tree.Node,
    rules: Rules,
    top_level: bool,
    children: tuple[model.SchemaField, ...],
) -> model.SchemaField:
  """Builds one `SchemaField` from `node` and its already-built children."""
  # Every field of the tree is a field that DataHub lists: `_segments` nests a
  # field only below listed fields, each at the place where `_segments` puts
  # that field itself, and `schema_tree.build` cannot leave such a field out
  # while it keeps a field below it.
  facts: _FieldFacts = node.payload
  if children:
    metadata_type = _STRUCT
  else:
    # This form does not report the element type of a list of scalars.
    metadata_type = rules.metadata_types.get(facts.native_type, _OTHER)
  if facts.native_type == rules.repeated_type:
    mode = "REPEATED"
  elif top_level and node.name == rules.required_field and not facts.nullable:
    mode = "REQUIRED"
  else:
    mode = _NULLABLE
  return model.SchemaField(
      name=node.name,
      data_type=facts.native_type,
      metadata_type=metadata_type,
      mode=mode,
      annotations={},
      fields=children,
  )


def _field(
    node: schema_tree.Node, rules: Rules, top_level: bool
) -> model.SchemaField:
  """Describes one field and the fields below it without recursion."""
  stack: list[tuple[schema_tree.Node, bool, bool]] = [(node, top_level, False)]
  built: list[model.SchemaField] = []
  while stack:
    current, is_top_level, expanded = stack.pop()
    if expanded:
      child_count = len(current.children)
      children = tuple(built[-child_count:])
      del built[-child_count:]
      built.append(_build_schema_field(current, rules, is_top_level, children))
    elif not current.children:
      built.append(_build_schema_field(current, rules, is_top_level, ()))
    else:
      stack.append((current, is_top_level, True))
      for child in reversed(current.children):
        stack.append((child, False, False))
  return built[0]
