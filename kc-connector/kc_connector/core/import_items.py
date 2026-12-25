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

"""Builds the import items of a metadata import file.

One import item is one line of the file: an entry with its aspects, and the
keys of the aspects that the import replaces, or an entry link between two
entries. This module gives every object
its entry name, parent, ancestors, fully qualified name and aspects from the
category mapping, puts the items in a fixed order, and checks Knowledge
Catalog's limits, so that the import job does not fail halfway.
"""

from collections.abc import Mapping, Sequence
import dataclasses
import hashlib
import json
import re
from typing import Any

from kc_connector.core import convert
from kc_connector.core import errors
from kc_connector.core import model
from kc_connector.core import schema_tree
from kc_connector.core import urls

# Knowledge Catalog's managed projects for the types of third-party connectors
# and for its own types such as `schema`.
TYPES_PROJECT = "dataplex-connector-types"
SYSTEM_TYPES_PROJECT = "dataplex-types"

# Knowledge Catalog's limits. Exceeding one is a refusal (except description,
# which is left out or shortened). Knowledge Catalog validates
# `entrySource.description` with JVM `String.length()`, so MAX_DESCRIPTION_CHARS
# is measured in UTF-16 code units.
MAX_ENTRY_ID_CHARS = 4000
MAX_FQN_CHARS = 4000
MAX_DISPLAY_NAME_CHARS = 500
MAX_DESCRIPTION_CHARS = 2000
MAX_RESOURCE_CHARS = 4000
MAX_ASPECT_BYTES = 120 * 1024
MAX_SCHEMA_ASPECT_BYTES = 2 * 1024 * 1024

# The omitted field paths are named in a property only up to this size.
_MAX_OMITTED_NAMES_BYTES = 4096
# A message names an object by at most this much of its name.
_MAX_NAME_IN_MESSAGE_CHARS = 100

_ENTRY_NAME_RE = re.compile(
    r"projects/[^/]+/locations/[^/]+/entryGroups/[^/]+/entries/(.+)", re.DOTALL
)
# A character of a name that is escaped in an entry ID.
_ESCAPED_IN_ID_RE = re.compile(r"[^a-zA-Z0-9._-]")
# A name that the slug encoding keeps as it is, and a run of the characters
# that it replaces in any other name.
_KEPT_BY_SLUG_RE = re.compile(r"[a-zA-Z0-9._~-]+")
_REPLACED_IN_SLUG_RE = re.compile(r"[^a-zA-Z0-9._~-]+")
_MAX_SLUG_CHARS = 50
_SLUG_HASH_CHARS = 8
# The ID of an entry link is `l-` and this much of a SHA-256 hash.
_LINK_ID_HASH_CHARS = 24

# One import item or one of its parts, as it is written to the file.
Json = dict[str, Any]


@dataclasses.dataclass(frozen=True)
class Target:
  """Where the entries go and where their types are.

  Attributes:
    project_number: Number of the entry group's project. Entry names are written
      with the number.
    location: Location of the entry group.
    entry_group: ID of the entry group.
    types_project: Project of the category's entry types and aspect types.
    system_types_project: Project of Knowledge Catalog's own types: the `schema`
      aspect type, the category's `system_aspects` and its entry link type.
    project_id: Optional project ID (or number) as passed in `--entry-group`,
      used in `entrySource.resource` when project-prefixed resources are enabled
      (`Profile.resource_with_project` if set, otherwise
      `CategoryMapping.resource_with_project`). Defaults to `project_number`.
  """

  project_number: str
  location: str
  entry_group: str
  types_project: str = TYPES_PROJECT
  system_types_project: str = SYSTEM_TYPES_PROJECT
  project_id: str | None = None

  @property
  def resource_project(self) -> str:
    """Project identifier used in `entrySource.resource`."""
    return self.project_id or self.project_number

  @property
  def entry_group_name(self) -> str:
    """Resource name of the entry group."""
    return (
        f"projects/{self.project_number}/locations/{self.location}"
        f"/entryGroups/{self.entry_group}"
    )

  def entry_name(self, entry_id: str) -> str:
    """Returns the resource name of an entry of the entry group."""
    return f"{self.entry_group_name}/entries/{entry_id}"

  def entry_type_name(self, level: model.Level) -> str:
    """Returns the resource name of a level's entry type."""
    return (
        f"projects/{self.types_project}/locations/global/entryTypes"
        f"/{level.entry_type}"
    )


