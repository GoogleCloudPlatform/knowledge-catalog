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

"""The two ways a run ends early, and a helper for their messages."""

from collections.abc import Sequence

# How many lines of one kind a message lists before it gives a count.
_MAX_LISTED = 20


class RefusalError(Exception):
  """A check refused the run, or a step of the run failed.

  Up to the written import file, this means that nothing was written, uploaded
  or imported. A failed upload and a failed start of the import job are
  reported in the same way; their messages say what was done before.

  Attributes:
    details: Lines that belong to the refusal (the entries to be deleted, the
      supported sources). They are printed before the refusal itself.
  """

  def __init__(self, message: str, details: Sequence[str] = ()):
    """Initializes the instance.

    Args:
      message: What was refused, why, and what to do about it.
      details: Lines to print before the message.
    """
    super().__init__(message)
    self.details = tuple(details)


class UsageError(Exception):
  """The command line cannot be used as it is."""


def listed(lines: Sequence[str]) -> Sequence[str]:
  """Returns the first lines, then the number of the rest.

  Args:
    lines: The lines of one kind, for example the entries to be deleted.
  """
  if len(lines) <= _MAX_LISTED:
    return list(lines)
  return [*lines[:_MAX_LISTED], f"... and {len(lines) - _MAX_LISTED} more"]
