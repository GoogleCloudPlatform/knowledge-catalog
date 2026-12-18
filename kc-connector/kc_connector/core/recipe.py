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

"""Checks the recipe before the extraction.

The recipe is DataHub's configuration of one run. The user writes it; the
core refuses a recipe with which the extraction could be partial without
DataHub saying so, or with which the result would not be what the import
expects. A recipe that fails a check has no override.

Messages name recipe settings and the values of the settings that a rule
names. They never print the recipe as a whole, which holds the credentials of
the source.
"""

from collections.abc import Mapping
import dataclasses
import datetime
import re
from typing import Any

from kc_connector.core import errors
from kc_connector.core import model

# Text that reads as a whole number, such as "3" or "-1".
_WHOLE_NUMBER_TEXT_RE = re.compile(r"\s*[+-]?[0-9]+\s*")


@dataclasses.dataclass(frozen=True)
class CheckedRecipe:
  """What the core keeps of a recipe that passed the checks.

  Attributes:
    profile: The profile of the recipe's source.
    key: The top-level key.
    settings: The settings that the profile reads and the recipe sets.
  """

  profile: model.Profile
  key: str
  settings: Mapping[str, Any]


def check(
    recipe: Mapping[str, Any], profiles: Mapping[str, model.Profile]
) -> CheckedRecipe:
  """Chooses the profile and checks the recipe.

  Args:
    recipe: The parsed recipe, with environment variables filled in.
    profiles: The profiles by source type.

  Returns:
    The profile, the top-level key and the settings for the profile.

  Raises:
    errors.RefusalError: There is no profile for the recipe's source, or the
      recipe fails a check.
  """
  source = recipe.get("source")
  source_type = source.get("type") if isinstance(source, dict) else None
  if not isinstance(source_type, str) or source_type not in profiles:
    raise errors.RefusalError(
        f"The recipe's source.type is {source_type!r}, and there is no"
        " connector for it. Use a recipe for one of the supported sources.",
        [f"supported source: {name}" for name in sorted(profiles)],
    )
  profile = profiles[source_type]
  config = source.get("config")
  if not isinstance(config, dict):
    raise errors.RefusalError("The recipe has no source.config block.")
  _check_run_settings(recipe, config)
  key = _checked_key(profile, config)
  for rule in profile.recipe_rules:
    _check_rule(rule, config)
  settings: dict[str, Any] = {}
  for name in profile.recipe_settings:
    found, value = _lookup(config, name)
    if found:
      settings[name] = value
  return CheckedRecipe(profile, key, settings)


def for_extractor(
    recipe: Mapping[str, Any], profile: model.Profile
) -> Mapping[str, Any]:
  """Returns the recipe as the extractor gets it.

  Args:
    recipe: The checked recipe.
    profile: The profile of the recipe's source.

  Returns:
    The recipe itself if the extractor accepts every setting in `source.config`.
    Otherwise a copy without `profile.connector_only_settings` (and without
    `profile.key_setting` when `not profile.extractor_takes_key`), which the
    extractor would refuse or ignore.
  """
  strip = set(profile.connector_only_settings)
  if not profile.extractor_takes_key:
    strip.add(profile.key_setting)
  if not strip:
    return recipe
  source = dict(recipe["source"])
  source["config"] = {
      name: value
      for name, value in source["config"].items()
      if name not in strip
  }
  return {**recipe, "source": source}


def _check_run_settings(
    recipe: Mapping[str, Any], config: Mapping[str, Any]
) -> None:
  """Checks the settings that matter for every source."""
  if recipe.get("sink") is not None:
    raise errors.RefusalError(
        "The recipe has a sink block. The connector sets where the extractor"
        " writes; remove the block."
    )
  if recipe.get("transformers"):
    raise errors.RefusalError(
        "The recipe has a transformers block. A transformer that fails drops"
        " records without any error from the extractor, and the import would"
        " delete the entries of those records. Remove the block."
    )
  for block in ("datahub_api", "reporting"):
    if recipe.get(block):
      raise errors.RefusalError(
          f"The recipe has a {block} block. The connector needs no server"
          " for the extractor and sends nothing to one. Remove the block."
      )
  # Only the YAML values `true` and `false` count below. DataHub also reads
  # other values, such as the string "true", as booleans.
  flags = recipe.get("flags")
  if isinstance(flags, dict) and "set_system_metadata" in flags:
    if flags["set_system_metadata"] is not True:  # pylint: disable=g-bool-id-comparison
      raise errors.RefusalError(
          "The recipe sets flags.set_system_metadata to something other than"
          " true. The connector needs the run ID and the time that the"
          " extractor writes into every record. Remove the setting."
      )
  stateful = config.get("stateful_ingestion")
  if isinstance(stateful, dict) and "enabled" in stateful:
    if stateful["enabled"] is not False:  # pylint: disable=g-bool-id-comparison
      raise errors.RefusalError(
          "The recipe sets source.config.stateful_ingestion.enabled to"
          " something other than false. There is no server that keeps such"
          " a state; the import job handles deletions. Set it to false or"
          " remove the block."
      )


