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

"""Tests of the credentials and of the requests to Google Cloud."""

from collections.abc import Mapping
import http.client
import io
import subprocess
import sys
import types
from typing import cast
import unittest
from unittest import mock
import urllib.error

from kc_connector.core import errors
from kc_connector.core import gcp
from tests import testing_support

_GROUP = testing_support.ENTRY_GROUP
# Any file that exists serves for an upload.
_FILE = testing_support.MONGODB_OUTPUT


class EntryGroupNameTest(unittest.TestCase):

  def test_parses_a_resource_name(self):
    group = gcp.EntryGroup.parse(
        "projects/my-project/locations/us-central1/entryGroups/my-group"
    )

    self.assertEqual(
        group, gcp.EntryGroup("my-project", "us-central1", "my-group")
    )
    self.assertEqual(
        group.name,
        "projects/my-project/locations/us-central1/entryGroups/my-group",
    )

  def test_other_values_are_a_wrong_command_line(self):
    values = (
        "my-group",
        "",
        "projects/p/locations/l/entryGroups/",
        "projects/p/locations/l/entryGroups/g/entries/e",
        "projects/p/locations/l/entryGroups/g ",
        " projects/p/locations/l/entryGroups/g",
        "projects/p/entryGroups/g",
        "//dataplex.googleapis.com/projects/p/locations/l/entryGroups/g",
    )
    for value in values:
      with self.subTest(value=value):
        with self.assertRaisesRegex(errors.UsageError, "not the resource name"):
          gcp.EntryGroup.parse(value)


class _AdcModules:
  """Stands in for the google-auth package."""

  class GoogleAuthError(Exception):
    pass

  def __init__(
      self,
      error: Exception | None = None,
      token: str | None = "adc-token",
      service_account_email: object = None,
      quota_project_id: str | None = None,
      apply_error: Exception | None = None,
      extra_headers: Mapping[str, str] | None = None,
      populate_authorization: bool = True,
  ):
    self.error = error
    self._token_value = token
    self.service_account_email = service_account_email
    self.quota_project_id = quota_project_id
    self.apply_error = apply_error
    self._extra_headers = dict(extra_headers or {})
    self._populate_authorization = populate_authorization
    self.scopes = None
    self.token: str | None = None
    self.apply_calls = 0
    google = types.ModuleType("google")
    google.auth = types.ModuleType("google.auth")
    google.auth.default = self._default
    google.auth.exceptions = types.ModuleType("google.auth.exceptions")
    google.auth.exceptions.GoogleAuthError = self.GoogleAuthError
    google.auth.transport = types.ModuleType("google.auth.transport")
    google.auth.transport.requests = types.ModuleType(
        "google.auth.transport.requests"
    )
    google.auth.transport.requests.Request = object
    self.modules = {
        "google": google,
        "google.auth": google.auth,
        "google.auth.exceptions": google.auth.exceptions,
        "google.auth.transport": google.auth.transport,
        "google.auth.transport.requests": google.auth.transport.requests,
    }

  def _default(self, scopes):
    self.scopes = scopes
    if self.error is not None:
      raise self.error
    return self, "a-project"

  def refresh(self, request):
    del request
    self.token = self._token_value

  def apply(self, headers, token=None):
    self.apply_calls += 1
    if self.apply_error is not None:
      raise self.apply_error
    if self._populate_authorization:
      headers["authorization"] = f"Bearer {token or self.token}"
    if self.quota_project_id:
      headers["x-goog-user-project"] = self.quota_project_id
    headers.update(self._extra_headers)


def _adc(
    token: str = "adc-token",
    description: str = "Application Default Credentials",
    quota_project_id: str | None = None,
) -> gcp.AdcCredentials:
  headers = {"authorization": f"Bearer {token}"}
  if quota_project_id:
    headers["x-goog-user-project"] = quota_project_id
  return gcp.AdcCredentials(
      token=token,
      description=description,
      headers=headers,
  )


class CredentialsTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.lines = []

  def credentials(self, adc=_adc):
    return gcp.Credentials(self.lines.append, adc=adc)

  def test_uses_application_default_credentials(self):
    token = self.credentials().token()

    self.assertEqual(token, "adc-token")
    self.assertEqual(
        self.lines, ["credentials: Application Default Credentials"]
    )

  def test_prints_service_account_email_when_present(self):
    adc = _AdcModules(
        service_account_email="sa@example.iam.gserviceaccount.com"
    )

    with mock.patch.dict(sys.modules, adc.modules):
      token = gcp.Credentials(self.lines.append).token()

    self.assertEqual(token, "adc-token")
    self.assertEqual(
        self.lines,
        [
            "credentials: Application Default Credentials"
            " (service account sa@example.iam.gserviceaccount.com)"
        ],
    )

  def test_omits_default_or_empty_service_account_email(self):
    for email in (None, "", "   ", "default", " default ", 123):
      with self.subTest(service_account_email=email):
        self.lines = []
        adc = _AdcModules(service_account_email=email)
        with mock.patch.dict(sys.modules, adc.modules):
          token = gcp.Credentials(self.lines.append).token()

        self.assertEqual(token, "adc-token")
        self.assertEqual(
            self.lines, ["credentials: Application Default Credentials"]
        )

  def test_never_invokes_subprocess(self):
    adc = _AdcModules()

    with (
        mock.patch.dict(sys.modules, adc.modules),
        mock.patch.object(
            subprocess,
            "run",
            side_effect=AssertionError("subprocess.run must not be called"),
        ),
        mock.patch.object(
            subprocess,
            "Popen",
            side_effect=AssertionError("subprocess.Popen must not be called"),
        ),
    ):
      token = gcp.Credentials(self.lines.append).token()

    self.assertEqual(token, "adc-token")
    self.assertEqual(
        self.lines, ["credentials: Application Default Credentials"]
    )

  def test_token_is_fetched_once(self):
    calls = 0

    def fetch():
      nonlocal calls
      calls += 1
      return _adc()

    credentials = self.credentials(adc=fetch)

    credentials.token()
    credentials.token()

    self.assertEqual(calls, 1)
    self.assertEqual(
        self.lines, ["credentials: Application Default Credentials"]
    )

  def test_apply_forwards_quota_project_and_preserves_existing_headers(self):
    adc = _AdcModules(quota_project_id="quota-project-1")

    with mock.patch.dict(sys.modules, adc.modules):
      credentials = gcp.Credentials(self.lines.append)
      headers = {"Content-Type": "application/json"}
      token = credentials.apply(headers)

    self.assertEqual(token, "adc-token")
    self.assertEqual(adc.apply_calls, 1)
    self.assertEqual(
        headers,
        {
            "Content-Type": "application/json",
            "authorization": "Bearer adc-token",
            "x-goog-user-project": "quota-project-1",
        },
    )

  def test_apply_omits_quota_project_when_unset(self):
    for quota_project in (None, ""):
      with self.subTest(quota_project_id=quota_project):
        self.lines = []
        adc = _AdcModules(quota_project_id=quota_project)
        with mock.patch.dict(sys.modules, adc.modules):
          headers: dict[str, str] = {}
          token = gcp.Credentials(self.lines.append).apply(headers)

        self.assertEqual(token, "adc-token")
        self.assertEqual(headers, {"authorization": "Bearer adc-token"})

  def test_apply_reuses_cached_headers_without_mutation_leak(self):
    adc = _AdcModules(quota_project_id="quota-project-1")

    with mock.patch.dict(sys.modules, adc.modules):
      credentials = gcp.Credentials(self.lines.append)
      first_headers: dict[str, str] = {}
      credentials.apply(first_headers)
      first_headers["x-goog-user-project"] = "mutated"

      second_headers: dict[str, str] = {}
      credentials.apply(second_headers)

    self.assertEqual(adc.apply_calls, 1)
    self.assertEqual(
        second_headers,
        {
            "authorization": "Bearer adc-token",
            "x-goog-user-project": "quota-project-1",
        },
    )

  def test_apply_replaces_existing_headers_case_insensitively(self):
    adc = _AdcModules(quota_project_id="quota-project-1")

    with mock.patch.dict(sys.modules, adc.modules):
      credentials = gcp.Credentials(self.lines.append)
      headers = {
          "Authorization": "Bearer stale",
          "X-Goog-User-Project": "stale-project",
          "Content-Type": "application/json",
      }
      token = credentials.apply(headers)

    self.assertEqual(token, "adc-token")
    self.assertEqual(
        headers,
        {
            "Content-Type": "application/json",
            "authorization": "Bearer adc-token",
            "x-goog-user-project": "quota-project-1",
        },
    )

  def test_apply_error_from_google_auth_is_a_refusal(self):
    adc = _AdcModules(apply_error=_AdcModules.GoogleAuthError("bad header"))

    with mock.patch.dict(sys.modules, adc.modules):
      with self.assertRaisesRegex(
          errors.RefusalError,
          "Application Default Credentials could not build request headers"
          r" \(bad header\)",
      ):
        gcp.Credentials(self.lines.append).apply({})

    self.assertEqual(self.lines, [])

  def test_missing_authorization_header_from_apply_is_a_refusal(self):
    adc = _AdcModules(
        quota_project_id="quota-project-1",
        populate_authorization=False,
    )

    with mock.patch.dict(sys.modules, adc.modules):
      with self.assertRaisesRegex(
          errors.RefusalError,
          "Application Default Credentials produced no Authorization header",
      ):
        gcp.Credentials(self.lines.append).apply({})

    self.assertEqual(self.lines, [])

  def test_blank_authorization_header_from_apply_is_a_refusal(self):
    cases = (
        ("empty_only", False, {"authorization": ""}),
        ("whitespace_only", False, {"authorization": "   "}),
        ("duplicate_case_empty", True, {"Authorization": ""}),
        ("duplicate_case_whitespace", True, {"Authorization": "   "}),
    )
    for case_name, populate_auth, extra_headers in cases:
      with self.subTest(case=case_name):
        self.lines = []
        adc = _AdcModules(
            populate_authorization=populate_auth,
            extra_headers=extra_headers,
        )
        with mock.patch.dict(sys.modules, adc.modules):
          with self.assertRaisesRegex(
              errors.RefusalError,
              "Application Default Credentials produced no Authorization"
              " header",
          ):
            gcp.Credentials(self.lines.append).apply({})

        self.assertEqual(self.lines, [])

  def test_malformed_headers_from_apply_are_a_refusal(self):
    cases = (
        ("empty_header_name", {"": "value"}),
        ("whitespace_header_name", {"   ": "value"}),
        ("colon_in_header_name", {"Bad:Name": "value"}),
        ("crlf_in_header_value", {"x-goog-user-project": "p\r\nEvil: 1"}),
        ("non_latin1_header_value", {"x-goog-user-project": "proj-\u2603"}),
    )
    for case_name, extra_headers in cases:
      with self.subTest(case=case_name):
        self.lines = []
        adc = _AdcModules(extra_headers=extra_headers)
        with mock.patch.dict(sys.modules, adc.modules):
          with self.assertRaisesRegex(
              errors.RefusalError,
              "Application Default Credentials produced invalid request"
              " headers",
          ):
            gcp.Credentials(self.lines.append).apply({})

        self.assertEqual(self.lines, [])

  def test_non_string_headers_from_apply_are_a_refusal(self):
    cases = (
        ("non_string_key", True, {123: "value"}),
        ("only_non_string_key", False, {123: "Bearer adc-token"}),
        ("non_string_value", True, {"x-goog-user-project": 123}),
        ("non_string_authorization", False, {"authorization": None}),
    )
    for case_name, populate_auth, extra_headers in cases:
      with self.subTest(case=case_name):
        self.lines = []
        adc = _AdcModules(
            populate_authorization=populate_auth,
            extra_headers=cast(Mapping[str, str], extra_headers),
        )
        with mock.patch.dict(sys.modules, adc.modules):
          with self.assertRaisesRegex(
              errors.RefusalError,
              "Application Default Credentials produced invalid request"
              " headers",
          ):
            gcp.Credentials(self.lines.append).apply({})

        self.assertEqual(self.lines, [])

  def test_mixed_case_authorization_header_from_apply_is_accepted(self):
    adc = _AdcModules(
        populate_authorization=False,
        extra_headers={"Authorization": "Bearer adc-token"},
    )

    with mock.patch.dict(sys.modules, adc.modules):
      headers = {"authorization": "Bearer stale"}
      token = gcp.Credentials(self.lines.append).apply(headers)

    self.assertEqual(token, "adc-token")
    self.assertEqual(headers, {"Authorization": "Bearer adc-token"})

  def test_adc_credentials_repr_omits_token_and_headers(self):
    creds = gcp.AdcCredentials(
        token="opaque-secret-token",
        description="Application Default Credentials",
        headers={
            "authorization": "Bearer opaque-secret-token",
            "x-goog-user-project": "secret-quota-project",
        },
    )

    rendered = repr(creds)

    self.assertIn("Application Default Credentials", rendered)
    self.assertNotIn("opaque-secret-token", rendered)
    self.assertNotIn("Bearer", rendered)
    self.assertNotIn("secret-quota-project", rendered)
    self.assertNotIn("x-goog-user-project", rendered)

  def test_no_usable_adc_is_a_refusal(self):
    def no_adc():
      raise errors.RefusalError("No usable Application Default Credentials")

    with self.assertRaisesRegex(errors.RefusalError, "No usable"):
      self.credentials(adc=no_adc).token()

    self.assertEqual(self.lines, [])

  def test_expired_default_credentials_are_refreshed(self):
    tokens = iter([_adc("adc-1"), _adc("adc-2")])
    credentials = self.credentials(adc=lambda: next(tokens))
    first = credentials.token()

    self.assertEqual(credentials.token_after_rejection(first), "adc-2")
    self.assertEqual(credentials.token(), "adc-2")
    self.assertIn("refreshed Application Default Credentials", self.lines[-1])

  def test_rejected_default_credentials_fail_closed_when_token_unchanged(self):
    credentials = self.credentials()
    first = credentials.token()

    self.assertIsNone(credentials.token_after_rejection(first))
    self.assertEqual(len(self.lines), 1)

  def test_token_that_was_replaced_meanwhile_is_not_fetched_again(self):
    calls = 0

    def fetch():
      nonlocal calls
      calls += 1
      return _adc()

    credentials = self.credentials(adc=fetch)
    credentials.token()

    self.assertEqual(
        credentials.token_after_rejection("an older token"), "adc-token"
    )
    self.assertEqual(calls, 1)

  def test_token_after_rejection_before_initial_load_returns_none(self):
    calls = 0

    def fetch():
      nonlocal calls
      calls += 1
      return _adc()

    credentials = self.credentials(adc=fetch)

    self.assertIsNone(credentials.token_after_rejection("adc-token"))
    self.assertEqual(calls, 0)


