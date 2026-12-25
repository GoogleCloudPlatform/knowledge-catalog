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

"""What a source profile hands to the core, and the interface it implements.

A profile describes; the core decides. A profile turns DataHub's entities into
the source-neutral objects below and reports what is wrong with the input. It
never builds import items, writes files, calls an API or ends the run. The
core does those, so a profile cannot switch off or weaken a check.

The interface is small on purpose. It was taken from the first source and is
expected to grow with the next ones; a change here is a change to the core.
"""

import abc
from collections.abc import Mapping, Sequence
import dataclasses
import enum
import re
import types
from typing import Any

# The parsed JSON of one DataHub aspect. Its shape is DataHub's, not ours.
Aspect = Mapping[str, Any]


@dataclasses.dataclass(frozen=True)
class Entity:
  """One DataHub entity with the aspects that DataHub wrote for it.

  Attributes:
    urn: DataHub's identifier of the entity.
    entity_type: DataHub's entity type, for example `container` or `dataset`.
    aspects: The entity's aspects by aspect name.
  """

  urn: str
  entity_type: str
  aspects: Mapping[str, Aspect]


@dataclasses.dataclass(frozen=True)
class SchemaField:
  """One field of a schema, with its nested fields.

  Attributes:
    name: The field's own name, without the names of its parents.
    data_type: The native type of the field, as DataHub's source reports it.
    metadata_type: The Knowledge Catalog type class, for example `STRING`.
    mode: `NULLABLE`, `REQUIRED` or `REPEATED`. None if the source does not say;
      the core then writes no mode for the field.
    annotations: Further facts about the field, as strings, in the source
      system's terms: no annotation name that is DataHub's. Empty if there are
      none; the core then writes no annotations for the field.
    fields: The nested fields, in the order they are shown.
    description: Documentation of the field from the source schema. None when
      absent.
    default_value: Default value of the field from the source schema. None when
      absent.
    semantic: The role of the field in an analysis, `DIMENSION` or `MEASURE`, if
      the source says which it is. None when absent.
  """

  name: str
  data_type: str
  metadata_type: str
  mode: str | None
  annotations: Mapping[str, str]
  fields: tuple["SchemaField", ...] = ()
  description: str | None = None
  default_value: str | None = None
  semantic: str | None = None


@dataclasses.dataclass(frozen=True)
class ForeignKey:
  """A foreign key of a table: columns that refer to columns of another table.

  Attributes:
    referenced_urn: URN of the DataHub entity of the table that the key refers
      to. The core refuses the run if no object of the conversion has it, or if
      that object has no schema. It is never written to an entry: the core
      writes the name of the object's entry in its place.
    columns: The pairs of a column of the table and the column of the referenced
      table that it refers to, in the order of the key. Not empty. Both are
      names of top-level fields of the two schemas; the core refuses a pair that
      names another column.
    name: The name of the constraint. None if the source system gives none.

  Raises:
    ValueError: The key has no columns.
  """

  referenced_urn: str
  columns: tuple[tuple[str, str], ...]
  name: str | None = None

  def __post_init__(self) -> None:
    if not self.columns:
      raise ValueError("A foreign key needs at least one pair of columns.")


@dataclasses.dataclass(frozen=True)
class Schema:
  """The schema of one object.

  Attributes:
    fields: The top-level fields, in the order they are shown.
    omitted_paths: Field paths that were left out: those that Knowledge Catalog
      would reject, and those beyond the number of fields that it takes. The
      core records how many there are.
    primary_key: The names of the top-level fields that form the primary key, in
      the order of the key if the source says it. Empty if the object has no
      primary key or the source does not say. The core refuses a name that is
      not a top-level field, so a profile leaves the key out if one of its
      columns was left out.
    foreign_keys: The foreign keys of the object. A profile leaves out a key
      that refers to a table that is not an object of this run, or that names a
      column that was left out.
  """

  fields: tuple[SchemaField, ...]
  omitted_paths: tuple[str, ...] = ()
  primary_key: tuple[str, ...] = ()
  foreign_keys: tuple[ForeignKey, ...] = ()