def entry_type_names(
    category: model.CategoryMapping,
    target: Target,
    *,
    levels: Sequence[str] | None = None,
) -> Sequence[str]:
  """Returns the entry types in the scope of the import job.

  Args:
    category: The category mapping of the source.
    target: Where the entries and their types are.
    levels: Level names the profile uses. None: all levels of the category.

  Returns:
    The resource names of the entry types, each named once.

  Raises:
    ValueError: `levels` is not valid for `category`.
  """
  # Two levels can share an entry type; the scope names it once.
  return list(
      dict.fromkeys(
          target.entry_type_name(level)
          for level in category.active_levels(levels)
      )
  )


def aspect_type_names(
    category: model.CategoryMapping,
    target: Target,
    *,
    levels: Sequence[str] | None = None,
) -> Sequence[str]:
  """Returns the aspect types in the scope of the import job.

  Args:
    category: The category mapping of the source.
    target: Where the entries and their types are.
    levels: Level names the profile uses. None: all levels of the category.

  Returns:
    The resource names of the aspect types in scope.

  Raises:
    ValueError: `levels` is not valid for `category`.
  """
  active = category.active_levels(levels)

  def _used(aspect: str) -> bool:
    return any(
        level.aspects is None or aspect in level.aspects for level in active
    )

  names = [
      f"projects/{target.types_project}/locations/global/aspectTypes"
      f"/{category.properties_aspect}"
  ]
  names.extend(
      f"projects/{target.types_project}/locations/global/aspectTypes/{aspect}"
      for aspect in category.extra_aspects
      if _used(aspect)
  )
  if category.schema_aspect is not None:
    names.append(
        f"projects/{target.system_types_project}/locations/global/aspectTypes"
        f"/{category.schema_aspect}"
    )
  names.extend(
      f"projects/{target.system_types_project}/locations/global/aspectTypes"
      f"/{aspect}"
      for aspect in category.system_aspects
      if _used(aspect)
  )
  return names


def entry_link_type_names(
    category: model.CategoryMapping, target: Target
) -> Sequence[str]:
  """Returns the entry link types in the scope of the import job.

  Args:
    category: The category of the source.
    target: Where the entries go.

  Returns:
    The category's link type, or nothing if the category has no entry links.
  """
  if category.link_type is None:
    return []
  return [
      f"projects/{target.system_types_project}/locations/global"
      f"/entryLinkTypes/{category.link_type}"
  ]


def is_entry(item: Json) -> bool:
  """Returns whether an import item is an entry, and not an entry link."""
  return "entry" in item


def entry_id_from_name(name: str) -> str | None:
  """Returns the entry ID of the resource name of an entry.

  Args:
    name: `projects/{project}/locations/{location}/entryGroups/{entry
      group}/entries/{entry ID}`. The entry ID can contain `/`.

  Returns:
    The entry ID, or None if the name has another form.
  """
  match = _ENTRY_NAME_RE.fullmatch(name)
  return match.group(1) if match else None


def top_entry_id(category: model.CategoryMapping, key: str) -> str:
  """Returns the entry ID of the top-level entry of a source instance."""
  return f"{category.levels[0].id_segment}/{key}"


def encode_id_segment(name: str) -> str:
  """Encodes a name of the source system for use in an entry ID.

  ASCII letters, digits and `.`, `_`, `-` are kept. Every other character,
  `~` too, is written as its UTF-8 bytes, each byte as `~` and two uppercase
  hexadecimal digits: `a b` gives `a~20b`. A `~` in the result therefore
  always starts an escaped byte, so two different names never give the same
  entry ID.

  The escape is not a percent-encoding, because the metadata import decodes
  percent-encoding in an entry name before it checks and stores the entry ID.
  The entry ID would be the decoded name: rejected for most characters, and
  no longer one-to-one for the rest.

  Args:
    name: The name as the source system has it.

  Returns:
    The encoded name. It is empty only if the name is empty.

  Raises:
    UnicodeEncodeError: The name has a character that is not valid Unicode
      text, such as a lone surrogate.
  """
  return _ESCAPED_IN_ID_RE.sub(_escape_for_id, name)


