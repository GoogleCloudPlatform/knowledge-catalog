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

"""Test data and stand-ins, for tests that run offline."""

from collections.abc import Mapping, Sequence
import copy
import datetime
import io
import json
import pathlib
import re
from typing import Any
import urllib.error

from kc_connector import profiles
from kc_connector.core import extraction
from kc_connector.core import gcp
from kc_connector.core import model
from kc_connector.core import run as run_lib

TESTDATA = pathlib.Path(__file__).resolve().parent / "testdata"
MONGODB_OUTPUT = TESTDATA / "mongodb" / "datahub_output.json"
MONGODB_GOLDEN = TESTDATA / "mongodb" / "kc_import.golden.jsonl"

PROJECT = "example-project"
PROJECT_NUMBER = "123456789012"
ENTRY_GROUP = gcp.EntryGroup(PROJECT, "us-central1", "mongodb-shop-prod")
ENTRIES_PREFIX = (
    f"projects/{PROJECT_NUMBER}/locations/us-central1/entryGroups"
    "/mongodb-shop-prod/entries/"
)
STARTED = datetime.datetime(2026, 1, 2, 3, 4, 5, tzinfo=datetime.timezone.utc)

# The settings of the MongoDB recipe template that the connector reads, and
# its `env`, which only DataHub reads, with the connection string that an
# environment variable would fill in.
MONGODB_RECIPE: Mapping[str, Any] = {
    "source": {
        "type": "mongodb",
        "config": {
            "connect_uri": "mongodb://reader:not-a-real-password@localhost",
            "platform_instance": "shop-prod",
            "env": "PROD",
            "platform": "mongodb",
            "hostingEnvironment": "SELF_HOSTED",
            "enableSchemaInference": True,
            "schemaSamplingSize": 1000,
            "stateful_ingestion": {"enabled": False},
        },
    },
    "pipeline_name": "kc-mongodb-shop-prod",
}


def records_of(path: pathlib.Path) -> list[dict[str, Any]]:
  """Returns the records of a recorded DataHub output."""
  return json.loads(path.read_text(encoding="utf-8"))


def mongodb_recipe() -> dict[str, Any]:
  """Returns a copy of the recipe that a test may change."""
  return copy.deepcopy(dict(MONGODB_RECIPE))


def mongodb_records() -> list[dict[str, Any]]:
  """Returns the records of the recorded DataHub output."""
  return records_of(MONGODB_OUTPUT)


def record(
    urn: str,
    aspect_name: str,
    aspect: Mapping[str, Any],
    run_id: str = "run-1",
    observed_ms: int = 1793953256466,
) -> dict[str, Any]:
  """Returns one record as DataHub's file sink writes it."""
  return {
      "entityType": urn.split(":")[2],
      "entityUrn": urn,
      "changeType": "UPSERT",
      "aspectName": aspect_name,
      "aspect": {"json": dict(aspect)},
      "systemMetadata": {"runId": run_id, "lastObserved": observed_ms},
  }


def instance_aspect(platform: str, key: str) -> Mapping[str, str]:
  """Returns the aspect that ties an entity to a platform instance."""
  return {
      "platform": model.platform_urn(platform),
      "instance": model.platform_instance_urn(platform, key),
  }


def existing_entry(
    entry_id: str, entry_type: str, system: str = "MONGODB"
) -> Mapping[str, Any]:
  """Returns an entry as the list call returns it."""
  return {
      "name": ENTRIES_PREFIX + entry_id,
      "entryType": (
          "projects/dataplex-connector-types/locations/global/entryTypes"
          f"/{entry_type}"
      ),
      "entrySource": {"system": system},
  }


class _Response(io.BytesIO):
  """A successful HTTP response."""

  status = 200

  def __enter__(self):
    return self

  def __exit__(self, *unused_args):
    return False


