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

"""Names the datasets that ETL tasks read and write, for `task-io`.

DataHub names a dataset with a URN,
`urn:li:dataset:(urn:li:dataPlatform:{platform},{name},{env})`, where `name` is
what the extractor built, with the platform instance in front when one is set.
`task-io` names a dataset by its fully qualified name:

*   Knowledge Catalog's own fully qualified name when the URN holds every part
    of it, for example `bigquery:project.dataset.table` for
    `urn:li:dataset:(urn:li:dataPlatform:bigquery,project.dataset.table,PROD)`.
    The name then matches the dataset's entry in Knowledge Catalog.
*   Otherwise DataHub's URN, unchanged. A Kafka URN has the topic but not the
    cluster, so no `kafka:` name can be built from it; a URN of the `file`
    platform joins host and path with `.`, so the path can't be recovered.

A rule builds a name only when the URN has exactly the parts the name needs; it
never guesses a part, such as a host or a project.
"""

from collections.abc import Callable
import dataclasses
import re

from kc_connector.core import import_items

# The environment (`env`, DataHub's fabric type) at the end of a URN, such as
# `PROD` or `NON_PROD`. DataHub accepts any name of letters, digits and
# underscores.
ENV_PATTERN = r"[A-Za-z0-9_]+"

_DATASET_URN_RE = re.compile(
    rf"urn:li:dataset:\(urn:li:dataPlatform:([^,()]+),(.+),({ENV_PATTERN})\)",
    re.DOTALL,
)

# DataHub's platform IDs whose system in Knowledge Catalog has another name.
# `system` of a dataset named by its URN is then still Knowledge Catalog's, so
# that `inputSystem` and `outputSystem` find it either way.
_KC_SYSTEMS = {
    "postgres": "postgresql",
    "mssql": "sqlserver",
    "glue": "aws_glue",
    "hive": "hive_metastore",
}


@dataclasses.dataclass(frozen=True)
class DatasetName:
  """The name of a dataset in `task-io`.

  Attributes:
    fully_qualified_name: Knowledge Catalog's fully qualified name, or DataHub's
      URN when none can be built.
    system: Knowledge Catalog's system of the dataset, for example `bigquery`;
      DataHub's platform ID when Knowledge Catalog has no such system.
    name: The dataset's own short name, for example `orders`.
    is_kc: Whether `fully_qualified_name` is Knowledge Catalog's.
  """

  fully_qualified_name: str
  system: str
  name: str
  is_kc: bool


def _bigquery(name: str) -> tuple[str, str] | None:
  parts = name.split(".")
  if len(parts) != 3 or not all(parts):
    return None
  return _fqn("bigquery", parts), parts[2]


def _bucket_path(system: str) -> Callable[[str], tuple[str, str] | None]:
  """Builds `{system}:{bucket}.{path}` from DataHub's `{bucket}/{path}`."""

  def build(name: str) -> tuple[str, str] | None:
    bucket, slash, path = name.strip("/").partition("/")
    if not bucket:
      return None
    if not slash or not path:
      return _fqn(system, [bucket]), bucket
    return _fqn(system, [bucket, path]), path.rstrip("/").rsplit("/", 1)[-1]

  return build


# DataHub platform ID -> rule that builds Knowledge Catalog's name and short
# name from the URN's `name`, or returns None.
_RULES: dict[str, Callable[[str], tuple[str, str] | None]] = {
    "bigquery": _bigquery,
    "s3": _bucket_path("s3"),
    "gcs": _bucket_path("gcs"),
}


def _fqn(system: str, segments: list[str]) -> str:
  return f"{system}:" + ".".join(
      import_items.format_fqn_segment(s) for s in segments
  )


def _short_name(name: str) -> str:
  parts = [p for p in re.split(r"[./]", name) if p]
  return parts[-1] if parts else name


def dataset_name(urn: str) -> DatasetName | None:
  """Names a dataset of DataHub's output.

  Args:
    urn: DataHub's URN of the dataset.

  Returns:
    Knowledge Catalog's name when it can be built, else the URN; None if `urn`
    is not a dataset URN or the name would be too long for Knowledge Catalog.
  """
  match = _DATASET_URN_RE.fullmatch(urn)
  if not match:
    return None
  platform, name = match.group(1), match.group(2)
  rule = _RULES.get(platform)
  built = rule(name) if rule else None
  if built is not None and len(built[0]) <= import_items.MAX_FQN_CHARS:
    fqn, short = built
    return DatasetName(fqn, fqn.split(":", 1)[0], short, is_kc=True)
  if len(urn) > import_items.MAX_FQN_CHARS:
    return None
  return DatasetName(
      urn, _KC_SYSTEMS.get(platform, platform), _short_name(name), is_kc=False
  )