def _escape_for_id(match: re.Match[str]) -> str:
  """Returns the escaped UTF-8 bytes of one matched character."""
  return "".join(f"~{byte:02X}" for byte in match.group().encode("utf-8"))


def slug_id_segment(name: str) -> str:
  """Writes a name of the source system as a slug for an entry ID.

  A name that has only ASCII letters, digits and `.`, `_`, `-`, `~` is kept as
  it is; IDs, tokens and GUIDs are. In any other name, every run of other
  characters becomes one `-`. The result, without `-` at its ends, is cut to 50
  characters, and `-` and the first 8 hexadecimal digits of the SHA-256 hash of
  the name's UTF-8 bytes are added: `Sales Analytics` gives
  `Sales-Analytics-f7a4beb3`.

  The hash keeps two names apart that have the same slug. It does not keep a
  slug apart from a name that is kept as it is and reads the same; the check
  for equal entry IDs refuses such a run.

  Args:
    name: The name as the source system has it.

  Returns:
    The name or its slug. It is empty only if the name is empty.

  Raises:
    UnicodeEncodeError: The name has a character that is not valid Unicode
      text, such as a lone surrogate.
  """
  if not name or _KEPT_BY_SLUG_RE.fullmatch(name):
    return name
  slug = _REPLACED_IN_SLUG_RE.sub("-", name).strip("-")
  slug = slug[:_MAX_SLUG_CHARS].rstrip("-") or "x"
  digest = hashlib.sha256(name.encode("utf-8")).hexdigest()
  return f"{slug}-{digest[:_SLUG_HASH_CHARS]}"


def _id_segment(category: model.CategoryMapping, name: str) -> str:
  """Returns a name as the category writes it in an entry ID."""
  if category.id_encoding is model.IdEncoding.SLUG:
    return slug_id_segment(name)
  return encode_id_segment(name)


def format_fqn_segment(name: str) -> str:
  """Formats one name for a fully qualified name.

  Args:
    name: The name as the source system has it.

  Returns:
    The name, in backticks if it has `.`, `:`, a backtick or white space.
    Backticks in the name are doubled.
  """
  if any(c in ".:`" or c.isspace() for c in name):
    return "`" + name.replace("`", "``") + "`"
  return name


@dataclasses.dataclass(frozen=True)
class _Placed:
  """An object with its place in the hierarchy.

  Attributes:
    obj: The object.
    level: Position of the object's level, top level first.
    chain: The objects from the top level down to this one.
    entry_id: The entry ID.
  """

  obj: model.SourceObject
  level: int
  chain: tuple[model.SourceObject, ...]
  entry_id: str

  def sort_key(self) -> tuple[int, tuple[str, ...]]:
    """Parents before children, then by the names from the top down."""
    return (self.level, tuple(obj.name for obj in self.chain))


