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

"""Reads the file that DataHub's file sink wrote.

The file is a JSON array of records. A record has one of two forms. The first
is one aspect of one entity:

  {"entityType": "dataset", "entityUrn": "urn:li:dataset:(...)",
   "changeType": "UPSERT", "aspectName": "datasetProperties",
   "aspect": {"json": {...}},
   "systemMetadata": {"runId": "...", "lastObserved": 1793953256466}}

With the change type `PATCH`, `aspect.json` is a list of JSON Patch operations
on the aspect instead of the aspect. There is no server that holds the aspect,
so the operations are applied to the aspect as the file has given it so far,
or to an empty one. Only `add`, `replace` and `remove` of a member of an
object are read.

The second form is older, and some of DataHub's sources still write it: one
entity with several aspects, each named by its class.

  {"proposedSnapshot": {"com.linkedin.pegasus2avro.metadata.snapshot
   .ChartSnapshot": {"urn": "urn:li:chart:(...)", "aspects": [
   {"com.linkedin.pegasus2avro.chart.ChartInfo": {...}}]}},
   "systemMetadata": {"runId": "...", "lastObserved": 1793953256466}}

An aspect of this form gets the name that the first form uses for it: the name
of its class with a lowercase first letter, `chartInfo`. Its content is as
DataHub writes it in this form, which differs from the first form where a value
is one of several types.

A record of any other form is a refusal. The core does not guess what a record
it cannot read would have said.
"""

from collections.abc import Sequence
import copy
import dataclasses
import json
import pathlib
import re
from typing import Any

from kc_connector.core import errors
from kc_connector.core import model

# The last millisecond of the year 9999, in milliseconds since 1970.
_MAX_TIME_MS = 253402300799999
_SNAPSHOT = "proposedSnapshot"
_URN_RE = re.compile(r"urn:li:([A-Za-z]+):.+", re.DOTALL)
# A tuple: the operation of a record may be a value that cannot be hashed.
_PATCH_OPERATIONS = ("add", "replace", "remove")


@dataclasses.dataclass(frozen=True)
class DatahubOutput:
  """The entities of one extraction.

  Attributes:
    entities: The entities, in the order DataHub first names them.
    records: Number of records in the file.
    repeated_aspects: Number of times that a record gives, as a whole, an aspect
      of an entity that the file has given before. The last one is used. A patch
      changes an aspect and is not counted.
    run_id: The run ID that the records carry. None if there are no records.
    last_observed_ms: The latest time that the records carry, in milliseconds
      since 1970 (UTC). None if there are no records.
  """

  entities: tuple[model.Entity, ...]
  records: int
  repeated_aspects: int
  run_id: str | None
  last_observed_ms: int | None


@dataclasses.dataclass(frozen=True)
class _Content:
  """An aspect that a record gives as a whole."""

  name: str
  content: model.Aspect


@dataclasses.dataclass(frozen=True)
class _Patch:
  """The JSON Patch operations that a record gives for an aspect."""

  name: str
  operations: Sequence[Any]


def read(path: pathlib.Path) -> DatahubOutput:
  """Reads DataHub's output file.

  Args:
    path: The file that the file sink wrote in this run.

  Returns:
    The entities in the file.

  Raises:
    errors.RefusalError: The file cannot be read or is not what the file sink
      writes.
  """
  try:
    text = path.read_text(encoding="utf-8")
  except (OSError, UnicodeDecodeError) as e:
    raise errors.RefusalError(
        f"The extractor's output file {str(path)!r} cannot be read ({e})."
        " Run the command again."
    ) from e
  try:
    records = json.loads(text)
  except json.JSONDecodeError as e:
    raise errors.RefusalError(
        f"The extractor's output file {str(path)!r} is not valid JSON (line"
        f" {e.lineno}, column {e.colno}: {e.msg}). Run the command again."
    ) from e
  if not isinstance(records, list):
    raise errors.RefusalError(
        f"The extractor's output file {str(path)!r} is not a JSON array of"
        " records. Run the command again."
    )
  return parse(records)