@dataclasses.dataclass(frozen=True)
class FqnForm:
  """The parts of a fully qualified name that a profile gives for one object.

  The core writes `{system}:{subtype}:{segments}`, or `{system}:{segments}`
  without a subtype, joins the segments with `.` and quotes each one as it does
  for every fully qualified name.

  Attributes:
    system: The system of the name.
    segments: The segments, in order, as the source system has them. Not empty.
    subtype: The subtype. None if the form has none.

  Raises:
    ValueError: The form has no segments.
  """

  system: str
  segments: tuple[str, ...]
  subtype: str | None = None

  def __post_init__(self) -> None:
    if not self.segments:
      raise ValueError("A fully qualified name needs at least one segment.")


@dataclasses.dataclass(frozen=True)
class SourceObject:
  """One object of the source system, in terms that fit every source.

  Attributes:
    level: Name of the object's level in the category mapping.
    name: The object's own name as the source system has it. The core encodes it
      for the entry ID and never changes it otherwise.
    native_type: What the source system calls this kind of object.
    properties: Facts about the object, as strings. Every value comes from
      DataHub's output or from the recipe and is in the source system's terms:
      no DataHub identifier and no property name that is DataHub's. Empty if
      there are none; the core then writes no properties for the entry, unless
      the object has a schema or `omitted_schema_fields`: the core adds
      `schema_fields_omitted` for it.
    urn: URN of the DataHub entity the object was built from. None only for the
      top-level object, which DataHub emits no entity for. The core uses it to
      account for the entities and to place the object; it is never written to
      an entry.
    parent_urn: URN of the DataHub entity of the parent object. None if the
      parent is the top-level object. It is never written to an entry.
    schema: The object's schema. None if DataHub gave none in this run; the
      schema aspect is then left out and Knowledge Catalog keeps its last value,
      unless the object's level requires a schema.
    aspects: Further aspects of the object by aspect type ID, each one of the
      aspects that the category allows for the object's level, or
      `{aspect_type_id}@Schema.{field_path}` for a column-scoped aspect. The
      value is the aspect's data. A value of the data, also inside lists and
      maps, can be an `ObjectRef`; the core writes the entry ID of that object
      in its place. An aspect that is not here is left out of the import item,
      and Knowledge Catalog keeps its last value, unless the object's level
      requires it.
    description: The object's description as the source system has it. None if
      it has none. The core writes it to `entrySource.description`.
    labels: Valid Knowledge Catalog labels for `entrySource.labels`.
    display_name: The object's name as the source system shows it, when the
      object's `name` is a stable ID instead. None: `name` is shown. The core
      writes it to `entrySource.displayName` and uses it in the readable path in
      `entrySource.resource` (unless `resource_name` is set); it is never part
      of the entry ID.
    fqn_name: The object's segment in the fully qualified names of the object
      and of the objects below it, when it is not `name`. None: `name`.
    fqn_segments: Multiple FQN segments contributed by this object and inherited
      by its children, when a single object spans more than one segment (for
      example `(region, account_id)` for a Kinesis cluster). Takes precedence
      over `fqn_name` when set.
    fqn_subtype: Per-object FQN subtype override, when objects at the same level
      can differ in subtype (for example `non-persistent` on a Pulsar topic).
      None: falls back to `Profile.fqn_subtypes`.
    omit_fqn: If True on this object or any ancestor, `fullyQualifiedName` is
      omitted from the entry.
    omit_own_fqn: If True on this object, `fullyQualifiedName` is omitted from
      this entry only without suppressing descendants' FQNs.
    resource: The `entrySource.resource` of the entry, for example the object's
      URL in the source system. None: the core writes `projects/{project}/...`
      paths when `resource_with_project` is enabled, the readable path of the
      shown names when the category has chained entry IDs and
      `resource_with_project` is False, and no resource when it has flat entry
      IDs and `resource_with_project` is False.
    fqn: The parts of the object's fully qualified name, for an object whose
      name does not follow the form of its level. None: the core builds the
      name. `omit_fqn` on the object or an ancestor still omits it.
    resource_name: The object's segment in `entrySource.resource` when it
      differs from `shown_name` (for example a full relative path whose leaf is
      shown as `display_name`). None or empty: `shown_name`.
    region: Cloud region of the object, written to `source-metadata.region` when
      set. None when the source has no cloud region.
    synthetic: True for an intermediate hierarchy object synthesized by the
      profile because DataHub emits no entity for it (for example Pulsar tenants
      and namespaces). Its `urn` is an internal linking key only and must be
      referenced as `parent_urn` by at least one object.
    omitted_schema_fields: Field paths left out when the extractor gave fields
      and every one was omitted, so `schema` is None. Must be empty when
      `schema` is set (use `schema.omitted_paths` instead). The core writes
      `schema_fields_omitted` with them and includes them in the run summary.

  Raises:
    ValueError: `omitted_schema_fields` is not a tuple, or both `schema` and
      `omitted_schema_fields` are set.
  """

  level: str
  name: str
  native_type: str
  properties: Mapping[str, str]
  urn: str | None = None
  parent_urn: str | None = None
  schema: Schema | None = None
  aspects: Mapping[str, Mapping[str, Any]] = dataclasses.field(
      default_factory=lambda: types.MappingProxyType({})
  )
  description: str | None = None
  labels: Mapping[str, str] = dataclasses.field(
      default_factory=lambda: types.MappingProxyType({})
  )
  display_name: str | None = None
  fqn_name: str | None = None
  fqn_segments: tuple[str, ...] | None = None
  fqn_subtype: str | None = None
  omit_fqn: bool = False
  omit_own_fqn: bool = False
  resource: str | None = None
  resource_name: str | None = None
  fqn: FqnForm | None = None
  region: str | None = None
  synthetic: bool = False
  omitted_schema_fields: tuple[str, ...] = ()

  def __post_init__(self) -> None:
    if not isinstance(self.omitted_schema_fields, tuple):
      raise ValueError(
          "omitted_schema_fields must be a tuple of field paths, got"
          f" {self.omitted_schema_fields!r}."
      )
    if self.schema is not None and self.omitted_schema_fields:
      raise ValueError(
          "omitted_schema_fields must be empty when schema is set;"
          " record omitted paths on schema.omitted_paths instead."
      )

  @property
  def shown_name(self) -> str:
    """The name that the entry shows."""
    return self.name if self.display_name is None else self.display_name