def build(
    profile: model.Profile, converted: convert.Converted, target: Target
) -> Sequence[Json]:
  """Builds the import items, in the order they are written.

  Args:
    profile: The profile of the source.
    converted: The checked objects of the source instance.
    target: Where the entries go.

  Returns:
    One import item per object: parents before children, then by name. After
    them, one import item per link, in the order of the entry IDs of its ends.

  Raises:
    errors.RefusalError: Two objects get the same entry ID, an entry exceeds
      a limit of Knowledge Catalog, or a profile returned a schema that
      Knowledge Catalog would reject.
    ValueError: The profile sets `resource_with_project` to a value that is
      neither None nor a boolean.
  """
  category = profile.category
  use_project = _uses_project_resource(profile)
  by_urn = {obj.urn: obj for obj in converted.objects}
  placed = [_Placed(converted.top, 0, (converted.top,), "")]
  for obj in converted.objects:
    chain = [obj]
    while chain[0].parent_urn is not None:
      chain.insert(0, by_urn[chain[0].parent_urn])
    chain.insert(0, converted.top)
    placed.append(
        _Placed(obj, category.level_index(obj.level) or 0, tuple(chain), "")
    )
  try:
    placed = [
        dataclasses.replace(one, entry_id=_entry_id(category, one.chain))
        for one in sorted(placed, key=_Placed.sort_key)
    ]
    _check_unique([one.entry_id for one in placed])
    entry_id_by_urn = {
        one.obj.urn: one.entry_id for one in placed if one.obj.urn is not None
    }
    items = [
        _item(profile, target, one, entry_id_by_urn, use_project=use_project)
        for one in placed
    ]
    return items + _link_items(
        category, target, converted.links, entry_id_by_urn
    )
  except UnicodeEncodeError as e:
    raise errors.RefusalError(
        "The extractor's output holds a name or a value that is not valid"
        f" Unicode text ({e.reason}), so it cannot be written to the import"
        " file. Find the object at the source and leave it out with the"
        " recipe's filters."
    ) from e


def _entry_id(
    category: model.CategoryMapping, chain: Sequence[model.SourceObject]
) -> str:
  """Returns the entry ID of the last object of a chain."""
  key = chain[0].name
  segments = [top_entry_id(category, key)]
  below_top = chain[1:]
  if category.id_scheme is model.IdScheme.FLAT:
    # The levels between the top level and the object are left out, so that an
    # object keeps its entry ID when it gets another parent.
    below_top = below_top[-1:]
  for obj in below_top:
    level = category.levels[category.level_index(obj.level) or 0]
    segments.append(f"{level.id_segment}/{_id_segment(category, obj.name)}")
  return "/".join(segments)


def _link_items(
    category: model.CategoryMapping,
    target: Target,
    links: Sequence[model.Link],
    entry_id_by_urn: Mapping[str, str],
) -> list[Json]:
  """Builds the import items of the links between objects.

  The ID of an entry link is made from its type and the entry IDs of its two
  ends, so that the same reference gets the same entry link in every run, and
  no other reference gets it.

  Args:
    category: The category of the source.
    target: Where the entries go.
    links: The checked links, each one once.
    entry_id_by_urn: The entry ID of every object, by the object's URN.

  Returns:
    One import item per link, in the order of the entry IDs of its ends.
  """
  if not links:
    return []
  (link_type,) = entry_link_type_names(category, target)
  ends = sorted(
      (entry_id_by_urn[link.source_urn], entry_id_by_urn[link.target_urn])
      for link in links
  )
  items = []
  for source_id, target_id in ends:
    digest = hashlib.sha256(
        f"{category.link_type}|{source_id}|{target_id}".encode("utf-8")
    ).hexdigest()
    link_id = f"l-{digest[:_LINK_ID_HASH_CHARS]}"
    items.append({
        "entryLink": {
            "name": f"{target.entry_group_name}/entryLinks/{link_id}",
            "entryLinkType": link_type,
            "entryReferences": [
                {"name": target.entry_name(source_id), "type": "SOURCE"},
                {"name": target.entry_name(target_id), "type": "TARGET"},
            ],
        }
    })
  return items


def _check_unique(entry_ids: Sequence[str]) -> None:
  seen = set()
  for entry_id in entry_ids:
    if entry_id in seen:
      raise errors.RefusalError(
          "Two objects of the extractor's output get the same entry ID"
          f" {entry_id!r}. The extraction is not consistent. Run the command"
          " again."
      )
    seen.add(entry_id)


def _uses_project_resource(profile: model.Profile) -> bool:
  """Returns whether `entrySource.resource` uses project-prefixed paths."""
  override = profile.resource_with_project
  if override is None:
    return profile.category.resource_with_project
  if not isinstance(override, bool):
    raise ValueError(
        f"The resource_with_project of profile {profile.source_type!r} is"
        f" {override!r}, which is neither None nor a boolean."
    )
  return override