class AdcTokenTest(unittest.TestCase):

  def test_token_requests_only_narrow_scopes(self):
    adc = _AdcModules()

    with mock.patch.dict(sys.modules, adc.modules):
      token = gcp.adc_token()

    self.assertEqual(token, "adc-token")
    self.assertEqual(
        adc.scopes,
        (
            "https://www.googleapis.com/auth/dataplex.read-write",
            "https://www.googleapis.com/auth/devstorage.read_write",
            "https://www.googleapis.com/auth/cloudplatformprojects.readonly",
        ),
    )
    self.assertNotIn(
        "https://www.googleapis.com/auth/cloud-platform", adc.scopes
    )

  def test_empty_token_is_a_refusal(self):
    for empty in (None, "", "   "):
      with self.subTest(token=empty):
        adc = _AdcModules(token=empty)
        with mock.patch.dict(sys.modules, adc.modules):
          with self.assertRaisesRegex(
              errors.RefusalError,
              "Application Default Credentials returned no access token",
          ):
            gcp.adc_token()

  def test_no_default_credentials_is_a_refusal(self):
    adc = _AdcModules(_AdcModules.GoogleAuthError("no credentials found"))

    with mock.patch.dict(sys.modules, adc.modules):
      with self.assertRaisesRegex(
          errors.RefusalError,
          "No usable Application Default Credentials .no credentials found.",
      ) as raised:
        gcp.adc_token()

    message = str(raised.exception)
    self.assertIn("gcloud auth application-default login", message)
    self.assertIn("GOOGLE_APPLICATION_CREDENTIALS", message)
    self.assertIn("attach a service account", message)
    self.assertNotIn("gcloud auth login", message)

  def test_missing_package_is_a_refusal(self):
    with mock.patch.dict(sys.modules, {"google.auth": None}):
      with self.assertRaisesRegex(
          errors.RefusalError,
          r"google-auth package cannot be imported.*pip install"
          r" '\.\[mongodb\]'",
      ):
        gcp.adc_token()


class ClientTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.http = testing_support.FakeHttp()
    self.client = testing_support.client(self.http)

  def test_sends_the_token(self):
    seen = []

    def urlopen(request, timeout=None):
      seen.append(dict(request.header_items()))
      return self.http(request, timeout)

    self.http.answer("GET", "example", {"ok": True})
    client = gcp.Client(
        gcp.Credentials(lambda line: None, adc=_adc),
        urlopen=urlopen,
    )

    status, body = client.request("test", "GET", "https://example.test/x")

    self.assertEqual((status, body), (200, b'{"ok": true}'))
    self.assertEqual(seen, [{"Authorization": "Bearer adc-token"}])

  def test_sends_quota_project_header_from_credentials_apply(self):
    seen = []

    def urlopen(request, timeout=None):
      seen.append(dict(request.header_items()))
      return self.http(request, timeout)

    self.http.answer("POST", "example", {"ok": True})
    adc = _AdcModules(
        quota_project_id="billing-project-1",
        extra_headers={"x-allowed-locations": "0x1"},
    )

    with mock.patch.dict(sys.modules, adc.modules):
      client = gcp.Client(gcp.Credentials(lambda line: None), urlopen=urlopen)
      status, body = client.request(
          "test", "POST", "https://example.test/x", b"{}"
      )

    self.assertEqual((status, body), (200, b'{"ok": true}'))
    self.assertEqual(
        seen,
        [{
            "Authorization": "Bearer adc-token",
            "X-goog-user-project": "billing-project-1",
            "X-allowed-locations": "0x1",
            "Content-type": "application/json",
        }],
    )

  def test_omits_quota_project_header_for_service_account_without_one(self):
    seen = []

    def urlopen(request, timeout=None):
      seen.append(dict(request.header_items()))
      return self.http(request, timeout)

    self.http.answer("GET", "example", {"ok": True})
    adc = _AdcModules(
        service_account_email="sa@example.iam.gserviceaccount.com",
        quota_project_id=None,
    )

    with mock.patch.dict(sys.modules, adc.modules):
      client = gcp.Client(gcp.Credentials(lambda line: None), urlopen=urlopen)
      status, _ = client.request("test", "GET", "https://example.test/x")

    self.assertEqual(status, 200)
    self.assertEqual(seen, [{"Authorization": "Bearer adc-token"}])

  def test_error_status_is_returned(self):
    self.http.answer("GET", "example", {"error": {"message": "no"}}, status=403)

    status, body = self.client.request("test", "GET", "https://example.test/x")

    self.assertEqual(status, 403)
    self.assertIn(b"no", body)

  def test_no_response_is_a_refusal(self):
    def unreachable(request, timeout=None):
      raise urllib.error.URLError("name not resolved")

    client = gcp.Client(
        gcp.Credentials(lambda line: None, adc=_adc),
        urlopen=unreachable,
    )

    with self.assertRaisesRegex(
        errors.RefusalError, "to test got no complete response"
    ):
      client.request("test", "GET", "https://example.test/x")

  def test_response_that_breaks_off_is_a_refusal(self):
    def breaks_off(request, timeout=None):
      raise http.client.IncompleteRead(b"half")

    client = gcp.Client(
        gcp.Credentials(lambda line: None, adc=_adc),
        urlopen=breaks_off,
    )

    with self.assertRaisesRegex(
        errors.RefusalError, "got no complete response.*The job may exist"
    ):
      client.request(
          "test",
          "POST",
          "https://example.test/x",
          b"{}",
          if_no_response="The job may exist.",
      )

  def test_expired_adc_token_is_refreshed_once_on_401(self):
    valid = {"Bearer adc-2"}
    headers_sent = []

    def urlopen(request, timeout=None):
      headers_sent.append(dict(request.header_items()))
      if request.get_header("Authorization") not in valid:
        raise urllib.error.HTTPError(
            request.full_url, 401, "no", {}, io.BytesIO(b"")
        )
      return self.http(request, timeout)

    self.http.answer("GET", "example", {"ok": True})
    adc_tokens = iter([
        _adc("adc-1", quota_project_id="quota-1"),
        _adc("adc-2", quota_project_id="quota-2"),
    ])
    lines = []
    client = gcp.Client(
        gcp.Credentials(lines.append, adc=lambda: next(adc_tokens)),
        urlopen=urlopen,
    )

    status, _ = client.request("test", "GET", "https://example.test/x")
    client.request("test", "GET", "https://example.test/y")

    self.assertEqual(status, 200)
    self.assertEqual(
        headers_sent,
        [
            {
                "Authorization": "Bearer adc-1",
                "X-goog-user-project": "quota-1",
            },
            {
                "Authorization": "Bearer adc-2",
                "X-goog-user-project": "quota-2",
            },
            {
                "Authorization": "Bearer adc-2",
                "X-goog-user-project": "quota-2",
            },
        ],
    )
    self.assertIn("refreshed Application Default Credentials", lines[-1])

  def test_401_refresh_drops_quota_project_when_refreshed_credentials_omit_it(
      self,
  ):
    valid = {"Bearer adc-2"}
    headers_sent = []

    def urlopen(request, timeout=None):
      headers_sent.append(dict(request.header_items()))
      if request.get_header("Authorization") not in valid:
        raise urllib.error.HTTPError(
            request.full_url, 401, "no", {}, io.BytesIO(b"")
        )
      return self.http(request, timeout)

    self.http.answer("GET", "example", {"ok": True})
    adc_tokens = iter([
        _adc("adc-1", quota_project_id="quota-1"),
        _adc("adc-2", quota_project_id=None),
    ])
    client = gcp.Client(
        gcp.Credentials(lambda line: None, adc=lambda: next(adc_tokens)),
        urlopen=urlopen,
    )

    status, _ = client.request("test", "GET", "https://example.test/x")
    client.request("test", "GET", "https://example.test/y")

    self.assertEqual(status, 200)
    self.assertEqual(
        headers_sent,
        [
            {
                "Authorization": "Bearer adc-1",
                "X-goog-user-project": "quota-1",
            },
            {"Authorization": "Bearer adc-2"},
            {"Authorization": "Bearer adc-2"},
        ],
    )

  def test_one_request_tries_a_limited_number_of_tokens(self):
    calls = 0
    tried = []
    lines = []

    def fetch():
      nonlocal calls
      token = f"adc-{calls}"
      calls += 1
      return _adc(token)

    def always_rejected(request, **unused_options):
      tried.append(request.get_header("Authorization"))
      raise urllib.error.HTTPError(
          request.full_url, 401, "no", {}, io.BytesIO(b"rejected")
      )

    client = gcp.Client(
        gcp.Credentials(lines.append, adc=fetch),
        urlopen=always_rejected,
    )

    status, body = client.request("test", "GET", "https://example.test/x")

    self.assertEqual((status, body), (401, b"rejected"))
    self.assertEqual(tried, ["Bearer adc-0", "Bearer adc-1"])
    self.assertEqual(calls, 2)
    self.assertEqual(
        lines,
        [
            "credentials: Application Default Credentials",
            (
                "credentials: the token was no longer valid; refreshed"
                " Application Default Credentials"
            ),
        ],
    )

  def test_rejected_default_credentials_are_an_error_status(self):
    self.http.answer("GET", "example", status=401)

    status, _ = self.client.request("test", "GET", "https://example.test/x")

    self.assertEqual(status, 401)
    self.assertEqual(len(self.http.requests), 1)

  def test_retries_transient_http_statuses_with_exponential_backoff(self):
    attempts = 0
    delays: list[float] = []

    def flaky(request, timeout=None):
      nonlocal attempts
      attempts += 1
      if attempts == 1:
        raise urllib.error.HTTPError(
            request.full_url,
            429,
            "rate limit",
            {"Retry-After": "3"},
            io.BytesIO(b"busy"),
        )
      if attempts == 2:
        raise urllib.error.HTTPError(
            request.full_url, 503, "unavailable", {}, io.BytesIO(b"down")
        )
      return self.http(request, timeout)

    self.http.answer("GET", "example", {"ok": True})
    client = gcp.Client(
        gcp.Credentials(lambda line: None, adc=_adc),
        urlopen=flaky,
        sleep=delays.append,
    )

    status, body = client.request(
        "test", "GET", "https://example.test/x", retry_transient=True
    )

    self.assertEqual((status, body), (200, b'{"ok": true}'))
    self.assertEqual(attempts, 3)
    self.assertEqual(delays, [3.0, 2.0])

  def test_retries_transient_network_errors_up_to_limit(self):
    attempts = 0
    delays: list[float] = []

    def always_resets(request, timeout=None):
      del request, timeout
      nonlocal attempts
      attempts += 1
      raise http.client.RemoteDisconnected("reset")

    client = gcp.Client(
        gcp.Credentials(lambda line: None, adc=_adc),
        urlopen=always_resets,
        sleep=delays.append,
    )

    with self.assertRaisesRegex(
        errors.RefusalError, "got no complete response"
    ):
      client.request(
          "test", "GET", "https://example.test/x", retry_transient=True
      )

    self.assertEqual(attempts, 4)
    self.assertEqual(delays, [1.0, 2.0, 4.0])

  def test_does_not_retry_non_transient_client_errors(self):
    attempts = 0
    delays: list[float] = []

    def forbidden(request, timeout=None):
      del timeout
      nonlocal attempts
      attempts += 1
      raise urllib.error.HTTPError(
          request.full_url, 403, "forbidden", {}, io.BytesIO(b"denied")
      )

    client = gcp.Client(
        gcp.Credentials(lambda line: None, adc=_adc),
        urlopen=forbidden,
        sleep=delays.append,
    )

    status, _ = client.request(
        "test", "GET", "https://example.test/x", retry_transient=True
    )

    self.assertEqual(status, 403)
    self.assertEqual(attempts, 1)
    self.assertEqual(delays, [])

  def test_retry_after_clamps_large_values_and_ignores_invalid_values(self):
    cases = (
        ("nan", 1.0),
        ("inf", 1.0),
        ("-5", 1.0),
        ("120", 30.0),
        ("Wed, 21 Oct 2026 07:28:00 GMT", 1.0),
    )
    for header_value, expected_delay in cases:
      with self.subTest(retry_after=header_value):
        attempts = 0
        delays: list[float] = []

        def flaky(request, timeout=None, header=header_value):
          nonlocal attempts
          attempts += 1
          if attempts == 1:
            raise urllib.error.HTTPError(
                request.full_url,
                429,
                "busy",
                {"Retry-After": header},
                io.BytesIO(b"busy"),
            )
          return self.http(request, timeout)

        self.http.answer("GET", "example", {"ok": True})
        client = gcp.Client(
            gcp.Credentials(lambda line: None, adc=_adc),
            urlopen=flaky,
            sleep=delays.append,
        )

        status, _ = client.request(
            "test", "GET", "https://example.test/x", retry_transient=True
        )
        self.assertEqual(status, 200)
        self.assertEqual(delays, [expected_delay])


