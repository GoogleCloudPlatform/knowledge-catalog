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

"""Tests of the refusal and of the helper that lists lines."""

import unittest

from kc_connector.core import errors


class RefusalTest(unittest.TestCase):

  def test_refusal_carries_its_message_and_its_details(self):
    refusal = errors.RefusalError("Refused.", ["first", "second"])

    self.assertEqual(str(refusal), "Refused.")
    self.assertEqual(refusal.details, ("first", "second"))

  def test_refusal_without_details(self):
    self.assertEqual(errors.RefusalError("Refused.").details, ())


class ListedTest(unittest.TestCase):

  def test_up_to_20_lines_are_all_listed(self):
    lines = [f"line {i}" for i in range(20)]

    self.assertEqual(errors.listed(lines), lines)

  def test_more_lines_end_with_the_number_of_the_rest(self):
    lines = [f"line {i}" for i in range(25)]

    self.assertEqual(errors.listed(lines), [*lines[:20], "... and 5 more"])


if __name__ == "__main__":
  unittest.main()
