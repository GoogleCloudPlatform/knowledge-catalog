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

"""Tests that the package installs what the code expects."""

import ast
import importlib
import pathlib
import re
import sys
import tomllib
import unittest

import kc_connector
from kc_connector import profiles
from kc_connector.core import cli
from kc_connector.core import datahub_runner

_PROJECT = pathlib.Path(__file__).resolve().parents[2]
_PACKAGE = pathlib.Path(kc_connector.__file__).resolve().parent
_PYPROJECT = tomllib.loads(
    (_PROJECT / "pyproject.toml").read_text(encoding="utf-8")
)
_UV_LOCK_PATH = _PROJECT / "uv.lock"
_UV_LOCK = tomllib.loads(_UV_LOCK_PATH.read_text(encoding="utf-8"))
# Map from normalized distribution names in pyproject.toml to imported top-level
# module names. `requests` is declared for google-auth's HTTP transport.
_DISTRIBUTION_TO_MODULES = {
    "acryl-datahub": {"datahub"},
    "google-auth": {"google"},
    "pyyaml": {"yaml"},
    "requests": set(),
}
_DIST_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+")
# Sources whose extra pins DataHub without DataHub's extra of the same name,
# because that extra adds only an optional library that the extractor works
# without. DataHub's `dlt` extra adds the dlt library, which the extractor
# uses only to read run history; without it, the extractor reads the
# pipelines' state and schemas from disk.
_EXTRAS_WITHOUT_DATAHUB_EXTRA = frozenset({"dlt"})
# Sources whose extra pins base DataHub plus its non-vulnerable direct runtime
# dependencies, omitting an optional dependency with a known CVE (`kerberos`
# PYSEC-2017-49 for `hive-metastore`; see docs/hive-metastore.md) or overriding
# vulnerable bounds (`wcmatch`, `ujson` for `abs`, `delta-lake`, and `s3`).
_EXTRAS_WITH_EXPLICIT_DEPS = frozenset({
    "abs",
    "delta-lake",
    "fivetran",
    "hive-metastore",
    "redshift",
    "s3",
})
_EXTRAS_WITH_PATCHED_WCMATCH = frozenset({
    "abs",
    "delta-lake",
    "fivetran",
    "redshift",
    "s3",
})
_EXTRAS_WITH_PATCHED_UJSON = frozenset({"abs", "delta-lake", "s3"})


def _dist_name(requirement: str) -> str:
  match = _DIST_NAME_RE.match(requirement.strip())
  if not match:
    raise AssertionError(f"Unparseable requirement: {requirement!r}")
  return match.group(0).lower().replace("_", "-")


