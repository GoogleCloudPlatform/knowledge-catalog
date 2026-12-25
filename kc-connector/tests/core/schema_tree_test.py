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

"""Tests of the tree of schema fields."""

import unittest

from kc_connector.core import schema_tree


class SchemaTreeTest(unittest.TestCase):

  def flat(self, path: str) -> schema_tree.FlatField:
    return schema_tree.FlatField(tuple(path.split(".")), path, path)

  def test_fields_beyond_the_limit_are_left_out(self):
    paths = [f"f{i}" for i in range(schema_tree.MAX_FIELDS + 2)]

    nodes, omitted = schema_tree.build([self.flat(p) for p in paths])

    self.assertEqual(len(nodes), schema_tree.MAX_FIELDS)
    self.assertEqual(omitted, ("f10000", "f10001"))

  def test_a_path_counts_with_the_parents_it_adds(self):
    paths = [f"f{i}" for i in range(schema_tree.MAX_FIELDS - 1)]
    paths += ["a.b", "f0.child", "last"]

    nodes, omitted = schema_tree.build([self.flat(p) for p in paths])

    # `a.b` would add two fields to 9,999; `f0.child` adds one; then full.
    self.assertEqual(omitted, ("a.b", "last"))
    self.assertEqual(nodes[0].children[0].name, "child")

  def test_repeated_path_uses_the_last_payload(self):
    first = schema_tree.FlatField(("a",), "a", "first")
    last = schema_tree.FlatField(("a",), "a", "last")

    nodes, omitted = schema_tree.build([first, last])

    self.assertEqual(omitted, ())
    self.assertEqual([node.payload for node in nodes], ["last"])

  def test_paths_that_knowledge_catalog_rejects_are_left_out(self):
    flat_fields = [
        schema_tree.FlatField((), "no path", None),
        schema_tree.FlatField(("",), "", None),
        schema_tree.FlatField(("a", ""), "a.", None),
        schema_tree.FlatField(("@ver",), "@ver", None),
        schema_tree.FlatField(("prefs", "*theme"), "prefs.*theme", None),
    ]

    nodes, omitted = schema_tree.build(flat_fields)

    self.assertEqual(nodes, ())
    self.assertEqual(omitted, ("no path", "", "a.", "@ver", "prefs.*theme"))

  def test_segments_containing_dots_are_kept(self):
    flat_fields = [
        schema_tree.FlatField(("a.",), "a.", "a."),
        schema_tree.FlatField((".a",), ".a", ".a"),
        schema_tree.FlatField(("a..b",), "a..b", "a..b"),
        schema_tree.FlatField((".",), ".", "."),
    ]

    nodes, omitted = schema_tree.build(flat_fields)

    self.assertEqual(omitted, ())
    self.assertEqual([node.name for node in nodes], ["a.", ".a", "a..b", "."])

  def test_fields_keep_the_order_in_which_they_are_listed_themselves(self):
    paths = ["z", "a.c", "m", "a"]

    nodes, _ = schema_tree.build([self.flat(p) for p in paths])

    # `a` is listed after `m`, although its child comes before.
    self.assertEqual([node.name for node in nodes], ["z", "m", "a"])

  def test_parent_that_is_not_listed_is_added_without_a_payload(self):
    nodes, omitted = schema_tree.build([self.flat("a.b")])

    self.assertEqual(omitted, ())
    self.assertEqual(
        nodes,
        (schema_tree.Node("a", None, (schema_tree.Node("b", "a.b", ()),)),),
    )

  def test_path_at_max_depth_is_accepted(self):
    path = ".".join(f"f{i}" for i in range(schema_tree.MAX_DEPTH))

    nodes, omitted = schema_tree.build([self.flat(path)])

    self.assertEqual(omitted, ())
    current = nodes[0]
    for i in range(schema_tree.MAX_DEPTH - 1):
      self.assertEqual(current.name, f"f{i}")
      self.assertIsNone(current.payload)
      self.assertEqual(len(current.children), 1)
      current = current.children[0]
    self.assertEqual(current.name, f"f{schema_tree.MAX_DEPTH - 1}")
    self.assertEqual(current.payload, path)
    self.assertEqual(current.children, ())

  def test_paths_deeper_than_max_depth_are_omitted_without_using_budget(self):
    too_deep = ".".join(f"d{i}" for i in range(schema_tree.MAX_DEPTH + 1))
    very_deep = ".".join(f"v{i}" for i in range(1000))
    filling = [f"f{i}" for i in range(schema_tree.MAX_FIELDS)]

    nodes, omitted = schema_tree.build(
        [self.flat(too_deep), self.flat(very_deep)]
        + [self.flat(p) for p in filling]
    )

    self.assertEqual(omitted, (too_deep, very_deep))
    self.assertEqual(len(nodes), schema_tree.MAX_FIELDS)

  def test_freeze_handles_deep_tree_and_preserves_sibling_order(self):
    depth = 1500
    root_z = schema_tree._Building("z", first_seen=0)
    root_z.own_index = 0
    root_a = schema_tree._Building("a", first_seen=1)
    root_a.own_index = 2
    root_m = schema_tree._Building("m", first_seen=2)
    root_m.own_index = 1
    m_child_b = schema_tree._Building("mb", first_seen=1)
    m_child_b.own_index = 1
    m_child_a = schema_tree._Building("ma", first_seen=2)
    m_child_a.own_index = 0
    m_grandchild = schema_tree._Building("mg", first_seen=0)
    m_grandchild.own_index = 0
    m_grandchild.payload = "nested"
    m_child_a.children["mg"] = m_grandchild
    root_m.children["mb"] = m_child_b
    root_m.children["ma"] = m_child_a
    roots = {"a": root_a, "z": root_z, "m": root_m}

    parent = root_a
    for i in range(1, depth):
      child = schema_tree._Building(f"n{i}", first_seen=i)
      child.own_index = i
      child.payload = i
      parent.children[child.name] = child
      if i == 1:
        sibling = schema_tree._Building("earlier_sibling", first_seen=0)
        sibling.own_index = 0
        sibling.payload = "first"
        parent.children[sibling.name] = sibling
      parent = child

    frozen = schema_tree._freeze(roots)

    self.assertEqual([node.name for node in frozen], ["z", "m", "a"])
    self.assertEqual([child.name for child in frozen[1].children], ["ma", "mb"])
    self.assertEqual(
        [(c.name, c.payload) for c in frozen[1].children[0].children],
        [("mg", "nested")],
    )
    self.assertEqual(
        [child.name for child in frozen[2].children], ["earlier_sibling", "n1"]
    )
    current = frozen[2].children[1]
    seen_depth = 2
    while current.children:
      self.assertEqual(len(current.children), 1)
      current = current.children[0]
      seen_depth += 1
    self.assertEqual(seen_depth, depth)
    self.assertEqual(current.name, f"n{depth - 1}")
    self.assertEqual(current.payload, depth - 1)

  def test_freeze_empty_returns_empty_tuple(self):
    self.assertEqual(schema_tree._freeze({}), ())


if __name__ == "__main__":
  unittest.main()
