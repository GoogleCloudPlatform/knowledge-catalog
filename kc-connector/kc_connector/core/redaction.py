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

"""Keeps recipe values and access tokens out of connector output.

The connector prints only the recipe settings that a profile names. DataHub's
failures, warnings and errors are DataHub's text, and they can quote the
recipe, for example a part of the connection string. Before such text is
printed, every other value of the recipe's `source.config`, as well as any
credentials embedded in URL settings that the profile names, is replaced in it.

DataHub itself replaces the values that it fills in from environment
variables. This module also covers a value that is written into the recipe
file, as well as bearer and OAuth access tokens in unexpected tracebacks.
"""

import base64
import binascii
from collections.abc import Mapping, Sequence
import json
import re
from typing import Any
import urllib.parse

from kc_connector.core import model

MASK = "***"
# A shorter value is not replaced: replacing every occurrence of a few
# characters would garble the text.
_MIN_CHARS = 4
# Individual lines extracted from multiline secrets (such as PEM keys) must be
# at least this long to avoid masking common short words.
_MIN_MULTILINE_LINE_CHARS = 8
_USER_INFO_KEY_SUFFIXES = ("user.info", "user_info")
_HOST_PORT_KEY_SUFFIXES = ("host_port", "_host", ".host")
_JDBC_SECRET_KEY_MARKERS = (
    "PASS",
    "PWD",
    "SECRET",
    "TOKEN",
    "TRUSTSTORE",
    "KEYSTORE",
    "CERT",
    "CRED",
    "AUTH",
)
# Narrower markers for URL query parameters so non-secret connection options
# such as `authSource=admin` or `authMechanism=SCRAM-SHA-256` are not masked.
_URL_QUERY_SECRET_KEY_MARKERS = (
    "PASS",
    "PWD",
    "SECRET",
    "TOKEN",
    "CRED",
    "APIKEY",
    "API_KEY",
    "ACCESS_KEY",
    "PRIVATE_KEY",
)
_AUTHORITY_END_RE = re.compile(r"[/?#\s]")
_MULTI_URL_SPLIT_RE = re.compile(r",\s*(?=[A-Za-z][A-Za-z0-9+.-]*://)")
_BEARER_TOKEN_RE = re.compile(
    r"\b(Bearer)([ \t]+)[^\s'\"`,;)}\]]+", re.IGNORECASE
)
_AUTH_HEADER_BASIC_RE = re.compile(
    r"(\bAuthorization['\"]?[ \t]*[:=][ \t]*['\"]?Basic)([ \t]+)"
    r"[^\s'\"`,;)}\]]+",
    re.IGNORECASE,
)
_STANDALONE_BASIC_RE = re.compile(
    r"\b(Basic)([ \t]+)([A-Za-z0-9+/=]{4,})", re.IGNORECASE
)
_AUTH_HEADER_APIKEY_RE = re.compile(
    r"(\bAuthorization['\"]?[ \t]*[:=][ \t]*['\"]?ApiKey)([ \t]+)"
    r"[^\s'\"`,;)}\]]+",
    re.IGNORECASE,
)
_STANDALONE_APIKEY_RE = re.compile(
    r"\b(ApiKey)([ \t]+)([A-Za-z0-9+/=]{4,})", re.IGNORECASE
)
_GOOGLE_OAUTH_TOKEN_RE = re.compile(
    r"(?<![A-Za-z0-9])ya29\.[A-Za-z0-9._~+/-]+=*"
)


def secret_texts(
    recipe: Mapping[str, Any], profile: model.Profile
) -> Sequence[str]:
  """Returns the texts that must not appear in what the connector prints.

  Args:
    recipe: The checked recipe.
    profile: The profile of the recipe's source. The settings that it names may
      be printed.

  Returns:
    Every string value of `source.config` under a setting that the profile
    does not name, for any URL value (including under settings that the profile
    names) its user information and password, and for a `user.info` or
    `user_info` setting (`user:password`) also its password. Longest first.
  """
  printable = {
      profile.key_setting,
      *(
          setting
          for setting in profile.recipe_settings
          if not _is_host_port_key(setting)
      ),
      *profile.printable_settings,
  }
  printable.update(rule.setting for rule in profile.recipe_rules)
  found: set[str] = set()
  _collect_mapping(recipe["source"]["config"], "", printable, found)
  return sorted(found, key=lambda text: (-len(text), text))


