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

"""Maps the entities of DataHub's SQL sources to the database category.

This is not a source profile: the profiles of relational sources share it.
DataHub's SQL sources describe a source instance in the same way:

  * a container with the sub-type `Database` for each database and, in a
    source with schemas, a container with the sub-type `Schema` for each
    schema, whose `container` aspect names the container of its database;
  * a dataset with the sub-type `Table` or `View` for each table and view,
    whose `container` aspect names the container that holds it;
  * the columns of a table or a view in the `schemaMetadata` of its dataset:
    one field for each column, with the column's name as its path;
  * the primary key of a table as a flag on each of its columns, and the
    foreign keys of a table in the `foreignKeys` of its `schemaMetadata`.

A profile of such a source states what is specific to it in a `Rules` object
and calls `convert`. The mapping is strict, as these sources all write the
same form: an entity of another form is a `model.Problem`, and nothing is
mapped by a guess. Names are read from the entities' properties and not from
their URNs, so they keep their case. The `customProperties` of a view hold its
definition, which is never imported. Keys are read only if the rules ask for
them (`Rules.keys`). The only properties of an object say which of its keys
were left out.
"""

import collections
from collections.abc import Mapping, Sequence
import dataclasses
import re
import types
from typing import Any

from kc_connector.categories import database
from kc_connector.core import model
from kc_connector.core import schema_tree

_CONTAINER = "container"
_DATASET = "dataset"
_CONTAINER_LEVELS = (database.DATABASE, database.SCHEMA)
_DATASET_LEVELS = (database.TABLE, database.VIEW)

_OTHER = "OTHER"
_NULLABLE = "NULLABLE"
_REQUIRED = "REQUIRED"
_REPEATED = "REPEATED"
# DataHub's type class of a column that holds a list of values. DataHub does
# not say what type the values have.
_ARRAY_TYPE = "ArrayType"

# The first word of a native type: `TIMESTAMP` of `TIMESTAMP(6) WITH TIME ZONE`.
_FIRST_WORD_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_NATIVE_KEY_RE = re.compile(r"[A-Z_][A-Z0-9_]*")

# How DataHub writes the characters that its URNs reserve, in the name of a
# column inside the URN of a column. It writes every other character as it
# is, also `%`.
_IN_COLUMN_URN: Mapping[str, str] = types.MappingProxyType({
    ",": "%2C",
    "(": "%28",
    ")": "%29",
    "\u241f": "%E2%90%9F",
})
_COLUMN_URN_PREFIX = "urn:li:schemaField:("

# The properties that say which keys of a table are not in its entry.
PRIMARY_KEY_OMITTED = "primary_key_omitted"
FOREIGN_KEYS_OMITTED = "foreign_keys_omitted"
# The omitted foreign keys are named in the property only up to this size.
_MAX_OMITTED_NAMES_BYTES = 4096

# The type classes of Knowledge Catalog's schema aspect.
METADATA_TYPES = frozenset({
    "BOOLEAN",
    "NUMBER",
    "STRING",
    "BYTES",
    "DATETIME",
    "TIMESTAMP",
    "GEOSPATIAL",
    "STRUCT",
    "RANGE",
    "OTHER",
})


class MalformedSchemaError(Exception):
  """DataHub's list of columns is not in the form that this module reads."""


@dataclasses.dataclass(frozen=True)
class Kind:
  """What the entities of one DataHub sub-type are in the database category.

  Attributes:
    level: The level of the category, for example `database.TABLE`.
    native_type: What the source system calls such an object, for example
      `TABLE`.
  """

  level: str
  native_type: str


DATABASE_KIND = Kind(database.DATABASE, "DATABASE")
SCHEMA_KIND = Kind(database.SCHEMA, "SCHEMA")
DEFAULT_DATASET_KINDS: Mapping[str, Kind] = types.MappingProxyType({
    "Table": Kind(database.TABLE, "TABLE"),
    "View": Kind(database.VIEW, "VIEW"),
})

# The short name of DataHub's type class of a column -> Knowledge Catalog type
# class. DataHub derives the class from the column's SQL type, and it gives one
# class to SQL types that Knowledge Catalog tells apart: `TimeType` to `TIME`,
# `DATETIME` and `TIMESTAMP`. `Rules.native_metadata_types` can map such types
# by their native type instead. Every other class maps to OTHER, among them
# `NullType`, which DataHub gives to a type that it does not know.
DEFAULT_METADATA_TYPES: Mapping[str, str] = types.MappingProxyType({
    "BooleanType": "BOOLEAN",
    "NumberType": "NUMBER",
    "StringType": "STRING",
    "BytesType": "BYTES",
    "FixedType": "BYTES",
    "DateType": "DATETIME",
    "TimeType": "DATETIME",
    "EnumType": "STRING",
})

# The DataHub aspects that `convert` reads.
ASPECTS_READ = frozenset({
    "containerProperties",
    "subTypes",
    "container",
    "datasetProperties",
    "schemaMetadata",
})

