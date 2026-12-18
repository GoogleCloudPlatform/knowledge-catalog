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

"""The connector's requests to Google Cloud.

The connector makes four kinds of request, with the credentials of the user
who runs it: it looks up a project number, lists the entries of the target
entry group, uploads the import file, and creates the import job. Only the
last two change anything.

Credentials: the connector uses Application Default Credentials with narrow
OAuth scopes and prints which credentials it uses. Any failure is a refusal:
a check that could not run is never taken as passed.
"""

from collections.abc import Callable, Mapping, MutableMapping, Sequence
import dataclasses
import http.client
import json
import math
import pathlib
import re
import shlex
import time
import types
from typing import Any
import urllib.error
import urllib.parse
import urllib.request

from kc_connector.core import errors
from kc_connector.core import shell

_SCOPES = (
    "https://www.googleapis.com/auth/dataplex.read-write",
    "https://www.googleapis.com/auth/devstorage.read_write",
    "https://www.googleapis.com/auth/cloudplatformprojects.readonly",
)
_HTTP_TIMEOUT_S = 120
# The most that the list call returns in one page.
_PAGE_SIZE = 100
# How much of an error response a message quotes.
_MAX_ERROR_TEXT_CHARS = 500
# One request tries at most this many access tokens: the first one, and one
# refresh of the Application Default Credentials after HTTP 401.
_MAX_TOKENS_PER_REQUEST = 2
# Transient HTTP statuses and bounded exponential backoff for idempotent calls.
_RETRYABLE_STATUSES = frozenset({429, 500, 502, 503, 504})
_MAX_TRANSIENT_ATTEMPTS = 4
_INITIAL_BACKOFF_S = 1.0
_MAX_RETRY_AFTER_S = 30.0
_DATAPLEX = "https://dataplex.googleapis.com/v1"
_RESOURCE_MANAGER = "https://cloudresourcemanager.googleapis.com/v1"
_STORAGE_UPLOAD = "https://storage.googleapis.com/upload/storage/v1"
_ENTRY_GROUP_RE = re.compile(
    r"projects/([^/\s]+)/locations/([^/\s]+)/entryGroups/([^/\s]+)"
)
# RFC 9110 section 5.1 token characters for HTTP header field names.
_HEADER_NAME_RE = re.compile(r"[!#$%&'*+\-.^_`|~0-9A-Za-z]+")
_RUN_AGAIN = (
    "Check the network access to Google Cloud and run the command again."
)

# A parsed JSON object of a response.
Json = Mapping[str, Any]


@dataclasses.dataclass(frozen=True)
class EntryGroup:
  """The target entry group, as the user named it.

  Attributes:
    project: The project, as an ID or a number.
    location: The location.
    entry_group: The entry group's ID.
  """

  project: str
  location: str
  entry_group: str

  @classmethod
  def parse(cls, name: str) -> "EntryGroup":
    """Parses the resource name of an entry group.

    Args:
      name: `projects/{project}/locations/{location}/entryGroups/{id}`.

    Returns:
      The parts of the name.

    Raises:
      errors.UsageError: The value is not such a resource name.
    """
    match = _ENTRY_GROUP_RE.fullmatch(name)
    if not match:
      raise errors.UsageError(
          f"--entry-group {name!r} is not the resource name of an entry"
          " group. Pass projects/PROJECT/locations/LOCATION/entryGroups"
          "/ENTRY_GROUP."
      )
    return cls(*match.groups())

  @property
  def name(self) -> str:
    """The resource name."""
    return (
        f"projects/{self.project}/locations/{self.location}/entryGroups"
        f"/{self.entry_group}"
    )


@dataclasses.dataclass(frozen=True)
class AdcCredentials:
  """Refreshed Application Default Credentials and the headers they apply.

  Attributes:
    token: The OAuth 2.0 access token.
    description: Human-readable description of the credentials.
    headers: HTTP headers applied by `google-auth` (such as Authorization and
      X-Goog-User-Project).
  """

  token: str = dataclasses.field(repr=False)
  description: str
  headers: Mapping[str, str] = dataclasses.field(repr=False)


def _adc_description(credentials: Any) -> str:
  """Returns a human-readable description of the ADC credentials."""
  email = getattr(credentials, "service_account_email", None)
  if isinstance(email, str):
    email = email.strip()
    if email and email != "default":
      return f"Application Default Credentials (service account {email})"
  return "Application Default Credentials"