@dataclasses.dataclass(frozen=True)
class ObjectRef:
  """A reference to another object of the same conversion, inside an aspect.

  Attributes:
    urn: URN of the DataHub entity of the object. The core refuses the run if no
      object of the conversion has it.
  """

  urn: str


@dataclasses.dataclass(frozen=True)
class Skipped:
  """A DataHub entity that the profile leaves out by a written rule.

  Attributes:
    urn: URN of the entity.
    rule: The rule, in a few words. The core counts skipped entities by rule.
  """

  urn: str
  rule: str


@dataclasses.dataclass(frozen=True)
class Problem:
  """Something in DataHub's output that the profile cannot map.

  Any problem makes the core refuse the run.

  Attributes:
    urn: URN of the entity concerned.
    message: What is wrong.
  """

  urn: str
  message: str


@dataclasses.dataclass(frozen=True)
class Link:
  """A reference from one object of the source system to another.

  The core writes it as an entry link of the category's link type between the
  entries of the two objects. Both objects are objects of this run. An
  `ObjectRef` is for a reference that is a value of an aspect; a link is an
  entry link of its own, which Knowledge Catalog can follow from either entry.

  Attributes:
    source_urn: URN of the DataHub entity of the object that refers, for example
      a dashboard. It is never written to an entry link.
    target_urn: URN of the DataHub entity of the object that it refers to, for
      example a chart of the dashboard. It is never written to an entry link.
  """

  source_urn: str
  target_urn: str