# The rules for the settings that every SQL source of DataHub has. A profile
# adds the rules for the settings of its own source.
RECIPE_RULES: tuple[model.RecipeRule, ...] = (
    model.RecipeRule(
        setting="include_view_lineage",
        allowed=(False,),
        required=True,
        reason=(
            "the connector imports no lineage, and with it on the extractor"
            " also writes the SQL of every view as a query, which the"
            " connector cannot map"
        ),
    ),
    model.RecipeRule(
        setting="profiling.enabled",
        allowed=(False,),
        required=False,
        reason="profiling reads the rows of every table",
    ),
    model.RecipeRule(
        setting="classification.enabled",
        allowed=(False,),
        required=False,
        reason="classification reads sample values of the columns",
    ),
    model.RecipeRule(
        setting="convert_urns_to_lowercase",
        allowed=(False,),
        required=False,
        reason=(
            "two tables or views whose names differ only in case would be"
            " read as one"
        ),
    ),
    model.RecipeRule(
        setting="domain",
        allowed=(),
        required=False,
        reason="domain assignments are not imported to Knowledge Catalog",
    ),
)


@dataclasses.dataclass(frozen=True)
class Rules:
  """What is specific to one SQL source in how its entities map.

  Attributes:
    dialect: The SQL dialect of the source, as the `sql-access` aspect of every
      table and view names it, for example `MariaDB`.
    container_kinds: DataHub's sub-type of a container -> what it is: a database
      or a schema. A source with schemas has both.
    dataset_kinds: DataHub's sub-type of a dataset -> what it is: a table or a
      view.
    metadata_types: The short name of DataHub's type class of a column ->
      Knowledge Catalog type class, in place of the one in
      `DEFAULT_METADATA_TYPES`.
    native_metadata_types: The first word of a column's native type in upper
      case -> Knowledge Catalog type class. It comes before the type class: the
      key `TIMESTAMP` maps the native types `TIMESTAMP(6) WITH TIME ZONE` and
      `timestamp`.
    system_containers: A level of `container_kinds` -> the names of the
      containers of that level that the source system keeps for itself, such as
      a database that holds its catalog. Such a container and everything in it
      are left out. A name matches in the same case only.
    skipped_entity_types: DataHub's entity type -> the rule by which entities of
      that type are left out, for example the stored procedures of a source
      whose recipe cannot switch them off. An entity of another type that is
      neither a container nor a dataset is a problem.
    keys: Whether the schema of a table gets its primary key and its foreign
      keys. If false, the key flags of the columns and the `foreignKeys` of
      `schemaMetadata` are not read, and no object has a property about keys.
    max_foreign_key_columns: The most columns that a written foreign key may
      have, for a source that cannot pair the columns of a longer key reliably.
      A key with more columns is left out. None: any number.

  Raises:
    ValueError: A kind has a level that its mapping does not take, no
      container kind is a database, a level of `system_containers` is not
      one of `container_kinds` or its names are not a frozenset, a type class
      is not one of Knowledge Catalog's, a key of `native_metadata_types` is
      not one word in upper case, `skipped_entity_types` names containers
      or datasets, or `max_foreign_key_columns` is less than 1.
  """

  dialect: str
  container_kinds: Mapping[str, Kind]
  dataset_kinds: Mapping[str, Kind] = dataclasses.field(
      default_factory=lambda: DEFAULT_DATASET_KINDS
  )
  metadata_types: Mapping[str, str] = dataclasses.field(
      default_factory=lambda: types.MappingProxyType({})
  )
  native_metadata_types: Mapping[str, str] = dataclasses.field(
      default_factory=lambda: types.MappingProxyType({})
  )
  system_containers: Mapping[str, frozenset[str]] = dataclasses.field(
      default_factory=lambda: types.MappingProxyType({})
  )
  skipped_entity_types: Mapping[str, str] = dataclasses.field(
      default_factory=lambda: types.MappingProxyType({})
  )
  keys: bool = False
  max_foreign_key_columns: int | None = None

  def __post_init__(self) -> None:
    _check_kinds(_CONTAINER, self.container_kinds, _CONTAINER_LEVELS)
    _check_kinds(_DATASET, self.dataset_kinds, _DATASET_LEVELS)
    container_levels = {kind.level for kind in self.container_kinds.values()}
    if database.DATABASE not in container_levels:
      raise ValueError("No container kind of the rules is a database.")
    for level, names in self.system_containers.items():
      if level not in container_levels:
        raise ValueError(
            f"The rules name system containers of the level {level!r}, which"
            " no container kind has."
        )
      # `("mysql")` is the text "mysql" and not a tuple; as names it would
      # match a container named `m`.
      if not isinstance(names, frozenset):
        raise ValueError(
            f"The names of the system containers of the level {level!r} are"
            f" {names!r}, which is not a frozenset."
        )
    for mapping in (self.metadata_types, self.native_metadata_types):
      for key, metadata_type in mapping.items():
        if metadata_type not in METADATA_TYPES:
          raise ValueError(
              f"The rules map {key!r} to {metadata_type!r}, which is not a"
              " Knowledge Catalog type class."
          )
    for key in self.native_metadata_types:
      if not _NATIVE_KEY_RE.fullmatch(key):
        raise ValueError(
            f"The native type {key!r} of the rules is not one word in upper"
            " case, so no native type would match it."
        )
    for entity_type in (_CONTAINER, _DATASET):
      if entity_type in self.skipped_entity_types:
        raise ValueError(
            f"The rules skip every entity of the type {entity_type!r}, which"
            " the module maps."
        )
    if (
        self.max_foreign_key_columns is not None
        and self.max_foreign_key_columns < 1
    ):
      raise ValueError(
          "The rules allow foreign keys of at most"
          f" {self.max_foreign_key_columns} columns, so no key would be"
          " written."
      )