class FakeHttp:
  """Stands in for urllib.request.urlopen.

  Attributes:
    requests: The requests that were sent: (method, URL, body).
  """

  def __init__(self):
    """Initializes the instance."""
    self.requests: list[tuple[str, str, bytes | None]] = []
    self._answers: list[tuple[str, re.Pattern[str], int, bytes]] = []

  def answer(
      self, method: str, url_pattern: str, body: Any = None, status: int = 200
  ) -> None:
    """Sets the answer to the requests of a method that match a URL pattern.

    A later answer for the same requests replaces an earlier one.

    Args:
      method: The HTTP method.
      url_pattern: A regular expression that is searched for in the URL.
      body: The response body: bytes, or a value that is sent as JSON.
      status: The HTTP status.
    """
    if not isinstance(body, bytes):
      body = json.dumps({} if body is None else body).encode("utf-8")
    self._answers.insert(0, (method, re.compile(url_pattern), status, body))

  def sent(self, method: str, url_pattern: str) -> Sequence[str]:
    """Returns the URLs of the sent requests that match."""
    return [
        url
        for sent_method, url, _ in self.requests
        if sent_method == method and re.search(url_pattern, url)
    ]

  def __call__(self, request, timeout=None):
    method, url = request.get_method(), request.full_url
    self.requests.append((method, url, request.data))
    for answer_method, pattern, status, body in self._answers:
      if answer_method == method and pattern.search(url):
        if status >= 400:
          raise urllib.error.HTTPError(
              url, status, "error", {}, io.BytesIO(body)
          )
        return _Response(body)
    raise AssertionError(f"unexpected request: {method} {url}")


def google_cloud(entries: Sequence[Mapping[str, Any]] = ()) -> FakeHttp:
  """Returns a Google Cloud that answers every request of the connector.

  Args:
    entries: The entries of the target entry group.
  """
  http = FakeHttp()
  http.answer("GET", r"cloudresourcemanager", {"projectNumber": PROJECT_NUMBER})
  http.answer("GET", r"/entries\?", {"entries": list(entries)})
  http.answer("POST", r"storage\.googleapis\.com/upload")
  http.answer("POST", r"/metadataJobs\?")
  return http


def client(http: FakeHttp, lines: list[str] | None = None) -> gcp.Client:
  """Returns a client of the fake Google Cloud."""
  say = (lambda line: None) if lines is None else lines.append
  credentials = gcp.Credentials(
      say,
      adc=lambda: gcp.AdcCredentials(
          token="adc-token",
          description="Application Default Credentials",
          headers={"authorization": "Bearer adc-token"},
      ),
  )
  return gcp.Client(credentials, urlopen=http, sleep=lambda _: None)


class FakeDatahub:
  """Stands in for the DataHub run.

  Attributes:
    recipes: The recipes it was run with.
  """

  def __init__(
      self,
      records: Sequence[Mapping[str, Any]],
      warnings: Sequence[extraction.LogEntry] = (),
      failures: Sequence[extraction.LogEntry] = (),
      records_written: int | None = None,
      error: Exception | None = None,
  ):
    """Initializes the instance.

    Args:
      records: The records that the file sink writes.
      warnings: The warnings that the source reports.
      failures: The failures that the source reports.
      records_written: What the file sink says it wrote. None: the truth.
      error: What the run raises after it wrote its file. None: nothing.
    """
    self._error = error
    self.recipes: list[Mapping[str, Any]] = []
    self.secrets: list[tuple[str, ...]] = []
    self._records = list(records)
    self._warnings = tuple(warnings)
    self._failures = tuple(failures)
    self._records_written = (
        len(self._records) if records_written is None else records_written
    )

  def __call__(
      self,
      recipe: Mapping[str, Any],
      output_path: pathlib.Path,
      secrets: Sequence[str] = (),
  ) -> extraction.Extraction:
    self.recipes.append(recipe)
    self.secrets.append(tuple(secrets))
    output_path.write_text(json.dumps(self._records), encoding="utf-8")
    if self._error is not None:
      raise self._error
    return extraction.Extraction(
        failures=self._failures,
        failure_total=len(self._failures),
        warnings=self._warnings,
        warning_total=len(self._warnings),
        records_written=self._records_written,
    )


def environment(
    recipe: Mapping[str, Any],
    datahub: FakeDatahub,
    http: FakeHttp,
    lines: list[str],
) -> run_lib.Environment:
  """Returns the environment of a run that touches nothing real.

  Args:
    recipe: What reading the recipe file gives.
    datahub: The DataHub run.
    http: Google Cloud.
    lines: Receives the progress lines.
  """
  return run_lib.Environment(
      load_recipe=lambda path: recipe,
      extract=datahub,
      client=client(http, lines),
      profiles=profiles.by_source_type(),
      now=lambda: STARTED,
      say=lines.append,
  )