def _checked_key(profile: model.Profile, config: Mapping[str, Any]) -> str:
  """Returns the top-level key if the recipe sets a valid one."""
  setting = f"source.config.{profile.key_setting}"
  pattern = profile.category.key_pattern
  key = config.get(profile.key_setting)
  if profile.key_setting in config and not isinstance(key, str):
    raise errors.RefusalError(
        f"The recipe's {setting} must be text, and {_not_text(key)} It names"
        " the source instance and is part of every entry ID. Set it to a"
        f" name that matches {pattern.pattern}."
    )
  if not key:
    raise errors.RefusalError(
        f"The recipe does not set {setting}. It names the source instance"
        " and is part of every entry ID, so it has no default. Set it to a"
        f" name that matches {pattern.pattern}."
    )
  if not pattern.fullmatch(key):
    raise errors.RefusalError(
        f"The recipe's {setting} is {key!r}, which does not match"
        f" {pattern.pattern}. The name is part of every entry ID and is"
        " never rewritten. Choose a name that matches."
    )
  return key


def _not_text(value: Any) -> str:
  """Says what a value of the recipe is that is not text.

  The value is not shown as text to copy. YAML reads `010` as 8 and `yes` as
  true, so what it read is not what the recipe says.

  Args:
    value: The value as YAML read it.

  Returns:
    A sentence that says what YAML read and, where quotes make the value
    text, to put it in quotes.
  """
  if value is None:
    return "it has no value (YAML also reads null as no value)."
  # A boolean is also an integer in Python, and a time is also a date.
  if isinstance(value, bool):
    read_as = f"a boolean ({str(value).lower()})"
  elif isinstance(value, (int, float)):
    read_as = f"a number ({value})"
  elif isinstance(value, datetime.date):
    read_as = f"a date ({value})"
  else:
    return f"it is of the type {type(value).__name__}."
  return f"YAML reads it as {read_as}. Put the value in quotes."


def _lookup(config: Mapping[str, Any], setting: str) -> tuple[bool, Any]:
  """Looks up a flat or dot-separated setting path in `source.config`."""
  if setting in config:
    return True, config[setting]
  current: Any = config
  for part in setting.split("."):
    if not isinstance(current, Mapping) or part not in current:
      return False, None
    current = current[part]
  return True, current


def _check_rule(rule: model.RecipeRule, config: Mapping[str, Any]) -> None:
  """Refuses a recipe whose setting has a value the rule does not allow."""
  setting = f"source.config.{rule.setting}"
  found, value = _lookup(config, rule.setting)
  if not found:
    if rule.required:
      raise errors.RefusalError(
          f"The recipe does not set {setting} ({rule.reason})."
          f" {_accepted(rule)}"
      )
    return
  if _passes(rule, value):
    return
  if rule.accepts_no_value:
    # The message does not show the value: no other value would pass.
    raise errors.RefusalError(
        f"The recipe sets {setting} ({rule.reason}). Remove the setting."
    )
  hint = ""
  if _passes_without_quotes(rule, value):
    # DataHub's loader was seen, in version 1.7.0.17, to read `${DEPTH}` with
    # DEPTH=3 as the text "3", with and without quotes around it in the recipe.
    hint = (
        " The value is text, not a number. Write the number in the recipe"
        " itself, without quotes. A value filled in from an environment"
        " variable (${NAME}) is read as text too."
    )
  raise errors.RefusalError(
      f"The recipe's {setting} is {value!r} ({rule.reason})."
      f" {_accepted(rule)}{hint}"
  )


def _passes(rule: model.RecipeRule, value: Any) -> bool:
  """Returns whether a rule accepts a value."""
  # `1 == True` in Python; a rule must not accept one for the other.
  if any(value == a and type(value) is type(a) for a in rule.allowed):
    return True
  return (
      rule.minimum is not None
      and model.is_whole_number(value)
      and value >= rule.minimum
  )


def _passes_without_quotes(rule: model.RecipeRule, value: Any) -> bool:
  """Returns whether a refused value is text that would pass as a number.

  Args:
    rule: The rule that refused the value.
    value: The value as YAML read it.
  """
  if not isinstance(value, str) or not _WHOLE_NUMBER_TEXT_RE.fullmatch(value):
    return False
  try:
    number = int(value)
  except ValueError:
    # Python refuses to convert text of several thousand digits.
    return False
  return _passes(rule, number)


def _accepted(rule: model.RecipeRule) -> str:
  """Says what to set the setting of a rule to, as a sentence."""
  allowed = ", ".join(repr(value) for value in rule.allowed)
  if rule.minimum is None:
    return f"Set it to one of: {allowed}."
  at_least = f"a whole number that is {rule.minimum} or more"
  if not rule.allowed:
    return f"Set it to {at_least}."
  return f"Set it to one of: {allowed}, or to {at_least}."