def _check_kinds(
    what: str, kinds: Mapping[str, Kind], levels: Sequence[str]
) -> None:
  """Refuses kinds that are not all of the given levels."""
  if not kinds:
    raise ValueError(f"The rules have no {what} kinds.")
  for sub_type, kind in kinds.items():
    if kind.level not in levels:
      raise ValueError(
          f"The rules map the {what} sub-type {sub_type!r} to the level"
          f" {kind.level!r}; a {what} is at one of the levels"
          f" {', '.join(levels)}."
      )


def convert(entities: Sequence[model.Entity], rules: Rules) -> model.Conversion:
  """Maps the entities of a SQL source to objects of the database category.

  A container is a database or a schema, and a dataset is a table or a view,
  by its one sub-type. The hierarchy must be the one that DataHub's SQL
  sources write:

    * A container of the outermost level of `rules.container_kinds`, a
      database, names no container: it is in the top-level object.
    * Any other container is in a container of the level right above its own:
      a schema is in a database.
    * A dataset is in a container of the innermost level: a table is in a
      database if the source has no schemas, and in a schema if it has.

  Every table and view has a schema and the `sql-access` aspect with the
  rules' dialect.

  If `rules.keys` is set, the schema of a table has the primary key and the
  foreign keys that DataHub reports. A key is left out, and never written in
  part, if it cannot be written whole:

    * the primary key, if one of its columns is left out of the schema. The
      table then has the property `primary_key_omitted` with the value
      `true`.
    * a foreign key, if it has more columns than
      `rules.max_foreign_key_columns`, if the table that it refers to is not
      an object of this conversion (the recipe filters it out, or it is in a
      system container), or if one of its columns, in either table, is left
      out of the schema or cannot be told from another column. The table then
      has the property `foreign_keys_omitted` with the number of such keys
      and, if they fit, their names.

  No object has any other property.

  A system container, and every entity in it of any type, is left out
  whatever its form. An entity of a type in `rules.skipped_entity_types` is
  left out. Every other entity that does not have the form above is a
  problem.

  Args:
    entities: Every entity in DataHub's output.
    rules: What is specific to the source.

  Returns:
    The objects, the skipped entities and the problems.
  """
  containers = _Containers(entities, rules)
  objects: list[model.SourceObject] = []
  skipped: list[model.Skipped] = []
  problems: list[model.Problem] = []
  # The foreign keys of each table as DataHub wrote them, by the table's URN.
  written_keys: dict[str, tuple[_WrittenForeignKey, ...]] = {}
  for entity in entities:
    if entity.entity_type == _CONTAINER:
      result = containers.result(entity.urn)
    elif entity.entity_type == _DATASET:
      result = _dataset(entity, containers, rules, written_keys)
    else:
      result = _other(entity, containers, rules)
    if isinstance(result, model.SourceObject):
      objects.append(result)
    elif isinstance(result, model.Skipped):
      skipped.append(result)
    else:
      problems.append(result)
  return model.Conversion(
      _with_foreign_keys(objects, written_keys, rules.max_foreign_key_columns),
      tuple(skipped),
      tuple(problems),
  )


@dataclasses.dataclass(frozen=True)
class _Container:
  """A container as DataHub wrote it.

  Attributes:
    kind: What the container is.
    name: The container's name.
    description: The container's description. None if it has none.
    parent_urn: URN of the container that it names as its own. None if it names
      none.
  """

  kind: Kind
  name: str
  description: str | None
  parent_urn: str | None


@dataclasses.dataclass(frozen=True)
class _Placed:
  """A container that is in its place in the hierarchy.

  Attributes:
    container: The container.
    skip_rule: The rule by which the container is left out. None if it is not.
    inner_skip_rule: The rule by which everything in the container is left out.
      None if it is not.
  """

  container: _Container
  skip_rule: str | None
  inner_skip_rule: str | None