def parse(records: Sequence[Any]) -> DatahubOutput:
  """Groups the records of DataHub's output by entity.

  Args:
    records: The parsed records.

  Returns:
    The entities.

  Raises:
    errors.RefusalError: A record is not one aspect of one entity, a patch of
      one, or one entity with its aspects, in the form the file sink writes. Or
      the records are from more than one run.
  """
  aspects_by_urn: dict[str, dict[str, model.Aspect]] = {}
  type_by_urn: dict[str, str] = {}
  run_ids: set[str] = set()
  last_observed_ms: int | None = None
  repeated_aspects = 0
  for position, record in enumerate(records, start=1):
    if not isinstance(record, dict):
      raise _bad_record(position, "it is not a JSON object")
    if _SNAPSHOT in record:
      urn, entity_type, updates = _snapshot_parts(record, position)
    else:
      urn, entity_type, updates = _record_parts(record, position)
    aspects = aspects_by_urn.setdefault(urn, {})
    type_by_urn.setdefault(urn, entity_type)
    for update in updates:
      if isinstance(update, _Patch):
        aspects[update.name] = _patched(
            aspects.get(update.name, {}), update.operations, position
        )
        continue
      if update.name in aspects:
        repeated_aspects += 1
      aspects[update.name] = update.content
    run_id, observed_ms = _system_metadata(record, position)
    run_ids.add(run_id)
    if last_observed_ms is None or observed_ms > last_observed_ms:
      last_observed_ms = observed_ms
  if len(run_ids) > 1:
    raise errors.RefusalError(
        "The extractor's output holds records of more than one run"
        f" ({', '.join(sorted(run_ids))}). Run the command again."
    )
  entities = tuple(
      model.Entity(urn, type_by_urn[urn], aspects)
      for urn, aspects in aspects_by_urn.items()
  )
  return DatahubOutput(
      entities=entities,
      records=len(records),
      repeated_aspects=repeated_aspects,
      run_id=next(iter(run_ids), None),
      last_observed_ms=last_observed_ms,
  )


def _record_parts(
    record: dict[str, Any], position: int
) -> tuple[str, str, list[_Content | _Patch]]:
  """Returns (entity URN, entity type, aspects) of a record of one aspect."""
  urn = record.get("entityUrn")
  entity_type = record.get("entityType")
  aspect_name = record.get("aspectName")
  for name, value in (
      ("entityUrn", urn),
      ("entityType", entity_type),
      ("aspectName", aspect_name),
  ):
    if not isinstance(value, str) or not value:
      raise _bad_record(position, f"it has no {name}")
  if not urn.startswith(f"urn:li:{entity_type}:"):
    raise _bad_record(
        position,
        f"its entityUrn is not a URN of its entityType {entity_type!r}",
    )
  change_type = record.get("changeType")
  if change_type not in ("UPSERT", "PATCH"):
    raise _bad_record(
        position, f"its changeType is {change_type!r}, not UPSERT or PATCH"
    )
  aspect = record.get("aspect")
  aspect_json = aspect.get("json") if isinstance(aspect, dict) else None
  if change_type == "PATCH":
    if not isinstance(aspect_json, list):
      raise _bad_record(position, "its patch is not a JSON array")
    return urn, entity_type, [_Patch(aspect_name, aspect_json)]
  if not isinstance(aspect_json, dict):
    raise _bad_record(position, "its aspect is not a JSON object")
  return urn, entity_type, [_Content(aspect_name, aspect_json)]


