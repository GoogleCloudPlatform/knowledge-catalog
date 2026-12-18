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

"""Tests of external URL sanitization and core import-item defense-in-depth."""

from collections.abc import Mapping, Sequence
import re
import types
from typing import Any
import unittest

from kc_connector.core import convert
from kc_connector.core import entities
from kc_connector.core import import_items
from kc_connector.core import model
from kc_connector.core import urls
from tests import testing_support

_KEY = "acme"
_TARGET = import_items.Target(
    testing_support.PROJECT_NUMBER, "us-central1", "etl"
)
_PREFIX = "projects/123456789012/locations/us-central1/entryGroups/etl/entries/"
_PROPERTIES_ASPECT = "dataplex-connector-types.global.source-metadata"
_PIPELINE_ASPECT_SHORT = "pipeline"
_PIPELINE_ASPECT = "dataplex-connector-types.global.pipeline"
_FLOW = "urn:li:dataFlow:(tool,acme.load,PROD)"

_INSTANCE = "instance"
_PIPELINE = "pipeline"
_TASK = "task"
_CATEGORY = model.CategoryMapping(
    name="etl",
    levels=(
        model.Level(_INSTANCE, "etl-instance", "instance", aspects=()),
        model.Level(
            _PIPELINE,
            "etl-pipeline",
            "pipelines",
            aspects=(_PIPELINE_ASPECT_SHORT,),
        ),
        model.Level(_TASK, "etl-task", "tasks", aspects=()),
    ),
    key_pattern=re.compile(r"[a-z0-9][a-z0-9_-]{0,62}"),
    properties_aspect="source-metadata",
    schema_aspect=None,
    extra_aspects=(_PIPELINE_ASPECT_SHORT,),
)


class _Profile(model.Profile):
  """Minimal profile for testing import_items externalUrl sanitization."""

  source_type = "tool"
  platform = "tool"
  category = _CATEGORY
  entry_source_system = "TOOL"
  properties_system = "TOOL"
  fqn_system = "tool"
  fqn_subtypes = types.MappingProxyType(
      {_INSTANCE: "instance", _PIPELINE: "pipeline", _TASK: "task"}
  )
  key_setting = "platform_instance"
  recipe_settings = ("platform_instance",)
  recipe_rules = ()
  normal_warnings = ()
  aspects_read = frozenset({"info"})

  def __init__(self, objects: Sequence[model.SourceObject]):
    self.objects = tuple(objects)

  def top_level(
      self, key: str, settings: Mapping[str, Any]
  ) -> model.SourceObject:
    return model.SourceObject(_INSTANCE, _KEY, "INSTANCE", {})

  def convert(
      self, entities_: Sequence[model.Entity], settings: Mapping[str, Any]
  ) -> model.Conversion:
    return model.Conversion(self.objects)


def _build_entries(
    objects: Sequence[model.SourceObject],
) -> dict[str, dict[str, Any]]:
  profile = _Profile(objects)
  records = []
  for obj in objects:
    records.append(testing_support.record(obj.urn, "info", {}))
    records.append(
        testing_support.record(
            obj.urn,
            "dataPlatformInstance",
            testing_support.instance_aspect("tool", _KEY),
        )
    )
  converted = convert.convert(
      profile, _KEY, {}, entities.parse(records), allow_empty=False
  )
  items = import_items.build(profile, converted, _TARGET)
  return {
      item["entry"]["name"].removeprefix(_PREFIX): item["entry"]
      for item in items
  }