def _is_valid_header(name: object, value: object) -> bool:
  """Returns whether (name, value) is a valid HTTP header pair."""
  if not isinstance(name, str) or not isinstance(value, str):
    return False
  if not _HEADER_NAME_RE.fullmatch(name):
    return False
  if "\r" in value or "\n" in value:
    return False
  try:
    value.encode("latin-1")
  except UnicodeEncodeError:
    return False
  return True


def _adc_fetch() -> AdcCredentials:
  """Returns refreshed Application Default Credentials and their headers.

  Raises:
    errors.RefusalError: The `google-auth` package is missing, or there are
      no usable Application Default Credentials.
  """
  try:
    # Imported here so the CLI (such as --help) and offline tests can load
    # without requiring google-auth at import time.
    import google.auth  # pylint: disable=g-import-not-at-top
    from google.auth import exceptions  # pylint: disable=g-import-not-at-top
    from google.auth.transport import requests  # pylint: disable=g-import-not-at-top
  except ImportError as e:
    raise errors.RefusalError(
        "Application Default Credentials are needed, and the google-auth"
        f" package cannot be imported ({e}). Reinstall the connector in a"
        " virtual environment with the source extra you need (see README.md,"
        " or run pip install '.[mongodb]' from the kc-connector directory)."
    ) from e
  try:
    credentials, _ = google.auth.default(scopes=_SCOPES)
    credentials.refresh(requests.Request())
  except exceptions.GoogleAuthError as e:
    raise errors.RefusalError(
        f"No usable Application Default Credentials ({e}). Run `gcloud auth"
        " application-default login`, set GOOGLE_APPLICATION_CREDENTIALS, or"
        " attach a service account."
    ) from e
  token = credentials.token
  if not isinstance(token, str) or not token.strip():
    raise errors.RefusalError(
        "Application Default Credentials returned no access token. Run"
        " `gcloud auth application-default login`, set"
        " GOOGLE_APPLICATION_CREDENTIALS, or attach a service account."
    )
  headers: dict[str, str] = {}
  try:
    credentials.apply(headers)
  except exceptions.GoogleAuthError as e:
    raise errors.RefusalError(
        "Application Default Credentials could not build request headers"
        f" ({e}). Run `gcloud auth application-default login`, set"
        " GOOGLE_APPLICATION_CREDENTIALS, or attach a service account."
    ) from e
  if not all(_is_valid_header(name, value) for name, value in headers.items()):
    raise errors.RefusalError(
        "Application Default Credentials produced invalid request headers. Run"
        " `gcloud auth application-default login`, set"
        " GOOGLE_APPLICATION_CREDENTIALS, or attach a service account."
    )
  auth_values = [
      value
      for name, value in headers.items()
      if name.lower() == "authorization"
  ]
  if not auth_values or not all(value.strip() for value in auth_values):
    raise errors.RefusalError(
        "Application Default Credentials produced no Authorization header. Run"
        " `gcloud auth application-default login`, set"
        " GOOGLE_APPLICATION_CREDENTIALS, or attach a service account."
    )
  return AdcCredentials(
      token=token,
      description=_adc_description(credentials),
      headers=types.MappingProxyType(headers),
  )


def adc_token() -> str:
  """Returns an access token of the Application Default Credentials.

  Raises:
    errors.RefusalError: The `google-auth` package is missing, or there are
      no usable Application Default Credentials.
  """
  return _adc_fetch().token


class Credentials:
  """Applies Application Default Credentials to requests and reports them."""

  def __init__(
      self,
      say: Callable[[str], None],
      adc: Callable[[], AdcCredentials] = _adc_fetch,
  ):
    """Initializes the instance.

    Args:
      say: Prints one progress line.
      adc: Returns refreshed Application Default Credentials and headers.
    """
    self._say = say
    self._adc = adc
    self._current: AdcCredentials | None = None

  def _load(self) -> AdcCredentials:
    """Fetches and caches Application Default Credentials on first use."""
    if self._current is None:
      current = self._adc()
      self._current = current
      self._say(f"credentials: {current.description}")
    return self._current

  def token(self) -> str:
    """Returns the access token, getting it on the first call.

    Raises:
      errors.RefusalError: No token could be had.
    """
    return self._load().token

  def apply(self, headers: MutableMapping[str, str]) -> str:
    """Applies the credential headers to `headers` and returns the token.

    Args:
      headers: Request headers mapping to update in place.

    Returns:
      The access token that was applied to `headers`.

    Raises:
      errors.RefusalError: No credentials could be had.
    """
    current = self._load()
    applied_names = {name.lower() for name in current.headers}
    for name in [
        header_name
        for header_name in headers
        if header_name.lower() in applied_names
    ]:
      del headers[name]
    headers.update(current.headers)
    return current.token

  def token_after_rejection(self, rejected: str) -> str | None:
    """Returns another token after Google Cloud rejected one as not valid.

    A token expires after about an hour, so this refreshes the Application
    Default Credentials once. If they return the same rejected token, it fails
    closed and returns None.

    Args:
      rejected: The token that Google Cloud answered with HTTP 401.

    Returns:
      The token to try next, or None if credentials have not been loaded yet or
      there is no other.

    Raises:
      errors.RefusalError: Another token was needed and could not be had.
    """
    if self._current is None:
      return None
    if rejected != self._current.token:
      return self._current.token
    fresh = self._adc()
    if fresh.token == rejected:
      return None
    self._say(
        "credentials: the token was no longer valid; refreshed Application"
        " Default Credentials"
    )
    self._current = fresh
    return fresh.token


