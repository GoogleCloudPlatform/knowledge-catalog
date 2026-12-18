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

"""What the tests of the BI profiles share."""

from collections.abc import Mapping, Sequence
import copy
import dataclasses
import json
import pathlib
import tempfile
from typing import Any

from kc_connector.core import extraction
from kc_connector.core import gcp
from kc_connector.core import run as run_lib
from tests import testing_support

PROPERTIES = "dataplex-connector-types.global.source-metadata"
CHART = "dataplex-connector-types.global.chart"
DATASET_MODEL = "dataplex-connector-types.global.dataset-model"
CERTIFICATION = "dataplex-connector-types.global.source-certification"
TAGS = "dataplex-connector-types.global.business-tags"
CONTACTS = "dataplex-types.global.contacts"
SCHEMA = "dataplex-types.global.schema"


@dataclasses.dataclass(frozen=True)
class Result:
  """What one run of the connector gave.

  Attributes:
    entries: The entries of the import file by entry ID.
    links: The entry links, each as the entry IDs of its source and its target.
    written: The import file.
    lines: The progress lines.
    recipes: The recipes that the extractor got.
  """

  entries: Mapping[str, Mapping[str, Any]]
  links: Sequence[tuple[str, str]]
  written: bytes
  lines: Sequence[str]
  recipes: Sequence[Mapping[str, Any]]

  def aspects(self, entry_id: str) -> Mapping[str, Any]:
    """Returns the data of the aspects of an entry by aspect key."""
    return {
        key: aspect["data"]
        for key, aspect in self.entries[entry_id]["aspects"].items()
    }


def run(
    recipe: Mapping[str, Any],
    records: Sequence[Mapping[str, Any]],
    *,
    warnings: Sequence[extraction.LogEntry] = (),
) -> Result:
  """Runs the connector on the records of an extraction, without an import.

  Args:
    recipe: The recipe.
    records: The extractor's output.
    warnings: The warnings that the extractor reports.

  Returns:
    What the run wrote.
  """
  source_type = recipe["source"]["type"]
  with tempfile.TemporaryDirectory() as folder:
    output = pathlib.Path(folder) / "kc_import.jsonl"
    lines: list[str] = []
    datahub = testing_support.FakeDatahub(records, warnings=warnings)
    run_lib.run(
        run_lib.Options(
            recipe=pathlib.Path("recipe.yaml"),
            entry_group=gcp.EntryGroup(
                testing_support.PROJECT, "us-central1", f"bi-{source_type}"
            ),
            output=output,
        ),
        testing_support.environment(
            copy.deepcopy(dict(recipe)),
            datahub,
            testing_support.google_cloud(),
            lines,
        ),
    )
    entries = {}
    links = []
    for line in output.read_text(encoding="utf-8").splitlines():
      item = json.loads(line)
      if "entry" in item:
        entry = item["entry"]
        entries[_entry_id(entry["name"])] = entry
      else:
        source, target = item["entryLink"]["entryReferences"]
        links.append((_entry_id(source["name"]), _entry_id(target["name"])))
    return Result(entries, links, output.read_bytes(), lines, datahub.recipes)


def aspect(
    records: Sequence[Mapping[str, Any]], urn: str, name: str
) -> dict[str, Any]:
  """Returns an aspect of a recorded entity, to change it in a test.

  Args:
    records: The records, each one aspect of one entity.
    urn: URN of the entity.
    name: Name of the aspect.
  """
  for record in records:
    if record.get("entityUrn") == urn and record.get("aspectName") == name:
      return record["aspect"]["json"]
  raise AssertionError((urn, name))


def without(
    records: Sequence[Mapping[str, Any]], urn: str, name: str | None = None
) -> list[Mapping[str, Any]]:
  """Returns the records without an entity, or without one of its aspects."""
  return [
      record
      for record in records
      if record.get("entityUrn") != urn
      or (name is not None and record.get("aspectName") != name)
  ]


def parent(entry: Mapping[str, Any]) -> str | None:
  """Returns the entry ID of the parent of an entry, or None if it has none."""
  parent_entry = entry.get("parentEntry")
  return _entry_id(parent_entry) if isinstance(parent_entry, str) else None


def ancestors(entry: Mapping[str, Any]) -> list[str]:
  """Returns the entry IDs of the ancestors of an entry, nearest first."""
  return [
      _entry_id(ancestor["name"])
      for ancestor in entry["entrySource"]["ancestors"]
  ]


def _entry_id(name: str) -> str:
  return name.split("/entries/", 1)[1]
