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

"""Repo-wide security default guardrails for shipped recipe templates."""

import pathlib
from typing import Any
import unittest

import yaml

import kc_connector
from kc_connector import profiles

_RECIPES = pathlib.Path(kc_connector.__file__).resolve().parent / "recipes"


_INSECURE_URL_SCHEMES = (
    "http://",
    "pulsar://",
    "neo4j://",
    "bolt://",
    "neo4j+ssc://",
    "bolt+ssc://",
)


def _find_insecure_defaults(node: Any, path: str = "") -> list[str]:
  """Returns descriptions of insecure active settings anywhere in a recipe."""
  findings: list[str] = []
  if isinstance(node, dict):
    for key, value in node.items():
      child_path = f"{path}.{key}" if path else str(key)
      key_lower = str(key).strip().lower()
      if isinstance(value, str):
        value_lower = value.strip().lower()
        if any(scheme in value_lower for scheme in _INSECURE_URL_SCHEMES):
          findings.append(f"{child_path}: insecure URL {value!r}")
        if key_lower == "security.protocol" and value_lower in {
            "sasl_plaintext",
            "plaintext",
        }:
          findings.append(
              f"{child_path}: plaintext security.protocol {value!r}"
          )
        if key_lower == "auth" and value_lower == "no_auth":
          findings.append(f"{child_path}: unauthenticated auth {value!r}")
        if key_lower in {"sslmode", "tlsmode"} and value_lower in {
            "disable",
            "allow",
            "prefer",
        }:
          findings.append(f"{child_path}: weak {key_lower} {value!r}")
        if (
            key_lower in {"verify_ssl", "tls_enabled", "use_ssl", "verify_certs"}
            and value_lower == "false"
        ):
          findings.append(f"{child_path}: disabled TLS {value!r}")
        if key_lower == "extra_props":
          for part in value_lower.split(";"):
            prop_key, sep, prop_value = part.partition("=")
            if (
                sep
                and prop_key.strip() == "sslconnection"
                and prop_value.strip() == "false"
            ):
              findings.append(f"{child_path}: disabled TLS {value!r}")
      elif isinstance(value, bool):
        if (
            key_lower in {"verify_ssl", "tls_enabled", "use_ssl", "verify_certs"}
            and not value
        ):
          findings.append(f"{child_path}: disabled TLS {value!r}")
      else:
        findings.extend(_find_insecure_defaults(value, child_path))
  elif isinstance(node, list):
    for index, item in enumerate(node):
      child_path = f"{path}[{index}]"
      if isinstance(item, str):
        item_lower = item.strip().lower()
        if any(scheme in item_lower for scheme in _INSECURE_URL_SCHEMES):
          findings.append(f"{child_path}: insecure URL {item!r}")
      else:
        findings.extend(_find_insecure_defaults(item, child_path))
  return findings


class AllRecipeTemplatesSecurityDefaultsTest(unittest.TestCase):
  """Every shipped recipe template must default to TLS and auth."""

  def test_every_shipped_template_has_no_insecure_defaults(self):
    templates = sorted(_RECIPES.glob("*.yaml"))
    self.assertEqual(
        {path.stem for path in templates}, set(profiles.by_source_type())
    )
    for path in templates:
      with self.subTest(template=path.name):
        recipe = yaml.safe_load(path.read_text(encoding="utf-8"))
        self.assertEqual(_find_insecure_defaults(recipe), [])

  def test_guardrail_rejects_insecure_defaults(self):
    cases = (
        {"url": "http://example.com:8080"},
        {"url": "HTTP://example.com:8080"},
        {"urls": ["pulsar://broker.example.com:6650"]},
        {"uri": "neo4j://neo4j.example.com:7687"},
        {"uri": "bolt://neo4j.example.com:7687"},
        {"uri": "neo4j+ssc://neo4j.example.com:7687"},
        {"uri": "BOLT+SSC://neo4j.example.com:7687"},
        {"uris": ["neo4j://neo4j.example.com:7687"]},
        {"consumer_config": {"security.protocol": "SASL_PLAINTEXT"}},
        {"consumer_config": {"security.protocol": "PLAINTEXT"}},
        {"auth": "NO_AUTH"},
        {"auth": " no_auth "},
        {"connect_args": {"sslmode": "disable"}},
        {"connect_args": {"sslmode": "DISABLE"}},
        {"connect_args": {"sslmode": "allow"}},
        {"connect_args": {"sslmode": "prefer"}},
        {"connect_args": {"tlsmode": "disable"}},
        {"connect_args": {"tlsmode": "DISABLE"}},
        {"connect_args": {"tlsmode": "allow"}},
        {"connect_args": {"tlsmode": "prefer"}},
        {"verify_ssl": False},
        {"verify_ssl": "false"},
        {"use_ssl": False},
        {"use_ssl": "false"},
        {"verify_certs": False},
        {"verify_certs": " False "},
        {"tls_enabled": False},
        {"tls_enabled": " False "},
        {"items": [{"tls_enabled": False}]},
        {"extra_props": "SSLCONNECTION=false"},
        {"extra_props": "DB_LOCALE=en_US.utf8;SSLCONNECTION=FALSE"},
    )
    for sample in cases:
      with self.subTest(sample=sample):
        self.assertTrue(_find_insecure_defaults(sample))


if __name__ == "__main__":
  unittest.main()
