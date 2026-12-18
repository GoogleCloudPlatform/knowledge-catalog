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

"""Tests of the DataHub run and of the check on DataHub's version.

The run is tested with a stand-in for the DataHub package. The stand-in has
the few names that the connector uses of DataHub 1.7.0.17. What the real
package does was seen in runs that are not part of the tests.
"""

import logging
import os
import pathlib
import sys
import tempfile
import types
import unittest
from unittest import mock

from kc_connector.core import datahub_runner
from kc_connector.core import errors
from kc_connector.core import extraction


class _PipelineInitError(Exception):
  """Stands in for the error with which DataHub's pipeline does not start."""


class _ConfigurationError(Exception):
  """Stands in for DataHub's ConfigurationError."""


class _AuthenticationError(Exception):
  """Stands in for a database authentication failure."""


class _ServerSelectionTimeoutError(Exception):
  """Stands in for a database connection timeout or refusal."""


class _InvalidUriError(Exception):
  """Stands in for a malformed database connection string."""


class _SampledList:
  """A list like DataHub's, which keeps a sample and counts everything."""

  def __init__(self, kept, total=None):
    self._kept = list(kept)
    self._total = len(self._kept) if total is None else total

  def __len__(self):
    return self._total

  def __iter__(self):
    return iter(self._kept)


class _LogEntry:
  """A structured log entry as DataHub's report holds it."""

  def __init__(self, title, message, context=()):
    self.title = title
    self.message = message
    self.context = _SampledList(context)


class _Report:
  """What a DataHub source or sink reports."""

  def __init__(self, failures=(), warnings=(), total_records_written=0):
    self.failures = failures
    self.warnings = warnings
    self.total_records_written = total_records_written


class _FakeDatahub:
  """Stands in for the modules of DataHub that the connector imports.

  Attributes:
    modules: The modules, by name, for `sys.modules`.
    loaded: The arguments of the calls that read a recipe.
    created: The arguments of the calls that created a pipeline.
    ran: How many pipelines ran.
    masking_switched_on: How often the masking of secrets was switched on.
    recipe: What reading a recipe returns.
    load_error: What reading a recipe raises, if anything.
    create_error: What creating a pipeline raises, if anything.
    run_error: What running a pipeline raises, if anything.
    source_report: What the source reports after the run.
    sink_report: What the sink reports after the run.
    telemetry_when_imported: The value of DATAHUB_TELEMETRY_ENABLED at the time
      the pipeline ran.
  """

  def __init__(self):
    self.loaded = []
    self.created = []
    self.ran = 0
    self.masking_switched_on = 0
    self.registered_secrets: list[dict[str, str]] = []
    self.on_run = None
    self.recipe = {"source": {"type": "mongodb", "config": {}}}
    self.load_error = None
    self.create_error = None
    self.run_error = None
    self.source_report = _Report()
    self.sink_report = _Report()
    self.telemetry_when_imported = None
    fake = self

    class Pipeline:
      """Stands in for DataHub's Pipeline."""

      def __init__(self):
        self.source = types.SimpleNamespace(
            get_report=lambda: fake.source_report
        )
        self.sink = types.SimpleNamespace(get_report=lambda: fake.sink_report)

      @classmethod
      def create(cls, config, **options):
        fake.created.append((config, options))
        if fake.create_error is not None:
          raise fake.create_error
        return cls()

      def run(self):
        fake.ran += 1
        fake.telemetry_when_imported = os.environ.get(
            "DATAHUB_TELEMETRY_ENABLED"
        )
        if fake.on_run is not None:
          fake.on_run()
        if fake.run_error is not None:
          raise fake.run_error

    def load_config_file(path, **options):
      fake.loaded.append((path, options))
      if fake.load_error is not None:
        raise fake.load_error
      return fake.recipe

    def initialize_secret_masking():
      fake.masking_switched_on += 1

    class SecretRegistry:
      """Stands in for DataHub's SecretRegistry."""

      @classmethod
      def get_instance(cls):
        return cls()

      def register_secrets_batch(self, secrets):
        fake.registered_secrets.append(dict(secrets))

    names = (
        "datahub",
        "datahub.configuration",
        "datahub.configuration.config_loader",
        "datahub.masking",
        "datahub.masking.bootstrap",
        "datahub.masking.secret_registry",
        "datahub.ingestion",
        "datahub.ingestion.run",
        "datahub.ingestion.run.pipeline",
    )
    self.modules = {name: types.ModuleType(name) for name in names}
    for name, module in self.modules.items():
      parent, _, child = name.rpartition(".")
      if parent:
        setattr(self.modules[parent], child, module)
    self.modules["datahub.configuration.config_loader"].load_config_file = (
        load_config_file
    )
    self.modules["datahub.masking.bootstrap"].initialize_secret_masking = (
        initialize_secret_masking
    )
    self.modules["datahub.masking.secret_registry"].SecretRegistry = (
        SecretRegistry
    )
    self.modules["datahub.ingestion.run.pipeline"].Pipeline = Pipeline