def _resource(
    category: model.CategoryMapping,
    target: Target,
    chain: Sequence[model.SourceObject],
    *,
    use_project: bool,
) -> str:
  """Returns `entrySource.resource` for the last object of a chain."""
  names = [link.resource_name or link.shown_name for link in chain]
  if not use_project:
    # A readable path: the names as the source system shows them.
    return "/".join(names)
  segments = [f"projects/{target.resource_project}"]
  for link, name in zip(chain, names):
    level = category.levels[category.level_index(link.level) or 0]
    segment = (
        level.id_segment
        if level.resource_segment is None
        else level.resource_segment
    )
    segments.append(f"{segment}/{name}")
  return "/".join(segments)


def _item(
    profile: model.Profile,
    target: Target,
    placed: _Placed,
    entry_id_by_urn: Mapping[str, str],
    *,
    use_project: bool,
) -> Json:
  """Builds the import item of one object and checks its limits."""
  category = profile.category
  obj = placed.obj
  level = category.levels[placed.level]
  omit_fqn = obj.omit_own_fqn or any(link.omit_fqn for link in placed.chain)
  fqn: str | None = None
  if not omit_fqn:
    if obj.fqn is not None:
      prefix = obj.fqn.system
      subtype = obj.fqn.subtype
      fqn_segments = list(obj.fqn.segments)
    else:
      # `{system}:{subtype}:{names}` if the object or level names a subtype,
      # `{system}:{names}` if it does not.
      prefix = profile.fqn_system
      subtype = (
          obj.fqn_subtype
          if obj.fqn_subtype is not None
          else profile.fqn_subtypes.get(level.name)
      )
      named = placed.chain
      if category.id_scheme is model.IdScheme.FLAT:
        # As in the entry ID: the key and the object, without the levels
        # between them.
        named = (placed.chain[0], *placed.chain[1:][-1:])
      fqn_segments = []
      for link in named:
        if link.fqn_segments is not None:
          fqn_segments.extend(link.fqn_segments)
        else:
          fqn_segments.append(
              link.name if link.fqn_name is None else link.fqn_name
          )
    if subtype is not None:
      prefix = f"{prefix}:{subtype}"
    fqn = f"{prefix}:" + ".".join(
        format_fqn_segment(segment) for segment in fqn_segments
    )
  # A readable path: the names as the source system shows them. Messages call
  # the object by it.
  path = "/".join(link.shown_name for link in placed.chain)
  resource = obj.resource
  if resource is None and (
      category.id_scheme is model.IdScheme.CHAINED or use_project
  ):
    resource = _resource(
        category, target, placed.chain, use_project=use_project
    )
  entry_source: Json = {
      "system": profile.entry_source_system,
      "displayName": obj.shown_name,
  }
  if resource is not None:
    entry_source["resource"] = resource
  description_omitted = None
  description_truncated_chars = None
  if obj.description:
    desc_len = description_length(obj.description)
    if desc_len <= MAX_DESCRIPTION_CHARS:
      entry_source["description"] = obj.description
    elif profile.truncate_long_description:
      entry_source["description"] = truncate_description(
          obj.description, MAX_DESCRIPTION_CHARS
      )
      description_truncated_chars = desc_len
    else:
      # Knowledge Catalog would reject it.
      description_omitted = desc_len
  if obj.labels:
    entry_source["labels"] = dict(obj.labels)
  entry: Json = {
      "name": target.entry_name(placed.entry_id),
      "entryType": target.entry_type_name(level),
  }
  ancestors = _ancestors(category, target, placed.chain)
  if ancestors:
    entry["parentEntry"] = ancestors[0]["name"]
    entry_source["ancestors"] = ancestors
  if fqn is not None:
    entry["fullyQualifiedName"] = fqn
  entry["entrySource"] = entry_source
  entry["aspects"] = _aspects(
      profile,
      target,
      obj,
      entry_id_by_urn,
      description_omitted,
      description_truncated_chars,
  )
  # Check Knowledge Catalog's field-length limits before writing.
  checks = [("entry ID", placed.entry_id, MAX_ENTRY_ID_CHARS)]
  if fqn is not None:
    checks.append(("fully qualified name", fqn, MAX_FQN_CHARS))
  checks.append(("display name", obj.shown_name, MAX_DISPLAY_NAME_CHARS))
  if resource is not None:
    checks.append(("resource", resource, MAX_RESOURCE_CHARS))
  for what, value, limit in checks:
    if len(value) > limit:
      raise errors.RefusalError(
          f"The {what} of {_shortened(path)!r} has {len(value)}"
          f" characters; Knowledge Catalog accepts at most {limit}. A name is"
          " never shortened, so this object cannot be imported. Leave it out"
          " with the recipe's filters."
      )
  return {"entry": entry, "aspectKeys": list(entry["aspects"])}


