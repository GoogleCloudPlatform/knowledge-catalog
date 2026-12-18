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

"""Lays out the commands that the connector prints for the user."""

from collections.abc import Sequence


def command_lines(*parts: str) -> Sequence[str]:
  """Lays out a command with each flag on its own line.

  Args:
    *parts: The command, then its flags and arguments. Values that come from the
      user are shell-quoted by the caller.

  Returns:
    The lines, indented, with a backslash at the end of all but the last. The
    command can be pasted as it is.
  """
  lines = [f"  {parts[0]}"]
  lines.extend(f"    {part}" for part in parts[1:])
  return [line + " \\" for line in lines[:-1]] + [lines[-1]]