def all_recipe_secrets(recipe: Mapping[str, Any]) -> Sequence[str]:
  """Returns all non-trivial string secrets from an unchecked recipe.

  Used before a source profile is resolved, so every string value (plus any
  embedded URL or `user.info` / `user_info` passwords) is collected without
  assuming the recipe's structure is valid.

  Args:
    recipe: The loaded recipe mapping.

  Returns:
    Every string value of length at least `_MIN_CHARS` found anywhere in
    `recipe`, along with URL user information and passwords, longest first.
  """
  found: set[str] = set()
  _collect(recipe, found)
  return sorted(found, key=lambda text: (-len(text), text))


def _collect_mapping(
    mapping: Mapping[str, Any],
    prefix: str,
    printable: set[str],
    found: set[str],
) -> None:
  """Collects secret strings from `mapping`.

  For paths in `printable`, the setting value itself remains printable and only
  embedded URL credentials are collected.

  Args:
    mapping: Recipe configuration mapping to traverse.
    prefix: Dotted setting path prefix for `mapping`.
    printable: Dotted setting paths whose values may be printed.
    found: Set of secret strings collected so far.
  """
  for key, value in mapping.items():
    path = f"{prefix}.{key}" if prefix else str(key)
    if path in printable:
      _collect_url_secrets(value, found)
      continue
    if isinstance(value, Mapping):
      _collect_mapping(value, path, printable, found)
    else:
      _collect(
          value,
          found,
          split_user_info=_is_user_info_key(key),
          split_host_port=_is_host_port_key(key),
      )


def _collect_url_secrets(value: Any, found: set[str]) -> None:
  """Adds only embedded URL credentials from a printable value to `found`."""
  if isinstance(value, str):
    for text in (
        *_url_secrets(value, strict_authority=True),
        *url_query_secrets(value),
    ):
      if len(text) >= _MIN_CHARS:
        found.add(text)
  elif isinstance(value, Mapping):
    for nested_value in value.values():
      _collect_url_secrets(nested_value, found)
  elif isinstance(value, (list, tuple)):
    for nested in value:
      _collect_url_secrets(nested, found)


def _is_user_info_key(key: Any) -> bool:
  """Returns whether `key` names a `user:password` credential setting."""
  return str(key).lower().endswith(_USER_INFO_KEY_SUFFIXES)


def _is_host_port_key(key: Any) -> bool:
  """Returns whether `key` names a `host:port` connection setting."""
  lower = str(key).lower()
  return lower == "host" or lower.endswith(_HOST_PORT_KEY_SUFFIXES)


def _collect(
    value: Any,
    found: set[str],
    *,
    split_user_info: bool = False,
    split_host_port: bool = False,
) -> None:
  """Adds the strings in a value of the recipe to `found`."""
  if isinstance(value, str):
    extras = [
        *_url_secrets(value),
        *_url_host_port_secrets(value),
        *url_query_secrets(value),
        *_jdbc_prop_secrets(value),
        *_multiline_variants(value),
    ]
    if split_user_info:
      extras.extend(_user_info_secrets(value))
    if split_host_port:
      extras.extend(_host_port_secrets(value))
    for text in (value, *extras):
      if len(text) >= _MIN_CHARS:
        found.add(text)
  elif isinstance(value, Mapping):
    for nested_key, nested_value in value.items():
      _collect(
          nested_value,
          found,
          split_user_info=_is_user_info_key(nested_key),
          split_host_port=_is_host_port_key(nested_key),
      )
  elif isinstance(value, (list, tuple)):
    for nested in value:
      _collect(
          nested,
          found,
          split_user_info=split_user_info,
          split_host_port=split_host_port,
      )


