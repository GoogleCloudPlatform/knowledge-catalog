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

"""One run of the connector, step by step.

The steps, in this order. A refusal at any step ends the run, and nothing is
uploaded or imported before the last step.

  1. Read the recipe, choose the source profile and check the recipe.
  2. Read the target: look up the project number and list the entries of the
     entry group. This comes before the extraction, so that a mistyped name
     or a missing permission does not cost a long extraction.
  3. Run DataHub's extraction and read its failures and warnings.
  4. Convert DataHub's output with the profile and check the result.
  5. Build the import items and check Knowledge Catalog's limits.
  6. Check which entries the import would delete.
  7. Write the import file.
  8. Upload the file and start the import job, as far as the flags say.
"""

from collections.abc import Callable, Mapping, MutableSequence, Sequence
import dataclasses
import datetime
import json
import os
import pathlib
import tempfile
from typing import Any

from kc_connector.core import convert
from kc_connector.core import entities
from kc_connector.core import errors
from kc_connector.core import extraction as extraction_lib
from kc_connector.core import gcp
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import output as output_lib
from kc_connector.core import publish
from kc_connector.core import recipe as recipe_lib
from kc_connector.core import redaction
from kc_connector.core import schema_tree
from kc_connector.core import target as target_lib
from kc_connector.core import urls

Say = Callable[[str], None]


@dataclasses.dataclass(frozen=True)
class Options:
  """What the command line says.

  Attributes:
    recipe: The recipe file.
    entry_group: The target entry group.
    bucket: Name of the bucket for the upload. None: do not upload.
    start_import: Whether to start the import job after the upload.
    output: Path of the import file. None: named after the extraction.
    max_delete_percent: The share of existing entries that the import may
      delete.
    allow_empty: Accept a result with no objects below the top level.
    keep_extractor_output: Keep a sanitized copy of the extractor's JSON output
      next to the import file with owner-only permissions.
  """

  recipe: pathlib.Path
  entry_group: gcp.EntryGroup
  bucket: str | None = None
  start_import: bool = True
  output: pathlib.Path | None = None
  max_delete_percent: float = target_lib.DEFAULT_MAX_DELETE_PERCENT
  allow_empty: bool = False
  keep_extractor_output: bool = False


@dataclasses.dataclass(frozen=True)
class Environment:
  """What a run uses of the world outside. Tests replace the parts.

  Attributes:
    load_recipe: Reads the recipe file.
    extract: Runs DataHub with a recipe and writes its output to a path.
    client: Sends the requests to Google Cloud.
    profiles: The source profiles by source type.
    now: Returns the current time in UTC.
    say: Prints one progress line.
  """

  load_recipe: Callable[[pathlib.Path], Mapping[str, Any]]
  extract: Callable[
      [Mapping[str, Any], pathlib.Path, Sequence[str]],
      extraction_lib.Extraction,
  ]
  client: gcp.Client
  profiles: Mapping[str, model.Profile]
  now: Callable[[], datetime.datetime]
  say: Say


def run(
    options: Options,
    environment: Environment,
    *,
    secrets_out: MutableSequence[str] | None = None,
) -> None:
  """Runs the connector once.

  Args:
    options: What the command line says.
    environment: What the run uses of the world outside.
    secrets_out: Optional sequence populated in place with recipe secret texts
      as soon as the recipe is loaded, so a caller can redact an unexpected
      failure's traceback. None: do not export secrets.

  Raises:
    errors.RefusalError: A check refused the run, or a step failed.
  """
  say = environment.say
  started = environment.now()
  if secrets_out is not None:
    secrets_out.clear()
  # The path of the import file. Without --output it is known only after the
  # extraction.
  path = options.output
  written = False
  try:
    if path is None:
      _check_default_folder()
    else:
      _check_output_path(path)
    recipe, checked, secrets = _read_recipe(options, environment, secrets_out)
    profile = checked.profile
    target, existing = _read_target(options, environment, checked)
    with tempfile.TemporaryDirectory(prefix="kc-connector-") as work_folder:
      datahub_file = pathlib.Path(work_folder) / "extractor_output.json"
      datahub_output = _extract(
          environment, recipe, profile, secrets, datahub_file
      )
      items = _convert(options, say, checked, datahub_output, target)
      _check_deletions(options, say, existing, items)
      if path is None:
        path = _default_path(datahub_output)
        _check_output_path(path)
      output_lib.write(path, [import_items.dumps(item) for item in items])
      written = True
      say(f"wrote the import file {path} ({_counted(items)})")
      if options.keep_extractor_output:
        _keep_datahub_output(datahub_file, path, secrets, say)
  except BaseException:
    # Also for an interrupt and for an error that is not a refusal.
    if path is not None and not written and path.is_file():
      say(
          f"warning: {path} is from an earlier run. It was not replaced; do"
          " not import it."
      )
    raise
  plan = publish.Plan(
      source_type=profile.source_type,
      key=checked.key,
      entry_group=options.entry_group,
      target=target,
      entry_types=import_items.entry_type_names(
          profile.category, target, levels=profile.levels
      ),
      aspect_types=import_items.aspect_type_names(
          profile.category, target, levels=profile.levels
      ),
      import_file=path,
      started=started,
      entry_link_types=import_items.entry_link_type_names(
          profile.category, target
      ),
  )
  publish.publish(
      environment.client, plan, options.bucket, options.start_import, say
  )


