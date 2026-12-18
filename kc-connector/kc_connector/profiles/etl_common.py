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

"""What the profiles of ETL sources read the same way from DataHub's output.

DataHub models every ETL source with the same entities: a dataFlow for a
pipeline and a dataJob for a step, with the job's inputs and outputs in
`dataJobInputOutput`. The helpers here read those parts once.
"""

from collections.abc import Mapping
import datetime
from typing import Any
import urllib.parse

from kc_connector.core import model
from kc_connector.core import urls
from kc_connector.profiles import dataset_fqn


def custom_properties(info: Mapping[str, Any]) -> Mapping[str, str]:
  """Returns the text values of the `customProperties` of an info aspect."""
  custom = info.get("customProperties")
  if not isinstance(custom, dict):
    return {}
  return {k: v for k, v in custom.items() if isinstance(v, str)}


# Knowledge Catalog's limit on the datasets listed per side in `task-io`.
MAX_DATASETS = 50


def task_io(io: Mapping[str, Any], with_depends_on: bool) -> Mapping[str, Any]:
  """Maps DataHub's inputs and outputs of a job to `task-io`.

  Each dataset is listed with Knowledge Catalog's fully qualified name when it
  can be built from DataHub's URN, else with the URN itself (see
  `dataset_fqn`). At most `MAX_DATASETS` are listed per side, in order of their
  names; `inputsOmitted` and `outputsOmitted` count the rest, and datasets
  whose URN is not a dataset URN or is too long. A count is written only when
  it is not 0. A side without datasets has no list: it is never sent empty.

  Args:
    io: DataHub's `dataJobInputOutput` aspect.
    with_depends_on: Whether the source reports the upstream jobs of a job. Each
      one must be a task of the output; the core checks that.

  Returns:
    The data of the `task-io` aspect.
  """
  data: dict[str, Any] = {}
  if with_depends_on:
    upstream = sorted(
        urn for urn in _list(io, "inputDatajobs") if isinstance(urn, str)
    )
    data["dependsOn"] = [model.ObjectRef(urn) for urn in upstream]
  for side in ("input", "output"):
    listed, omitted = _datasets(io, side)
    if listed:
      data[f"{side}s"] = listed
    if omitted:
      data[f"{side}sOmitted"] = omitted
  # Only a list is a count: an empty list says that the job maps no column,
  # while a missing or null value says nothing.
  if isinstance(io.get("fineGrainedLineages"), list):
    data["columnMappingCount"] = len(io["fineGrainedLineages"])
  return data


def _datasets(
    io: Mapping[str, Any], side: str
) -> tuple[list[Mapping[str, str]], int]:
  """Returns the listed datasets of one side and how many are left out."""
  urns = [u for u in _list(io, f"{side}Datasets") if isinstance(u, str)]
  for edge in _list(io, f"{side}DatasetEdges"):
    if isinstance(edge, dict) and isinstance(edge.get("destinationUrn"), str):
      urns.append(edge["destinationUrn"])
  names = {}
  omitted = 0
  for urn in dict.fromkeys(urns):
    named = dataset_fqn.dataset_name(urn)
    if named is None:
      omitted += 1
    else:
      names[named.fully_qualified_name] = named
  ordered = [names[fqn] for fqn in sorted(names)]
  omitted += max(0, len(ordered) - MAX_DATASETS)
  return [
      {
          "fullyQualifiedName": n.fully_qualified_name,
          "system": n.system,
          "name": n.name,
      }
      for n in ordered[:MAX_DATASETS]
  ], omitted


def _list(aspect: Mapping[str, Any], name: str) -> list[Any]:
  value = aspect.get(name)
  return value if isinstance(value, list) else []


def host(url: Any) -> str | None:
  """Returns the host and port of a URL of the source, without a user.

  Args:
    url: The URL from the recipe, such as NiFi's `site_url` or Flink's
      `connection.rest_api_url`.

  Returns:
    `host` or `host:port`, with an IPv6 address in brackets (`[::1]:8081`).
    None if the value is not a URL with a host, or its host or port is not
    valid (an unclosed bracket, a port that is not a number or is out of
    range).
  """
  if not isinstance(url, str):
    return None
  try:
    parts = urllib.parse.urlsplit(url)
    hostname = parts.hostname
    port = parts.port
  except ValueError:
    return None
  if not hostname:
    return None
  if ":" in hostname:
    hostname = f"[{hostname}]"
  if port is None:
    return hostname
  return f"{hostname}:{port}"


def external_url(value: Any) -> str | None:
  """Returns a safe `http`/`https` link without user information.

  The extractors build the links from the recipe's URL of the source (NiFi's
  `site_url`, Flink's `connection.rest_api_url`), so a URL with
  `user:password@` in it would carry the credentials into the entry. Only
  `http` and `https` URLs with a valid hostname are kept.

  Args:
    value: The `externalUrl` of an info aspect.

  Returns:
    The sanitized link without user and password, or None if it is not a valid
    `http`/`https` URL.
  """
  return urls.sanitize_external_url(value)


def rfc3339(text: str) -> str:
  """Formats a time that DataHub wrote as text as an RFC 3339 time in UTC.

  Args:
    text: An ISO 8601 time with an offset, as Python prints it, for example
      `2026-12-05 08:27:42.287000+00:00`.

  Returns:
    The time in UTC with milliseconds, for example
    `2026-12-05T08:27:42.287Z`. The text unchanged if it is not such a time.
  """
  try:
    time = datetime.datetime.fromisoformat(text)
  except ValueError:
    return text
  if time.tzinfo is None:
    return text
  time = time.astimezone(datetime.timezone.utc)
  return (
      time.strftime("%Y-%m-%dT%H:%M:%S.") + f"{time.microsecond // 1000:03d}Z"
  )


def timestamp(ms: int) -> str:
  """Formats milliseconds since 1970 as an RFC 3339 time in UTC."""
  seconds, millis = divmod(ms, 1000)
  time = datetime.datetime.fromtimestamp(seconds, tz=datetime.timezone.utc)
  return time.strftime("%Y-%m-%dT%H:%M:%S.") + f"{millis:03d}Z"