def _extract_host_port_parts(host_port: str) -> list[str]:
  """Extracts `host:port`, `host`, and numeric `port` from one authority."""
  host_port = host_port.strip()
  if not host_port:
    return []
  if host_port.startswith("["):
    host, sep, tail = host_port[1:].partition("]")
    if not sep:
      return []
    if tail and not (tail.startswith(":") and tail[1:].isdigit()):
      return []
    port = tail[1:] if tail.startswith(":") else ""
    return [part for part in (host_port, host, port) if part]
  if ":" in host_port:
    host, _, port = host_port.rpartition(":")
    if ":" in host or not port.isdigit():
      return []
    return [part for part in (host_port, host, port) if part]
  return [host_port]


def _looks_like_hostname(host_port: str) -> bool:
  """Returns whether `host_port` resembles a host rather than userinfo text."""
  if host_port.startswith("["):
    return "]" in host_port
  host = host_port.rpartition(":")[0] if ":" in host_port else host_port
  return "." in host or host.lower() == "localhost"


def _url_host_port_secrets(value: str) -> Sequence[str]:
  """Returns host:port, host, and numeric port parts from URL authorities."""
  if "://" not in value:
    return ()
  secrets: list[str] = []
  for url in _MULTI_URL_SPLIT_RE.split(value):
    _, separator, rest = url.partition("://")
    if not separator:
      continue
    authority = _AUTHORITY_END_RE.split(rest, maxsplit=1)[0].split(";", 1)[0]
    candidates: list[str] = []
    if "@" in authority:
      if (
          "," in authority
          and len([p for p in authority.split(",") if "@" in p]) > 1
      ):
        for item in authority.split(","):
          candidates.append(item.rsplit("@", 1)[1] if "@" in item else item)
      else:
        candidates.extend(authority.rsplit("@", 1)[1].split(","))
      # If the password contained both an unescaped `@` and a delimiter (`/`,
      # `?`, `#`, `;`), `authority` was cut mid-password so none of the
      # `authority` candidates look like hostnames while the real `@host`
      # remains in `rest[len(authority):]`. Keep the hostname check so URLs
      # like `https://user:pass@api.internal.example/users/alice@corp.example`
      # do not add path emails as host secrets.
      if "@" in rest[len(authority) :] and not any(
          _looks_like_hostname(c.strip()) for c in candidates
      ):
        after_at = _AUTHORITY_END_RE.split(
            rest.rsplit("@", 1)[1], maxsplit=1
        )[0].split(";", 1)[0]
        if after_at:
          candidates.extend(after_at.split(","))
    elif "@" in rest:
      # Unescaped `/` (or `?`/`#`/`;`) in password/token splits the authority
      # before `@`. Always extract the real host after the last `@`, and keep
      # `authority` only when it looks like a real hostname (e.g. an email in a
      # URL path like `https://example.com/users/alice@corp.com`).
      after_at = _AUTHORITY_END_RE.split(
          rest.rsplit("@", 1)[1], maxsplit=1
      )[0].split(";", 1)[0]
      if after_at:
        candidates.extend(after_at.split(","))
      if authority and _looks_like_hostname(authority):
        candidates.extend(authority.split(","))
    elif authority:
      candidates.extend(authority.split(","))
    for candidate in candidates:
      secrets.extend(_extract_host_port_parts(candidate))
  return secrets


def _host_port_secrets(value: str) -> Sequence[str]:
  """Returns the host and numeric port parts of a `host[:port]` setting value."""
  if "://" in value or (":" not in value and "," not in value):
    return ()
  secrets: list[str] = []
  for item in value.split(","):
    token = item.strip()
    if not token:
      continue
    if ":" not in token:
      secrets.append(token)
      continue
    if token.startswith("["):
      host, sep, rest = token[1:].partition("]")
      if not sep:
        continue
      port = rest[1:].strip() if rest.startswith(":") else ""
    else:
      host, _, port = token.rpartition(":")
    host = host.strip()
    port = port.strip()
    if host:
      secrets.append(host)
    if port.isdigit():
      secrets.append(port)
  return secrets