class DatahubRunnerTestCase(unittest.TestCase):
  """Runs the code with the stand-in for DataHub, in the tested version."""

  def setUp(self):
    super().setUp()
    self.datahub = _FakeDatahub()
    self.installed = datahub_runner.DATAHUB_VERSION
    for patch in (
        mock.patch.dict(sys.modules, self.datahub.modules),
        mock.patch.dict(os.environ),
        mock.patch.object(
            datahub_runner,
            "installed_version",
            autospec=True,
            side_effect=lambda: self.installed,
        ),
    ):
      patch.start()
      self.addCleanup(patch.stop)
    os.environ.pop("DATAHUB_TELEMETRY_ENABLED", None)
    temp_dir = tempfile.TemporaryDirectory()
    self.addCleanup(temp_dir.cleanup)
    self.temp_dir = pathlib.Path(temp_dir.name)
    self.recipe_path = self.temp_dir / "recipe.yaml"
    self.recipe_path.write_text(
        "source:\n  type: mongodb\n  config: {}\n",
        encoding="utf-8",
    )
    self.output_path = self.temp_dir / "unused.json"


class LoadRecipeTest(DatahubRunnerTestCase):

  def test_reads_the_recipe_with_environment_variables_and_no_directives(self):
    recipe = datahub_runner.load_recipe(self.recipe_path)

    self.assertIs(recipe, self.datahub.recipe)
    self.assertEqual(
        self.datahub.loaded,
        [(
            self.recipe_path,
            {
                "allow_stdin": False,
                "allow_remote": False,
                "process_directives": False,
                "resolve_env_vars": True,
            },
        )],
    )
    self.assertEqual(self.datahub.masking_switched_on, 1)

  def test_other_datahub_version_is_refused_before_anything_is_read(self):
    self.installed = "1.7.0.19"

    with self.assertRaisesRegex(errors.RefusalError, "tested with 1.7.0.17"):
      datahub_runner.load_recipe(self.recipe_path)

    self.assertEqual(self.datahub.loaded, [])

  def test_datahub_that_cannot_be_imported(self):
    for missing_module in ("datahub.configuration", "yaml"):
      with self.subTest(missing_module=missing_module):
        with mock.patch.dict(sys.modules, {missing_module: None}):
          with self.assertRaisesRegex(
              errors.RefusalError,
              r"The extractor \(acryl-datahub\) cannot be imported .*pip"
              r" install",
          ):
            datahub_runner.load_recipe(self.recipe_path)
        self.assertEqual(self.datahub.loaded, [])

  def test_usage_statistics_are_switched_off_before_the_import(self):
    os.environ["DATAHUB_TELEMETRY_ENABLED"] = "true"

    with mock.patch.dict(sys.modules, {"datahub.configuration": None}):
      with self.assertRaisesRegex(errors.RefusalError, "cannot be imported"):
        datahub_runner.load_recipe(self.recipe_path)

    self.assertEqual(os.environ["DATAHUB_TELEMETRY_ENABLED"], "false")

  def test_recipe_that_cannot_be_read_shows_only_the_first_line(self):
    self.datahub.load_error = ValueError(
        "while parsing a flow mapping\n  password: hunter2\n   ^"
    )

    with self.assertRaises(errors.RefusalError) as raised:
      datahub_runner.load_recipe(self.recipe_path)

    self.assertEqual(
        str(raised.exception),
        f"The recipe {str(self.recipe_path)!r} cannot be read (ValueError:"
        " while parsing a flow mapping). Check the file and the environment"
        " variables it names.",
    )

  def test_recipe_that_is_not_a_mapping(self):
    self.datahub.recipe = ["source"]

    with self.assertRaisesRegex(errors.RefusalError, "is not a YAML mapping"):
      datahub_runner.load_recipe(self.recipe_path)

  def test_unsafe_yaml_tags_are_refused_before_datahub_reads_the_file(self):
    cases = (
        (
            "python_object_apply",
            'source: !!python/object/apply:os.system ["echo test"]\n',
        ),
        (
            "python_name",
            "source: !!python/name:os.system\n",
        ),
    )
    for name, content in cases:
      with self.subTest(case=name):
        self.datahub.loaded.clear()
        bad_path = self.temp_dir / f"{name}.yaml"
        bad_path.write_text(content, encoding="utf-8")

        with self.assertRaises(errors.RefusalError) as raised:
          datahub_runner.load_recipe(bad_path)

        self.assertIn(
            "cannot be read (ConstructorError:", str(raised.exception)
        )
        self.assertIsNone(raised.exception.__cause__)
        self.assertEqual(self.datahub.loaded, [])

  def test_malformed_yaml_shows_only_the_first_line_without_leaking_values(
      self,
  ):
    bad_path = self.temp_dir / "malformed.yaml"
    bad_path.write_text(
        "source: {bad\n  password: hunter2\n",
        encoding="utf-8",
    )

    with self.assertRaises(errors.RefusalError) as raised:
      datahub_runner.load_recipe(bad_path)

    message = str(raised.exception)
    self.assertIn("cannot be read", message)
    self.assertNotIn("hunter2", message)
    self.assertIsNone(raised.exception.__cause__)
    self.assertEqual(self.datahub.loaded, [])

  def test_non_mapping_yaml_is_refused_before_datahub_reads_the_file(self):
    cases = (
        ("list", "- a\n- b\n"),
        ("empty", ""),
        ("scalar", "just a string\n"),
    )
    for name, content in cases:
      with self.subTest(case=name):
        self.datahub.loaded.clear()
        bad_path = self.temp_dir / f"{name}.yaml"
        bad_path.write_text(content, encoding="utf-8")

        with self.assertRaisesRegex(
            errors.RefusalError, "is not a YAML mapping"
        ):
          datahub_runner.load_recipe(bad_path)

        self.assertEqual(self.datahub.loaded, [])

  def test_env_var_placeholders_pass_pre_validation(self):
    self.recipe_path.write_text(
        'source:\n  type: mongodb\n  config:\n    password: "${SECRET}"\n'
        "    host: ${HOST}\n",
        encoding="utf-8",
    )

    recipe = datahub_runner.load_recipe(self.recipe_path)

    self.assertIs(recipe, self.datahub.recipe)
    self.assertEqual(
        self.datahub.loaded,
        [(
            self.recipe_path,
            {
                "allow_stdin": False,
                "allow_remote": False,
                "process_directives": False,
                "resolve_env_vars": True,
            },
        )],
    )

  def test_missing_or_unreadable_recipe_file_is_refused_before_datahub(self):
    cases = (
        ("missing_file", self.temp_dir / "does_not_exist.yaml"),
        ("directory", self.temp_dir),
    )
    for name, bad_path in cases:
      with self.subTest(case=name):
        self.datahub.loaded.clear()

        with self.assertRaises(errors.RefusalError) as raised:
          datahub_runner.load_recipe(bad_path)

        self.assertIn("cannot be read", str(raised.exception))
        self.assertIsNone(raised.exception.__cause__)
        self.assertEqual(self.datahub.loaded, [])

  def test_invalid_utf8_recipe_file_is_refused_before_datahub(self):
    bad_path = self.temp_dir / "binary.yaml"
    bad_path.write_bytes(b"\xff\xfe\x00")

    with self.assertRaises(errors.RefusalError) as raised:
      datahub_runner.load_recipe(bad_path)

    self.assertIn("UnicodeDecodeError", str(raised.exception))
    self.assertIsNone(raised.exception.__cause__)
    self.assertEqual(self.datahub.loaded, [])

  def test_all_shipped_recipe_templates_pass_pre_validation(self):
    recipes_dir = (
        pathlib.Path(datahub_runner.__file__).parent.parent / "recipes"
    )
    templates = sorted(recipes_dir.glob("*.yaml"))
    self.assertTrue(templates)
    for template in templates:
      with self.subTest(template=template.name):
        self.datahub.loaded.clear()

        recipe = datahub_runner.load_recipe(template)

        self.assertIs(recipe, self.datahub.recipe)
        self.assertEqual(len(self.datahub.loaded), 1)
        self.assertEqual(self.datahub.loaded[0][0], template)