@dataclasses.dataclass(frozen=True)
class Conversion:
  """What a profile makes of DataHub's entities.

  Every entity it was given is in exactly one of `objects` (by `urn`),
  `skipped` or `problems`. The core checks that.

  Attributes:
    objects: The objects below the top level.
    skipped: The entities left out by a rule of the profile.
    problems: The entities that could not be mapped.
    top_fqn_segments: Optional FQN segments for the top-level object when they
      come from the extracted entities rather than the recipe alone (for example
      `(region, account_id)` from Kinesis stream ARNs).
    top_omit_fqn: Optional override for `omit_fqn` on the top-level object.
    top_region: Optional `region` override for the top-level object.
    links: The references between objects. Only for a category that has a link
      type. A reference to an entity that is not an object of this run is not a
      link: the profile leaves it out.
  """

  objects: tuple[SourceObject, ...]
  skipped: tuple[Skipped, ...] = ()
  problems: tuple[Problem, ...] = ()
  top_fqn_segments: tuple[str, ...] | None = None
  top_omit_fqn: bool | None = None
  top_region: str | None = None
  links: tuple[Link, ...] = ()


def is_whole_number(value: Any) -> bool:
  """Returns whether a value is an integer and not a boolean.

  A boolean is also an integer in Python: `True` is not a whole number here.

  Args:
    value: Any value, for example one that YAML read from the recipe.
  """
  return isinstance(value, int) and not isinstance(value, bool)


@dataclasses.dataclass(frozen=True)
class RecipeRule:
  """The values that a recipe setting may have for a correct result.

  A value passes if it is one of `allowed`, or if `minimum` is set and the
  value is a whole number that is not below it. A rule with no `allowed` value
  and no `minimum` accepts no value: the recipe must not set the setting.

  Attributes:
    setting: Key of the setting in the recipe's `source.config`.
    allowed: The values that are accepted. A value must also have the type of
      the allowed one: `0` is not `False`, and `"1"` is not `1`.
    required: Whether the recipe must set it. If not, a recipe without the
      setting passes.
    reason: Why the rule exists, for the refusal message.
    minimum: The lowest whole number that is accepted; every whole number from
      it upwards is. None if the rule accepts only the `allowed` values. Text
      and booleans are not whole numbers; text that reads as a number, such as
      `"3"`, does not pass.

  Raises:
    ValueError: `allowed` is not a tuple, `minimum` is neither None nor a whole
      number, or the rule requires the setting and accepts no value.
  """

  setting: str
  allowed: tuple[Any, ...]
  required: bool
  reason: str
  minimum: int | None = None

  def __post_init__(self) -> None:
    # `("all")` is the text "all" and not a tuple; as `allowed` it would accept
    # "a".
    if not isinstance(self.allowed, tuple):
      raise ValueError(
          f"The allowed values of the rule for {self.setting} are"
          f" {self.allowed!r}, which is not a tuple."
      )
    if self.minimum is not None and not is_whole_number(self.minimum):
      raise ValueError(
          f"The minimum of the rule for {self.setting} is {self.minimum!r},"
          " which is not a whole number."
      )
    if self.required and self.accepts_no_value:
      raise ValueError(
          f"The rule for {self.setting} requires the setting and accepts no"
          " value."
      )

  @property
  def accepts_no_value(self) -> bool:
    """Whether the recipe must not set the setting, whatever the value."""
    return not self.allowed and self.minimum is None


@dataclasses.dataclass(frozen=True)
class WarningRule:
  """A DataHub warning that does not stop the run on its own.

  A profile lists the warnings that are normal for its source. The core has
  the one that DataHub itself reports when a source gave nothing.

  DataHub identifies a warning by its title and its message, which are fixed
  strings in the source's code. Both must be equal for the rule to apply.

  Attributes:
    title: The warning's title. None if the source gives none.
    message: The warning's message.
    meaning: What the warning means for the result, for the user.
  """

  title: str | None
  message: str
  meaning: str