def _user_info_secrets(value: str) -> Sequence[str]:
  """Returns the password part of a `user:password` value.

  Args:
    value: A value of a `user.info` or `user_info` recipe setting.

  Returns:
    The password after the first `:` and its percent-decoded form, or nothing
    if the value is a URL or has no `:`.
  """
  if "://" in value or ":" not in value:
    return ()
  _, _, password = value.partition(":")
  return (password, urllib.parse.unquote(password))


def _jdbc_prop_secrets(value: str) -> Sequence[str]:
  """Returns sensitive values from semicolon-delimited JDBC properties."""
  if "=" not in value:
    return ()
  entries = value.split(";")
  is_url_prefix = "://" in entries[0]
  if is_url_prefix:
    # Skip the URL scheme/host prefix before the first semicolon.
    if len(entries) < 2:
      return ()
    entries = entries[1:]
  secrets: list[str] = []
  for entry in entries:
    prop_key, separator, prop_value = entry.partition("=")
    if not separator:
      continue
    key_name = prop_key.strip()
    if not key_name or any(ch.isspace() for ch in key_name):
      continue
    key_upper = key_name.upper()
    cleaned_value = prop_value.strip()
    if cleaned_value and any(
        marker in key_upper for marker in _JDBC_SECRET_KEY_MARKERS
    ):
      candidates = [cleaned_value]
      if is_url_prefix:
        for delimiter in ("?", "#"):
          if delimiter in cleaned_value:
            prefix = cleaned_value.partition(delimiter)[0].strip()
            if prefix:
              candidates.append(prefix)
      for candidate in candidates:
        secrets.append(candidate)
        secrets.append(urllib.parse.unquote(candidate))
  return secrets


def url_query_secrets(value: str) -> Sequence[str]:
  """Returns sensitive parameter values from URL query strings."""
  if "://" not in value or "?" not in value:
    return ()
  secrets: list[str] = []
  for url in _MULTI_URL_SPLIT_RE.split(value):
    try:
      query = urllib.parse.urlsplit(url).query
    except ValueError:
      # Fallback for URLs with unescaped `[` or `]` in credentials.
      query = url.partition("?")[2].partition("#")[0]
    if not query:
      continue
    for part in query.split("&"):
      raw_key, sep, raw_val = part.partition("=")
      if not sep or not raw_val:
        continue
      key_norm = urllib.parse.unquote_plus(raw_key).strip().upper().replace(
          "-", "_"
      )
      if any(marker in key_norm for marker in _URL_QUERY_SECRET_KEY_MARKERS):
        unquoted = urllib.parse.unquote(raw_val)
        unquoted_plus = urllib.parse.unquote_plus(raw_val)
        for candidate in (
            raw_val,
            unquoted,
            unquoted_plus,
            urllib.parse.quote(unquoted, safe=""),
        ):
          if candidate and candidate not in secrets:
            secrets.append(candidate)
  return secrets


def _multiline_variants(value: str) -> Sequence[str]:
  """Returns escaped forms and substantial lines of a multiline secret."""
  if "\n" not in value and "\r" not in value:
    return ()
  variants: list[str] = [repr(value)[1:-1], json.dumps(value)[1:-1]]
  for line in value.splitlines():
    stripped = line.strip()
    if len(stripped) >= _MIN_MULTILINE_LINE_CHARS:
      variants.append(stripped)
  return variants


def _extract_user_info_secrets(user_info: str) -> Sequence[str]:
  """Returns credential strings to redact from a URL userinfo component."""
  if ":" in user_info:
    _, _, password = user_info.partition(":")
    return (user_info, password, urllib.parse.unquote(password))
  return (user_info, urllib.parse.unquote(user_info))


