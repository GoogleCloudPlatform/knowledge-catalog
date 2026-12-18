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

"""Builds a nested field tree from a flat list of field paths.

DataHub reports a schema as a flat list of fields, each with a path. Profiles
split the paths in the way of their source and call `build`, which applies the
rules that Knowledge Catalog sets for every source:

  * A path with an empty segment, or with `@` or `*` in a segment, is left
    out. Knowledge Catalog rejects an entry that has such a path. A field is
    never renamed.
  * Paths deeper than MAX_DEPTH segments are left out.
  * Fields beyond MAX_FIELDS are left out.
  * Siblings keep the order in which DataHub lists them.
  * A field whose parent DataHub does not list gets a parent without a
    payload; the profile decides how to show it.
"""

from collections.abc import Mapping, Sequence
import dataclasses
from typing import Any

# Knowledge Catalog accepts at most this many fields in one schema.
MAX_FIELDS = 10000
# Maximum nesting depth of a field path (number of segments from the top-level
# field down to the field itself). Keeps schema trees within Knowledge Catalog's
# nesting limits and prevents deeply nested paths from exhausting stack space.
MAX_DEPTH = 32

_REJECTED_CHARACTERS = ("@", "*")


@dataclasses.dataclass(frozen=True)
class FlatField:
  """One field as DataHub lists it.

  Attributes:
    segments: The names from the top-level field down to this field. Empty if
      DataHub gave no usable path.
    raw_path: The path as DataHub wrote it, for the list of omitted paths.
    payload: What the profile needs to describe the field later.
  """

  segments: tuple[str, ...]
  raw_path: str
  payload: Any


@dataclasses.dataclass(frozen=True)
class Node:
  """One field of the tree.

  Attributes:
    name: The field's own name.
    payload: The payload of the field's FlatField. None if DataHub listed only
      fields below this one.
    children: The nested fields, in DataHub's order.
  """

  name: str
  payload: Any
  children: tuple["Node", ...]


class _Building:
  """A field while the tree is built."""

  def __init__(self, name: str, first_seen: int):
    self.name = name
    self.first_seen = first_seen
    self.own_index: int | None = None
    self.payload: Any = None
    self.children: dict[str, _Building] = {}

  def position(self) -> tuple[int, str]:
    """Sort key among siblings: where DataHub lists the field itself."""
    own = self.own_index if self.own_index is not None else self.first_seen
    return (own, self.name)


def _freeze(fields: Mapping[str, _Building]) -> tuple[Node, ...]:
  """Freezes a mutable field map into immutable `Node`s without recursion."""
  if not fields:
    return ()
  ordered_roots = sorted(fields.values(), key=_Building.position)
  # Stack entries are (building_node, child_count_or_None). None means the node
  # has not been expanded yet; an int means its children have been frozen onto
  # `built` in sibling order.
  stack: list[tuple[_Building, int | None]] = [
      (root, None) for root in reversed(ordered_roots)
  ]
  built: list[Node] = []
  while stack:
    current, child_count = stack.pop()
    if child_count is not None:
      children = tuple(built[-child_count:])
      del built[-child_count:]
      built.append(Node(current.name, current.payload, children))
    elif not current.children:
      built.append(Node(current.name, current.payload, ()))
    else:
      ordered_children = sorted(
          current.children.values(), key=_Building.position
      )
      stack.append((current, len(ordered_children)))
      for child in reversed(ordered_children):
        stack.append((child, None))
  return tuple(built)


def is_rejected(segments: Sequence[str]) -> bool:
  """Whether Knowledge Catalog rejects a field with this path."""
  if not segments:
    return True
  for segment in segments:
    if not segment:
      return True
    if any(character in segment for character in _REJECTED_CHARACTERS):
      return True
  return False


def _new_fields(roots: dict[str, _Building], segments: Sequence[str]) -> int:
  """Counts the fields that a path would add to the tree."""
  fields = roots
  for depth, segment in enumerate(segments):
    if segment not in fields:
      return len(segments) - depth
    fields = fields[segment].children
  return 0


def build(
    flat_fields: Sequence[FlatField],
) -> tuple[tuple[Node, ...], tuple[str, ...]]:
  """Builds the field tree.

  Paths rejected by `is_rejected`, deeper than `MAX_DEPTH` segments, or
  exceeding `MAX_FIELDS` total fields are left out and reported in the omitted
  paths tuple.

  Args:
    flat_fields: The fields in DataHub's order.

  Returns:
    (the top-level fields, the raw paths that were left out).
  """
  roots: dict[str, _Building] = {}
  omitted: list[str] = []
  total = 0
  for index, flat in enumerate(flat_fields):
    if is_rejected(flat.segments) or len(flat.segments) > MAX_DEPTH:
      omitted.append(flat.raw_path)
      continue
    added = _new_fields(roots, flat.segments)
    if total + added > MAX_FIELDS:
      omitted.append(flat.raw_path)
      continue
    total += added
    fields = roots
    for segment in flat.segments:
      field = fields.setdefault(segment, _Building(segment, index))
      fields = field.children
    field.own_index = index
    field.payload = flat.payload
  return _freeze(roots), tuple(omitted)
