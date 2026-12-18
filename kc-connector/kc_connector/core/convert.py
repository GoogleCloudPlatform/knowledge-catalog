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

"""Turns DataHub's entities into source-neutral objects, and checks them.

The profile describes the objects. This module holds the checks that are the
same for every source: that the profile accounted for every entity, that every
object belongs to the source instance of the recipe, that every parent is in
the output, and that the result is not empty.
"""

import collections
from collections.abc import Mapping, Sequence
import dataclasses
from typing import Any

from kc_connector.core import entities as entities_lib
from kc_connector.core import errors
from kc_connector.core import model

# Read by the core for every entity, whatever the profile reads.
_INSTANCE_ASPECT = "dataPlatformInstance"


@dataclasses.dataclass(frozen=True)
class Converted:
  """The objects of one source instance.

  Attributes:
    top: The top-level object. Its name is the top-level key.
    objects: The objects below the top level.
    skipped_by_rule: How many entities each rule of the profile left out.
    unused_aspects: How many times each aspect that nothing reads occurred.
    links: The references between objects, each one once, in the order the
      profile gave them.
  """

  top: model.SourceObject
  objects: tuple[model.SourceObject, ...]
  skipped_by_rule: Mapping[str, int]
  unused_aspects: Mapping[str, int]
  links: tuple[model.Link, ...] = ()


def convert(
    profile: model.Profile,
    key: str,
    settings: Mapping[str, Any],
    output: entities_lib.DatahubOutput,
    allow_empty: bool,
) -> Converted:
  """Converts DataHub's output with the profile and checks the result.

  Args:
    profile: The profile of the recipe's source.
    key: The top-level key from the recipe.
    settings: The recipe settings that the profile reads.
    output: DataHub's output.
    allow_empty: Accept a result with no objects below the top level.

  Returns:
    The objects.

  Raises:
    errors.RefusalError: The profile reported a problem, the output is not
      consistent, or the result is empty and `allow_empty` is off.
  """
  conversion = profile.convert(output.entities, settings)
  if conversion.problems:
    raise errors.RefusalError(
        f"The extractor's output has {len(conversion.problems)} entities that"
        f" the {profile.source_type} profile cannot map. The output may be"
        " from an extractor version that the profile was not built for.",
        errors.listed([
            f"{problem.urn}: {problem.message}"
            for problem in conversion.problems
        ]),
    )
  entity_by_urn = {entity.urn: entity for entity in output.entities}
  _check_accounting(conversion, entity_by_urn)
  top = profile.top_level(key, settings)
  top_updates: dict[str, Any] = {}
  if conversion.top_fqn_segments is not None:
    top_updates["fqn_segments"] = conversion.top_fqn_segments
  if conversion.top_omit_fqn is not None:
    top_updates["omit_fqn"] = conversion.top_omit_fqn
  if conversion.top_region is not None:
    top_updates["region"] = conversion.top_region
  if top_updates:
    top = dataclasses.replace(top, **top_updates)
  _check_top(profile, key, top)
  _check_instance(profile, key, output.entities)
  _check_hierarchy(profile, conversion.objects)
  _check_aspects(profile, top, conversion.objects)
  _check_keys(top, conversion.objects)
  links = _checked_links(profile, conversion)
  if (
      not any(not obj.synthetic for obj in conversion.objects)
      and not allow_empty
  ):
    raise errors.RefusalError(
        "The extractor's output has no objects below the top level."
        " Importing it would delete every entry of this source instance."
        " Check the recipe's filters and the access to the source; pass"
        " --allow-empty if the source really has no objects."
    )
  return Converted(
      top=top,
      objects=conversion.objects,
      skipped_by_rule=collections.Counter(
          skipped.rule for skipped in conversion.skipped
      ),
      unused_aspects=_unused_aspects(profile, output.entities),
      links=links,
  )


def _checked_links(
    profile: model.Profile, conversion: model.Conversion
) -> tuple[model.Link, ...]:
  """Returns the profile's links, each one once, after checking them.

  A profile leaves out a reference to an entity that is not an object of the
  run. A link that it returns is therefore between two objects, and anything
  else is an error in the profile.

  Args:
    profile: The profile of the recipe's source.
    conversion: What the profile made of the extractor's entities.

  Raises:
    errors.RefusalError: The category has no link type, or an end of a link is
      not an object of the run, or a link is from an object to itself.
  """
  object_urns = {obj.urn for obj in conversion.objects}
  wrong = []
  if conversion.links and profile.category.link_type is None:
    wrong.append(f"the category {profile.category.name!r} has no link type")
  for link in conversion.links:
    for end in (link.source_urn, link.target_urn):
      if end not in object_urns:
        wrong.append(
            f"{link.source_urn} -> {link.target_urn}: {end} is not an object"
            " of the output"
        )
    if link.source_urn == link.target_urn:
      wrong.append(f"{link.source_urn}: the link is from the object to itself")
  if wrong:
    raise errors.RefusalError(
        "The profile returned a link that cannot be written. This is an"
        " error in the profile, not in the input; report it to the"
        " maintainers of the connector. Nothing was written.",
        errors.listed(wrong),
    )
  # A source can name one reference more than once.
  return tuple(dict.fromkeys(conversion.links))


