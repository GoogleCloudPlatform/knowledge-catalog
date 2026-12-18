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

"""Sanitizes external URLs written to Knowledge Catalog entries."""

from typing import Any
import urllib.parse

_ALLOWED_SCHEMES = frozenset({"http", "https"})


def sanitize_external_url(value: Any) -> str | None:
  """Returns a safe `http` or `https` URL without user information.

  Accepts only non-empty strings with an `http` or `https` scheme, a non-empty
  hostname, a valid port (if present), and no ASCII control characters. Strips
  leading and trailing whitespace, lowercases the scheme, and removes any
  embedded `user:password@` userinfo from the authority.

  Args:
    value: Raw `externalUrl` value from an extractor aspect or profile.

  Returns:
    The sanitized URL string, or None if `value` is not a valid `http`/`https`
    URL.
  """
  if not isinstance(value, str):
    return None
  value = value.strip()
  if not value:
    return None
  if any(ord(c) < 0x20 or ord(c) == 0x7F for c in value):
    return None
  try:
    parts = urllib.parse.urlsplit(value)
  except ValueError:
    return None
  scheme = parts.scheme.lower()
  netloc = parts.netloc
  if (
      scheme not in _ALLOWED_SCHEMES
      or not netloc
      or "\\" in netloc
      or any(c.isspace() for c in netloc)
  ):
    return None
  if "@" in netloc:
    netloc = netloc.rsplit("@", 1)[1]
  cleaned = parts._replace(scheme=scheme, netloc=netloc)
  try:
    if not cleaned.hostname:
      return None
    _ = cleaned.port
  except ValueError:
    return None
  return urllib.parse.urlunsplit(cleaned)