@dataclasses.dataclass(frozen=True)
class Level:
  """One level of a category's hierarchy.

  Attributes:
    name: The name profiles use for the level.
    entry_type: ID of the entry type of the level's entries.
    id_segment: The fixed segment that precedes an object's name in the entry
      ID, for example `databases`.
    allowed_parents: Names of the levels whose objects may be the parent of an
      object of this level, each one above it or this level itself. None: only
      the level right above it. A level that a source does not use is then left
      out of its entry IDs. A level that names itself holds objects of its own
      level, as a folder holds folders; the core refuses objects whose parents
      lead back to themselves, and the objects below them.
    aspects: IDs of the category's `extra_aspects` and `system_aspects` that
      objects of this level may carry. None: any of them.
    resource_segment: Optional plural collection segment for this level in
      `entrySource.resource` when project-prefixed resources are enabled
      (`Profile.resource_with_project` if set, otherwise
      `CategoryMapping.resource_with_project`), for example `clusters` when
      `id_segment` is `cluster`. None uses `id_segment`.
    required_aspects: IDs of the category's `extra_aspects` or `system_aspects`
      that every object of this level must carry.
    schema_required: Whether every object of this level must carry a schema.
  """

  name: str
  entry_type: str
  id_segment: str
  allowed_parents: tuple[str, ...] | None = None
  aspects: tuple[str, ...] | None = None
  resource_segment: str | None = None
  required_aspects: tuple[str, ...] = ()
  schema_required: bool = False


class IdScheme(enum.Enum):
  """How the entry ID and immutable hierarchy fields are built.

  An entry ID, `parentEntry`, and `entrySource.ancestors` are immutable in
  Knowledge Catalog: `FULL` metadata imports update existing entries in place
  without modifying `parentEntry` or `entrySource.ancestors`, and an object
  whose entry ID changes is deleted and created again by the next import.

  Attributes:
    CHAINED: The chain of `{id_segment}/{name}` pairs from the top level down to
      the object. Every ancestor is part of the entry ID, so `parentEntry` names
      the immediate parent and `entrySource.ancestors` lists the full ancestor
      chain (nearest first). For a source where an object is identified by its
      name within its parent, such as a table within a database.
    FLAT: The pair of the top level and the object's own pair, without the
      levels between them. For a source that identifies an object within the
      whole instance and lets users move it to another parent. Because
      `parentEntry` and `entrySource.ancestors` are immutable, every object
      below the top level writes only the top-level entry (which is fixed in the
      entry ID) as its `parentEntry` and sole ancestor; profiles that expose
      mutable intermediate containment can record it in mutable aspects (for
      example with `ObjectRef`) or entry links. Two objects of one level must
      differ in their names; the core refuses a run in which they do not.
  """

  CHAINED = "chained"
  FLAT = "flat"


class IdEncoding(enum.Enum):
  """How an object's name is written in an entry ID.

  Attributes:
    ESCAPED: ASCII letters, digits and `.`, `_`, `-` are kept; every other
      character is escaped. The name can be read back from the entry ID.
    SLUG: A name that has only ASCII letters, digits and `.`, `_`, `-`, `~` is
      kept. Any other name is cut down to a short readable form, followed by a
      part of its SHA-256 hash that keeps two names apart. For a source whose
      names are mostly IDs and sometimes long texts.
  """

  ESCAPED = "escaped"
  SLUG = "slug"