def _single_url_secrets(
    value: str, *, strict_authority: bool = False
) -> Sequence[str]:
  """Returns credentials from a single URL or multi-host authority string."""
  _, separator, rest = value.partition("://")
  if not separator or "@" not in rest:
    return ()
  authority = _AUTHORITY_END_RE.split(rest, maxsplit=1)[0]
  if "@" in authority:
    if "," in authority:
      parts = [part for part in authority.split(",") if "@" in part]
      if len(parts) > 1 or any(":" in part.rsplit("@", 1)[0] for part in parts):
        secrets: list[str] = []
        for part in parts:
          secrets.extend(_extract_user_info_secrets(part.rsplit("@", 1)[0]))
        return secrets
    return _extract_user_info_secrets(authority.rsplit("@", 1)[0])
  if strict_authority:
    return ()
  # A password with an unescaped `/` (or `?`/`#`) ends the authority early.
  return _extract_user_info_secrets(rest.rsplit("@", 1)[0])


def _url_secrets(
    value: str, *, strict_authority: bool = False
) -> Sequence[str]:
  """Returns the user information and the password of a URL.

  An error can quote a part of a URL, so the parts are replaced on their own
  too. Comma-separated URLs (such as multi-broker service URLs) are each
  checked.

  Args:
    value: A value of the recipe.
    strict_authority: If True, only extracts credentials when `@` appears in the
      URL authority (before `/`, `?`, `#`, or whitespace), avoiding false
      positives on printable URLs with `@` in the path, query, or fragment.

  Returns:
    The user information (`user:password` or token), the password, and the
    percent-decoded password (or percent-decoded token when there is no `:`);
    nothing if the value is no URL with user information.
  """
  if "://" not in value or "@" not in value:
    return ()
  urls = _MULTI_URL_SPLIT_RE.split(value)
  if len(urls) == 1:
    return _single_url_secrets(value, strict_authority=strict_authority)
  secrets: list[str] = []
  for url in urls:
    secrets.extend(_single_url_secrets(url, strict_authority=strict_authority))
  return secrets


def redact(text: str, secrets: Sequence[str]) -> str:
  """Replaces every secret text in a text.

  Args:
    text: Text that DataHub wrote.
    secrets: The result of `secret_texts`.

  Returns:
    The text with each secret replaced by `***`.
  """
  for secret in secrets:
    text = text.replace(secret, MASK)
  return text


def _is_basic_credentials_token(token: str) -> bool:
  """Returns whether `token` base64-decodes to `user:password` credentials."""
  remainder = len(token) % 4
  if remainder == 1 or (remainder != 0 and "=" in token):
    return False
  padded = token + ("=" * ((4 - remainder) % 4))
  try:
    decoded = base64.b64decode(padded, validate=True).decode("utf-8")
  except (binascii.Error, UnicodeDecodeError, ValueError):
    return False
  return ":" in decoded and all(
      ch.isprintable() and ch not in "\r\n" for ch in decoded
  )


def _replace_standalone_basic(match: re.Match[str]) -> str:
  if _is_basic_credentials_token(match.group(3)):
    return f"{match.group(1)}{match.group(2)}{MASK}"
  return match.group(0)


def redact_bearer_tokens(text: str) -> str:
  """Masks HTTP Bearer/Basic/ApiKey credentials and Google OAuth tokens.

  Args:
    text: Text that may contain HTTP authorization headers or access tokens.

  Returns:
    The text with Bearer/Basic/ApiKey credentials and `ya29.*` tokens replaced
    by `***`.
  """
  text = _BEARER_TOKEN_RE.sub(rf"\1\2{MASK}", text)
  text = _AUTH_HEADER_BASIC_RE.sub(rf"\1\2{MASK}", text)
  text = _STANDALONE_BASIC_RE.sub(_replace_standalone_basic, text)
  text = _AUTH_HEADER_APIKEY_RE.sub(rf"\1\2{MASK}", text)
  text = _STANDALONE_APIKEY_RE.sub(_replace_standalone_basic, text)
  return _GOOGLE_OAUTH_TOKEN_RE.sub(MASK, text)


def redact_traceback(text: str, secrets: Sequence[str]) -> str:
  """Masks recipe secrets and OAuth tokens in a formatted traceback.

  Args:
    text: A formatted traceback string.
    secrets: Secret texts from `secret_texts` or `all_recipe_secrets`.

  Returns:
    The traceback with recipe secrets and OAuth tokens replaced by `***`.
  """
  return redact(redact_bearer_tokens(text), secrets)