def description_length(text: str) -> int:
  """Returns the length of a description in UTF-16 code units.

  Knowledge Catalog validates `entrySource.description` with JVM
  `String.length()`, which counts UTF-16 code units: 1 for BMP characters
  (`U+0000`..`U+FFFF`) and 2 for characters outside the BMP (such as emoji).

  Args:
    text: The description text to measure.

  Returns:
    The number of UTF-16 code units in `text`.
  """
  return len(text.encode("utf-16-le", "surrogatepass")) // 2


def truncate_description(
    text: str, max_units: int = MAX_DESCRIPTION_CHARS
) -> str:
  """Shortens a description to at most `max_units` UTF-16 code units.

  Never splits a surrogate pair: if the next character is outside the BMP
  (2 UTF-16 code units) and only 1 unit remains, it is omitted and the
  returned prefix has `max_units - 1` UTF-16 code units.

  Args:
    text: The description text to shorten.
    max_units: Maximum allowed UTF-16 code units.

  Returns:
    The longest prefix of `text` with at most `max_units` UTF-16 code units.
  """
  units = 0
  for i, ch in enumerate(text):
    step = 2 if ord(ch) > 0xFFFF else 1
    if units + step > max_units:
      return text[:i]
    units += step
  return text


def _shortened(text: str) -> str:
  """Returns a long text cut to a length that fits a message."""
  if len(text) <= _MAX_NAME_IN_MESSAGE_CHARS:
    return text
  return text[:_MAX_NAME_IN_MESSAGE_CHARS] + "..."


def _ancestors(
    category: model.CategoryMapping,
    target: Target,
    chain: Sequence[model.SourceObject],
) -> Sequence[Json]:
  """Returns the ancestors of the last object of a chain, nearest first.

  Under `IdScheme.FLAT`, intermediate levels between the top level and the
  object are left out: `parentEntry` and `entrySource.ancestors` are immutable
  in Knowledge Catalog and are not updated in place by `FULL` metadata imports,
  so only the top-level entry (which is fixed in every entry ID) can be written
  safely when objects may move between intermediate parents.
  """
  if len(chain) <= 1:
    return []
  lengths: Sequence[int] = (
      (1,)
      if category.id_scheme is model.IdScheme.FLAT
      else range(len(chain) - 1, 0, -1)
  )
  ancestors = []
  for length in lengths:
    ancestor = chain[length - 1]
    level = category.levels[category.level_index(ancestor.level) or 0]
    ancestors.append({
        "name": target.entry_name(_entry_id(category, chain[:length])),
        "type": target.entry_type_name(level),
    })
  return ancestors