@dataclasses.dataclass(frozen=True)
class CategoryMapping:
  """What all sources of one category share in Knowledge Catalog.

  An entry ID is built from the `{id_segment}/{name}` pairs of the levels as
  `id_scheme` says, with each name written as `id_encoding` says.

  Attributes:
    name: Name of the category.
    levels: The levels, top level first.
    key_pattern: What a top-level key must match as a whole.
    properties_aspect: ID of the aspect type that every entry carries; it holds
      the source system, the native type and the properties.
    schema_aspect: ID of the optional aspect type that holds a schema. None if
      the category has no schemas.
    extra_aspects: IDs of the further optional aspect types, in the connector
      types project, that objects of the category may carry. They are in the
      scope of the import job.
    id_scheme: How an entry ID is built from the hierarchy. With flat entry IDs,
      a fully qualified name that the core builds also has only the key and the
      object's own segment, and `parentEntry` and `entrySource.ancestors` name
      only the top-level entry for objects below the top level.
    id_encoding: How an object's name is written in an entry ID.
    resource_with_project: When True, `entrySource.resource` is formatted as
      `projects/{project}/{resource_segment}/{name}/...` using the project from
      the target entry group and each level's `resource_segment` (or
      `id_segment`), for both chained and flat categories. When False,
      `entrySource.resource` is the slash-joined display names on chained
      categories and omitted on flat categories. A profile can override this via
      `Profile.resource_with_project`.
    system_aspects: IDs of the further optional aspect types of Knowledge
      Catalog itself, in the system types project like the schema aspect type,
      that objects of the category may carry, for example `contacts`. They are
      in the scope of the import job.
    link_type: ID of the entry link type, in the system types project, of the
      references between objects of this category, for example `reference`. None
      if the category has no entry links.

  Raises:
    ValueError: `extra_aspects`, `system_aspects`, or a level's
      `required_aspects` is not a tuple, as when a single ID is written without
      the trailing comma; `resource_with_project` is not a boolean; an aspect
      type ID is named more than once among the properties aspect, the schema
      aspect, the extra aspects and the system aspects (an object names an
      aspect by its ID alone, so the ID must say which type it is); a level
      requires a schema when the category has no schema aspect; or a level
      requires an aspect that is not declared and allowed on that level.
  """

  name: str
  levels: tuple[Level, ...]
  key_pattern: re.Pattern[str]
  properties_aspect: str
  schema_aspect: str | None
  extra_aspects: tuple[str, ...] = ()
  id_scheme: IdScheme = IdScheme.CHAINED
  id_encoding: IdEncoding = IdEncoding.ESCAPED
  resource_with_project: bool = False
  system_aspects: tuple[str, ...] = ()
  link_type: str | None = None

  def __post_init__(self) -> None:
    if not isinstance(self.resource_with_project, bool):
      raise ValueError(
          f"The resource_with_project of category {self.name} is"
          f" {self.resource_with_project!r}, which is not a boolean."
      )
    for field, value in (
        ("extra_aspects", self.extra_aspects),
        ("system_aspects", self.system_aspects),
    ):
      if not isinstance(value, tuple):
        # A string would be read as one aspect type ID for each character.
        raise ValueError(
            f"The {field} of the category {self.name} are {value!r}, which is"
            " not a tuple."
        )
    aspect_ids = [self.properties_aspect, *self.extra_aspects]
    if self.schema_aspect is not None:
      aspect_ids.append(self.schema_aspect)
    aspect_ids.extend(self.system_aspects)
    repeated = sorted({a for a in aspect_ids if aspect_ids.count(a) > 1})
    if repeated:
      raise ValueError(
          f"The category {self.name} names an aspect type more than once:"
          f" {', '.join(repeated)}."
      )
    declared = (*self.extra_aspects, *self.system_aspects)
    for level in self.levels:
      if level.schema_required and self.schema_aspect is None:
        raise ValueError(
            f"Level {level.name!r} of category {self.name} requires a schema,"
            " and the category has no schema aspect."
        )
      if not isinstance(level.required_aspects, tuple):
        raise ValueError(
            f"The required_aspects of level {level.name!r} in category"
            f" {self.name} are {level.required_aspects!r}, which is not a"
            " tuple."
        )
      allowed = declared if level.aspects is None else level.aspects
      for aspect in level.required_aspects:
        if aspect not in declared or aspect not in allowed:
          raise ValueError(
              f"Level {level.name!r} of category {self.name} requires aspect"
              f" {aspect!r}, which is not declared and allowed for that level."
          )

  def active_levels(
      self, level_names: Sequence[str] | None = None
  ) -> tuple[Level, ...]:
    """Returns the levels used by a profile, in category order.

    Args:
      level_names: Level names the profile uses. None: all levels of the
        category.

    Returns:
      The matching levels in category order.

    Raises:
      ValueError: `level_names` is a string, names a level that the category
        does not have, leaves out the top level, or includes a level whose
        allowed parents are not reachable.
    """
    if level_names is None:
      return self.levels
    if isinstance(level_names, str):
      raise ValueError(
          f"Profile levels for category {self.name} must be a sequence of level"
          f" names, not a string ({level_names!r})."
      )
    known = {level.name for level in self.levels}
    unknown = [name for name in level_names if name not in known]
    if unknown:
      raise ValueError(
          f"Category {self.name} has no level(s): {', '.join(unknown)}."
      )
    selected = set(level_names)
    if self.levels and self.levels[0].name not in selected:
      raise ValueError(
          f"Profile levels for category {self.name} must include the top level"
          f" {self.levels[0].name!r}."
      )
    active = []
    reachable: set[str] = set()
    for index, level in enumerate(self.levels):
      if level.name not in selected:
        continue
      if index > 0:
        parents = (
            (self.levels[index - 1].name,)
            if level.allowed_parents is None
            else level.allowed_parents
        )
        if not any(
            parent != level.name and parent in reachable for parent in parents
        ):
          raise ValueError(
              f"Level {level.name!r} of category {self.name} has no reachable"
              " parent in the selected levels."
          )
      reachable.add(level.name)
      active.append(level)
    return tuple(active)

  def level_index(self, name: str) -> int | None:
    """Returns the position of a level, top level first.

    Args:
      name: Name of the level.

    Returns:
      The position, or None if the category has no level of that name.
    """
    for index, level in enumerate(self.levels):
      if level.name == name:
        return index
    return None