def _check_accounting(
    conversion: model.Conversion, entity_by_urn: Mapping[str, model.Entity]
) -> None:
  """Checks that every entity is an object or was skipped, exactly once."""
  seen = collections.Counter(
      obj.urn for obj in conversion.objects if not obj.synthetic
  )
  seen.update(skipped.urn for skipped in conversion.skipped)
  wrong = [urn for urn in entity_by_urn if seen[urn] != 1]
  wrong += [str(urn) for urn in seen if urn not in entity_by_urn]

  parent_urns = {
      obj.parent_urn for obj in conversion.objects if obj.parent_urn is not None
  }
  synthetic_seen: set[str] = set()
  for obj in conversion.objects:
    if not obj.synthetic:
      continue
    if not isinstance(obj.urn, str) or not obj.urn:
      wrong.append(f"synthetic object {obj.name!r} has no URN")
    elif obj.urn in entity_by_urn:
      wrong.append(f"synthetic URN collides with extractor entity: {obj.urn}")
    elif obj.urn in synthetic_seen:
      wrong.append(f"duplicate synthetic URN: {obj.urn}")
    elif obj.urn not in parent_urns:
      wrong.append(f"synthetic object has no children: {obj.urn}")
    else:
      synthetic_seen.add(obj.urn)
  if wrong:
    raise errors.RefusalError(
        "The profile did not account for every entity of the extractor's"
        " output exactly once. This is an error in the profile, not in the"
        " input; report it to the maintainers of the connector. Nothing was"
        " written.",
        errors.listed(sorted(wrong)),
    )


def _check_top(
    profile: model.Profile, key: str, top: model.SourceObject
) -> None:
  """Checks that the top-level object is the one the target was checked for."""
  # The checks of the target entry group are made for the recipe's top-level
  # key, and every entry ID starts with the name of the top-level object.
  first_level = profile.category.levels[0].name
  if top.level != first_level or top.urn is not None or top.name != key:
    raise errors.RefusalError(
        "The profile's top-level object is not an object of the category's"
        " first level that is named by the recipe's top-level key. This is"
        " an error in the profile, not in the input; report it to the"
        " maintainers of the connector. Nothing was written."
    )


def _check_instance(
    profile: model.Profile, key: str, entities: Sequence[model.Entity]
) -> None:
  """Checks that every entity is of the recipe's platform and instance."""
  # This covers the entities that the profile skips too: output that holds
  # another instance is not what the recipe asked for.
  allowed_platforms = (profile.platform, *sorted(profile.extra_platforms))
  expected_pairs = {
      (
          model.platform_urn(platform),
          model.platform_instance_urn(platform, key)
          if profile.extractor_takes_key
          else None,
      )
      for platform in allowed_platforms
  }
  expected = {
      "platform": model.platform_urn(profile.platform),
      # An extractor that does not take the key names no instance.
      "instance": (
          model.platform_instance_urn(profile.platform, key)
          if profile.extractor_takes_key
          else None
      ),
  }
  wrong = []
  for entity in entities:
    aspect = entity.aspects.get(_INSTANCE_ASPECT)
    if entity.entity_type in profile.instance_less_entity_types and (
        aspect is None or aspect.get("instance") is None
    ):
      # DataHub emits such an entity without an instance: for some sources it
      # has no setting for one. An instance that it names is checked below.
      continue
    if aspect is None and not profile.extractor_takes_key:
      # No entity of such a source has an instance to name, so an entity
      # without the aspect says nothing that could be wrong.
      continue
    aspect = aspect or {}
    found = {name: aspect.get(name) for name in expected}
    if (found["platform"], found["instance"]) not in expected_pairs:
      wrong.append(
          f"{entity.urn}: platform {found['platform']!r}, instance"
          f" {found['instance']!r}"
      )
  if wrong and not profile.extractor_takes_key:
    raise errors.RefusalError(
        f"The extractor's output has {len(wrong)} entities that are not of"
        f" platform {expected['platform']!r} without a platform instance."
        " The output is not what the recipe asked for. Run the command"
        " again.",
        errors.listed(wrong),
    )
  if wrong:
    raise errors.RefusalError(
        f"The extractor's output has {len(wrong)} entities that are not of"
        f" platform {expected['platform']!r} and instance"
        f" {expected['instance']!r}, which the recipe names. Make sure the"
        f" recipe sets {profile.key_setting}.",
        errors.listed(wrong),
    )


