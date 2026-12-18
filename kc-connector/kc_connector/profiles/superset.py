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

"""The Apache Superset source profile.

How DataHub's Superset source maps to the BI category:

  Superset                 DataHub                       Knowledge Catalog
  Superset instance        no entity; the recipe's       instance
                           `platform_instance`
  dashboard                dashboard                     dashboard
  chart                    chart                         chart
  dataset                  dataset                       dataset
  charts of a dashboard    the dashboard's charts        entry links
  dataset that a chart     the chart's inputs            entry links
  reads
  tag                      tag                           `business-tags` of the
                                                         objects that have it
  warehouse table that a   named in the dataset's        not imported
  dataset reads            upstreams; no entity

Superset has no folders: every dashboard, chart and dataset is under the
instance. A dashboard and a chart are identified by the number that Superset
gives them. The extractor puts the recipe's `platform_instance` in front of
that number in its identifiers; the profile takes it off again.

The extractor identifies a dataset by the names of its database, its schema
and itself, and not by its number, and it does not put the platform instance
into that identifier. The profile takes the number from the dataset's link to
Superset, so that a dataset that is renamed keeps its entry.

The extractor writes no platform instance aspect on any entity.
"""

from collections.abc import Mapping, Sequence
import re
import types
from typing import Any
import urllib.parse

from kc_connector.categories import bi
from kc_connector.core import model
from kc_connector.core import urls
from kc_connector.profiles import bi_common

_SYSTEM = "superset"
_DASHBOARD_PREFIX = "urn:li:dashboard:(superset,"
_CHART_PREFIX = "urn:li:chart:(superset,"
# `DATABASE.SCHEMA.NAME` of a dataset, as the extractor joins them.
_DATASET_URN_RE = re.compile(
    r"urn:li:dataset:\(urn:li:dataPlatform:superset,(.+),[A-Z0-9_]+\)"
)
# The extractor makes tags of its own with this prefix, for example
# `superset:virtual` on a dataset that is defined by a query.
_TAG_PREFIX = "urn:li:tag:"
_EXTRACTOR_TAG_PREFIX = "superset:"
_VIRTUAL_TAG = "superset:virtual"
_CLOSING_DELIMITERS: Mapping[str, str] = types.MappingProxyType({
    "{": "}",
    "(": ")",
    "[": "]",
})
_OPENING_DELIMITERS: Mapping[str, str] = types.MappingProxyType({
    "}": "{",
    ")": "(",
    "]": "[",
})
_CUSTOM_LABEL = "_custom_label"
_CUSTOM_LABEL_LEN = len(_CUSTOM_LABEL)
# SQL keywords that may immediately follow a closing single quote with no space
# (e.g. `'secret, val'THEN 1 END`), distinguishing them from contractions such
# as `Customer's` or `o'brien`.
_POST_QUOTE_SQL_KEYWORDS = frozenset({
    "AND",
    "AS",
    "BETWEEN",
    "CASE",
    "COLLATE",
    "ELSE",
    "END",
    "ESCAPE",
    "EXCEPT",
    "FOR",
    "FROM",
    "GLOB",
    "GROUP",
    "HAVING",
    "ILIKE",
    "IN",
    "INTERSECT",
    "IS",
    "LIKE",
    "LIMIT",
    "MATCH",
    "NOT",
    "OFFSET",
    "OR",
    "ORDER",
    "OVER",
    "REGEXP",
    "RLIKE",
    "SIMILAR",
    "THEN",
    "UNION",
    "USING",
    "WHEN",
    "WHERE",
})
_PopKey = tuple[int, int, str | None]