def _aspects(
    profile: model.Profile,
    target: Target,
    obj: model.SourceObject,
    entry_id_by_urn: Mapping[str, str],
    description_omitted: int | None,
    description_truncated_chars: int | None,
) -> Mapping[str, Json]:
  """Builds the aspects of one object, by aspect key."""
  category = profile.category
  # An entry holds what the source system says. The object's DataHub URN is
  # used for the hierarchy only and is not written.
  properties = dict(obj.properties)
  if "externalUrl" in properties:
    sanitized_url = urls.sanitize_external_url(properties["externalUrl"])
    if sanitized_url is None:
      del properties["externalUrl"]
    else:
      properties["externalUrl"] = sanitized_url
  if description_omitted is not None:
    properties["description_omitted_chars"] = str(description_omitted)
  elif description_truncated_chars is not None:
    properties["description_truncated"] = "true"
    properties["description_original_chars"] = str(description_truncated_chars)
  if obj.schema is not None:
    properties["schema_fields_omitted"] = _omitted_property(
        obj.schema.omitted_paths
    )
  elif obj.omitted_schema_fields:
    properties["schema_fields_omitted"] = _omitted_property(
        obj.omitted_schema_fields
    )
  data: Json = {
      "system": profile.properties_system,
      "nativeType": obj.native_type,
  }
  if obj.region:
    data["region"] = obj.region
  # A field without a value is left out. An empty map would be stored and
  # shown as a value of its own.
  if properties:
    data["properties"] = properties
  properties_key = f"{target.types_project}.global.{category.properties_aspect}"
  aspects = {properties_key: {"data": data}}
  _check_size(obj, category.properties_aspect, aspects[properties_key])
  for aspect_key, aspect_data in obj.aspects.items():
    # An aspect type of Knowledge Catalog itself is in the system types
    # project; a path after `@` does not change whose type it is.
    project = (
        target.system_types_project
        if aspect_key.partition("@")[0] in category.system_aspects
        else target.types_project
    )
    key = f"{project}.global.{aspect_key}"
    aspects[key] = {"data": _resolved(aspect_data, entry_id_by_urn)}
    _check_size(obj, aspect_key, aspects[key])
  if obj.schema is not None:
    _check_schema(obj)
    schema_key = (
        f"{target.system_types_project}.global.{category.schema_aspect}"
    )
    fields = [_schema_field(field) for field in obj.schema.fields]
    # `fields` is written even if it is empty: the list is the schema, and an
    # empty one says that the object has no fields.
    schema_data: Json = {"fields": fields}
    # The keys were checked when the output was converted. A schema without a
    # key has no member for it: an empty one would say that the table is
    # known to have no key.
    if obj.schema.primary_key:
      schema_data["primaryKey"] = {"fields": list(obj.schema.primary_key)}
    if obj.schema.foreign_keys:
      schema_data["foreignKeys"] = [
          _foreign_key(foreign_key, target, entry_id_by_urn)
          for foreign_key in obj.schema.foreign_keys
      ]
    aspects[schema_key] = {"data": schema_data}
    _check_size(
        obj,
        category.schema_aspect,
        aspects[schema_key],
        MAX_SCHEMA_ASPECT_BYTES,
    )
  return aspects


def _resolved(value: Any, entry_id_by_urn: Mapping[str, str]) -> Any:
  """Resolves object references and sanitizes `externalUrl` keys."""
  # The references were checked when the output was converted.
  if isinstance(value, model.ObjectRef):
    return entry_id_by_urn[value.urn]
  if isinstance(value, Mapping):
    result: dict[str, Any] = {}
    for key, item in value.items():
      if key == "externalUrl":
        sanitized = urls.sanitize_external_url(item)
        if sanitized is not None:
          result[key] = sanitized
        continue
      result[key] = _resolved(item, entry_id_by_urn)
    return result
  if isinstance(value, (list, tuple)):
    return [_resolved(item, entry_id_by_urn) for item in value]
  return value


def _check_schema(obj: model.SourceObject) -> None:
  """Refuses a schema that Knowledge Catalog would reject."""
  # A profile that builds its fields with `schema_tree.build` cannot get here:
  # that function leaves such fields out and counts them.
  count = 0
  pending: list[tuple[model.SchemaField, int]] = [
      (field, 1) for field in obj.schema.fields
  ]
  while pending:
    field, depth = pending.pop()
    if depth > schema_tree.MAX_DEPTH:
      raise errors.RefusalError(
          f"The schema of {_shortened(obj.name)!r} has a field nested"
          f" {depth} levels deep; Knowledge Catalog accepts at most"
          f" {schema_tree.MAX_DEPTH}. This is an error in the profile, not in"
          " the input; report it to the maintainers of the connector. Nothing"
          " was written."
      )
    count += 1
    if schema_tree.is_rejected([field.name]):
      raise errors.RefusalError(
          f"The schema of {_shortened(obj.name)!r} has a field name that"
          f" Knowledge Catalog rejects ({_shortened(field.name)!r}). This is"
          " an error in the profile, not in the input; report it to the"
          " maintainers of the connector. Nothing was written."
      )
    for child in field.fields:
      pending.append((child, depth + 1))
  if count > schema_tree.MAX_FIELDS:
    raise errors.RefusalError(
        f"The schema of {_shortened(obj.name)!r} has {count} fields;"
        f" Knowledge Catalog accepts at most {schema_tree.MAX_FIELDS}. This"
        " is an error in the profile, not in the input; report it to the"
        " maintainers of the connector. Nothing was written."
    )