def _check_hierarchy(
    profile: model.Profile, objects: Sequence[model.SourceObject]
) -> None:
  """Checks levels, names and that every parent is in the output."""
  category = profile.category
  by_urn = {obj.urn: obj for obj in objects}
  allowed_levels = frozenset(
      level.name for level in category.active_levels(profile.levels)
  )
  level_by_urn = {obj.urn: category.level_index(obj.level) for obj in objects}
  wrong = []
  for obj in objects:
    level = level_by_urn[obj.urn]
    if not level:
      # No such level, or the top level, which only the recipe gives.
      wrong.append(f"{obj.urn}: level {obj.level!r} is not below the top level")
    elif obj.level not in allowed_levels:
      wrong.append(
          f"{obj.urn}: level {obj.level!r} is not used by the"
          f" {profile.source_type} profile"
      )
    elif not obj.name:
      wrong.append(f"{obj.urn}: the name is empty")
    elif obj.parent_urn is not None and obj.parent_urn not in level_by_urn:
      wrong.append(f"{obj.urn}: parent {obj.parent_urn} is not in the output")
    else:
      parent_level = (
          0 if obj.parent_urn is None else level_by_urn[obj.parent_urn]
      )
      if parent_level not in _parent_levels(category, level):
        # The levels between the two would be missing from the entry ID.
        if obj.parent_urn is None:
          wrong.append(f"{obj.urn}: no parent is named")
        elif category.levels[level].allowed_parents is None:
          wrong.append(
              f"{obj.urn}: parent {obj.parent_urn} is not one level above"
          )
        else:
          wrong.append(
              f"{obj.urn}: parent {obj.parent_urn} is not an allowed parent"
          )
      elif (looping := _looping_ancestor(obj, by_urn)) == obj.urn:
        wrong.append(f"{obj.urn}: the object is its own ancestor")
      elif looping is not None:
        wrong.append(f"{obj.urn}: its ancestor {looping} is its own ancestor")
  if wrong:
    raise errors.RefusalError(
        f"The extractor's output is not consistent: {len(wrong)} objects"
        " cannot be placed in the hierarchy. The extraction may be partial."
        " Run the command again.",
        errors.listed(wrong),
    )


def _parent_levels(category: model.CategoryMapping, level: int) -> set[int]:
  """Returns the positions of the levels that may be above a level."""
  allowed = category.levels[level].allowed_parents
  if allowed is None:
    return {level - 1}
  positions = {category.level_index(name) for name in allowed}
  # A level is only ever below the levels it names. A level that names itself
  # holds objects of its own level, a folder in a folder; `_looping_ancestor`
  # finds the cycles that this allows.
  return {
      position
      for position in positions
      if position is not None and position <= level
  }


def _looping_ancestor(
    obj: model.SourceObject, by_urn: Mapping[str | None, model.SourceObject]
) -> str | None:
  """Returns the URN at which the parents of an object lead back, or None.

  The URN is the object's own if its parents lead back to the object, and that
  of an ancestor if the object is below such an object. This can only happen at
  a level that is its own allowed parent. Without the check, such objects would
  have no place in the hierarchy and no end to their ancestors.

  Args:
    obj: The object.
    by_urn: The objects of the output by URN.
  """
  seen = {obj.urn}
  parent_urn = obj.parent_urn
  while parent_urn is not None and parent_urn in by_urn:
    if parent_urn in seen:
      return parent_urn
    seen.add(parent_urn)
    parent_urn = by_urn[parent_urn].parent_urn
  return None