class _Containers:
  """The containers of DataHub's output, each one read and placed once."""

  def __init__(self, entities: Sequence[model.Entity], rules: Rules):
    """Reads the containers.

    Args:
      entities: Every entity in DataHub's output.
      rules: What is specific to the source.
    """
    self._rules = rules
    used = {kind.level for kind in rules.container_kinds.values()}
    # Outermost first: the database, then the schema if the source has one.
    self._levels = tuple(level for level in _CONTAINER_LEVELS if level in used)
    self._read = {
        entity.urn: _read_container(entity, rules)
        for entity in entities
        if entity.entity_type == _CONTAINER
    }
    self._placed: dict[str, _Placed | model.Problem] = {}

  @property
  def innermost_level(self) -> str:
    """The level of the containers that hold the tables and views."""
    return self._levels[-1]

  def __contains__(self, urn: str) -> bool:
    return urn in self._read

  def result(
      self, urn: str
  ) -> model.SourceObject | model.Skipped | model.Problem:
    """Maps the container of a URN."""
    placed = self.placed(urn)
    if isinstance(placed, model.Problem):
      return placed
    if placed.skip_rule is not None:
      return model.Skipped(urn, placed.skip_rule)
    container = placed.container
    return model.SourceObject(
        level=container.kind.level,
        name=container.name,
        native_type=container.kind.native_type,
        properties={},
        urn=urn,
        parent_urn=container.parent_urn,
        description=container.description,
    )

  def inner_skip_rule(self, urn: str | None) -> str | None:
    """Returns the rule that leaves out what is in a container, if any.

    Args:
      urn: URN of a container. None, or the URN of an entity that is not a
        container of the output, has no such rule.
    """
    if urn is None or urn not in self._read:
      return None
    placed = self.placed(urn)
    if isinstance(placed, model.Problem):
      return None
    return placed.inner_skip_rule

  def placed(self, urn: str) -> _Placed | model.Problem:
    """Returns the container of a URN in its place, or what is wrong."""
    if urn not in self._placed:
      self._placed[urn] = self._place(urn)
    return self._placed[urn]

  def _place(self, urn: str) -> _Placed | model.Problem:
    """Checks the place of a container in the hierarchy."""
    read = self._read[urn]
    if isinstance(read, model.Problem):
      return read
    level = read.kind.level
    index = self._levels.index(level)
    inherited = None
    if index == 0:
      if read.parent_urn is not None:
        return model.Problem(
            urn,
            f"the {level} names the container {read.parent_urn}; the"
            f" extractor puts no container above a {level}",
        )
    else:
      outer_level = self._levels[index - 1]
      if read.parent_urn is None:
        return model.Problem(
            urn,
            f"the {level} names no container; the extractor puts every"
            f" {level} in a {outer_level}",
        )
      parent = self._read.get(read.parent_urn)
      if parent is None:
        return model.Problem(
            urn,
            f"the {level} is in {read.parent_urn}, which is not a container of"
            " the extractor's output",
        )
      if isinstance(parent, _Container) and parent.kind.level != outer_level:
        return model.Problem(
            urn,
            f"the {level} is in the {parent.kind.level} {read.parent_urn}; the"
            f" extractor puts every {level} in a {outer_level}",
        )
      # The container that holds this one is of a level further out, so
      # placing it cannot lead back here.
      placed_parent = self.placed(read.parent_urn)
      if isinstance(placed_parent, model.Problem):
        return model.Problem(
            urn,
            f"the {level} is in the container {read.parent_urn}, which cannot"
            " be mapped",
        )
      inherited = placed_parent.inner_skip_rule
    if inherited is not None:
      return _Placed(read, inherited, inherited)
    if read.name in self._rules.system_containers.get(level, frozenset()):
      return _Placed(read, f"system {level}", f"object in a system {level}")
    return _Placed(read, None, None)


def _read_container(
    entity: model.Entity, rules: Rules
) -> _Container | model.Problem:
  """Reads what DataHub wrote for a container."""
  sub_types = entity.aspects.get("subTypes", {}).get("typeNames")
  kind = _kind(sub_types, rules.container_kinds)
  if kind is None:
    return _sub_type_problem(
        entity.urn, _CONTAINER, sub_types, rules.container_kinds
    )
  container_properties = entity.aspects.get("containerProperties", {})
  name = container_properties.get("name")
  problem = _name_problem(entity.urn, kind.level, name)
  if problem is not None:
    return problem
  parent_urn = None
  if "container" in entity.aspects:
    parent_urn = _container_urn(entity)
    if parent_urn is None:
      return model.Problem(
          entity.urn, f"the container aspect of the {kind.level} is empty"
      )
  return _Container(
      kind=kind,
      name=name,
      description=_description(container_properties),
      parent_urn=parent_urn,
  )