def _omitted_property(omitted_paths: Sequence[str]) -> str:
  """Formats the count of omitted fields, with their paths if they fit."""
  if not omitted_paths:
    return "0"
  count = str(len(omitted_paths))
  with_names = f"{count} ({', '.join(omitted_paths)})"
  if len(with_names.encode("utf-8")) <= _MAX_OMITTED_NAMES_BYTES:
    return with_names
  return count


def _build_schema_field_json(
    field: model.SchemaField, children: list[Json] | None
) -> Json:
  """Builds the JSON dict for one field and its already-built children."""
  result: Json = {
      "name": field.name,
      "dataType": field.data_type,
      "metadataType": field.metadata_type,
  }
  if field.mode is not None:
    result["mode"] = field.mode
  if field.semantic is not None:
    result["semantic"] = field.semantic
  if field.annotations:
    result["annotations"] = dict(field.annotations)
  if field.description is not None:
    result["description"] = field.description
  if field.default_value is not None:
    result["defaultValue"] = field.default_value
  if children:
    result["fields"] = children
  return result


def _schema_field(field: model.SchemaField) -> Json:
  """Builds one field of the schema aspect, without its empty parts."""
  stack: list[tuple[model.SchemaField, bool]] = [(field, False)]
  built: list[Json] = []
  while stack:
    current, expanded = stack.pop()
    if expanded:
      child_count = len(current.fields)
      children = built[-child_count:]
      del built[-child_count:]
      built.append(_build_schema_field_json(current, children))
    elif not current.fields:
      built.append(_build_schema_field_json(current, None))
    else:
      stack.append((current, True))
      for child in reversed(current.fields):
        stack.append((child, False))
  return built[0]


def _foreign_key(
    foreign_key: model.ForeignKey,
    target: Target,
    entry_id_by_urn: Mapping[str, str],
) -> Json:
  """Builds one foreign key of the schema aspect.

  Args:
    foreign_key: The foreign key.
    target: Where the entries go.
    entry_id_by_urn: The entry ID of every object, by the object's URN.

  Returns:
    The key, with the resource name of the referenced table's entry. Whether
    the source system enforces the key is not written: the extractor does not
    say.
  """
  result: Json = {}
  if foreign_key.name is not None:
    result["name"] = foreign_key.name
  result["referencedTable"] = target.entry_name(
      entry_id_by_urn[foreign_key.referenced_urn]
  )
  result["fieldMappings"] = [
      {"field": column, "referencedField": referenced_column}
      for column, referenced_column in foreign_key.columns
  ]
  return result


def _check_size(
    obj: model.SourceObject,
    aspect: str,
    value: Json,
    limit: int = MAX_ASPECT_BYTES,
) -> None:
  """Refuses an aspect that is larger than Knowledge Catalog accepts."""
  # Measured as the aspect is written to the file, which is a little larger
  # than the most compact JSON. The check therefore refuses a little early.
  size = len(dumps(value).encode("utf-8"))
  if size > limit:
    raise errors.RefusalError(
        f"The {aspect} aspect of {_shortened(obj.name)!r} is {size} bytes;"
        f" Knowledge Catalog accepts at most {limit}. Leave the object out"
        " with the recipe's filters, or reduce what the extractor extracts"
        " for it."
    )


def dumps(value: Json) -> str:
  """Returns a value as it is written to the import file, on one line."""
  return json.dumps(value, ensure_ascii=False)
