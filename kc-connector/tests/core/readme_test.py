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

"""Tests that the README matches the command line and the sources."""

import contextlib
import io
import pathlib
import re
import tomllib
import unittest

from kc_connector import profiles
from kc_connector.core import cli
from kc_connector.core import datahub_runner
from kc_connector.core import gcp

_PROJECT = pathlib.Path(__file__).resolve().parents[2]
_README = (_PROJECT / "README.md").read_text(encoding="utf-8")
_PYPROJECT = tomllib.loads(
    (_PROJECT / "pyproject.toml").read_text(encoding="utf-8")
)


def _markdown_section(markdown: str, heading: str) -> str:
  """Returns the body of the named heading up to the next heading of >= level."""
  level = len(heading) - len(heading.lstrip("#"))
  lines = markdown.splitlines()
  start = None
  for idx, line in enumerate(lines):
    if line.strip() == heading:
      start = idx + 1
      break
  if start is None:
    raise AssertionError(f"Heading not found in README.md: {heading!r}")
  end = len(lines)
  for idx in range(start, len(lines)):
    stripped = lines[idx].lstrip()
    if stripped.startswith("#"):
      next_level = len(stripped) - len(stripped.lstrip("#"))
      if next_level <= level:
        end = idx
        break
  return "\n".join(lines[start:end])


class ReadmeTest(unittest.TestCase):

  def test_readme_names_the_pinned_datahub_version(self):
    self.assertIn(f"`acryl-datahub` {datahub_runner.DATAHUB_VERSION}", _README)

  def test_readme_names_the_minimum_python_version_from_pyproject(self):
    requires_python = _PYPROJECT["project"]["requires-python"]
    match = re.fullmatch(r">=(\d+\.\d+)", requires_python)
    self.assertIsNotNone(match, requires_python)
    self.assertIn(f"Python {match.group(1)} or later", _README)

  def test_readme_lists_every_oauth_scope_requested_by_gcp_client(self):
    before_you_begin = _markdown_section(_README, "## Before you begin")
    for scope in gcp._SCOPES:  # pylint: disable=protected-access
      with self.subTest(scope=scope):
        self.assertIn(f"`{scope}`", before_you_begin)

  def test_table_of_flags_has_exactly_the_flags_of_the_run(self):
    stdout = io.StringIO()

    with contextlib.redirect_stdout(stdout):
      status = cli.main(["run", "--help"])

    self.assertEqual(status, 0)
    # Scope to the options block of `run --help`, excluding the epilog.
    help_text = stdout.getvalue()
    options_match = re.search(
        r"^options:\n(.*?)(?:\n\n|\Z)", help_text, re.MULTILINE | re.DOTALL
    )
    self.assertIsNotNone(options_match)
    flag = r"(?<![\w-])--[a-z][a-z-]*"
    in_help = set(re.findall(flag, options_match.group(1)))

    flags_section = _markdown_section(_README, "### Flags")
    in_table = set()
    for line in flags_section.splitlines():
      if line.startswith("| `--"):
        # The first column of the table of flags.
        in_table.update(re.findall(flag, line.split("|")[1]))
    self.assertIn("--max-delete-percent", in_help)
    self.assertEqual(in_table, in_help)

  def test_readme_links_exactly_the_registered_sources_and_docs(self):
    registered = set(profiles.by_source_type())
    docs_dir = _PROJECT / "docs"
    doc_stems = {path.stem for path in docs_dir.glob("*.md")}
    self.assertEqual(doc_stems, registered)

    sources_section = _markdown_section(_README, "## Supported sources")
    table_sources = set()
    for line in sources_section.splitlines():
      match = re.match(r"^\|\s*`([^`]+)`\s*\|.*\(docs/([^)]+)\.md\)", line)
      if match:
        self.assertEqual(match.group(1), match.group(2))
        table_sources.add(match.group(1))
    self.assertEqual(table_sources, registered)

  def test_readme_names_a_source_only_in_the_table_of_sources(self):
    source_types = sorted(profiles.by_source_type())
    links = [f"(docs/{source_type}.md)" for source_type in source_types]
    # Everything but the rows of the table of sources.
    rest = "\n".join(
        line
        for line in _README.splitlines()
        if not (line.startswith("| ") and any(link in line for link in links))
    ).lower()

    # "sync mode" is a Knowledge Catalog term, not the Mode source.
    rest = re.sub(r"\bsync mode\b", "", rest)
    for source_type in source_types:
      with self.subTest(source_type=source_type):
        # As a word of its own: `mode` is not in `model.py`.
        self.assertNotRegex(
            rest, rf"(?<![\w-]){re.escape(source_type)}(?![\w-])"
        )

  def test_readme_names_datahub_only_in_extractor_section(self):
    extractor = _markdown_section(_README, "## Extractor")
    self.assertIn("datahub", extractor.lower())
    without_extractor = _README.replace(extractor, "")
    self.assertNotIn("datahub", without_extractor.lower())


if __name__ == "__main__":
  unittest.main()