def _dataset(
    entity: model.Entity,
    containers: _Containers,
    rules: Rules,
    written_keys: dict[str, tuple["_WrittenForeignKey", ...]],
) -> model.SourceObject | model.Skipped | model.Problem:
  """Maps a dataset to a table or a view.

  Args:
    entity: The dataset.
    containers: The containers of the output.
    rules: What is specific to the source.
    written_keys: Receives the foreign keys of the dataset as DataHub wrote
      them, by the dataset's URN, if the dataset becomes an object.

  Returns:
    The table or the view, without its foreign keys; or why it is left out;
    or what is wrong with it.
  """
  container_urn = _container_urn(entity)
  if container_urn is None:
    return model.Problem(entity.urn, "the dataset names no container")
  if container_urn not in containers:
    return model.Problem(
        entity.urn,
        f"the dataset is in {container_urn}, which is not a container of the"
        " extractor's output",
    )
  holder = containers.placed(container_urn)
  if isinstance(holder, model.Problem):
    return model.Problem(
        entity.urn,
        f"the dataset is in the container {container_urn}, which cannot be"
        " mapped",
    )
  if holder.inner_skip_rule is not None:
    return model.Skipped(entity.urn, holder.inner_skip_rule)
  sub_types = entity.aspects.get("subTypes", {}).get("typeNames")
  kind = _kind(sub_types, rules.dataset_kinds)
  if kind is None:
    return _sub_type_problem(
        entity.urn, _DATASET, sub_types, rules.dataset_kinds
    )
  holder_level = holder.container.kind.level
  if holder_level != containers.innermost_level:
    return model.Problem(
        entity.urn,
        f"the {kind.level} is in the {holder_level} {container_urn}; the"
        f" extractor puts every {kind.level} in a"
        f" {containers.innermost_level}",
    )
  dataset_properties = entity.aspects.get("datasetProperties", {})
  name = dataset_properties.get("name")
  problem = _name_problem(entity.urn, kind.level, name)
  if problem is not None:
    return problem
  if "schemaMetadata" not in entity.aspects:
    return model.Problem(
        entity.urn,
        f"the {kind.level} has no schema; the extractor writes none when it"
        " cannot read the columns",
    )
  schema_metadata = entity.aspects["schemaMetadata"]
  try:
    schema, key_omitted = _schema(schema_metadata.get("fields"), rules)
    foreign_keys = (
        _written_foreign_keys(entity.urn, schema_metadata.get("foreignKeys"))
        if rules.keys
        else ()
    )
  except MalformedSchemaError as error:
    return model.Problem(entity.urn, str(error))
  written_keys[entity.urn] = foreign_keys
  return model.SourceObject(
      level=kind.level,
      name=name,
      native_type=kind.native_type,
      properties={PRIMARY_KEY_OMITTED: "true"} if key_omitted else {},
      urn=entity.urn,
      parent_urn=container_urn,
      schema=schema,
      aspects={database.SQL_ACCESS_ASPECT: {"dialect": rules.dialect}},
      description=_description(dataset_properties),
  )


def _other(
    entity: model.Entity, containers: _Containers, rules: Rules
) -> model.Skipped | model.Problem:
  """Leaves out an entity that is neither a container nor a dataset."""
  rule = containers.inner_skip_rule(_container_urn(entity))
  if rule is not None:
    return model.Skipped(entity.urn, rule)
  if entity.entity_type in rules.skipped_entity_types:
    return model.Skipped(
        entity.urn, rules.skipped_entity_types[entity.entity_type]
    )
  return model.Problem(
      entity.urn,
      f"entities of type {entity.entity_type!r} are not known to come from the"
      " extractor of this source",
  )


def _kind(sub_types: Any, kinds: Mapping[str, Kind]) -> Kind | None:
  """Returns what an entity is by its sub-types; None if they do not say."""
  if (
      isinstance(sub_types, list)
      and len(sub_types) == 1
      and isinstance(sub_types[0], str)
  ):
    return kinds.get(sub_types[0])
  return None


def _sub_type_problem(
    urn: str, what: str, sub_types: Any, kinds: Mapping[str, Kind]
) -> model.Problem:
  return model.Problem(
      urn,
      f"the {what} has sub-types {sub_types!r}; the profile maps a {what} with"
      f" exactly one of {sorted(kinds)!r}",
  )


def _name_problem(urn: str, what: str, name: Any) -> model.Problem | None:
  """Returns what is wrong with the name of an object, if anything.

  Args:
    urn: URN of the entity.
    what: The level of the object, for example `table`.
    name: The name as DataHub wrote it; None if it wrote none.
  """
  if name is None:
    return model.Problem(urn, f"the {what} has no name")
  if not isinstance(name, str):
    return model.Problem(
        urn, f"the name of the {what} is {name!r}, which is not text"
    )
  if not name:
    return model.Problem(urn, f"the name of the {what} is empty")
  return None


def _container_urn(entity: model.Entity) -> str | None:
  """Returns the URN of the container that an entity names, if any."""
  aspect = entity.aspects.get("container")
  urn = aspect.get("container") if isinstance(aspect, Mapping) else None
  return urn if isinstance(urn, str) and urn else None