class Client:
  """Sends the requests, with the credentials' headers."""

  def __init__(
      self,
      credentials: Credentials,
      urlopen: Callable[..., Any] = urllib.request.urlopen,
      sleep: Callable[[float], None] = time.sleep,
  ):
    """Initializes the instance.

    Args:
      credentials: Supplies the authentication headers for each request.
      urlopen: Opens a request, as urllib.request.urlopen does.
      sleep: Sleeps between transient retries, as time.sleep does.
    """
    self._credentials = credentials
    self._urlopen = urlopen
    self._sleep = sleep

  def request(
      self,
      what: str,
      method: str,
      url: str,
      body: bytes | None = None,
      content_type: str = "application/json",
      if_no_response: str = _RUN_AGAIN,
      *,
      retry_transient: bool = False,
  ) -> tuple[int, bytes]:
    """Sends one request.

    Args:
      what: What the request is for, for a refusal message.
      method: The HTTP method.
      url: The URL.
      body: The request body, if any.
      content_type: The content type of the body.
      if_no_response: What the user should do if no response arrives.
      retry_transient: Whether to retry transient HTTP 429/5xx responses and
        transport errors with bounded exponential backoff. Use only for
        idempotent requests.

    Returns:
      (HTTP status, response body). A status of 400 or above is returned, not
      raised, so that the caller can say what it means.

    Raises:
      errors.RefusalError: No response was received, or there are no usable
        credentials.
    """
    max_attempts = _MAX_TRANSIENT_ATTEMPTS if retry_transient else 1
    token_refreshes = 0
    transient_attempt = 0
    while True:
      headers: dict[str, str] = {}
      token = self._credentials.apply(headers)
      if body is not None:
        headers["Content-Type"] = content_type
      request = urllib.request.Request(
          url, data=body, method=method, headers=headers
      )
      retry_after: float | None = None
      try:
        with self._urlopen(request, timeout=_HTTP_TIMEOUT_S) as response:
          return response.status, response.read()
      except urllib.error.HTTPError as e:
        status, response_body = e.code, _error_body(e)
        retry_after = _retry_after_seconds(e)
      except (urllib.error.URLError, http.client.HTTPException, OSError) as e:
        if transient_attempt + 1 < max_attempts:
          self._sleep(_INITIAL_BACKOFF_S * (2**transient_attempt))
          transient_attempt += 1
          continue
        raise errors.RefusalError(
            f"The request to Google Cloud to {what} got no complete response"
            f" ({e}). {if_no_response}"
        ) from e
      if status == 401 and token_refreshes + 1 < _MAX_TOKENS_PER_REQUEST:
        if self._credentials.token_after_rejection(token) is not None:
          token_refreshes += 1
          continue
      if (
          status in _RETRYABLE_STATUSES
          and transient_attempt + 1 < max_attempts
      ):
        delay = _INITIAL_BACKOFF_S * (2**transient_attempt)
        if retry_after is not None:
          delay = max(delay, retry_after)
        self._sleep(delay)
        transient_attempt += 1
        continue
      return status, response_body


def _retry_after_seconds(error: urllib.error.HTTPError) -> float | None:
  """Parses a numeric Retry-After header, clamped to `_MAX_RETRY_AFTER_S`."""
  if error.headers is None:
    return None
  raw = error.headers.get("Retry-After")
  if not raw:
    return None
  try:
    seconds = float(raw.strip())
  except ValueError:
    return None
  if not math.isfinite(seconds) or seconds < 0:
    return None
  return min(seconds, _MAX_RETRY_AFTER_S)