class PackagingTest(unittest.TestCase):

  def test_package_pins_the_datahub_version_that_the_code_accepts(self):
    dependencies = _PYPROJECT["project"]["dependencies"]
    extras = _PYPROJECT["project"]["optional-dependencies"]
    expected = f"acryl-datahub=={datahub_runner.DATAHUB_VERSION}"

    self.assertIn(expected, dependencies)
    self.assertEqual(set(extras), set(profiles.by_source_type()))
    for source_type, reqs in extras.items():
      with self.subTest(source_type=source_type):
        if source_type in _EXTRAS_WITHOUT_DATAHUB_EXTRA:
          self.assertEqual(reqs, [expected])
        elif source_type in _EXTRAS_WITH_EXPLICIT_DEPS:
          self.assertIn(expected, reqs)
          self.assertNotIn(
              f"acryl-datahub[{source_type}]=={datahub_runner.DATAHUB_VERSION}",
              reqs,
          )
          if source_type == "hive-metastore":
            self.assertFalse(any(_dist_name(r) == "kerberos" for r in reqs))
          if source_type in _EXTRAS_WITH_PATCHED_WCMATCH:
            self.assertTrue(
                any(r.startswith("wcmatch>=11.2") for r in reqs),
                f"Expected patched wcmatch>=11.2 in {reqs!r}",
            )
          if source_type == "fivetran":
            self.assertTrue(
                any(
                    r.startswith("snowflake-connector-python>=4.8.1")
                    for r in reqs
                ),
                f"Expected patched snowflake-connector-python>=4.8.1 in {reqs!r}",
            )
          if source_type == "redshift":
            self.assertTrue(
                any(r.startswith("soupsieve>=4.0.0") for r in reqs),
                f"Expected patched soupsieve>=4.0.0 in {reqs!r}",
            )
          if source_type in _EXTRAS_WITH_PATCHED_UJSON:
            self.assertTrue(
                any(req.startswith("ujson>=6.0.0") for req in reqs),
                f"Expected patched ujson>=6.0.0 in {reqs!r}",
            )
        else:
          self.assertEqual(
              reqs,
              [
                  f"acryl-datahub[{source_type}]=="
                  f"{datahub_runner.DATAHUB_VERSION}"
              ],
          )

  def test_every_profile_has_a_recipe_template_that_is_installed(self):
    package_data = _PYPROJECT["tool"]["setuptools"]["package-data"]
    self.assertEqual(package_data.get("kc_connector"), ["recipes/*.yaml"])
    for source_type in profiles.by_source_type():
      with self.subTest(source_type=source_type):
        template = _PACKAGE / "recipes" / f"{source_type}.yaml"
        self.assertTrue(template.is_file(), template)

  def test_recipe_templates_are_named_after_the_source_types_only(self):
    self.assertCountEqual(
        [path.name for path in (_PACKAGE / "recipes").iterdir()],
        [f"{name}.yaml" for name in profiles.by_source_type()],
    )

  def test_only_the_package_is_installed(self):
    include = _PYPROJECT["tool"]["setuptools"]["packages"]["find"]["include"]
    self.assertEqual(include, ["kc_connector", "kc_connector.*"])

  def test_license_file_is_declared_and_present(self):
    self.assertEqual(_PYPROJECT["project"].get("license"), "Apache-2.0")
    license_files = _PYPROJECT["project"].get("license-files", [])
    self.assertIn("LICENSE", license_files)
    for rel in license_files:
      with self.subTest(license_file=rel):
        self.assertTrue((_PROJECT / rel).is_file(), rel)

  def test_command_is_the_main_function_of_the_command_line(self):
    script = _PYPROJECT["project"]["scripts"]["kc-connector"]
    module_name, attr_name = script.split(":", maxsplit=1)

    module = importlib.import_module(module_name)
    self.assertIs(getattr(module, attr_name), cli.main)

  def test_package_imports_only_what_it_declares(self):
    declared_dists = {
        _dist_name(req) for req in _PYPROJECT["project"]["dependencies"]
    }
    self.assertEqual(declared_dists, set(_DISTRIBUTION_TO_MODULES))
    declared_modules = set().union(*_DISTRIBUTION_TO_MODULES.values())

    imported = set()
    for path in sorted(_PACKAGE.rglob("*.py")):
      tree = ast.parse(path.read_text(encoding="utf-8"))
      for node in ast.walk(tree):
        if isinstance(node, ast.Import):
          imported.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and not node.level:
          imported.add(node.module.split(".")[0])

    self.assertEqual(
        imported - set(sys.stdlib_module_names) - {"kc_connector"},
        declared_modules,
    )

  def test_uv_lock_matches_datahub_pin_extras_and_public_pypi(self):
    self.assertEqual(
        _UV_LOCK.get("requires-python"),
        _PYPROJECT["project"]["requires-python"],
    )
    packages = _UV_LOCK.get("package", [])
    datahub_versions = [
        pkg["version"] for pkg in packages if pkg["name"] == "acryl-datahub"
    ]
    self.assertEqual(datahub_versions, [datahub_runner.DATAHUB_VERSION])

    root_pkgs = [pkg for pkg in packages if pkg["name"] == "kc-connector"]
    self.assertEqual(len(root_pkgs), 1)
    lock_extras = set(root_pkgs[0].get("optional-dependencies", {}))
    self.assertEqual(lock_extras, set(profiles.by_source_type()))

    ujson_versions = [
        pkg["version"] for pkg in packages if pkg["name"] == "ujson"
    ]
    self.assertTrue(ujson_versions, "Expected ujson in uv.lock")
    for version in ujson_versions:
      match = re.fullmatch(r"(\d+)(?:\.\d+)*(?:\.post\d+)?", version)
      self.assertIsNotNone(
          match,
          f"Expected final release ujson>=6.0.0 in uv.lock, got {version!r}",
      )
      self.assertGreaterEqual(
          int(match.group(1)),
          6,
          f"Expected patched ujson>=6.0.0 in uv.lock, got {version!r}",
      )

    registries = {
        pkg["source"]["registry"]
        for pkg in packages
        if "registry" in pkg.get("source", {})
    }
    self.assertEqual(registries, {"https://pypi.org/simple"})


if __name__ == "__main__":
  unittest.main()