def _description(properties: Mapping[str, Any]) -> str | None:
  """Returns the description in a properties aspect; None if it has none."""
  description = properties.get("description")
  return description if isinstance(description, str) and description else None


def build_schema(datahub_fields: Any, rules: Rules) -> model.Schema:
  """Builds the schema of a table or a view from DataHub's list of columns.

  Each field of DataHub's list is one column, and its path is the column's
  name. A dot in the path is part of the name: SQL columns are not nested. The
  columns keep DataHub's order.

  A column gets:

    * the native type as its data type, unchanged;
    * the Knowledge Catalog type class of the first word of its native type in
      `rules.native_metadata_types`, else that of DataHub's type class in
      `rules.metadata_types` or `DEFAULT_METADATA_TYPES`, else OTHER;
    * the mode `REQUIRED` if DataHub says that it is not nullable, and
      `NULLABLE` if it is;
    * its comment as its description.

  A column that DataHub gives the type class `ArrayType` holds a list of
  values of a type that DataHub does not report: its mode is `REPEATED` and
  its type class OTHER, whatever its native type.

  `schema_tree.build` leaves out the columns whose names Knowledge Catalog
  rejects and those beyond the number of fields that it takes.

  The primary key of the schema has the columns that DataHub marks as part of
  the key, in the order of the columns: DataHub does not report the order of
  the columns within the key. If one of them is left out of the schema, the
  schema has no primary key.

  Args:
    datahub_fields: The `fields` of DataHub's `schemaMetadata` aspect.
    rules: What is specific to the source.

  Returns:
    The schema, without foreign keys.

  Raises:
    MalformedSchemaError: `datahub_fields` is not a list, one of the columns
      lacks a name, a native type, a `nullable` flag or a type class, has a
      key flag that is not a boolean, or two columns have the same name.
      Nothing is made up for such a column. The message names the column by
      its position in DataHub's list. A profile reports it as a
      `model.Problem` of the dataset.
  """
  return _schema(datahub_fields, rules)[0]


def _schema(datahub_fields: Any, rules: Rules) -> tuple[model.Schema, bool]:
  """Builds a schema, and says whether its primary key was left out.

  Args:
    datahub_fields: The `fields` of DataHub's `schemaMetadata` aspect.
    rules: What is specific to the source.

  Returns:
    The schema as `build_schema` returns it, and whether DataHub marks
    columns as the primary key of which at least one is left out of the
    schema.

  Raises:
    MalformedSchemaError: As `build_schema` raises it.
  """
  if not isinstance(datahub_fields, list):
    raise MalformedSchemaError("the schema has no list of columns")
  flat_fields = []
  key_columns = []
  first_number: dict[str, int] = {}
  for number, datahub_field in enumerate(datahub_fields, start=1):
    field, in_key = _column(number, datahub_field, rules)
    if field.name in first_number:
      raise MalformedSchemaError(
          f"columns {first_number[field.name]} and {number} of the schema have"
          " the same name"
      )
    first_number[field.name] = number
    if in_key:
      key_columns.append(field.name)
    flat_fields.append(
        schema_tree.FlatField(
            segments=(field.name,), raw_path=field.name, payload=field
        )
    )
  nodes, omitted = schema_tree.build(flat_fields)
  fields = tuple(node.payload for node in nodes)
  kept = {field.name for field in fields}
  key_omitted = any(column not in kept for column in key_columns)
  return (
      model.Schema(
          fields,
          omitted,
          primary_key=() if key_omitted else tuple(key_columns),
      ),
      key_omitted,
  )


def _column(
    number: int, datahub_field: Any, rules: Rules
) -> tuple[model.SchemaField, bool]:
  """Reads one column of DataHub's list.

  Args:
    number: The position of the column in DataHub's list, from 1.
    datahub_field: The column as DataHub wrote it.
    rules: What is specific to the source.

  Returns:
    The column as a field of the Knowledge Catalog schema, and whether DataHub
    marks it as part of the primary key. A column without the flag is not.

  Raises:
    MalformedSchemaError: The column lacks one of the facts.
  """
  where = f"column {number} of the schema"
  if not isinstance(datahub_field, dict):
    raise MalformedSchemaError(f"{where} is not a JSON object")
  name = datahub_field.get("fieldPath")
  native_type = datahub_field.get("nativeDataType")
  nullable = datahub_field.get("nullable")
  in_key = datahub_field.get("isPartOfKey", False) if rules.keys else False
  type_class = _type_class(datahub_field)
  if not isinstance(name, str):
    raise MalformedSchemaError(f"{where} has no fieldPath")
  if not isinstance(native_type, str) or not native_type:
    raise MalformedSchemaError(f"{where} has no nativeDataType")
  if not isinstance(nullable, bool):
    raise MalformedSchemaError(f"{where} has no nullable flag")
  if not isinstance(in_key, bool):
    raise MalformedSchemaError(f"{where} has a key flag that is not a boolean")
  if type_class is None:
    raise MalformedSchemaError(f"{where} has no type")
  if type_class == _ARRAY_TYPE:
    metadata_type = _OTHER
    mode = _REPEATED
  else:
    metadata_type = _metadata_type(native_type, type_class, rules)
    mode = _NULLABLE if nullable else _REQUIRED
  field = model.SchemaField(
      name=name,
      data_type=native_type,
      metadata_type=metadata_type,
      mode=mode,
      annotations={},
      description=_description(datahub_field),
  )
  return field, in_key