def _error_body(error: urllib.error.HTTPError) -> bytes:
  """Returns the body of an error response, as far as it can be read."""
  try:
    return error.read()
  except (OSError, http.client.HTTPException):
    # The body is only detail for a message; the status is what counts.
    return b""


def _failure(what: str, status: int, body: bytes) -> str:
  """Returns the first sentences of a refusal for a request that failed."""
  text = body.decode("utf-8", errors="replace")
  try:
    text = json.loads(text)["error"]["message"]
  except (ValueError, KeyError, TypeError):
    # Not the usual error body; the raw text is the best there is.
    pass
  # On one line, whatever the response holds.
  text = " ".join(str(text).split())[:_MAX_ERROR_TEXT_CHARS]
  message = f"Could not {what} (HTTP {status}: {text})."
  if status == 401:
    message += (
        " Google Cloud did not accept the credentials. Refresh Application"
        " Default Credentials with `gcloud auth application-default login`,"
        " check GOOGLE_APPLICATION_CREDENTIALS, or verify the attached service"
        " account."
    )
  return message


def _advice(status: int, permission: str, existence: str) -> str:
  """Returns the advice that fits the status of a request that failed.

  Args:
    status: The HTTP status.
    permission: The advice for a request that was not allowed (403).
    existence: The advice for a resource that was not found (404).

  Returns:
    The advice, after a space. Nothing for another status: the message of
    Google Cloud then says what is wrong, and neither advice fits. For
    rejected credentials (401), `_failure` says to refresh Application Default
    Credentials.
  """
  if status == 403:
    return f" {permission}"
  if status == 404:
    return f" {existence}"
  return ""


def _json(what: str, body: bytes) -> Json:
  """Parses a response body that must be a JSON object."""
  try:
    parsed = json.loads(body.decode("utf-8"))
  except ValueError as e:
    raise errors.RefusalError(
        f"The response of Google Cloud to the request to {what} is not valid"
        f" JSON ({e}). Run the command again."
    ) from e
  if not isinstance(parsed, dict):
    raise errors.RefusalError(
        f"The response of Google Cloud to the request to {what} is not a"
        " JSON object. Run the command again."
    )
  return parsed


def _quote(value: str) -> str:
  return urllib.parse.quote(value, safe="")


def project_number(client: Client, project: str) -> str:
  """Returns the number of a project.

  Args:
    client: Sends the request.
    project: The project's ID, or already its number.

  Raises:
    errors.RefusalError: The number could not be looked up.
  """
  if project.isascii() and project.isdigit():
    return project
  what = f"look up the number of project {project}"
  status, body = client.request(
      what,
      "GET",
      f"{_RESOURCE_MANAGER}/projects/{_quote(project)}",
      retry_transient=True,
  )
  if status != 200:
    raise errors.RefusalError(
        f"{_failure(what, status, body)} The connector writes entry names"
        " with the project number. Check the project ID and that you have"
        " the permission resourcemanager.projects.get on it, or pass"
        " --entry-group with the project number."
    )
  number = str(_json(what, body).get("projectNumber") or "")
  if not number.isdigit():
    raise errors.RefusalError(
        f"Could not {what}: the response has no number. Pass --entry-group"
        " with the project number."
    )
  return number


def list_entries(client: Client, entry_group: EntryGroup) -> Sequence[Any]:
  """Lists the entries of an entry group, reading every page.

  Args:
    client: Sends the requests.
    entry_group: The entry group.

  Returns:
    The entries as the API returns them, without their aspects.

  Raises:
    errors.RefusalError: The entry group does not exist, or the list could
      not be read completely.
  """
  what = f"list the entries of {entry_group.name}"
  base = (
      f"{_DATAPLEX}/projects/{_quote(entry_group.project)}/locations"
      f"/{_quote(entry_group.location)}/entryGroups"
      f"/{_quote(entry_group.entry_group)}/entries?pageSize={_PAGE_SIZE}"
  )
  entries: list[Any] = []
  page_token = ""
  while True:
    url = base + (f"&pageToken={_quote(page_token)}" if page_token else "")
    status, body = client.request(what, "GET", url, retry_transient=True)
    if status != 200:
      raise _list_failure(what, status, body, entry_group)
    page = _json(what, body)
    page_entries = page.get("entries") or []
    if not isinstance(page_entries, list):
      raise errors.RefusalError(
          f"The response of Google Cloud to the request to {what} holds no"
          " list of entries. Run the command again."
      )
    entries.extend(page_entries)
    page_token = str(page.get("nextPageToken") or "")
    if not page_token:
      return entries


