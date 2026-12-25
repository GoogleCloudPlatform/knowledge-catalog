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

"""Checks on the target entry group.

The import job deletes every entry of its entry types that is in the entry
group and not in the import file. These checks say, before anything is
imported, whether the entry group belongs to this source instance and which
entries the import would delete.

The checks see the entries that the list call returned to this user before
the extraction started. Entries that Knowledge Catalog leaves out of the list,
and entries that change afterwards, are not seen.
"""

from collections.abc import Collection, Sequence
import dataclasses
from typing import Any

from kc_connector.core import errors
from kc_connector.core import import_items
from kc_connector.core import model

DEFAULT_MAX_DELETE_PERCENT = 20.0


@dataclasses.dataclass(frozen=True)
class ExistingEntry:
  """An entry of the target entry group that the import job covers.

  Attributes:
    entry_id: The entry ID.
    system: The entry's `entrySource.system`.
  """

  entry_id: str
  system: str


def existing_entries(
    entries: Sequence[Any],
    category: model.CategoryMapping,
    *,
    levels: Sequence[str] | None = None,
) -> Sequence[ExistingEntry]:
  """Picks the listed entries that are of the import job's entry types.

  Entry types are compared by their ID. A type of the same ID in another
  project counts too; the check then shows more deletions, never fewer.

  Args:
    entries: The entries of the entry group, as the API lists them.
    category: The category mapping of the source.
    levels: Level names the profile uses. None: all levels of the category.

  Returns:
    The entries that the import job could delete.

  Raises:
    errors.RefusalError: A listed entry has no name or no entry type, so the
      connector cannot tell whether the import job covers it.
    ValueError: `levels` is not a valid selection of the category's levels.
  """
  type_ids = {level.entry_type for level in category.active_levels(levels)}
  existing = []
  for entry in entries:
    name = entry.get("name") if isinstance(entry, dict) else None
    entry_type = entry.get("entryType") if isinstance(entry, dict) else None
    entry_id = (
        import_items.entry_id_from_name(name) if isinstance(name, str) else None
    )
    if entry_id is None or not isinstance(entry_type, str) or not entry_type:
      raise errors.RefusalError(
          "The list of the entry group's entries holds an entry without a"
          " usable name or entry type. The connector cannot tell whether the"
          " import would delete it. Run the command again; if it happens"
          " again, report it to the maintainers of the connector."
      )
    if entry_type.rsplit("/", 1)[-1] in type_ids:
      source = entry.get("entrySource")
      system = source.get("system") if isinstance(source, dict) else None
      existing.append(
          ExistingEntry(
              entry_id=entry_id,
              system=system if isinstance(system, str) else "",
          )
      )
  return existing


def check_ownership(
    existing: Sequence[ExistingEntry], profile: model.Profile, key: str
) -> None:
  """Refuses an entry group that holds entries of another source instance.

  Entry types are shared between connectors, so the type alone does not show
  whose an entry is. The import would delete every such entry.

  Args:
    existing: The entries that the import job covers.
    profile: The profile of the source.
    key: The top-level key of this source instance.

  Raises:
    errors.RefusalError: An entry is of another source system or of another
      top-level key.
  """
  top_id = import_items.top_entry_id(profile.category, key)
  foreign = sorted(
      entry.entry_id
      for entry in existing
      if entry.system != profile.entry_source_system
      or not (
          entry.entry_id == top_id or entry.entry_id.startswith(top_id + "/")
      )
  )
  if foreign:
    raise errors.RefusalError(
        f"The entry group holds {len(foreign)} entries that are not of"
        f" {profile.entry_source_system} instance {key!r}. The import would"
        " delete them. Use one entry group for each source instance.",
        [
            f"entry of another source instance: {entry_id}"
            for entry_id in errors.listed(foreign)
        ],
    )


def check_deletions(
    existing: Sequence[ExistingEntry],
    new_entry_ids: Collection[str],
    max_delete_percent: float,
) -> Sequence[str]:
  """Says which entries the import will delete, and refuses too many.

  Args:
    existing: The entries that the import job covers.
    new_entry_ids: The entry IDs in the new import file.
    max_delete_percent: Refuse if more than this share of the existing entries
      would be deleted.

  Returns:
    The lines to print: the entries to be deleted, and the summary.

  Raises:
    errors.RefusalError: The share of entries to be deleted is above the
      threshold.
  """
  to_delete = sorted(
      entry.entry_id
      for entry in existing
      if entry.entry_id not in new_entry_ids
  )
  if not to_delete:
    return [
        f"deletion check: the import deletes none of the {len(existing)}"
        " existing entries"
    ]
  percent = len(to_delete) * 100.0 / len(existing)
  lines = [
      f"the import will delete: {entry_id}"
      for entry_id in errors.listed(to_delete)
  ]
  summary = (
      f"the import will delete {len(to_delete)} of {len(existing)} existing"
      f" entries ({percent:.1f}%), which are not in the new import file"
  )
  if percent > max_delete_percent:
    raise errors.RefusalError(
        f"Deletion check: {summary}. That is more than"
        f" {max_delete_percent:g}%, so the extraction may be partial. Check"
        " the recipe's filters and the access to the source. If the objects"
        " were really removed at the source, pass --max-delete-percent with"
        " a higher value.",
        lines,
    )
  return [*lines, f"deletion check: {summary}"]