def _check_aspects(
    profile: model.Profile,
    top: model.SourceObject,
    objects: Sequence[model.SourceObject],
) -> None:
  """Checks the further aspects of the objects against the category."""
  category = profile.category
  urns = {obj.urn for obj in objects}
  wrong = []
  missing = []
  for obj in (top, *objects):
    name = obj.urn or obj.name
    level = category.levels[category.level_index(obj.level) or 0]
    declared = (*category.extra_aspects, *category.system_aspects)
    allowed = declared if level.aspects is None else level.aspects
    if (
        obj.schema is not None or obj.omitted_schema_fields
    ) and category.schema_aspect is None:
      wrong.append(
          f"{name}: it has a schema, and the {category.name} category has no"
          " schema aspect"
      )
    if level.schema_required and obj.schema is None:
      missing.append(f"{name}: level {level.name!r} requires a schema")
    for required_aspect in level.required_aspects:
      if required_aspect not in obj.aspects:
        missing.append(
            f"{name}: level {level.name!r} requires aspect {required_aspect!r}"
        )
    for aspect_key, data in obj.aspects.items():
      aspect_id, sep, path = aspect_key.partition("@")
      if aspect_id not in declared or aspect_id not in allowed:
        wrong.append(
            f"{name}: aspect {aspect_key!r} is not in the {category.name!r}"
            f" aspects allowed for level {level.name!r}"
        )
      elif sep and (
          not path.startswith("Schema.") or len(path) == len("Schema.")
      ):
        wrong.append(
            f"{name}: aspect {aspect_key!r} has an invalid path; only"
            " '@Schema.<field>' is supported"
        )
      for ref in _refs(data):
        if ref.urn not in urns:
          wrong.append(
              f"{name}: aspect {aspect_key!r} refers to {ref.urn}, which is"
              " not an object of the output"
          )
  if wrong:
    raise errors.RefusalError(
        "The profile returned an aspect that is not declared by its category,"
        " or that refers to an object that is not in the output. This is an"
        " error in the profile, not in the input; report it to the"
        " maintainers of the connector. Nothing was written.",
        errors.listed(wrong),
    )
  if missing:
    raise errors.RefusalError(
        "The profile returned objects without a schema or aspect that their"
        " level requires. This is an error in the profile, not in the input;"
        " report it to the maintainers of the connector. Nothing was written.",
        errors.listed(missing),
    )


def _check_keys(
    top: model.SourceObject, objects: Sequence[model.SourceObject]
) -> None:
  """Checks the primary key and the foreign keys of every schema.

  A key names columns by the names of top-level fields, and a foreign key
  names its table by the URN of an object of the output. A key that names
  anything else would be written to an entry and point nowhere.

  Args:
    top: The top-level object.
    objects: The objects below the top level.

  Raises:
    errors.RefusalError: A key names a column that is not a top-level field of
      its schema, names a column twice, or refers to an object that is not in
      the output or has no schema.
  """
  field_names = {
      obj.urn: {field.name for field in obj.schema.fields}
      for obj in objects
      if obj.schema is not None
  }
  wrong = []
  for obj in (top, *objects):
    if obj.schema is None:
      continue
    name = obj.urn or obj.name
    own = {field.name for field in obj.schema.fields}
    key = obj.schema.primary_key
    for column in key:
      if column not in own:
        wrong.append(
            f"{name}: the primary key names {column!r}, which is not a field"
            " of the schema"
        )
    if len(set(key)) != len(key):
      wrong.append(f"{name}: the primary key names a column more than once")
    for foreign_key in obj.schema.foreign_keys:
      what = (
          "a foreign key"
          if foreign_key.name is None
          else f"the foreign key {foreign_key.name!r}"
      )
      referenced = field_names.get(foreign_key.referenced_urn)
      if referenced is None:
        wrong.append(
            f"{name}: {what} refers to {foreign_key.referenced_urn}, which"
            " is not an object of the output with a schema"
        )
        continue
      for column, referenced_column in foreign_key.columns:
        if column not in own:
          wrong.append(
              f"{name}: {what} names {column!r}, which is not a field of the"
              " schema"
          )
        if referenced_column not in referenced:
          wrong.append(
              f"{name}: {what} refers to the column {referenced_column!r},"
              f" which is not a field of {foreign_key.referenced_urn}"
          )
  if wrong:
    raise errors.RefusalError(
        "The profile returned a primary key or a foreign key that names a"
        " column or a table that is not in the output. This is an error in"
        " the profile, not in the input; report it to the maintainers of the"
        " connector. Nothing was written.",
        errors.listed(wrong),
    )


def _refs(value: Any) -> list[model.ObjectRef]:
  """Returns the object references in an aspect's data, at any depth."""
  if isinstance(value, model.ObjectRef):
    return [value]
  if isinstance(value, Mapping):
    items = list(value.values())
  elif isinstance(value, (list, tuple)):
    items = list(value)
  else:
    return []
  refs = []
  for item in items:
    refs.extend(_refs(item))
  return refs


def _unused_aspects(
    profile: model.Profile, entities: Sequence[model.Entity]
) -> Mapping[str, int]:
  """Counts the aspects that neither the profile nor the core reads."""
  counts = collections.Counter()
  for entity in entities:
    for name in entity.aspects:
      if name != _INSTANCE_ASPECT and name not in profile.aspects_read:
        counts[name] += 1
  return counts