def _list_failure(
    what: str, status: int, body: bytes, entry_group: EntryGroup
) -> errors.RefusalError:
  """Returns the refusal for a list call that failed."""
  failure = _failure(what, status, body)
  if status == 404:
    return errors.RefusalError(
        f"The entry group {entry_group.name} was not found. {failure} Check"
        " the name. If the entry group does not exist yet, create it with"
        " the command above.",
        [
            "to create the entry group, run:",
            *shell.command_lines(
                "gcloud dataplex entry-groups create"
                f" {shlex.quote(entry_group.entry_group)}",
                f"--project={shlex.quote(entry_group.project)}",
                f"--location={shlex.quote(entry_group.location)}",
            ),
        ],
    )
  if status == 403:
    return errors.RefusalError(
        f"{failure} Google Cloud answers in this way if you do not have the"
        " permission dataplex.entries.list on the entry group, and also if"
        " the project, the location or the entry group of --entry-group is"
        " wrong. Check the permission and the name. Without the list, the"
        " connector cannot tell which entries the import would delete."
    )
  return errors.RefusalError(
      f"{failure} Without the list, the connector cannot tell which entries"
      " the import would delete. Run the command again."
  )


def upload(
    client: Client, bucket: str, object_name: str, path: pathlib.Path
) -> None:
  """Uploads a file to a new object in Cloud Storage.

  Args:
    client: Sends the request.
    bucket: Name of the bucket, without `gs://`.
    object_name: Name of the object.
    path: The file.

  Raises:
    errors.RefusalError: The file was not uploaded.
  """
  what = f"upload {path.name} to gs://{bucket}/{object_name}"
  url = (
      f"{_STORAGE_UPLOAD}/b/{_quote(bucket)}/o?uploadType=media"
      f"&ifGenerationMatch=0&name={_quote(object_name)}"
  )
  try:
    content = path.read_bytes()
  except OSError as e:
    raise errors.RefusalError(
        f"Could not read {str(path)!r} to upload it ({e}). Nothing was"
        " uploaded or imported."
    ) from e
  status, body = client.request(
      what,
      "POST",
      url,
      content,
      "application/octet-stream",
      retry_transient=True,
  )
  if status != 200:
    advice = _advice(
        status,
        permission="Check that you may write to the bucket.",
        existence="Check that the bucket exists.",
    )
    raise errors.RefusalError(
        f"{_failure(what, status, body)} Nothing was imported.{advice}"
    )


def create_import_job(
    client: Client, entry_group: EntryGroup, job_id: str, job: Json
) -> str:
  """Creates a metadata import job.

  Args:
    client: Sends the request.
    entry_group: The target entry group; the job is created in its project and
      location.
    job_id: ID of the new job.
    job: The job, as the API's MetadataJob.

  Returns:
    The resource name of the job.

  Raises:
    errors.RefusalError: The job was not created, or it is not known whether
      it was.
  """
  parent = f"projects/{entry_group.project}/locations/{entry_group.location}"
  what = f"create the import job {job_id} in {parent}"
  url = (
      f"{_DATAPLEX}/projects/{_quote(entry_group.project)}/locations"
      f"/{_quote(entry_group.location)}/metadataJobs"
      f"?metadataJobId={_quote(job_id)}"
  )
  status, body = client.request(
      what,
      "POST",
      url,
      json.dumps(job).encode("utf-8"),
      if_no_response=(
          "The import file was uploaded. The job may have been created all"
          " the same: look at its state before you start another one."
      ),
  )
  if status != 200:
    advice = _advice(
        status,
        permission=(
            "Check that you may create metadata jobs in the project and read"
            " and list objects in the bucket."
        ),
        existence="Check the project and the location of --entry-group.",
    )
    raise errors.RefusalError(
        f"{_failure(what, status, body)} The import file was uploaded and"
        f" nothing was imported.{advice}"
    )
  operation = _json(what, body)
  operation_error = operation.get("error")
  if operation_error:
    raw_message = (
        operation_error.get("message")
        if isinstance(operation_error, Mapping)
        else operation_error
    )
    text = " ".join(str(raw_message or operation_error).split())[
        :_MAX_ERROR_TEXT_CHARS
    ]
    raise errors.RefusalError(
        f"Could not {what} (operation error: {text}). The import file was"
        " uploaded and nothing was imported."
    )
  return f"{parent}/metadataJobs/{job_id}"