class SupersetProfile(model.Profile):
  """DataHub's `superset` source."""

  source_type = "superset"
  platform = "superset"
  category = bi.MAPPING
  # Superset has no folders: a run owns no folder entries.
  levels = (bi.INSTANCE, bi.DASHBOARD, bi.CHART, bi.DATASET)
  entry_source_system = "SUPERSET"
  properties_system = "SUPERSET"
  fqn_system = bi_common.fqn_system(_SYSTEM)
  fqn_subtypes = bi_common.fqn_subtypes(levels)
  key_setting = "platform_instance"
  recipe_settings = ("platform_instance",)
  recipe_rules = (
      model.RecipeRule(
          setting="ingest_datasets",
          allowed=(True,),
          required=True,
          reason=(
              "otherwise the extractor reports no datasets and the"
              " import deletes existing dataset entries"
          ),
      ),
      model.RecipeRule(
          setting="ingest_dashboards",
          allowed=(True,),
          required=False,
          reason=(
              "otherwise the extractor reports no dashboards and the"
              " import deletes existing dashboard entries"
          ),
      ),
      model.RecipeRule(
          setting="ingest_charts",
          allowed=(True,),
          required=False,
          reason=(
              "otherwise the extractor reports no charts and the"
              " import deletes existing chart entries"
          ),
      ),
  )
  normal_warnings = (
      model.WarningRule(
          title="Missing position_json",
          message="Dashboard detail returned no position_json.",
          meaning=(
              "Superset gave no layout for a dashboard; the extractor then"
              " asks Superset for the charts of the dashboard directly"
          ),
      ),
  )
  aspects_read = frozenset({
      "dashboardInfo",
      "chartInfo",
      "datasetProperties",
      "schemaMetadata",
      "ownership",
      "globalTags",
  })
  # The extractor writes no platform instance aspect, and a dataset and a tag
  # do not have the instance in their identifiers either.
  instance_less_entity_types = frozenset(
      {"dashboard", "chart", "dataset", "tag"}
  )

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    return bi_common.top_level(key, "INSTANCE")

  def convert(
      self, entities: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    key = settings["platform_instance"]
    objects: list[model.SourceObject] = []
    skipped: list[model.Skipped] = []
    problems: list[model.Problem] = []
    for entity in entities:
      if entity.entity_type == "dashboard":
        result = _dashboard(entity, key)
      elif entity.entity_type == "chart":
        result = _chart(entity, key)
      elif entity.entity_type == "dataset":
        result = _dataset(entity)
      elif entity.entity_type == "tag":
        result = model.Skipped(
            entity.urn, "tag, written on the objects that have it"
        )
      else:
        result = model.Problem(
            entity.urn,
            f"entities of type {entity.entity_type!r} are not known to come"
            " from the Superset extractor",
        )
      if isinstance(result, model.SourceObject):
        objects.append(result)
      elif isinstance(result, model.Skipped):
        skipped.append(result)
      else:
        problems.append(result)
    return model.Conversion(
        tuple(objects),
        tuple(skipped),
        tuple(problems),
        links=bi_common.links(entities, {obj.urn: obj for obj in objects}),
    )


def _dashboard(
    entity: model.Entity, key: str
) -> model.SourceObject | model.Problem:
  """Maps a dashboard."""
  dashboard_id = bi_common.own_id(entity.urn, _DASHBOARD_PREFIX, key)
  info = entity.aspects.get("dashboardInfo", {})
  title = bi_common.text(info.get("title"))
  if dashboard_id is None or title is None:
    return model.Problem(
        entity.urn,
        "the dashboard has no ID of this instance or no title in Superset",
    )
  custom = bi_common.custom_properties(info)
  aspects = _aspects(entity)
  bi_common.add_aspect(
      aspects, bi.SOURCE_CERTIFICATION_ASPECT, _certification(custom)
  )
  properties = {}
  status = _custom_text(custom, "Status")
  if status:
    properties["status"] = status
  bi_common.add_external_url(
      properties, info.get("externalUrl"), info.get("dashboardUrl")
  )
  return model.SourceObject(
      level=bi.DASHBOARD,
      name=dashboard_id,
      display_name=title,
      native_type="DASHBOARD",
      properties=properties,
      urn=entity.urn,
      # Superset has no folders.
      parent_urn=None,
      aspects=aspects,
      description=bi_common.text(info.get("description")),
  )


def _chart(
    entity: model.Entity, key: str
) -> model.SourceObject | model.Problem:
  """Maps a chart."""
  chart_id = bi_common.own_id(entity.urn, _CHART_PREFIX, key)
  info = entity.aspects.get("chartInfo", {})
  title = bi_common.text(info.get("title"))
  if chart_id is None or title is None:
    return model.Problem(
        entity.urn,
        "the chart has no ID of this instance or no title in Superset",
    )
  custom = bi_common.custom_properties(info)
  aspects = _aspects(entity)
  bi_common.add_aspect(
      aspects,
      bi.CHART_ASPECT,
      bi_common.chart(
          chart_type=info.get("type"),
          measures=custom.get("Metrics"),
          dimensions=_clean_dimensions(custom.get("Dimensions")),
      ),
  )
  properties: dict[str, str] = {}
  bi_common.add_external_url(
      properties, info.get("externalUrl"), info.get("chartUrl")
  )
  # Chart filters can hold literal data values, so they are not imported.
  return model.SourceObject(
      level=bi.CHART,
      name=chart_id,
      display_name=title,
      native_type="CHART",
      properties=properties,
      urn=entity.urn,
      parent_urn=None,
      aspects=aspects,
      description=bi_common.text(info.get("description")),
  )


def _dataset_id(url: str | None) -> str | None:
  """Returns the ASCII numeric `datasource_id` query parameter of `url`."""
  if not url:
    return None
  try:
    query = urllib.parse.urlsplit(url).query
  except ValueError:
    return None
  values = urllib.parse.parse_qs(query, keep_blank_values=True).get(
      "datasource_id"
  )
  if not values or len(values) != 1:
    return None
  dataset_id = values[0]
  if not (dataset_id.isascii() and dataset_id.isdigit()):
    return None
  return dataset_id


def _dataset(entity: model.Entity) -> model.SourceObject | model.Problem:
  """Maps a dataset."""
  match = _DATASET_URN_RE.fullmatch(entity.urn)
  info = entity.aspects.get("datasetProperties", {})
  name = bi_common.text(info.get("name"))
  url = urls.sanitize_external_url(info.get("externalUrl"))
  dataset_id = _dataset_id(url)
  if not match or name is None or url is None or dataset_id is None:
    return model.Problem(
        entity.urn,
        "the dataset is not a Superset dataset with a name and with its"
        " number in its link to Superset",
    )
  # Where Superset reads the dataset: `DATABASE.SCHEMA.NAME`.
  properties = {"qualified_name": match.group(1), "externalUrl": url}
  schema, omitted_schema_fields = bi_common.schema(entity.aspects)
  return model.SourceObject(
      level=bi.DATASET,
      name=dataset_id,
      display_name=name,
      native_type="VIRTUAL_DATASET" if _is_virtual(entity) else "DATASET",
      properties=properties,
      urn=entity.urn,
      parent_urn=None,
      schema=schema,
      aspects=_aspects(entity),
      description=bi_common.text(info.get("description")),
      omitted_schema_fields=omitted_schema_fields,
  )


def _tags(entity: model.Entity) -> list[Any]:
  global_tags = entity.aspects.get("globalTags")
  tags = global_tags.get("tags") if isinstance(global_tags, Mapping) else None
  return tags if isinstance(tags, list) else []


def _tag_name(tag: Any) -> str | None:
  """Returns the URL-decoded tag name of a `globalTags` entry, or None."""
  if not isinstance(tag, Mapping):
    return None
  urn = tag.get("tag")
  if not isinstance(urn, str) or not urn.startswith(_TAG_PREFIX):
    return None
  return urllib.parse.unquote(urn[len(_TAG_PREFIX) :])


def _is_virtual(entity: model.Entity) -> bool:
  """Returns whether the extractor marks a dataset as defined by a query."""
  return any(_tag_name(tag) == _VIRTUAL_TAG for tag in _tags(entity))


def _aspects(entity: model.Entity) -> dict[str, Mapping[str, Any]]:
  """Returns the owners and the tags of an entity, as aspects.

  The tags that the extractor makes itself are not tags in Superset and are
  left out.

  Args:
    entity: The entity.
  """
  own_tags = [
      tag
      for tag in _tags(entity)
      if not (
          (name := _tag_name(tag)) is not None
          and name.startswith(_EXTRACTOR_TAG_PREFIX)
      )
  ]
  aspects: dict[str, Mapping[str, Any]] = {}
  bi_common.add_aspect(
      aspects, bi.CONTACTS_ASPECT, bi_common.contacts(entity.aspects)
  )
  bi_common.add_aspect(
      aspects,
      bi.BUSINESS_TAGS_ASPECT,
      bi_common.business_tags({"globalTags": {"tags": own_tags}}),
  )
  return aspects


def _custom_text(custom: Mapping[str, str], key: str) -> str | None:
  """Returns a non-empty custom property value that is not Python's 'None'."""
  value = custom.get(key, "").strip()
  if not value or value == "None":
    return None
  return value


def _is_escaped(text: str, idx: int) -> bool:
  """Returns whether `text[idx]` is preceded by an odd number of `\\`."""
  backslashes = 0
  pos = idx - 1
  while pos >= 0 and text[pos] == "\\":
    backslashes += 1
    pos -= 1
  return (backslashes % 2) == 1


def _is_valid_dict_tail(piece: str, close_idx: int, trimmed_end: int) -> bool:
  """Returns whether `piece[close_idx + 1 : trimmed_end]` is empty or suffix."""
  tail_start = close_idx + 1
  if tail_start >= trimmed_end:
    return True
  while tail_start < trimmed_end and piece[tail_start].isspace():
    tail_start += 1
  return trimmed_end - tail_start == _CUSTOM_LABEL_LEN and piece.startswith(
      _CUSTOM_LABEL, tail_start, trimmed_end
  )


def _resolve_pop(
    pieces: list[str],
    start_j: int,
    start_i: int,
    start_quote: str | None,
    pop_cache: dict[_PopKey, tuple[int, int] | None],
) -> tuple[int, int] | None:
  """Returns `(piece_idx, close_i)` of the first unmatched `}`, or None.

  Scans forward from `(start_j, start_i)` with initial quote state
  `start_quote` (using Python `str(dict)` backslash escaping) until relative
  `{` / `}` brace depth drops from `0` to `-1`. Every piece-boundary and
  post-brace resume state is memoized in `pop_cache`, guaranteeing O(L) total
  work across all calls in `_clean_dimensions()`.
  """
  start_key: _PopKey = (start_j, start_i, start_quote)
  if start_key in pop_cache:
    return pop_cache[start_key]
  # `at_depth[d]` holds states waiting for relative depth to drop below `d`.
  at_depth: list[list[_PopKey]] = [[]]
  j = start_j
  i = start_i
  quote = start_quote
  count = len(pieces)
  while j < count:
    key: _PopKey = (j, i, quote)
    if key in pop_cache:
      target = pop_cache[key]
      if target is None:
        break
      for state in at_depth.pop():
        pop_cache[state] = target
      if not at_depth:
        return target
      close_j, close_i = target
      if close_i + 1 < len(pieces[close_j]):
        j = close_j
        i = close_i + 1
      else:
        j = close_j + 1
        i = 0
      quote = None
      continue
    at_depth[-1].append(key)
    piece = pieces[j]
    length = len(piece)
    while i < length:
      ch = piece[i]
      if quote is not None:
        # Python `str(dict)` escapes quotes and backslashes with `\`.
        if ch == "\\":
          i += 2
          continue
        if ch == quote:
          quote = None
      elif ch in ("'", '"'):
        quote = ch
      elif ch == "{":
        at_depth.append([])
        if i + 1 < length:
          next_key: _PopKey = (j, i + 1, None)
          if next_key in pop_cache:
            break
          at_depth[-1].append(next_key)
      elif ch == "}":
        target = (j, i)
        for state in at_depth.pop():
          pop_cache[state] = target
        if not at_depth:
          return target
        if i + 1 < length:
          next_key = (j, i + 1, None)
          if next_key in pop_cache:
            break
          at_depth[-1].append(next_key)
      i += 1
    else:
      j += 1
      i = 0
      continue
    # Broke out of the inner loop because `(j, i + 1, None)` is already cached.
    i += 1
  for level_states in at_depth:
    for state in level_states:
      pop_cache[state] = None
  return None


def _find_dict_end(
    pieces: list[str],
    start_idx: int,
    pop_cache: dict[_PopKey, tuple[int, int] | None],
) -> int | None:
  """Returns the last piece index of a balanced `{...}` dict repr, or None."""
  piece = pieces[start_idx]
  open_i = 0
  length = len(piece)
  while open_i < length and piece[open_i].isspace():
    open_i += 1
  if open_i + 1 < length:
    target = _resolve_pop(pieces, start_idx, open_i + 1, None, pop_cache)
  else:
    target = _resolve_pop(pieces, start_idx + 1, 0, None, pop_cache)
  if target is None:
    return None
  close_j, close_i = target
  close_piece = pieces[close_j]
  trimmed_end = len(close_piece)
  while trimmed_end > 0 and close_piece[trimmed_end - 1].isspace():
    trimmed_end -= 1
  if _is_valid_dict_tail(close_piece, close_i, trimmed_end):
    return close_j
  return None


def _is_closing_single_quote(piece: str, idx: int) -> bool:
  """Returns whether `piece[idx]` (`'`) can close a SQL string literal."""
  next_idx = idx + 1
  length = len(piece)
  if next_idx == length or not piece[next_idx].isalnum():
    return True
  end = next_idx
  while end < length and (piece[end].isalnum() or piece[end] == "_"):
    end += 1
  word = piece[next_idx:end]
  if word.endswith(_CUSTOM_LABEL):
    word = word[: -_CUSTOM_LABEL_LEN]
  return word.upper() in _POST_QUOTE_SQL_KEYWORDS


def _scan_piece_backward(
    piece: str,
    quote: str | None,
    stack: list[str],
    *,
    backslash_escape: bool,
) -> tuple[str | None, bool]:
  """Scans `piece` right-to-left updating quote state and bracket `stack`.

  Returns `(new_quote, valid)`. `valid` is False if an unmatched opening
  bracket is found at top level (cannot be closed by pieces to the left).
  """
  length = len(piece)
  i = length - 1
  while i >= 0:
    ch = piece[i]
    if quote is not None:
      if ch == quote and not (backslash_escape and _is_escaped(piece, i)):
        # Doubled quote (`''`, `""`, or ``` `` ```) inside a SQL literal or
        # identifier is an escaped character, not the opening delimiter.
        if (
            i > 0
            and piece[i - 1] == quote
            and not (backslash_escape and _is_escaped(piece, i - 1))
        ):
          i -= 2
          continue
        quote = None
      i -= 1
      continue
    if ch in ("'", '"', "`"):
      if not (backslash_escape and _is_escaped(piece, i)) and (
          ch != "'" or _is_closing_single_quote(piece, i)
      ):
        quote = ch
      i -= 1
      continue
    if ch in _OPENING_DELIMITERS:
      stack.append(_OPENING_DELIMITERS[ch])
    elif ch in _CLOSING_DELIMITERS:
      if not stack or stack[-1] != ch:
        return quote, False
      stack.pop()
    i -= 1
  return quote, True


def _find_custom_label_start(
    pieces: list[str],
    end_idx: int,
    label_dropped: list[bool],
    *,
    backslash_escape: bool,
) -> int:
  """Returns the first piece index of the `_custom_label` token at `end_idx`."""
  quote: str | None = None
  stack: list[str] = []
  for j in range(end_idx, -1, -1):
    if j < end_idx and (
        label_dropped[j] or pieces[j].rstrip().endswith(_CUSTOM_LABEL)
    ):
      return end_idx
    quote, valid = _scan_piece_backward(
        pieces[j], quote, stack, backslash_escape=backslash_escape
    )
    if not valid:
      return end_idx
    if quote is None and not stack:
      return j
  return end_idx


def _clean_dimensions(value: str | None) -> str | None:
  """Drops raw ad-hoc groupby dict reprs and `_custom_label` suffixes.

  DataHub joins Superset `groupby` entries with `, `, stringifying unlabeled
  ad-hoc SQL dicts via `str(item)` and suffixing labeled ad-hoc dicts with
  `_custom_label`. Neither is a plain column name and both can carry SQL text,
  so they are omitted before `bi_common.chart` splits on `, `.

  Balanced `{...}` dict reprs are dropped forward from token starts, and
  `_custom_label` expressions are matched independently backward across `, `
  under both backslash-escaped (MySQL/BigQuery) and ANSI SQL (`''`-only)
  quoting. Running the two passes independently prevents `{...}` fragments
  inside a SQL string literal from truncating a `_custom_label` scan, while
  scanning `_custom_label` entries backward keeps stray apostrophes, quotes, or
  brackets in earlier plain column names (such as `n'a`, `pipe_2"`,
  `foo (bar)'s`, or `bad(name`) from shifting quote parity or bridging into SQL
  expressions.

  Args:
    value: The raw `Dimensions` string from `ChartInfo.customProperties`.

  Returns:
    The remaining plain dimension names joined with `, `, or None if none stay.
  """
  if not value:
    return None
  pieces = value.split(", ")
  count = len(pieces)
  dict_dropped = [False] * count
  pop_cache: dict[_PopKey, tuple[int, int] | None] = {}

  i = 0
  while i < count:
    if pieces[i].lstrip().startswith("{"):
      end = _find_dict_end(pieces, i, pop_cache)
      if end is not None:
        for k in range(i, end + 1):
          dict_dropped[k] = True
        i = end + 1
        continue
    i += 1

  label_dropped = [False] * count
  i = count - 1
  while i >= 0:
    if not label_dropped[i] and pieces[i].rstrip().endswith(_CUSTOM_LABEL):
      start_bs = _find_custom_label_start(
          pieces, i, label_dropped, backslash_escape=True
      )
      start_ansi = _find_custom_label_start(
          pieces, i, label_dropped, backslash_escape=False
      )
      start = min(start_bs, start_ansi)
      for k in range(start, i + 1):
        label_dropped[k] = True
      i = start - 1
      continue
    i -= 1

  kept = [
      token
      for idx, piece in enumerate(pieces)
      if not (dict_dropped[idx] or label_dropped[idx])
      and (token := piece.strip())
      and not token.startswith("{")
      and not token.endswith(_CUSTOM_LABEL)
  ]
  return ", ".join(kept) or None


def _certification(custom: Mapping[str, str]) -> Mapping[str, Any] | None:
  """Maps the certification of a dashboard to `source-certification`.

  Args:
    custom: The extractor's properties of the dashboard.

  Returns:
    The data, or None if the extractor does not say whether the dashboard is
    certified: the aspect is then left out.
  """
  certified = {"true": True, "false": False}.get(custom.get("IsCertified", ""))
  if certified is None:
    return None
  data: dict[str, Any] = {"certified": certified}
  if certified:
    certified_by = _custom_text(custom, "CertifiedBy")
    if certified_by:
      data["certifiedBy"] = certified_by
    note = _custom_text(custom, "CertificationDetails")
    if note:
      data["note"] = note
  return data