def _snapshot_parts(
    record: dict[str, Any], position: int
) -> tuple[str, str, list[_Content | _Patch]]:
  """Returns (entity URN, entity type, aspects) of a record of one entity."""
  snapshots = record[_SNAPSHOT]
  if not isinstance(snapshots, dict) or len(snapshots) != 1:
    raise _bad_record(position, "it is not the snapshot of one entity")
  (snapshot,) = snapshots.values()
  urn = snapshot.get("urn") if isinstance(snapshot, dict) else None
  match = _URN_RE.fullmatch(urn) if isinstance(urn, str) else None
  if match is None:
    raise _bad_record(position, "its snapshot has no URN of an entity")
  aspects = snapshot.get("aspects")
  if not isinstance(aspects, list):
    raise _bad_record(position, "its snapshot has no list of aspects")
  named: list[_Content | _Patch] = []
  for aspect in aspects:
    if not isinstance(aspect, dict) or len(aspect) != 1:
      raise _bad_record(position, "an aspect of its snapshot is not one aspect")
    ((class_name, content),) = aspect.items()
    name = class_name.rpartition(".")[2]
    if not name or not isinstance(content, dict):
      raise _bad_record(
          position, "an aspect of its snapshot is not a named JSON object"
      )
    named.append(_Content(name[0].lower() + name[1:], content))
  return urn, match.group(1), named


def _patched(
    aspect: model.Aspect, operations: Sequence[Any], position: int
) -> model.Aspect:
  """Returns an aspect with the operations of a patch applied.

  Args:
    aspect: The aspect as the file has given it so far; empty if it has not.
    operations: The JSON Patch operations of the record.
    position: Position of the record in the file, for a refusal.

  Raises:
    errors.RefusalError: An operation is not `add`, `replace` or `remove` of a
      member of an object.
  """
  patched = copy.deepcopy(dict(aspect))
  for operation in operations:
    kind = operation.get("op") if isinstance(operation, dict) else None
    path = operation.get("path") if isinstance(operation, dict) else None
    if (
        kind not in _PATCH_OPERATIONS
        or not isinstance(path, str)
        or not path.startswith("/")
        or (kind != "remove" and "value" not in operation)
    ):
      raise _bad_record(
          position, "its patch has an operation that the connector cannot read"
      )
    # A JSON Pointer writes `/` in a member's name as `~1` and `~` as `~0`.
    names = [
        name.replace("~1", "/").replace("~0", "~")
        for name in path[1:].split("/")
    ]
    holder = patched
    for name in names[:-1]:
      if kind == "remove" and name not in holder:
        # There is nothing to remove. The objects above the member are not
        # added for it.
        holder = None
        break
      holder = holder.setdefault(name, {})
      if not isinstance(holder, dict):
        raise _bad_record(
            position, "its patch changes a member of a value that is no object"
        )
    if holder is None:
      continue
    if kind == "remove":
      holder.pop(names[-1], None)
    else:
      # A later operation may change the value; the record must stay as it is.
      holder[names[-1]] = copy.deepcopy(operation["value"])
  return patched


def _system_metadata(record: dict[str, Any], position: int) -> tuple[str, int]:
  """Returns (run ID, time in milliseconds) of a record."""
  metadata = record.get("systemMetadata")
  run_id = metadata.get("runId") if isinstance(metadata, dict) else None
  observed_ms = (
      metadata.get("lastObserved") if isinstance(metadata, dict) else None
  )
  if not isinstance(run_id, str) or not run_id:
    raise _bad_record(position, "it has no systemMetadata.runId")
  if not isinstance(observed_ms, int) or isinstance(observed_ms, bool):
    raise _bad_record(position, "it has no systemMetadata.lastObserved")
  if not 0 <= observed_ms <= _MAX_TIME_MS:
    raise _bad_record(position, "its systemMetadata.lastObserved is no time")
  return run_id, observed_ms


def _bad_record(position: int, what: str) -> errors.RefusalError:
  return errors.RefusalError(
      f"Record {position} of the extractor's output is not what the"
      f" extractor writes for an entity or for one of its aspects: {what}. The"
      " connector"
      " was not built for such a record, so it does not guess what the"
      " record says."
  )