class RunTest(DatahubRunnerTestCase):

  def run_datahub(self, recipe=None) -> extraction.Extraction:
    return datahub_runner.run(
        self.datahub.recipe if recipe is None else recipe, self.output_path
    )

  def test_runs_datahub_with_the_file_sink_and_without_reporting(self):
    recipe = {"source": {"type": "mongodb"}, "pipeline_name": "p"}

    self.run_datahub(recipe)

    self.assertEqual(
        self.datahub.created,
        [(
            {
                "source": {"type": "mongodb"},
                "pipeline_name": "p",
                "sink": {
                    "type": "file",
                    "config": {"filename": str(self.output_path)},
                },
            },
            {"report_to": None, "no_progress": True},
        )],
    )
    self.assertEqual(self.datahub.ran, 1)
    self.assertEqual(self.datahub.masking_switched_on, 1)
    self.assertNotIn("sink", recipe)

  def test_copies_what_datahub_reports(self):
    self.datahub.source_report = _Report(
        failures=_SampledList([_LogEntry("Pipeline Error", "It broke", ["a"])]),
        warnings=_SampledList([_LogEntry(None, "Odd type", ["b", "c"])]),
    )
    self.datahub.sink_report = _Report(
        failures=_SampledList(["disk full"]),
        warnings=_SampledList([{"slow": True}]),
        total_records_written=29,
    )

    result = self.run_datahub()

    self.assertEqual(
        result,
        extraction.Extraction(
            failures=(
                extraction.LogEntry("Pipeline Error", "It broke", ("a",)),
            ),
            failure_total=1,
            warnings=(extraction.LogEntry(None, "Odd type", ("b", "c")),),
            warning_total=1,
            sink_failures=("disk full",),
            sink_warnings=("{'slow': True}",),
            records_written=29,
        ),
    )

  def test_totals_count_what_datahub_did_not_keep(self):
    kept = [_LogEntry(None, f"Warning {i}") for i in range(10)]
    self.datahub.source_report = _Report(
        failures=_SampledList([], total=2),
        warnings=_SampledList(kept, total=12),
    )

    result = self.run_datahub()

    self.assertEqual((result.failure_total, len(result.failures)), (2, 0))
    self.assertEqual((result.warning_total, len(result.warnings)), (12, 10))
    with self.assertRaisesRegex(errors.RefusalError, "reported a failure"):
      extraction.check(result, ())

  def test_other_datahub_version_is_refused_before_datahub_runs(self):
    self.installed = None

    with self.assertRaisesRegex(errors.RefusalError, "is not installed"):
      self.run_datahub()

    self.assertEqual(self.datahub.created, [])

  def test_datahub_that_cannot_be_imported(self):
    os.environ["DATAHUB_TELEMETRY_ENABLED"] = "true"

    with mock.patch.dict(sys.modules, {"datahub.ingestion.run": None}):
      with self.assertRaisesRegex(
          errors.RefusalError,
          r"The extractor \(acryl-datahub\) cannot be imported",
      ):
        self.run_datahub()

    self.assertEqual(os.environ["DATAHUB_TELEMETRY_ENABLED"], "false")

  def test_error_of_datahub_shows_only_its_first_line(self):
    self.datahub.run_error = RuntimeError(
        "Failed to configure the source (mongodb): no answer\nconfig: {...}"
    )

    with self.assertRaises(errors.RefusalError) as raised:
      self.run_datahub()

    self.assertEqual(
        str(raised.exception),
        "The extractor could not run (RuntimeError: Failed to"
        " configure the source (mongodb): no answer). Check the recipe's"
        " settings and the access to the source system.",
    )

  def test_error_for_rejected_settings_names_the_settings(self):
    # What DataHub 1.7.0.17 raises, as a PipelineInitError, for a recipe with
    # two settings that it does not know. It leaves the values out.
    self.datahub.run_error = _PipelineInitError(
        "Failed to configure the source (mongodb): 2 validation errors for"
        " MongoDBConfig\n"
        "connect_ur\n"
        "  Extra inputs are not permitted [type=extra_forbidden]\n"
        "    For further information visit"
        " https://errors.pydantic.dev/2.14/v/extra_forbidden\n"
        "schemaSamplingSiz\n"
        "  Extra inputs are not permitted [type=extra_forbidden]\n"
        "    For further information visit"
        " https://errors.pydantic.dev/2.14/v/extra_forbidden"
    )

    with self.assertRaises(errors.RefusalError) as raised:
      self.run_datahub()

    self.assertEqual(
        str(raised.exception),
        "The extractor could not run (_PipelineInitError: Failed to configure"
        " the source (mongodb): 2 validation errors for MongoDBConfig). The"
        " error names these settings: connect_ur, schemaSamplingSiz. Check"
        " the recipe's settings and the access to the source system.",
    )

  def test_error_that_quotes_a_value_names_only_the_setting(self):
    self.datahub.run_error = ValueError(
        "1 validation error for MongoDBConfig\n"
        "connect_ur\n"
        "  Extra inputs are not permitted [type=extra_forbidden,"
        " input_value='mongodb://reader:hunter2@localhost', input_type=str]\n"
        "    For further information visit"
        " https://errors.pydantic.dev/2.14/v/extra_forbidden"
    )

    with self.assertRaises(errors.RefusalError) as raised:
      self.run_datahub()

    self.assertIn(
        "The error names these settings: connect_ur. Check",
        str(raised.exception),
    )
    self.assertNotIn("hunter2", str(raised.exception))

  def test_error_for_a_nested_setting_names_it_with_its_path(self):
    self.datahub.run_error = ValueError(
        "1 validation error for MongoDBConfig\n"
        "collection_pattern.allow.0\n"
        "  Input should be a valid string [type=string_type]\n"
        "    For further information visit"
        " https://errors.pydantic.dev/2.14/v/string_type"
    )

    with self.assertRaisesRegex(
        errors.RefusalError,
        r"these settings: collection_pattern\.allow\.0\. Check",
    ):
      self.run_datahub()

  def test_reason_of_several_lines_is_not_listed_as_settings(self):
    self.datahub.run_error = ValueError(
        "2 validation errors for MongoDBConfig\n"
        "connect_uri\n"
        "  Value error, cannot use\n"
        "mongodb://reader:hunter2@localhost\n"
        "as a connection string [type=value_error]\n"
        "    For further information visit"
        " https://errors.pydantic.dev/2.14/v/value_error\n"
        "maxSchemaSize\n"
        "  Input should be greater than 0 [type=greater_than]\n"
        "    For further information visit"
        " https://errors.pydantic.dev/2.14/v/greater_than"
    )

    with self.assertRaises(errors.RefusalError) as raised:
      self.run_datahub()

    self.assertIn(
        "The error names these settings: connect_uri, maxSchemaSize. Check",
        str(raised.exception),
    )
    self.assertNotIn("hunter2", str(raised.exception))
    self.assertNotIn("as a connection string", str(raised.exception))

  def test_error_for_the_settings_as_a_whole_names_no_setting(self):
    self.datahub.run_error = ValueError(
        "1 validation error for MongoDBConfig\n"
        "  Value error, set either connect_uri or host [type=value_error]\n"
        "    For further information visit"
        " https://errors.pydantic.dev/2.14/v/value_error"
    )

    with self.assertRaises(errors.RefusalError) as raised:
      self.run_datahub()

    self.assertEqual(
        str(raised.exception),
        "The extractor could not run (ValueError: 1 validation error for"
        " MongoDBConfig). Check the recipe's settings and the access to the"
        " source system.",
    )

  def test_error_for_one_rejected_setting_that_is_listed_twice(self):
    self.datahub.run_error = ValueError(
        "1 validation error for MongoDBConfig\n"
        "maxSchemaSize\n"
        "  Input should be a valid integer [type=int_type]\n"
        "maxSchemaSize\n"
        "  Input should be greater than 0 [type=greater_than]\n"
    )

    with self.assertRaisesRegex(
        errors.RefusalError,
        r"for MongoDBConfig\)\. The error names these settings:"
        r" maxSchemaSize\. Check",
    ):
      self.run_datahub()

  def test_error_of_many_rejected_settings_lists_the_first_ones(self):
    names = [f"setting_{i}" for i in range(25)]
    self.datahub.run_error = ValueError(
        "25 validation errors for MongoDBConfig\n"
        + "".join(
            f"{name}\n  Field required [type=missing]\n" for name in names
        )
    )

    with self.assertRaisesRegex(
        errors.RefusalError,
        r"these settings: setting_0, .*, setting_19, \.\.\. and 5 more\."
        r" Check",
    ):
      self.run_datahub()

  def test_other_error_of_several_lines_names_no_settings(self):
    self.datahub.run_error = RuntimeError("no answer\npassword: hunter2")

    with self.assertRaises(errors.RefusalError) as raised:
      self.run_datahub()

    self.assertNotIn("names these settings", str(raised.exception))
    self.assertNotIn("hunter2", str(raised.exception))

  def test_direct_import_error_advises_installing_the_source_extra(self):
    cases = (
        (
            "module_not_found",
            ModuleNotFoundError("No module named 'pymongo'"),
            "ModuleNotFoundError: No module named 'pymongo'",
        ),
        (
            "import_error",
            ImportError("cannot import name 'MongoClient' from 'pymongo'"),
            "ImportError: cannot import name 'MongoClient' from 'pymongo'",
        ),
    )
    for name, error, detail in cases:
      with self.subTest(case=name):
        self.datahub.create_error = error

        with self.assertRaises(errors.RefusalError) as raised:
          self.run_datahub()

        self.assertEqual(
            str(raised.exception),
            f"The extractor could not run ({detail}). Check that the client"
            " library of the source is installed: reinstall the connector with"
            " the 'mongodb' extra (see README.md, or run pip install"
            " '.[mongodb]' from the kc-connector directory).",
        )

  def test_install_advice_names_the_recipe_source_type(self):
    self.datahub.create_error = ModuleNotFoundError("No module named 'psycopg'")

    with self.assertRaises(errors.RefusalError) as raised:
      self.run_datahub({"source": {"type": "postgres", "config": {}}})

    self.assertEqual(
        str(raised.exception),
        "The extractor could not run (ModuleNotFoundError: No module named"
        " 'psycopg'). Check that the client library of the source is"
        " installed: reinstall the connector with the 'postgres' extra (see"
        " README.md, or run pip install '.[postgres]' from the kc-connector"
        " directory).",
    )

  def test_datahub_missing_plugin_chain_advises_installing_the_source_extra(
      self,
  ):
    # What DataHub 1.7.0.17 raises when a source's client library is missing:
    # PluginRegistry wraps ModuleNotFoundError in ConfigurationError, and
    # Pipeline wraps that in PipelineInitError.
    missing = ModuleNotFoundError("No module named 'bson.binary'")
    disabled = _ConfigurationError(
        "mongodb is disabled due to a missing dependency: bson.binary; try"
        " running `pip install 'acryl-datahub[mongodb]'`"
    )
    disabled.__cause__ = missing
    init_error = _PipelineInitError(
        "Failed to find a registered source for type mongodb: mongodb is"
        " disabled due to a missing dependency: bson.binary; try running `pip"
        " install 'acryl-datahub[mongodb]'`"
    )
    init_error.__cause__ = disabled
    self.datahub.create_error = init_error

    with self.assertRaises(errors.RefusalError) as raised:
      self.run_datahub()

    self.assertEqual(
        str(raised.exception),
        "The extractor could not run (_PipelineInitError: Failed to find a"
        " registered source for type mongodb: mongodb is disabled due to a"
        " missing dependency: bson.binary; try running `pip install"
        " 'acryl-datahub[mongodb]'`). Check that the client library of the"
        " source is installed: reinstall the connector with the 'mongodb'"
        " extra (see README.md, or run pip install '.[mongodb]' from the"
        " kc-connector directory).",
    )

  def test_chained_import_error_via_cause_during_configure_advises_installing(
      self,
  ):
    missing = ImportError("No module named 'pymongo_auth_aws'")
    driver_error = _ConfigurationError(
        "MONGODB-AWS authentication requires pymongo-auth-aws"
    )
    driver_error.__cause__ = missing
    init_error = _PipelineInitError(
        "Failed to configure the source (mongodb): MONGODB-AWS authentication"
        " requires pymongo-auth-aws"
    )
    init_error.__cause__ = driver_error
    self.datahub.create_error = init_error

    with self.assertRaises(errors.RefusalError) as raised:
      self.run_datahub()

    self.assertEqual(
        str(raised.exception),
        "The extractor could not run (_PipelineInitError: Failed to configure"
        " the source (mongodb): MONGODB-AWS authentication requires"
        " pymongo-auth-aws). Check that the client library of the source is"
        " installed: reinstall the connector with the 'mongodb' extra (see"
        " README.md, or run pip install '.[mongodb]' from the kc-connector"
        " directory).",
    )

  def test_chained_import_error_via_context_advises_installing(self):
    try:
      raise ModuleNotFoundError("No module named 'pymongo'")
    except ModuleNotFoundError:
      try:
        # Intentionally omit `from` to exercise implicit __context__ chaining.
        raise RuntimeError("driver unavailable")  # pylint: disable=raise-missing-from
      except RuntimeError as err:
        self.datahub.run_error = err

    with self.assertRaises(errors.RefusalError) as raised:
      self.run_datahub()

    self.assertEqual(
        str(raised.exception),
        "The extractor could not run (RuntimeError: driver unavailable). Check"
        " that the client library of the source is installed: reinstall the"
        " connector with the 'mongodb' extra (see README.md, or run pip"
        " install '.[mongodb]' from the kc-connector directory).",
    )

  def test_plugin_loading_error_without_import_cause_advises_installing(self):
    unregistered = _PipelineInitError(
        "Failed to find a registered source for type mongodb: 'Did not find a"
        " registered class for mongodb'"
    )
    unregistered.__cause__ = KeyError("Did not find a registered class")
    missing_sink = _PipelineInitError(
        "Failed to find a registered sink for type file: file is disabled due"
        " to an error in initialization"
    )
    disabled_without_cause = _ConfigurationError(
        "mongodb is disabled due to a missing dependency: pymongo"
    )
    chained_disabled = _PipelineInitError(
        "Failed to configure the sink (file): s3 is disabled due to a missing"
        " dependency: boto3"
    )
    chained_disabled.__cause__ = _ConfigurationError(
        "s3 is disabled due to a missing dependency: boto3"
    )
    for name, error in (
        ("unregistered_source", unregistered),
        ("missing_sink", missing_sink),
        ("disabled_without_cause", disabled_without_cause),
        ("chained_disabled_without_import", chained_disabled),
    ):
      with self.subTest(case=name):
        self.datahub.create_error = error

        with self.assertRaises(errors.RefusalError) as raised:
          self.run_datahub()

        self.assertIn(
            "Check that the client library of the source is installed:"
            " reinstall the connector with the 'mongodb' extra (see"
            " README.md, or run pip install '.[mongodb]' from the"
            " kc-connector directory).",
            str(raised.exception),
        )
        self.assertNotIn("Check the recipe's settings", str(raised.exception))

  def test_suppressed_import_context_does_not_advise_installing(self):
    try:
      raise ImportError("optional accelerator missing")
    except ImportError:
      try:
        raise ValueError("invalid host") from None
      except ValueError as err:
        suppressed = err

    try:
      raise ImportError("optional accelerator missing")
    except ImportError:
      try:
        raise _PipelineInitError(
            "Failed to configure the source (mongodb): Authentication failed."
        ) from _AuthenticationError("Authentication failed.")
      except _PipelineInitError as err:
        overridden_cause = err

    for name, error in (
        ("from_none", suppressed),
        ("unrelated_cause", overridden_cause),
    ):
      with self.subTest(case=name):
        self.datahub.create_error = error

        with self.assertRaises(errors.RefusalError) as raised:
          self.run_datahub()

        message = str(raised.exception)
        self.assertIn(
            "Check the recipe's settings and the access to the source system.",
            message,
        )
        self.assertNotIn("pip install", message)
        self.assertNotIn("client library", message)

  def test_auth_connection_and_config_errors_do_not_advise_installing(self):
    wrong_password = _PipelineInitError(
        "Failed to configure the source (mongodb): Authentication failed.,"
        " full error: {'ok': 0.0, 'errmsg': 'Authentication failed.',"
        " 'code': 18, 'codeName': 'AuthenticationFailed'}"
    )
    wrong_password.__cause__ = _AuthenticationError("Authentication failed.")

    unreachable = _PipelineInitError(
        "Failed to configure the source (mongodb): 127.0.0.1:27999: [Errno 111]"
        " Connection refused"
    )
    unreachable.__cause__ = _ServerSelectionTimeoutError("Connection refused")

    bad_uri = _PipelineInitError(
        "Failed to configure the source (mongodb): Port contains non-digit"
        " characters"
    )
    bad_uri.__cause__ = _InvalidUriError("Port contains non-digit characters")

    bad_config = _PipelineInitError(
        "Failed to configure the source (mongodb): 1 validation error for"
        " MongoDBConfig\n"
        "unknown_setting\n"
        "  Extra inputs are not permitted [type=extra_forbidden]"
    )

    for name, error in (
        ("wrong_password", wrong_password),
        ("unreachable_host", unreachable),
        ("bad_uri", bad_uri),
        ("bad_config", bad_config),
    ):
      with self.subTest(case=name):
        self.datahub.create_error = error

        with self.assertRaises(errors.RefusalError) as raised:
          self.run_datahub()

        message = str(raised.exception)
        self.assertIn(
            "Check the recipe's settings and the access to the source system.",
            message,
        )
        self.assertNotIn("pip install", message)
        self.assertNotIn("client library", message)

  def test_multiline_import_error_shows_only_its_first_line(self):
    cases = (
        (
            "direct_import_error",
            ImportError(
                "cannot load driver\n"
                "connect_uri: mongodb://reader:hunter2@localhost"
            ),
            "ImportError: cannot load driver",
        ),
        (
            "plugin_lookup_error",
            _PipelineInitError(
                "Failed to find a registered source for type mongodb: missing"
                " driver\n"
                "password: hunter2"
            ),
            (
                "_PipelineInitError: Failed to find a registered source for"
                " type mongodb: missing driver"
            ),
        ),
    )
    for name, error, detail in cases:
      with self.subTest(case=name):
        self.datahub.create_error = error

        with self.assertRaises(errors.RefusalError) as raised:
          self.run_datahub()

        message = str(raised.exception)
        self.assertEqual(
            message,
            f"The extractor could not run ({detail}). Check that the client"
            " library of the source is installed: reinstall the connector with"
            " the 'mongodb' extra (see README.md, or run pip install"
            " '.[mongodb]' from the kc-connector directory).",
        )
        self.assertNotIn("hunter2", message)

  def test_cyclic_exception_chain_is_handled_without_looping(self):
    first = RuntimeError("first failure")
    second = RuntimeError("second failure")
    first.__cause__ = second
    second.__cause__ = first
    self.datahub.run_error = first

    with self.assertRaises(errors.RefusalError) as raised:
      self.run_datahub()

    self.assertEqual(
        str(raised.exception),
        "The extractor could not run (RuntimeError: first failure). Check the"
        " recipe's settings and the access to the source system.",
    )

  def test_switches_the_usage_statistics_of_datahub_off(self):
    self.run_datahub()

    self.assertEqual(self.datahub.telemetry_when_imported, "false")

  def test_switches_the_usage_statistics_off_whatever_the_user_set(self):
    for value in ("true", "1", ""):
      with self.subTest(value=value):
        os.environ["DATAHUB_TELEMETRY_ENABLED"] = value

        self.run_datahub()

        self.assertEqual(self.datahub.telemetry_when_imported, "false")

  def test_registers_inline_secrets_with_datahub_secret_registry(self):
    datahub_runner.run(
        self.datahub.recipe,
        self.output_path,
        secrets=("inline-secret-pw", "mongodb://u:inline-secret-pw@h"),
    )

    self.assertEqual(
        self.datahub.registered_secrets,
        [{
            "KC_CONNECTOR_SECRET_0": "inline-secret-pw",
            "KC_CONNECTOR_SECRET_1": "mongodb://u:inline-secret-pw@h",
        }],
    )

  def test_logging_filter_redacts_driver_logs_and_exceptions_during_run(self):
    records: list[tuple[str, str | None]] = []

    class _CaptureHandler(logging.Handler):

      def emit(self, record: logging.LogRecord) -> None:
        records.append((record.getMessage(), record.exc_text))

    root = logging.getLogger()
    handler = _CaptureHandler()
    root.addHandler(handler)
    self.addCleanup(root.removeHandler, handler)
    driver_logger = logging.getLogger("kc_connector.test_driver")

    def log_during_run():
      driver_logger.warning(
          "connecting with %s and Bearer secret-tok", "inline-secret-pw"
      )
      try:
        raise ValueError("bad creds inline-secret-pw")
      except ValueError:
        driver_logger.exception("driver failed for %s", "inline-secret-pw")

    self.datahub.on_run = log_during_run

    datahub_runner.run(
        self.datahub.recipe,
        self.output_path,
        secrets=("inline-secret-pw",),
    )

    self.assertEqual(len(records), 2)
    self.assertEqual(records[0][0], "connecting with *** and Bearer ***")
    self.assertEqual(records[1][0], "driver failed for ***")
    self.assertIsNotNone(records[1][1])
    self.assertNotIn("inline-secret-pw", records[1][1])
    self.assertIn("ValueError: bad creds ***", records[1][1])
    # Temporary filter is removed after the run finishes.
    self.assertEqual(handler.filters, [])

  def test_logging_filter_covers_last_resort_dynamic_handlers_and_empty_secrets(
      self,
  ):
    captured_dynamic: list[tuple[str, str | None]] = []

    class _DynamicHandler(logging.Handler):

      def emit(self, record: logging.LogRecord) -> None:
        captured_dynamic.append((record.getMessage(), record.exc_text))

    dynamic_logger = logging.getLogger("kc_connector.test_dynamic_driver")
    dynamic_handler = _DynamicHandler()
    self.addCleanup(dynamic_logger.removeHandler, dynamic_handler)

    last_resort_filters_during_run: list[int] = []

    def run_with_dynamic_handler():
      if isinstance(logging.lastResort, logging.Handler):
        last_resort_filters_during_run.append(len(logging.lastResort.filters))
      dynamic_logger.addHandler(dynamic_handler)
      # exc_info=True outside an except block yields (None, None, None).
      dynamic_logger.warning(
          "auth Bearer dynamic-oauth-token", exc_info=True
      )

    self.datahub.on_run = run_with_dynamic_handler
    baseline_last_resort = (
        len(logging.lastResort.filters)
        if isinstance(logging.lastResort, logging.Handler)
        else 0
    )

    datahub_runner.run(self.datahub.recipe, self.output_path, secrets=())

    self.assertEqual(captured_dynamic, [("auth Bearer ***", None)])
    self.assertEqual(dynamic_handler.filters, [])
    if isinstance(logging.lastResort, logging.Handler):
      self.assertEqual(
          last_resort_filters_during_run, [baseline_last_resort + 1]
      )
      self.assertEqual(len(logging.lastResort.filters), baseline_last_resort)

  def test_logging_filter_is_removed_when_pipeline_raises(self):
    class _NoopHandler(logging.Handler):

      def emit(self, record: logging.LogRecord) -> None:
        del record

    root = logging.getLogger()
    handler = _NoopHandler()
    root.addHandler(handler)
    self.addCleanup(root.removeHandler, handler)
    self.datahub.run_error = RuntimeError("pipeline crashed")

    with self.assertRaises(errors.RefusalError):
      datahub_runner.run(
          self.datahub.recipe, self.output_path, secrets=("secret-pw",)
      )

    self.assertEqual(handler.filters, [])


class DatahubVersionTest(unittest.TestCase):

  def test_tested_version_passes(self):
    datahub_runner.check_version(datahub_runner.DATAHUB_VERSION)

  def test_missing_datahub_is_refused_with_the_install_command(self):
    with self.assertRaisesRegex(
        errors.RefusalError,
        r"The extractor \(acryl-datahub\) is not installed.*pip install"
        r" '\.\[mongodb\]'.*the extractor"
        r" \(acryl-datahub 1\.7\.0\.17\)",
    ):
      datahub_runner.check_version(None)

  def test_other_version_is_refused(self):
    for version in ("1.7.0.19", "1.7.0", "2.0.0", ""):
      with self.subTest(version=version):
        with self.assertRaisesRegex(
            errors.RefusalError,
            r"The installed extractor \(acryl-datahub\) is version .*tested"
            r" with 1\.7\.0\.17 only",
        ):
          datahub_runner.check_version(version)


if __name__ == "__main__":
  unittest.main()