@dataclasses.dataclass(frozen=True)
class _WrittenForeignKey:
  """A foreign key as DataHub wrote it.

  Attributes:
    name: The name of the constraint. None if DataHub wrote none.
    referenced_urn: URN of the dataset that the key refers to.
    columns: The pairs of a column of the table and the column that it refers
      to, each as DataHub writes the name inside the URN of a column: with the
      characters of `_IN_COLUMN_URN` replaced.
  """

  name: str | None
  referenced_urn: str
  columns: tuple[tuple[str, str], ...]


def _written_foreign_keys(
    urn: str, datahub_keys: Any
) -> tuple[_WrittenForeignKey, ...]:
  """Reads the foreign keys of DataHub's `schemaMetadata` aspect.

  DataHub writes a key as

    {"name": "fk_items_sku",
     "sourceFields": ["urn:li:schemaField:(DATASET_URN,sku)"],
     "foreignFields": ["urn:li:schemaField:(OTHER_DATASET_URN,sku)"],
     "foreignDataset": "OTHER_DATASET_URN"}

  with the two lists in the order of the key: the first column refers to the
  first referenced column.

  Args:
    urn: URN of the dataset that has the keys.
    datahub_keys: The `foreignKeys` of the aspect. None if it has none.

  Returns:
    The keys, in DataHub's order.

  Raises:
    MalformedSchemaError: The keys are not a list, or a key lacks its dataset,
      has no columns, has lists of different lengths, or names a column that
      is not a column of its dataset. The message names the key by its
      position in DataHub's list.
  """
  if datahub_keys is None:
    return ()
  if not isinstance(datahub_keys, list):
    raise MalformedSchemaError("the foreign keys of the schema are not a list")
  keys = []
  for number, datahub_key in enumerate(datahub_keys, start=1):
    where = f"foreign key {number} of the schema"
    if not isinstance(datahub_key, dict):
      raise MalformedSchemaError(f"{where} is not a JSON object")
    referenced_urn = datahub_key.get("foreignDataset")
    own = datahub_key.get("sourceFields")
    referenced = datahub_key.get("foreignFields")
    name = datahub_key.get("name")
    if not isinstance(referenced_urn, str) or not referenced_urn:
      raise MalformedSchemaError(f"{where} names no dataset")
    if not isinstance(own, list) or not isinstance(referenced, list) or not own:
      raise MalformedSchemaError(f"{where} has no columns")
    if len(own) != len(referenced):
      raise MalformedSchemaError(
          f"{where} has {len(own)} columns that refer to {len(referenced)}"
          " columns"
      )
    keys.append(
        _WrittenForeignKey(
            name=name if isinstance(name, str) and name else None,
            referenced_urn=referenced_urn,
            columns=tuple(
                (
                    _column_in_urn(where, own_column, urn),
                    _column_in_urn(where, referenced_column, referenced_urn),
                )
                for own_column, referenced_column in zip(own, referenced)
            ),
        )
    )
  return tuple(keys)


def _column_in_urn(where: str, column_urn: Any, dataset_urn: str) -> str:
  """Returns the name of a column as the URN of the column has it.

  Args:
    where: Which foreign key the URN is from, for the message.
    column_urn: URN of a column: `urn:li:schemaField:(DATASET_URN,NAME)`.
    dataset_urn: URN of the dataset that the column must be a column of.

  Raises:
    MalformedSchemaError: The URN is not the URN of a column of the dataset.
  """
  prefix = f"{_COLUMN_URN_PREFIX}{dataset_urn},"
  if (
      not isinstance(column_urn, str)
      or not column_urn.startswith(prefix)
      or not column_urn.endswith(")")
      or len(column_urn) == len(prefix) + 1
  ):
    raise MalformedSchemaError(
        f"{where} names a column that is not a column of {dataset_urn}"
    )
  return column_urn[len(prefix) : -1]