class ApiTest(unittest.TestCase):

  def setUp(self):
    super().setUp()
    self.http = testing_support.FakeHttp()
    self.client = testing_support.client(self.http)

  def test_project_number_is_looked_up(self):
    self.http.answer(
        "GET", "/v1/projects/example-project$", {"projectNumber": "42"}
    )

    self.assertEqual(gcp.project_number(self.client, "example-project"), "42")

  def test_project_number_is_not_looked_up(self):
    self.assertEqual(gcp.project_number(self.client, "42"), "42")
    self.assertEqual(self.http.requests, [])

  def test_project_lookup_without_a_number(self):
    self.http.answer("GET", "cloudresourcemanager", {"projectId": "p"})

    with self.assertRaisesRegex(errors.RefusalError, "has no number"):
      gcp.project_number(self.client, "p")

  def test_list_reads_every_page(self):
    self.http.answer(
        "GET",
        r"/entries\?pageSize=100$",
        {"entries": [{"name": "1"}], "nextPageToken": "t/2"},
    )
    self.http.answer(
        "GET", r"pageToken=t%2F2$", {"entries": [{"name": "2"}, {"name": "3"}]}
    )

    entries = gcp.list_entries(self.client, _GROUP)

    self.assertEqual(entries, [{"name": "1"}, {"name": "2"}, {"name": "3"}])
    self.assertEqual(
        self.http.requests[0][1],
        "https://dataplex.googleapis.com/v1/projects/example-project/locations"
        "/us-central1/entryGroups/mongodb-shop-prod/entries?pageSize=100",
    )

  def test_list_whose_entries_are_not_a_list(self):
    self.http.answer("GET", r"/entries\?", {"entries": {"name": "x"}})

    with self.assertRaisesRegex(
        errors.RefusalError, "holds no list of entries"
    ):
      gcp.list_entries(self.client, _GROUP)

  def test_list_with_a_response_that_is_not_an_object(self):
    self.http.answer("GET", r"/entries\?", ["x"])

    with self.assertRaisesRegex(errors.RefusalError, "is not a JSON object"):
      gcp.list_entries(self.client, _GROUP)

  def test_entry_group_that_is_not_found_gets_the_command_to_create_it(self):
    self.http.answer("GET", r"/entries\?", status=404)
    group = gcp.EntryGroup("my project", "us-central1", "my-group")

    with self.assertRaisesRegex(
        errors.RefusalError, "was not found.*create it with the command above"
    ) as raised:
      gcp.list_entries(self.client, group)

    self.assertEqual(
        raised.exception.details,
        (
            "to create the entry group, run:",
            "  gcloud dataplex entry-groups create my-group \\",
            "    --project='my project' \\",
            "    --location=us-central1",
        ),
    )

  def test_error_text_of_several_lines_is_put_on_one_line(self):
    self.http.answer(
        "GET", r"/entries\?", b"<html>\n  <b>Bad</b>\n\tgateway\n</html>", 502
    )

    with self.assertRaises(errors.RefusalError) as raised:
      gcp.list_entries(self.client, _GROUP)

    self.assertIn(
        "HTTP 502: <html> <b>Bad</b> gateway </html>)", str(raised.exception)
    )
    self.assertNotIn("\n", str(raised.exception))

  def test_rejected_credentials_are_named_in_the_refusal(self):
    self.http.answer("GET", r"/entries\?", status=401)

    with self.assertRaisesRegex(
        errors.RefusalError,
        "did not accept the credentials. Refresh Application Default"
        " Credentials",
    ):
      gcp.list_entries(self.client, _GROUP)

  def test_list_that_is_denied_names_the_permission_and_the_name(self):
    self.http.answer(
        "GET",
        r"/entries\?",
        {
            "error": {
                "message": (
                    "Location europe-west1 is not found or access is"
                    " unauthorized."
                )
            }
        },
        status=403,
    )

    with self.assertRaises(errors.RefusalError) as raised:
      gcp.list_entries(self.client, _GROUP)

    self.assertEqual(
        str(raised.exception),
        f"Could not list the entries of {_GROUP.name} (HTTP 403: Location"
        " europe-west1 is not found or access is unauthorized.). Google Cloud"
        " answers in this way if you do not have the permission"
        " dataplex.entries.list on the entry group, and also if the project,"
        " the location or the entry group of --entry-group is wrong. Check"
        " the permission and the name. Without the list, the connector"
        " cannot tell which entries the import would delete.",
    )

  def test_advice_for_an_upload_that_fails_depends_on_the_status(self):
    cases = {
        401: "$",
        403: " Check that you may write to the bucket\\.$",
        404: " Check that the bucket exists\\.$",
        400: "$",
        412: "$",
        503: "$",
    }
    for status, advice in cases.items():
      with self.subTest(status=status):
        self.http.answer(
            "POST", "storage", {"error": {"message": "no"}}, status=status
        )
        with self.assertRaisesRegex(
            errors.RefusalError,
            rf"\(HTTP {status}: no\)\..* Nothing was imported\.{advice}",
        ):
          gcp.upload(self.client, "bucket", "a/b.jsonl", _FILE)

  def test_advice_for_a_job_that_is_not_created_depends_on_the_status(self):
    uploaded = "The import file was uploaded and nothing was imported\\."
    cases = {
        401: "$",
        403: (
            " Check that you may create metadata jobs in the project and read"
            " and list objects in the bucket\\.$"
        ),
        404: " Check the project and the location of --entry-group\\.$",
        400: "$",
        409: "$",
        503: "$",
    }
    for status, advice in cases.items():
      with self.subTest(status=status):
        self.http.answer(
            "POST", "metadataJobs", {"error": {"message": "no"}}, status=status
        )
        with self.assertRaisesRegex(
            errors.RefusalError,
            rf"\(HTTP {status}: no\)\..* {uploaded}{advice}",
        ):
          gcp.create_import_job(
              self.client, _GROUP, "job-1", {"type": "IMPORT"}
          )

  def test_job_creation_403_shows_bucket_permission_message_from_service(self):
    service_message = (
        "The caller does not have sufficient permission on Cloud Storage"
        " bucket 'import-bucket'. The required permissions are:"
        " [storage.objects.get, storage.objects.list]."
    )
    self.http.answer(
        "POST",
        "metadataJobs",
        {"error": {"message": service_message}},
        status=403,
    )

    with self.assertRaises(errors.RefusalError) as raised:
      gcp.create_import_job(self.client, _GROUP, "job-1", {"type": "IMPORT"})

    self.assertEqual(
        str(raised.exception),
        "Could not create the import job job-1 in"
        f" projects/{_GROUP.project}/locations/{_GROUP.location}"
        f" (HTTP 403: {service_message}). The import file was uploaded and"
        " nothing was imported. Check that you may create metadata jobs in the"
        " project and read and list objects in the bucket.",
    )

  def test_rejected_credentials_get_only_the_advice_to_log_in_again(self):
    self.http.answer("POST", ".", {"error": {"message": "no"}}, status=401)
    log_in = (
        r"\(HTTP 401: no\)\. Google Cloud did not accept the credentials\."
        r" Refresh Application Default Credentials with `gcloud auth"
        r" application-default login`, check GOOGLE_APPLICATION_CREDENTIALS,"
        r" or verify the attached service account\."
    )

    with self.assertRaisesRegex(
        errors.RefusalError, log_in + r" Nothing was imported\.$"
    ):
      gcp.upload(self.client, "bucket", "a/b.jsonl", _FILE)
    with self.assertRaisesRegex(
        errors.RefusalError,
        log_in + r" The import file was uploaded and nothing was imported\.$",
    ):
      gcp.create_import_job(self.client, _GROUP, "job-1", {"type": "IMPORT"})

  def test_upload_of_a_file_that_cannot_be_read(self):
    with self.assertRaisesRegex(
        errors.RefusalError, "Could not read .* to upload it"
    ):
      gcp.upload(
          self.client, "bucket", "a/b.jsonl", testing_support.TESTDATA / "none"
      )

    self.assertEqual(self.http.requests, [])

  def test_job_creation_without_a_response_says_the_job_may_exist(self):
    def breaks_off(request, timeout=None):
      raise http.client.RemoteDisconnected("closed")

    client = gcp.Client(
        gcp.Credentials(lambda line: None, adc=_adc),
        urlopen=breaks_off,
    )

    with self.assertRaisesRegex(
        errors.RefusalError, "The job may have been created all the same"
    ):
      gcp.create_import_job(client, _GROUP, "job-1", {"type": "IMPORT"})

  def test_quota_project_403_surfaces_service_usage_error_message(self):
    seen = []

    def urlopen(request, timeout=None):
      seen.append(dict(request.header_items()))
      return self.http(request, timeout)

    service_message = (
        "Permission 'serviceusage.services.use' denied on resource"
        " 'projects/billing-project-1' (or it may not exist)."
    )
    self.http.answer(
        "GET",
        r"/entries\?",
        {"error": {"message": service_message}},
        status=403,
    )
    adc = _AdcModules(quota_project_id="billing-project-1")

    with mock.patch.dict(sys.modules, adc.modules):
      client = gcp.Client(gcp.Credentials(lambda line: None), urlopen=urlopen)
      with self.assertRaisesRegex(
          errors.RefusalError,
          r"HTTP 403: Permission 'serviceusage\.services\.use' denied on"
          r" resource 'projects/billing-project-1'",
      ):
        gcp.list_entries(client, _GROUP)

    self.assertEqual(
        seen,
        [{
            "Authorization": "Bearer adc-token",
            "X-goog-user-project": "billing-project-1",
        }],
    )

  def test_list_of_an_empty_entry_group(self):
    self.http.answer("GET", r"/entries\?", {})

    self.assertEqual(gcp.list_entries(self.client, _GROUP), [])

  def test_list_that_fails_on_a_later_page_is_a_refusal(self):
    self.http.answer(
        "GET",
        r"/entries\?pageSize=100$",
        {"entries": [{}], "nextPageToken": "t2"},
    )
    self.http.answer("GET", r"pageToken=t2$", status=503)

    with self.assertRaisesRegex(errors.RefusalError, "HTTP 503"):
      gcp.list_entries(self.client, _GROUP)

  def test_list_with_a_response_that_is_not_json(self):
    self.http.answer("GET", r"/entries\?", b"<html>")

    with self.assertRaisesRegex(errors.RefusalError, "not valid JSON"):
      gcp.list_entries(self.client, _GROUP)

  def test_upload_of_an_object_that_exists_is_a_refusal(self):
    self.http.answer(
        "POST", "storage", {"error": {"message": "exists"}}, status=412
    )

    with self.assertRaisesRegex(errors.RefusalError, r"HTTP 412: exists"):
      gcp.upload(self.client, "bucket", "a/b.jsonl", _FILE)

  def test_upload_sends_the_file(self):
    self.http.answer("POST", "storage")

    gcp.upload(self.client, "bucket", "a/b.jsonl", _FILE)

    method, url, body = self.http.requests[0]
    self.assertEqual(method, "POST")
    self.assertEqual(
        url,
        "https://storage.googleapis.com/upload/storage/v1/b/bucket/o"
        "?uploadType=media&ifGenerationMatch=0&name=a%2Fb.jsonl",
    )
    self.assertEqual(body, _FILE.read_bytes())

  def test_job_is_created_in_the_entry_groups_project_and_location(self):
    self.http.answer("POST", "metadataJobs")

    name = gcp.create_import_job(
        self.client, _GROUP, "job-1", {"type": "IMPORT"}
    )

    self.assertEqual(
        name,
        "projects/example-project/locations/us-central1/metadataJobs/job-1",
    )
    self.assertEqual(
        self.http.requests[0][1],
        "https://dataplex.googleapis.com/v1/projects/example-project/locations"
        "/us-central1/metadataJobs?metadataJobId=job-1",
    )

  def test_job_creation_refuses_http_200_operation_with_error_payload(self):
    self.http.answer(
        "POST",
        "metadataJobs",
        {
            "name": (
                "projects/example-project/locations/us-central1/operations/1"
            ),
            "done": True,
            "error": {"code": 3, "message": "Invalid import scope"},
        },
    )

    with self.assertRaisesRegex(
        errors.RefusalError,
        r"Could not create the import job job-1.*operation error: Invalid"
        r" import scope.*nothing was imported\.",
    ):
      gcp.create_import_job(self.client, _GROUP, "job-1", {"type": "IMPORT"})

  def test_job_creation_refuses_non_dict_or_messageless_operation_error(self):
    for error_payload in ("fatal error", {"code": 13}):
      with self.subTest(error=error_payload):
        self.http.answer("POST", "metadataJobs", {"error": error_payload})
        with self.assertRaisesRegex(
            errors.RefusalError, r"operation error:.*nothing was imported\."
        ):
          gcp.create_import_job(
              self.client, _GROUP, "job-1", {"type": "IMPORT"}
          )

  def test_job_creation_does_not_retry_http_503(self):
    attempts = 0
    delays: list[float] = []

    def unavailable(request, timeout=None):
      del timeout
      nonlocal attempts
      attempts += 1
      raise urllib.error.HTTPError(
          request.full_url, 503, "down", {}, io.BytesIO(b"down")
      )

    client = gcp.Client(
        gcp.Credentials(lambda line: None, adc=_adc),
        urlopen=unavailable,
        sleep=delays.append,
    )

    with self.assertRaisesRegex(errors.RefusalError, "HTTP 503"):
      gcp.create_import_job(client, _GROUP, "job-1", {"type": "IMPORT"})

    self.assertEqual(attempts, 1)
    self.assertEqual(delays, [])

  def test_job_creation_refuses_invalid_json_in_http_200_response(self):
    self.http.answer("POST", "metadataJobs", b"not-json")

    with self.assertRaisesRegex(errors.RefusalError, "not valid JSON"):
      gcp.create_import_job(self.client, _GROUP, "job-1", {"type": "IMPORT"})

  def test_list_and_upload_retry_transient_503_before_succeeding(self):
    attempts = {"GET": 0, "POST": 0}
    delays: list[float] = []

    def flaky(request, timeout=None):
      method = request.get_method()
      attempts[method] += 1
      if attempts[method] == 1:
        raise urllib.error.HTTPError(
            request.full_url, 503, "unavailable", {}, io.BytesIO(b"retry")
        )
      return self.http(request, timeout)

    self.http.answer("GET", r"/entries\?", {"entries": [{"name": "e1"}]})
    self.http.answer("POST", "storage", {})
    client = gcp.Client(
        gcp.Credentials(lambda line: None, adc=_adc),
        urlopen=flaky,
        sleep=delays.append,
    )

    self.assertEqual(gcp.list_entries(client, _GROUP), [{"name": "e1"}])
    gcp.upload(client, "bucket", "a/b.jsonl", _FILE)
    self.assertEqual(attempts, {"GET": 2, "POST": 2})
    self.assertEqual(delays, [1.0, 1.0])


if __name__ == "__main__":
  unittest.main()