def _counted(items: Sequence[import_items.Json]) -> str:
  """Says how many entries, and entry links if any, the import items are."""
  entries = sum(1 for item in items if import_items.is_entry(item))
  links = len(items) - entries
  if not links:
    return f"{entries} entries"
  return f"{entries} entries, {links} entry links"


def _check_output_path(path: pathlib.Path) -> None:
  """Refuses a path at which the import file cannot be written.

  For --output this runs before the extraction, so that a wrong path does not
  cost a long extraction.

  Args:
    path: Where the import file is to go.

  Raises:
    errors.RefusalError: The path is a folder, or its folder cannot be
      written to.
  """
  if not path.name or path.is_dir():
    raise errors.RefusalError(
        f"The import file cannot be written to {str(path)!r}: it is a"
        " folder. Pass --output with the path of a file."
    )
  folder = path.parent
  while not folder.exists() and folder != folder.parent:
    folder = folder.parent
  if not folder.is_dir() or not os.access(folder, os.W_OK | os.X_OK):
    raise errors.RefusalError(
        f"The import file cannot be written to {str(path)!r}:"
        f" {str(folder)!r} is not a folder that you may write to."
    )


def _check_default_folder() -> None:
  """Refuses a run without --output if the import file cannot be written.

  The name of the file is known only after the extraction. Its folder, the
  current one, is checked before, so that it does not cost a long extraction.

  Raises:
    errors.RefusalError: The current folder cannot be written to.
  """
  if not os.access(os.curdir, os.W_OK | os.X_OK):
    raise errors.RefusalError(
        "The import file cannot be written: without --output it goes to the"
        " current folder, which is not a folder that you may write to. Pass"
        " --output with a path, or run the command in another folder."
    )


def _read_recipe(
    options: Options,
    environment: Environment,
    secrets_out: MutableSequence[str] | None = None,
) -> tuple[Mapping[str, Any], recipe_lib.CheckedRecipe, Sequence[str]]:
  """Reads the recipe, chooses the profile and checks the recipe (step 1)."""
  environment.say(f"reading the recipe {options.recipe}")
  recipe = environment.load_recipe(options.recipe)
  if secrets_out is not None:
    secrets_out.clear()
    secrets_out.extend(redaction.all_recipe_secrets(recipe))
  checked = recipe_lib.check(recipe, environment.profiles)
  secrets = redaction.secret_texts(recipe, checked.profile)
  if secrets_out is not None:
    secrets_out.clear()
    secrets_out.extend(secrets)
  environment.say(
      f"recipe: source {checked.profile.source_type},"
      f" {checked.profile.key_setting} {checked.key}"
  )
  return recipe, checked, secrets


def _read_target(
    options: Options,
    environment: Environment,
    checked: recipe_lib.CheckedRecipe,
) -> tuple[import_items.Target, Sequence[target_lib.ExistingEntry]]:
  """Reads the target entry group and checks whose it is (step 2)."""
  group = options.entry_group
  environment.say(f"reading the target entry group {group.name}")
  target = import_items.Target(
      project_number=gcp.project_number(environment.client, group.project),
      location=group.location,
      entry_group=group.entry_group,
      project_id=group.project,
  )
  existing = target_lib.existing_entries(
      gcp.list_entries(environment.client, group),
      checked.profile.category,
      levels=checked.profile.levels,
  )
  target_lib.check_ownership(existing, checked.profile, checked.key)
  environment.say(
      f"target: {len(existing)} existing entries of the import job's entry"
      " types; none is of another source instance"
  )
  return target, existing