def _with_foreign_keys(
    objects: Sequence[model.SourceObject],
    written_keys: Mapping[str, Sequence[_WrittenForeignKey]],
    max_columns: int | None,
) -> tuple[model.SourceObject, ...]:
  """Gives each table the foreign keys that can be written whole.

  A foreign key is written if it has no more than `max_columns` columns, the
  table that it refers to is one of the objects and has a schema, and each of
  its columns, in both tables, is one field of the schema. A column is found
  by its name as DataHub writes it in the URN of a column; two fields of one
  schema that DataHub writes alike there, such as `a,b` and `a%2Cb`, cannot
  be told apart, and a key that names one of them is not written.

  Args:
    objects: The objects of the conversion, without foreign keys.
    written_keys: The foreign keys as DataHub wrote them, by the URN of the
      table that has them.
    max_columns: The most columns that a written key may have. None: any number.

  Returns:
    The objects. A table with keys that are not written has the property
    `foreign_keys_omitted`.
  """
  # For each object with a schema: its fields by their names in a column URN.
  fields_by_urn: dict[str | None, Mapping[str, str | None]] = {}
  for obj in objects:
    if obj.schema is not None:
      fields_by_urn[obj.urn] = _fields_in_urn(obj.schema)
  result = []
  for obj in objects:
    keys = written_keys.get(obj.urn or "", ())
    if not keys or obj.schema is None:
      result.append(obj)
      continue
    own_fields = fields_by_urn[obj.urn]
    kept = []
    omitted = []
    for key in keys:
      if max_columns is not None and len(key.columns) > max_columns:
        omitted.append(key.name)
        continue
      referenced_fields = fields_by_urn.get(key.referenced_urn)
      columns = []
      if referenced_fields is not None:
        for own_column, referenced_column in key.columns:
          own = own_fields.get(own_column)
          referenced = referenced_fields.get(referenced_column)
          if own is None or referenced is None:
            break
          columns.append((own, referenced))
      if len(columns) == len(key.columns):
        kept.append(
            model.ForeignKey(
                referenced_urn=key.referenced_urn,
                columns=tuple(columns),
                name=key.name,
            )
        )
      else:
        omitted.append(key.name)
    properties = dict(obj.properties)
    if omitted:
      properties[FOREIGN_KEYS_OMITTED] = _omitted_keys_property(omitted)
    result.append(
        dataclasses.replace(
            obj,
            properties=properties,
            schema=dataclasses.replace(obj.schema, foreign_keys=tuple(kept)),
        )
    )
  return tuple(result)


def _fields_in_urn(schema: model.Schema) -> Mapping[str, str | None]:
  """Returns the fields of a schema by their names in the URN of a column.

  Args:
    schema: The schema of a table or a view.

  Returns:
    The name of each top-level field, by the name as DataHub writes it in the
    URN of a column. None for a name in a URN that more than one field has.
  """
  counts = collections.Counter(
      _in_column_urn(field.name) for field in schema.fields
  )
  return {
      _in_column_urn(field.name): (
          field.name if counts[_in_column_urn(field.name)] == 1 else None
      )
      for field in schema.fields
  }


def _in_column_urn(name: str) -> str:
  """Returns the name of a column as DataHub writes it in a column URN."""
  return "".join(_IN_COLUMN_URN.get(character, character) for character in name)


def _omitted_keys_property(names: Sequence[str | None]) -> str:
  """Formats the count of omitted foreign keys, with their names if they fit.

  Args:
    names: The name of each omitted key; None for a key without a name.

  Returns:
    The count, followed by the names in brackets if every key has a name and
    the text is no longer than `_MAX_OMITTED_NAMES_BYTES`: `2 (fk_a, fk_b)`.
  """
  count = str(len(names))
  if any(name is None for name in names):
    return count
  with_names = f"{count} ({', '.join(names)})"
  if len(with_names.encode("utf-8")) <= _MAX_OMITTED_NAMES_BYTES:
    return with_names
  return count


def _type_class(datahub_field: Mapping[str, Any]) -> str | None:
  """Returns the short name of DataHub's type class of a column.

  The record form writes the class as `com.linkedin.schema.NumberType`, and
  the older snapshot form as `com.linkedin.pegasus2avro.schema.NumberType`:
  both are `NumberType`.

  Args:
    datahub_field: One column of DataHub's list, for example with `type` =
      `{"type": {"com.linkedin.schema.StringType": {}}}`.

  Returns:
    The short name. None if the column has no type of this form.
  """
  outer = datahub_field.get("type")
  wrapper = outer.get("type") if isinstance(outer, dict) else None
  if not isinstance(wrapper, dict) or len(wrapper) != 1:
    return None
  (class_name,) = wrapper
  return class_name.rpartition(".")[2] or None


def _metadata_type(native_type: str, type_class: str, rules: Rules) -> str:
  """Returns the Knowledge Catalog type class of a column that is no list."""
  first_word = _FIRST_WORD_RE.match(native_type)
  if first_word is not None:
    key = first_word.group().upper()
    if key in rules.native_metadata_types:
      return rules.native_metadata_types[key]
  if type_class in rules.metadata_types:
    return rules.metadata_types[type_class]
  return DEFAULT_METADATA_TYPES.get(type_class, _OTHER)
