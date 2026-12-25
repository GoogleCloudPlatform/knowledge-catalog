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

"""Writes the import file.

The file is written under a temporary name and renamed when it is complete. A
file that was cut off would be a valid, smaller import file, and the import
would delete the entries that are missing from it.
"""

from collections.abc import Iterable
import datetime
import os
import pathlib
import re
import tempfile

from kc_connector.core import errors

_UNSAFE_IN_FILE_NAME = re.compile(r"[^A-Za-z0-9._-]")


def extraction_time(last_observed_ms: int) -> str:
  """Formats the time of an extraction for a file name, in UTC.

  Args:
    last_observed_ms: The latest time that DataHub's records carry, in
      milliseconds since 1970.

  Returns:
    The time as `YYYY-MM-DD_HH-MM-SS`.
  """
  moment = datetime.datetime.fromtimestamp(
      last_observed_ms // 1000, tz=datetime.timezone.utc
  )
  return moment.strftime("%Y-%m-%d_%H-%M-%S")


def default_name(run_id: str, last_observed_ms: int) -> str:
  """Returns the name of the import file when the user gives none.

  The name carries the time of the extraction, so a new run does not land on
  the name of an older import file.

  Args:
    run_id: The run ID that DataHub's records carry.
    last_observed_ms: The latest time that DataHub's records carry.
  """
  safe_run_id = _UNSAFE_IN_FILE_NAME.sub("_", run_id)
  return f"kc_import_{safe_run_id}_{extraction_time(last_observed_ms)}.jsonl"


def write_text(path: pathlib.Path, content: str) -> None:
  """Writes UTF-8 text atomically with owner-only (`0o600`) permissions.

  Args:
    path: Destination file path. Replaces any existing file atomically.
    content: Complete text to write.

  Raises:
    OSError: The file could not be written.
    UnicodeEncodeError: `content` is not valid UTF-8 text.
  """
  temporary = None
  try:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        mode="w",
        encoding="utf-8",
        newline="\n",
        dir=path.parent,
        prefix=f".{path.name}.",
        suffix=".tmp",
        delete=False,
    ) as f:
      temporary = pathlib.Path(f.name)
      f.write(content)
      f.flush()
      os.fsync(f.fileno())
    os.replace(temporary, path)
    temporary = None
  finally:
    if temporary is not None:
      temporary.unlink(missing_ok=True)


def write(path: pathlib.Path, lines: Iterable[str]) -> None:
  """Writes the lines to a file that appears only when it is complete.

  Args:
    path: Where the file goes. A file that is there is replaced.
    lines: The lines, without line ends.

  Raises:
    errors.RefusalError: The file could not be written.
  """
  temporary = None
  try:
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        mode="w",
        encoding="utf-8",
        newline="\n",
        dir=path.parent,
        prefix=f".{path.name}.",
        suffix=".tmp",
        delete=False,
    ) as f:
      temporary = pathlib.Path(f.name)
      for line in lines:
        f.write(line + "\n")
      f.flush()
      os.fsync(f.fileno())
    os.replace(temporary, path)
    temporary = None
  except (OSError, UnicodeEncodeError) as e:
    raise errors.RefusalError(
        f"The import file {str(path)!r} could not be written ({e}). Check the"
        " folder and the free space, or pass --output with another path."
    ) from e
  finally:
    # Also after an interrupt: no part of a file is left behind.
    if temporary is not None:
      temporary.unlink(missing_ok=True)