def _extract(
    environment: Environment,
    recipe: Mapping[str, Any],
    profile: model.Profile,
    secrets: Sequence[str],
    datahub_file: pathlib.Path,
) -> entities.DatahubOutput:
  """Runs DataHub and checks its report and its file (step 3)."""
  say = environment.say
  say("running the extraction")
  try:
    extraction = environment.extract(
        recipe_lib.for_extractor(recipe, profile), datahub_file, secrets
    )
  except errors.RefusalError as e:
    # The refusal quotes DataHub's error.
    raise _redacted_refusal(e, secrets) from None
  extraction = _without_secrets(extraction, secrets)
  try:
    warning_lines = extraction_lib.check(extraction, profile.normal_warnings)
  except errors.RefusalError as e:
    raise _redacted_refusal(e, secrets) from None
  for line in warning_lines:
    say(redaction.redact(line, secrets))
  datahub_output = entities.read(datahub_file)
  if datahub_output.records != extraction.records_written:
    raise errors.RefusalError(
        f"The extractor says it wrote {extraction.records_written} records,"
        f" and its file holds {datahub_output.records}. The file is not"
        " complete. Run the command again."
    )
  say(
      f"extraction: {datahub_output.records} records for"
      f" {len(datahub_output.entities)} entities, no failure"
  )
  return datahub_output


def _redacted_refusal(
    error: errors.RefusalError, secrets: Sequence[str]
) -> errors.RefusalError:
  """Returns `error` with recipe secret texts masked in message and details."""
  return errors.RefusalError(
      redaction.redact(str(error), secrets),
      [redaction.redact(line, secrets) for line in error.details],
  )


def _without_secrets(
    extraction: extraction_lib.Extraction, secrets: Sequence[str]
) -> extraction_lib.Extraction:
  """Returns DataHub's report with the recipe's other values replaced.

  Failure titles, messages, and contexts, warning contexts, and what the file
  sink reports are redacted here. Warning titles and messages are left intact
  so `extraction_lib.check` can match known normal warnings verbatim; `_extract`
  redacts the emitted lines and any refusal raised by `extraction_lib.check`.

  Args:
    extraction: What DataHub reported.
    secrets: The texts that must not be printed.
  """

  def redact_entry(
      entry: extraction_lib.LogEntry, *, redact_header: bool
  ) -> extraction_lib.LogEntry:
    return dataclasses.replace(
        entry,
        title=(
            redaction.redact(entry.title, secrets)
            if redact_header and entry.title is not None
            else entry.title
        ),
        message=(
            redaction.redact(entry.message, secrets)
            if redact_header
            else entry.message
        ),
        contexts=tuple(
            redaction.redact(context, secrets) for context in entry.contexts
        ),
    )

  return dataclasses.replace(
      extraction,
      failures=tuple(
          redact_entry(entry, redact_header=True)
          for entry in extraction.failures
      ),
      warnings=tuple(
          redact_entry(entry, redact_header=False)
          for entry in extraction.warnings
      ),
      sink_failures=tuple(
          redaction.redact(text, secrets) for text in extraction.sink_failures
      ),
      sink_warnings=tuple(
          redaction.redact(text, secrets) for text in extraction.sink_warnings
      ),
  )


def _convert(
    options: Options,
    say: Say,
    checked: recipe_lib.CheckedRecipe,
    datahub_output: entities.DatahubOutput,
    target: import_items.Target,
) -> Sequence[import_items.Json]:
  """Converts DataHub's output and builds the import items (steps 4 and 5).

  Prints the count of everything that the conversion did not use; nothing is
  left out silently.

  Args:
    options: What the command line says.
    say: Prints one progress line.
    checked: The checked recipe.
    datahub_output: DataHub's output.
    target: Where the entries go.

  Returns:
    The import items, in the order they are written.
  """
  converted = convert.convert(
      checked.profile,
      checked.key,
      checked.settings,
      datahub_output,
      options.allow_empty,
  )
  if not converted.objects:
    say(
        "override: --allow-empty accepts a result with no objects below the"
        " top level"
    )
  for rule, count in sorted(converted.skipped_by_rule.items()):
    say(f"left out by a rule of the profile: {count} x {rule}")
  unused = sorted(converted.unused_aspects.items())
  if unused:
    counts = ", ".join(f"{count} x {aspect}" for aspect, count in unused)
    say(f"extractor output not used: {counts}")
  if datahub_output.repeated_aspects:
    say(
        f"the extractor repeated {datahub_output.repeated_aspects} aspects;"
        " the last one of each was used"
    )
  omitted_fields = sum(
      len(obj.schema.omitted_paths)
      if obj.schema is not None
      else len(obj.omitted_schema_fields)
      for obj in converted.objects
  )
  if omitted_fields:
    say(
        "schema fields left out, because Knowledge Catalog rejects their"
        f" names or takes no more than {schema_tree.MAX_FIELDS:,} fields in"
        f" one schema: {omitted_fields}"
    )
  items = import_items.build(checked.profile, converted, target)
  without_fqn = sum(
      1
      for item in items
      if import_items.is_entry(item)
      and "fullyQualifiedName" not in item["entry"]
  )
  if without_fqn:
    say(f"fully qualified name omitted for {without_fqn} entries")
  long_descriptions = sum(
      1
      for obj in (converted.top, *converted.objects)
      if obj.description
      and import_items.description_length(obj.description)
      > import_items.MAX_DESCRIPTION_CHARS
  )
  if long_descriptions:
    if checked.profile.truncate_long_description:
      say(
          "descriptions shortened, because Knowledge Catalog takes no more"
          f" than {import_items.MAX_DESCRIPTION_CHARS:,} characters:"
          f" {long_descriptions}"
      )
    else:
      say(
          "descriptions left out, because Knowledge Catalog takes no more than"
          f" {import_items.MAX_DESCRIPTION_CHARS:,} characters:"
          f" {long_descriptions}"
      )
  say(f"conversion: {_counted(items)}")
  return items