class Profile(abc.ABC):
  """What is specific to one source.

  Attributes:
    source_type: The recipe's `source.type` that selects the profile.
    platform: DataHub's platform name of the source.
    category: The category mapping the source uses.
    levels: Names of the levels of `category` that this source uses, including
      the top level. None: all levels of `category`. Restricting this keeps
      unused entry types and aspect types out of the import job scope and the
      deletion check, and refuses objects at any other level.
    entry_source_system: The `entrySource.system` of the source's entries. The
      core also uses it to tell this source's entries from others.
    properties_system: The source system as the properties aspect names it.
    fqn_system: The system of a fully qualified name. It precedes the subtype,
      if the level has one, and the names.
    fqn_subtypes: The subtype in the fully qualified names of the objects of a
      level, by the name of the level in the category. Empty by default. A level
      that is not named gets no subtype. A subtype has only lowercase ASCII
      letters, digits, `_` and `-`, and must be one that Knowledge Catalog has
      for the system. The core checks neither of the two.
    key_setting: The `source.config` setting that holds the top-level key.
    extractor_takes_key: Whether the extractor knows the key setting and writes
      the key into its entities as their platform instance. If not, the core
      takes the setting out of the recipe before it runs the extractor, which
      would refuse or ignore a setting it does not know, and it checks that no
      entity names a platform instance. The key is then the user's name for the
      source instance and nothing else.
    recipe_settings: The `source.config` settings the profile reads. The core
      hands it these and no others, so nothing else of the recipe can reach the
      output.
    connector_only_settings: Top-level `source.config` settings read only by the
      connector (for example Pulsar's `service_url` for FQNs). The core strips
      them before handing the recipe to the extractor, which rejects unknown
      settings.
    printable_settings: Further `source.config` settings whose values may be
      printed in DataHub's text. The profile does not read them and is not
      handed them. Only for a setting that is never a secret.
    recipe_rules: The values that recipe settings may have, and the settings
      that the recipe must not set.
    normal_warnings: The DataHub warnings that are normal for the source. The
      core refuses on any other warning.
    aspects_read: The DataHub aspects the profile reads. The core counts the
      others as not used.
    instance_less_entity_types: DataHub entity types that the source can emit
      without a platform instance, such as `tag`, or because DataHub's source
      has no setting for one. Such an entity passes if it has no
      `dataPlatformInstance` or one that names no instance; one that names an
      instance must name the recipe's.
    truncate_long_description: Whether descriptions longer than Knowledge
      Catalog's 2,000-UTF-16-code-unit limit are shortened instead of left out.
      False by default: the core leaves an over-long description out and writes
      `description_omitted_chars` with the original length in UTF-16 code units.
      When True, the core keeps the longest prefix within 2,000 UTF-16 code
      units without splitting a surrogate pair (so the result may be 1,999
      units), writes `description_truncated="true"` and
      `description_original_chars` with the original length in UTF-16 code units
      (the same unit as `description_omitted_chars`), and prints how many
      descriptions were shortened. In both modes, these keys are written into
      `source-metadata.properties`, overwriting any same-named property the
      profile returned on the object.
    resource_with_project: Optional per-profile override of
      `CategoryMapping.resource_with_project` when an object does not set
      `resource` explicitly. None (default): use
      `category.resource_with_project`. True: format `entrySource.resource` as
      `projects/{project}/{resource_segment}/{name}/...` using the project from
      the target entry group and each level's `resource_segment` (or
      `id_segment`). False: format `entrySource.resource` as the slash-joined
      display names on chained categories and omit it on flat categories.
  """

  source_type: str
  platform: str
  extra_platforms: frozenset[str] = frozenset()
  category: CategoryMapping
  levels: tuple[str, ...] | None = None
  entry_source_system: str
  properties_system: str
  fqn_system: str
  fqn_subtypes: Mapping[str, str] = types.MappingProxyType({})
  key_setting: str
  extractor_takes_key: bool = True
  recipe_settings: tuple[str, ...]
  connector_only_settings: tuple[str, ...] = ()
  printable_settings: tuple[str, ...] = ()
  recipe_rules: tuple[RecipeRule, ...]
  normal_warnings: tuple[WarningRule, ...]
  aspects_read: frozenset[str]
  instance_less_entity_types: frozenset[str] = frozenset()
  truncate_long_description: bool = False
  resource_with_project: bool | None = None

  @abc.abstractmethod
  def top_level(self, key: str, settings: Mapping[str, Any]) -> SourceObject:
    """Describes the top-level object, which DataHub emits no entity for.

    Args:
      key: The top-level key from the recipe.
      settings: The recipe settings named in `recipe_settings` that the recipe
        sets.

    Returns:
      The object of the category's first level.
    """

  @abc.abstractmethod
  def convert(
      self, entities: Sequence[Entity], settings: Mapping[str, Any]
  ) -> Conversion:
    """Turns DataHub's entities into source-neutral objects.

    Args:
      entities: Every entity in DataHub's output.
      settings: The recipe settings named in `recipe_settings` that the recipe
        sets.

    Returns:
      The objects, the skipped entities, the problems and the links.
    """


def platform_urn(platform: str) -> str:
  """Returns DataHub's URN of a platform."""
  return f"urn:li:dataPlatform:{platform}"


def platform_instance_urn(platform: str, key: str) -> str:
  """Returns DataHub's URN of one instance of a platform.

  Args:
    platform: DataHub's platform name.
    key: The top-level key, which the recipe sets as the platform instance.
  """
  return f"urn:li:dataPlatformInstance:({platform_urn(platform)},{key})"