class SanitizeExternalUrlTest(unittest.TestCase):

  def test_accepts_http_and_https_urls(self):
    cases = [
        ("http://example.com/path", "http://example.com/path"),
        (
            "https://console.example.com:8443/topics/orders?a=1#frag",
            "https://console.example.com:8443/topics/orders?a=1#frag",
        ),
        (
            "https://[2001:db8::1]:8443/path",
            "https://[2001:db8::1]:8443/path",
        ),
    ]
    for raw, expected in cases:
      with self.subTest(raw=raw):
        self.assertEqual(urls.sanitize_external_url(raw), expected)

  def test_strips_whitespace_and_lowercases_scheme(self):
    cases = [
        (
            "  https://console.example.com/topics/orders  ",
            "https://console.example.com/topics/orders",
        ),
        ("HTTPS://Example.COM/Path?q=1", "https://Example.COM/Path?q=1"),
        ("HTTP://example.com", "http://example.com"),
    ]
    for raw, expected in cases:
      with self.subTest(raw=raw):
        self.assertEqual(urls.sanitize_external_url(raw), expected)

  def test_strips_embedded_userinfo(self):
    cases = [
        (
            "https://user:pass@host:8443/path?q=1#frag",
            "https://host:8443/path?q=1#frag",
        ),
        ("https://reader@host.example.com/ui", "https://host.example.com/ui"),
        ("https://user:p@ss@host.example.com/", "https://host.example.com/"),
        (
            "https://user:pass@[2001:db8::1]:8443/ui",
            "https://[2001:db8::1]:8443/ui",
        ),
        ("HTTPS://user:secret@host/path", "https://host/path"),
    ]
    for raw, expected in cases:
      with self.subTest(raw=raw):
        self.assertEqual(urls.sanitize_external_url(raw), expected)

  def test_rejects_non_string_and_blank_values(self):
    for raw in (None, "", "   ", 123, ["https://example.com"], {}):
      with self.subTest(raw=raw):
        self.assertIsNone(urls.sanitize_external_url(raw))

  def test_rejects_unsafe_schemes(self):
    for raw in (
        "javascript:alert(1)",
        "JaVaScRiPt:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "file:///etc/passwd",
        "vbscript:msgbox(1)",
        "ftp://example.com/file",
    ):
      with self.subTest(raw=raw):
        self.assertIsNone(urls.sanitize_external_url(raw))

  def test_rejects_control_characters(self):
    for raw in (
        "java\tscript:alert(1)",
        "https://example.com/a\r\nb",
        "https://example.com/a\nb",
        "https://example.com/\x00foo",
        "https://example.com/\x7ffoo",
    ):
      with self.subTest(raw=raw):
        self.assertIsNone(urls.sanitize_external_url(raw))

  def test_rejects_relative_scheme_relative_and_hostless_urls(self):
    for raw in (
        "//evil.example/path",
        "/relative/path",
        "example.com/path",
        "https:///path",
        "https://",
        "https://user:pass@",
        "https://user:pass@:8443/path",
    ):
      with self.subTest(raw=raw):
        self.assertIsNone(urls.sanitize_external_url(raw))

  def test_rejects_malformed_ipv6_and_invalid_ports(self):
    for raw in (
        "https://[::1/path",
        "https://example.com:99999/path",
        "https://example.com:abc/path",
        "https://user:pass@[::1/path",
    ):
      with self.subTest(raw=raw):
        self.assertIsNone(urls.sanitize_external_url(raw))

  def test_rejects_whitespace_and_backslashes_in_authority(self):
    for raw in (
        "https://   /path",
        "https://ex ample.com/path",
        r"https://good.com\evil.com/",
        r"https://evil.com\@good.com/",
    ):
      with self.subTest(raw=raw):
        self.assertIsNone(urls.sanitize_external_url(raw))


class ImportItemsExternalUrlDefenseTest(unittest.TestCase):

  def test_sanitizes_and_drops_unsafe_property_external_url(self):
    unsafe_only = model.SourceObject(
        level=_PIPELINE,
        name="unsafe-only",
        native_type="PIPELINE",
        properties={"externalUrl": "javascript:alert(1)"},
        urn=_FLOW,
        aspects={_PIPELINE_ASPECT_SHORT: {}},
    )
    entries = _build_entries([unsafe_only])
    prop_data = entries["instance/acme/pipelines/unsafe-only"]["aspects"][
        _PROPERTIES_ASPECT
    ]["data"]
    # Empty properties map must not be emitted when externalUrl was the only
    # property.
    self.assertNotIn("properties", prop_data)

  def test_strips_userinfo_and_preserves_sibling_properties(self):
    obj = model.SourceObject(
        level=_PIPELINE,
        name="with-creds",
        native_type="PIPELINE",
        properties={
            "externalUrl": "https://user:secret@host.example.com:8443/ui",
            "version": "1.0",
        },
        urn=_FLOW,
        aspects={_PIPELINE_ASPECT_SHORT: {}},
    )
    entries = _build_entries([obj])
    properties = entries["instance/acme/pipelines/with-creds"]["aspects"][
        _PROPERTIES_ASPECT
    ]["data"]["properties"]
    self.assertEqual(
        properties,
        {
            "externalUrl": "https://host.example.com:8443/ui",
            "version": "1.0",
        },
    )

  def test_sanitizes_extra_aspect_and_nested_external_urls_without_mutating(
      self,
  ):
    pipeline_aspect = {
        "externalUrl": "javascript:alert(1)",
        "nested": {
            "externalUrl": "https://user:secret@host.example.com/nested",
        },
        "items": [
            {"externalUrl": "data:text/html,hi"},
            {"externalUrl": "HTTPS://host.example.com/ok"},
        ],
    }
    obj = model.SourceObject(
        level=_PIPELINE,
        name="aspect-urls",
        native_type="PIPELINE",
        properties={},
        urn=_FLOW,
        aspects={_PIPELINE_ASPECT_SHORT: pipeline_aspect},
    )
    entries = _build_entries([obj])
    emitted = entries["instance/acme/pipelines/aspect-urls"]["aspects"][
        _PIPELINE_ASPECT
    ]["data"]
    self.assertEqual(
        emitted,
        {
            "nested": {"externalUrl": "https://host.example.com/nested"},
            "items": [{}, {"externalUrl": "https://host.example.com/ok"}],
        },
    )
    # Caller's aspect mapping must not be mutated.
    self.assertEqual(pipeline_aspect["externalUrl"], "javascript:alert(1)")
    self.assertEqual(
        pipeline_aspect["nested"]["externalUrl"],
        "https://user:secret@host.example.com/nested",
    )
    self.assertEqual(
        pipeline_aspect["items"],
        [
            {"externalUrl": "data:text/html,hi"},
            {"externalUrl": "HTTPS://host.example.com/ok"},
        ],
    )


if __name__ == "__main__":
  unittest.main()