def _check_deletions(
    options: Options,
    say: Say,
    existing: Sequence[target_lib.ExistingEntry],
    items: Sequence[import_items.Json],
) -> None:
  """Says which entries the import will delete; refuses too many (step 6)."""
  if options.max_delete_percent != target_lib.DEFAULT_MAX_DELETE_PERCENT:
    say(
        "override: --max-delete-percent sets the deletion threshold to"
        f" {options.max_delete_percent:g}%"
    )
  entry_ids = {
      import_items.entry_id_from_name(item["entry"]["name"])
      for item in items
      if import_items.is_entry(item)
  }
  for line in target_lib.check_deletions(
      existing, entry_ids, options.max_delete_percent
  ):
    say(line)


def _default_path(datahub_output: entities.DatahubOutput) -> pathlib.Path:
  """Returns the path of the import file when the user gives none."""
  if datahub_output.run_id is None or datahub_output.last_observed_ms is None:
    raise errors.RefusalError(
        "The extraction gave no records, so there is no run ID and no time"
        " to name the import file after. Pass --output with a path."
    )
  return pathlib.Path(
      output_lib.default_name(
          datahub_output.run_id, datahub_output.last_observed_ms
      )
  )


def _sanitize_extractor_value(value: Any, secrets: Sequence[str]) -> Any:
  """Sanitizes `externalUrl` credentials and redacts secrets in JSON data.

  Mutates nested dicts and lists inside `value` in place using an explicit
  stack so deeply nested payloads cannot trigger recursion errors.
  """
  if isinstance(value, str):
    return redaction.redact_traceback(value, secrets)
  if not isinstance(value, (dict, list)):
    return value
  stack: list[Any] = [value]
  while stack:
    current = stack.pop()
    if isinstance(current, dict):
      items = list(current.items())
      current.clear()
      for key, child in items:
        is_external_url = key == "externalUrl"
        safe_key = (
            redaction.redact_traceback(key, secrets)
            if isinstance(key, str)
            else key
        )
        if is_external_url and isinstance(child, str):
          cleaned = urls.sanitize_external_url(child)
          if cleaned is None:
            continue
          query_secrets = (
              text
              for text in redaction.url_query_secrets(cleaned)
              if len(text) >= 4
          )
          url_secrets = tuple(
              sorted(
                  {*secrets, *query_secrets},
                  key=lambda text: (-len(text), text),
              )
          )
          current[safe_key] = redaction.redact_traceback(cleaned, url_secrets)
        elif isinstance(child, str):
          current[safe_key] = redaction.redact_traceback(child, secrets)
        else:
          current[safe_key] = child
          if isinstance(child, (dict, list)):
            stack.append(child)
    elif isinstance(current, list):
      for idx, item in enumerate(current):
        if isinstance(item, str):
          current[idx] = redaction.redact_traceback(item, secrets)
        elif isinstance(item, (dict, list)):
          stack.append(item)
  return value


def _keep_datahub_output(
    datahub_file: pathlib.Path,
    import_file: pathlib.Path,
    secrets: Sequence[str],
    say: Say,
) -> None:
  """Keeps a sanitized copy of DataHub's output next to the import file.

  Written atomically with owner-only (`0o600`) permissions. The copy is not
  part of any check: if it cannot be made, the run goes on and says so.

  Args:
    datahub_file: The file that DataHub wrote.
    import_file: The import file, which is complete.
    secrets: Recipe secret strings to redact from the saved copy.
    say: Prints one progress line.
  """
  kept = import_file.with_suffix(".extractor.json")
  try:
    raw = json.loads(datahub_file.read_text(encoding="utf-8"))
    sanitized = _sanitize_extractor_value(raw, secrets)
    output_lib.write_text(kept, json.dumps(sanitized, ensure_ascii=False))
  except (OSError, ValueError, UnicodeEncodeError) as e:
    reason = redaction.redact_traceback(str(e), secrets)
    say(
        f"warning: the extractor's output could not be kept as {kept}"
        f" ({reason})"
    )
  else:
    say(f"kept the extractor's output as {kept}")
