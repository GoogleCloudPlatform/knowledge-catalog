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

"""Tests of the command line."""

from collections.abc import Mapping, Sequence
import contextlib
import datetime
import io
import pathlib
import runpy
import signal
import sys
import tempfile
import threading
import types
from typing import Any
import unittest
from unittest import mock

import kc_connector
from kc_connector.core import cli
from kc_connector.core import datahub_runner
from kc_connector.core import errors
from kc_connector.core import extraction
from kc_connector.core import run as run_lib
from tests import testing_support

_GROUP_NAME = testing_support.ENTRY_GROUP.name


class CliTestCase(unittest.TestCase):
  """Runs the command line with stand-ins, in a temporary folder."""

  def setUp(self):
    super().setUp()
    folder = tempfile.TemporaryDirectory()
    self.addCleanup(folder.cleanup)
    self.folder = pathlib.Path(folder.name)
    self.output = self.folder / "out.jsonl"
    self.http = testing_support.google_cloud()
    self.datahub = testing_support.FakeDatahub(
        testing_support.mongodb_records()
    )
    self.recipe = testing_support.mongodb_recipe()

  def main(self, *arguments: str) -> tuple[int, str, str]:
    """Runs the command line; returns (exit status, stdout, stderr)."""
    stdout, stderr = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
      status = cli.main(
          arguments,
          environment=lambda: testing_support.environment(
              self.recipe, self.datahub, self.http, []
          ),
      )
    return status, stdout.getvalue(), stderr.getvalue()

  def run_arguments(self, *more: str) -> tuple[str, ...]:
    return (
        "run",
        "--recipe=recipe.yaml",
        f"--entry-group={_GROUP_NAME}",
        f"--output={self.output}",
        *more,
    )


class CliTest(CliTestCase):

  def test_success_is_exit_status_0(self):
    status, _, stderr = self.main(*self.run_arguments())

    self.assertEqual((status, stderr), (0, ""))
    self.assertEqual(
        self.output.read_bytes(), testing_support.MONGODB_GOLDEN.read_bytes()
    )

  def test_flags_reach_the_run(self):
    status, _, _ = self.main(
        *self.run_arguments("--bucket=gs://my-bucket/", "--no-import")
    )

    self.assertEqual(status, 0)
    self.assertEqual(len(self.http.sent("POST", "/b/my-bucket/o")), 1)
    self.assertEqual(self.http.sent("POST", "metadataJobs"), [])

  def test_refusal_is_exit_status_1_with_one_line_on_standard_error(self):
    self.http = testing_support.google_cloud(
        [testing_support.existing_entry("instance/other", "database-instance")]
    )

    status, stdout, stderr = self.main(*self.run_arguments())

    self.assertEqual(status, 1)
    self.assertEqual(
        stdout, "entry of another source instance: instance/other\n"
    )
    self.assertRegex(stderr, r"^refused: The entry group holds 1 entries .*\n$")
    self.assertEqual(stderr.count("\n"), 1)
    self.assertFalse(self.output.exists())

  def test_override_flags_reach_the_run(self):
    self.datahub = testing_support.FakeDatahub([])
    self.http = testing_support.google_cloud([
        testing_support.existing_entry(
            "instance/shop-prod/databases/d", "database-database"
        )
    ])

    refused, _, _ = self.main(*self.run_arguments())
    accepted, _, _ = self.main(
        *self.run_arguments("--allow-empty", "--max-delete-percent=100")
    )

    self.assertEqual((refused, accepted), (1, 0))

  def test_command_line_that_cannot_be_used_is_exit_status_2(self):
    group = f"--entry-group={_GROUP_NAME}"
    cases = {
        "no command": (),
        "unknown command": ("convert",),
        "missing --recipe": ("run", group),
        "missing --entry-group": ("run", "--recipe=r.yaml"),
        "unknown flag": self.run_arguments("--force"),
        "abbreviated flag": self.run_arguments("--allow"),
        "entry group ID only": ("run", "--recipe=r.yaml", "--entry-group=g"),
        "percent above 100": self.run_arguments("--max-delete-percent=101"),
        "negative percent": self.run_arguments("--max-delete-percent=-1"),
        "percent that is not a number": self.run_arguments(
            "--max-delete-percent=nan"
        ),
        "percent in words": self.run_arguments("--max-delete-percent=all"),
        "bucket with a folder": self.run_arguments("--bucket=gs://b/folder"),
        "empty bucket": self.run_arguments("--bucket=gs://"),
    }
    for name, arguments in cases.items():
      with self.subTest(name=name):
        status, stdout, stderr = self.main(*arguments)
        self.assertEqual(status, 2)
        self.assertEqual(stdout, "")
        self.assertIn("usage: kc-connector", stderr)
    self.assertEqual(self.http.requests, [])
    self.assertEqual(self.datahub.recipes, [])

  def test_help_lists_the_requests_to_google_cloud(self):
    status, stdout, _ = self.main("run", "--help")

    self.assertEqual(status, 0)
    for text in (
        "resourcemanager.projects.get",
        "dataplex.entries.list",
        "upload the import file",
        "create the metadata import job",
        "read and list access to the bucket",
        "--max-delete-percent",
    ):
      self.assertIn(text, stdout)

  def test_help_names_the_other_requests_and_the_credentials(self):
    _, stdout, _ = self.main("run", "--help")

    for text in (
        "Application Default Credentials",
        "gcloud auth application-default login",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "pypi.org and api.github.com",
        "Exit status: 0 success (an import job was started, not finished)",
    ):
      self.assertIn(text, stdout)
    self.assertNotIn("gcloud auth login", stdout)
    self.assertNotIn("active in gcloud", stdout)

  def test_help_offers_no_switch_for_the_usage_statistics(self):
    _, stdout, _ = self.main("run", "--help")

    self.assertNotIn("DATAHUB_TELEMETRY_ENABLED", stdout)
    self.assertNotIn("statistics", stdout)

  def test_help_calls_the_extraction_library_the_extractor(self):
    for arguments in (("--help",), ("run", "--help")):
      with self.subTest(arguments=arguments):
        status, stdout, _ = self.main(*arguments)
        self.assertEqual(status, 0)
        self.assertNotIn("datahub", stdout.lower())
        if arguments == ("run", "--help"):
          self.assertIn("the extractor connects to the source system", stdout)

  def test_version(self):
    for arguments in (("--version",), ("run", "--version")):
      with self.subTest(arguments=arguments):
        status, stdout, _ = self.main(*arguments)
        self.assertEqual((status, stdout), (0, "1.0.0\n"))

  def test_refusal_is_one_line_whatever_text_it_quotes(self):
    self.datahub = testing_support.FakeDatahub(
        [], error=errors.RefusalError("DataHub said:\n  line 1\n\tline 2")
    )

    status, _, stderr = self.main(*self.run_arguments())

    self.assertEqual(status, 1)
    self.assertEqual(stderr, "refused: DataHub said: line 1 line 2\n")

  def test_error_of_the_connector_is_exit_status_1_and_ends_with_one_line(self):
    self.datahub = testing_support.FakeDatahub([], error=RuntimeError("bug"))

    status, _, stderr = self.main(*self.run_arguments())

    self.assertEqual(status, 1)
    self.assertIn("RuntimeError: bug", stderr)
    self.assertRegex(
        stderr.splitlines()[-1],
        r"^failed: The connector ran into an error of its own \(RuntimeError\)",
    )
    self.assertFalse(self.output.exists())

  def test_interrupt_is_exit_status_1_and_ends_with_one_line(self):
    self.datahub = testing_support.FakeDatahub([], error=KeyboardInterrupt())

    status, _, stderr = self.main(*self.run_arguments())

    self.assertEqual(status, 1)
    self.assertRegex(stderr, r"^interrupted: The run was stopped .*\n$")
    self.assertEqual(stderr.count("\n"), 1)

  def test_unexpected_error_traceback_redacts_recipe_secrets(self):
    uri = self.recipe["source"]["config"]["connect_uri"]
    self.datahub = testing_support.FakeDatahub(
        [],
        error=RuntimeError(
            f"failed to connect to {uri} with password not-a-real-password"
        ),
    )

    status, _, stderr = self.main(*self.run_arguments())

    self.assertEqual(status, 1)
    self.assertNotIn("not-a-real-password", stderr)
    self.assertNotIn(uri, stderr)
    self.assertIn(
        "RuntimeError: failed to connect to *** with password ***", stderr
    )
    self.assertRegex(
        stderr.splitlines()[-1],
        r"^failed: The connector ran into an error of its own \(RuntimeError\)",
    )

  def test_unexpected_error_traceback_redacts_secrets_across_run_stages(self):
    uri = self.recipe["source"]["config"]["connect_uri"]
    error = RuntimeError(f"leaked {uri} and not-a-real-password")

    def boom(*unused_args, **unused_kwargs):
      raise error

    cases = (
        ("target lookup", run_lib.gcp, "project_number", ()),
        ("conversion", run_lib.convert, "convert", ()),
        ("upload", run_lib.publish, "publish", ("--bucket=my-bucket",)),
    )
    for stage, module, attr, extra_args in cases:
      with self.subTest(stage=stage):
        with mock.patch.object(module, attr, side_effect=boom):
          status, _, stderr = self.main(*self.run_arguments(*extra_args))

        self.assertEqual(status, 1)
        self.assertNotIn("not-a-real-password", stderr)
        self.assertNotIn(uri, stderr)
        self.assertIn("RuntimeError: leaked *** and ***", stderr)
        self.assertRegex(
            stderr.splitlines()[-1],
            r"^failed: The connector ran into an error of its own"
            r" \(RuntimeError\)",
        )

  def test_unexpected_error_traceback_redacts_oauth_tokens(self):
    # Assemble the synthetic OAuth token at runtime so secret scanners do not
    # flag this unit test fixture as a leaked credential.
    fake_oauth_token = "ya29" + ".a0AfH6SMBxyz_123-abc"
    self.datahub = testing_support.FakeDatahub(
        [],
        error=RuntimeError(
            "headers={'Authorization': 'Bearer secret-oauth-token'}"
            f" token={fake_oauth_token}"
        ),
    )

    status, _, stderr = self.main(*self.run_arguments())

    self.assertEqual(status, 1)
    self.assertNotIn("secret-oauth-token", stderr)
    self.assertNotIn(fake_oauth_token, stderr)
    self.assertIn("Bearer ***", stderr)
    self.assertIn("token=***", stderr)
    self.assertRegex(
        stderr.splitlines()[-1],
        r"^failed: The connector ran into an error of its own \(RuntimeError\)",
    )

  def test_unexpected_error_inside_recipe_check_redacts_recipe_secrets(self):
    uri = self.recipe["source"]["config"]["connect_uri"]
    with mock.patch.object(
        run_lib.recipe_lib,
        "check",
        side_effect=RuntimeError(f"bad recipe {uri} (not-a-real-password)"),
    ):
      status, _, stderr = self.main(*self.run_arguments())

    self.assertEqual(status, 1)
    self.assertNotIn("not-a-real-password", stderr)
    self.assertNotIn(uri, stderr)
    self.assertIn("RuntimeError: bad recipe *** (***)", stderr)
    self.assertRegex(
        stderr.splitlines()[-1],
        r"^failed: The connector ran into an error of its own \(RuntimeError\)",
    )

  def test_chained_exception_traceback_redacts_secrets_in_cause(self):
    uri = self.recipe["source"]["config"]["connect_uri"]

    def raise_chained(recipe, output_path, secrets=()):
      del recipe, output_path, secrets
      try:
        raise ValueError(f"inner {uri} Bearer inner-oauth-token")
      except ValueError as cause:
        raise RuntimeError("outer failure") from cause

    self.datahub = raise_chained

    status, _, stderr = self.main(*self.run_arguments())

    self.assertEqual(status, 1)
    self.assertNotIn("not-a-real-password", stderr)
    self.assertNotIn(uri, stderr)
    self.assertNotIn("inner-oauth-token", stderr)
    self.assertIn("ValueError: inner *** Bearer ***", stderr)
    self.assertIn("RuntimeError: outer failure", stderr)
    self.assertRegex(
        stderr.splitlines()[-1],
        r"^failed: The connector ran into an error of its own \(RuntimeError\)",
    )

  def test_refusal_error_redacts_recipe_secrets_and_tokens_in_cli(self):
    uri = self.recipe["source"]["config"]["connect_uri"]
    fake_oauth_token = "ya29" + ".a0AfH6SM_refusal_tok"

    def refuse_from_target(*unused_args, **unused_kwargs):
      raise run_lib.errors.RefusalError(
          f"target rejected {uri} with Bearer secret-bearer",
          details=(f"detail password=not-a-real-password {fake_oauth_token}",),
      )

    with mock.patch.object(
        run_lib.gcp,
        "project_number",
        autospec=True,
        side_effect=refuse_from_target,
    ):
      status, stdout, stderr = self.main(*self.run_arguments())

    self.assertEqual(status, 1)
    for leaked in (
        uri,
        "not-a-real-password",
        "secret-bearer",
        fake_oauth_token,
    ):
      self.assertNotIn(leaked, stdout)
      self.assertNotIn(leaked, stderr)
    self.assertIn("detail password=*** ***", stdout)
    self.assertIn("refused: target rejected *** with Bearer ***", stderr)

  def test_keep_extractor_output_flag_is_opt_in(self):
    kept = self.output.with_suffix(".extractor.json")

    status, _, stderr = self.main(*self.run_arguments())
    self.assertEqual((status, stderr), (0, ""))
    self.assertFalse(kept.exists())

    status, _, stderr = self.main(
        *self.run_arguments("--keep-extractor-output")
    )
    self.assertEqual((status, stderr), (0, ""))
    self.assertTrue(kept.is_file())


class SigtermTest(CliTestCase):
  """SIGTERM ends a run in the way of an interrupt.

  The tests start from the default handling of SIGTERM, as a run from the
  command line does.
  """

  def setUp(self):
    super().setUp()
    previous = signal.signal(signal.SIGTERM, signal.SIG_DFL)
    self.addCleanup(signal.signal, signal.SIGTERM, previous)
    self.received: list[int] = []
    self.work_folders: list[pathlib.Path] = []
    self.handlers_during_the_run: list[object] = []
    self.handlers_after_sigterm: list[object] = []

  def record_signal(
      self, signal_number: int, frame: types.FrameType | None
  ) -> None:
    """Handles a signal as a program that calls `main` might."""
    del frame  # Not needed.
    self.received.append(signal_number)

  def terminate(
      self,
      recipe: Mapping[str, Any],
      output_path: pathlib.Path,
      secrets: Sequence[str] = (),
  ) -> extraction.Extraction:
    """Stands in for an extraction during which SIGTERM arrives twice."""
    del recipe, secrets  # Not needed.
    self.work_folders.append(output_path.parent)
    try:
      signal.raise_signal(signal.SIGTERM)
    except KeyboardInterrupt:
      self.handlers_after_sigterm.append(signal.getsignal(signal.SIGTERM))
      signal.raise_signal(signal.SIGTERM)
      raise
    raise AssertionError("SIGTERM did not stop the extraction")

  def extract(
      self,
      recipe: Mapping[str, Any],
      output_path: pathlib.Path,
      secrets: Sequence[str] = (),
  ) -> extraction.Extraction:
    """Stands in for an extraction; records the handler of SIGTERM."""
    del secrets  # Not needed.
    self.handlers_during_the_run.append(signal.getsignal(signal.SIGTERM))
    datahub = testing_support.FakeDatahub(testing_support.mongodb_records())
    return datahub(recipe, output_path)

  def extract_with_sigterm(
      self,
      recipe: Mapping[str, Any],
      output_path: pathlib.Path,
      secrets: Sequence[str] = (),
  ) -> extraction.Extraction:
    """Stands in for an extraction that goes on after a SIGTERM."""
    signal.raise_signal(signal.SIGTERM)
    return self.extract(recipe, output_path, secrets)

  def test_sigterm_is_exit_status_1_and_ends_with_the_line_of_an_interrupt(
      self,
  ):
    self.datahub = self.terminate

    status, _, stderr = self.main(*self.run_arguments())

    self.assertEqual(status, 1)
    self.assertRegex(stderr, r"^interrupted: The run was stopped .*\n$")
    self.assertEqual(stderr.count("\n"), 1)

  def test_sigterm_leaves_no_temporary_folder_and_no_import_file(self):
    self.datahub = self.terminate

    self.main(*self.run_arguments())

    self.assertEqual(len(self.work_folders), 1)
    self.assertRegex(self.work_folders[0].name, "^kc-connector-")
    self.assertFalse(self.work_folders[0].exists())
    self.assertFalse(self.output.exists())

  def test_second_sigterm_does_not_break_off_the_clean_up(self):
    self.datahub = self.terminate

    status, _, stderr = self.main(*self.run_arguments())

    # The stand-in raised SIGTERM again after the first one; it was ignored.
    self.assertEqual(self.handlers_after_sigterm, [signal.SIG_IGN])
    self.assertEqual(status, 1)
    self.assertRegex(stderr, "^interrupted: ")
    self.assertFalse(self.work_folders[0].exists())

  def test_handler_is_set_only_during_the_run(self):
    self.datahub = self.extract

    status, _, _ = self.main(*self.run_arguments())

    self.assertEqual(status, 0)
    self.assertEqual(len(self.handlers_during_the_run), 1)
    self.assertTrue(callable(self.handlers_during_the_run[0]))
    self.assertEqual(signal.getsignal(signal.SIGTERM), signal.SIG_DFL)

  def test_default_handling_is_back_after_a_run_that_stops(self):
    cases = {
        "refusal": testing_support.FakeDatahub([]),
        "error": testing_support.FakeDatahub([], error=RuntimeError("bug")),
        "sigterm": self.terminate,
    }
    for name, datahub in cases.items():
      with self.subTest(name=name):
        self.datahub = datahub
        status, _, _ = self.main(*self.run_arguments())
        self.assertEqual(status, 1)
        self.assertEqual(signal.getsignal(signal.SIGTERM), signal.SIG_DFL)

  def test_handler_of_the_caller_is_neither_replaced_nor_swallowed(self):
    signal.signal(signal.SIGTERM, self.record_signal)
    self.datahub = self.extract_with_sigterm

    status, _, stderr = self.main(*self.run_arguments())

    self.assertEqual((status, stderr), (0, ""))
    self.assertEqual(self.received, [signal.SIGTERM])
    self.assertEqual(self.handlers_during_the_run, [self.record_signal])
    self.assertEqual(signal.getsignal(signal.SIGTERM), self.record_signal)

  def test_sigterm_that_the_parent_process_ignores_stays_ignored(self):
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    self.datahub = self.extract_with_sigterm

    status, _, stderr = self.main(*self.run_arguments())

    self.assertEqual((status, stderr), (0, ""))
    self.assertEqual(self.handlers_during_the_run, [signal.SIG_IGN])
    self.assertEqual(signal.getsignal(signal.SIGTERM), signal.SIG_IGN)

  def test_run_outside_the_main_thread_sets_no_handler(self):
    self.datahub = self.extract
    results = []
    thread = threading.Thread(
        target=lambda: results.append(self.main(*self.run_arguments()))
    )

    thread.start()
    thread.join()

    self.assertEqual([status for status, _, _ in results], [0])
    self.assertEqual(self.handlers_during_the_run, [signal.SIG_DFL])


class DefaultEnvironmentTest(unittest.TestCase):

  def test_real_run_uses_datahub_the_profiles_and_the_clock_in_utc(self):
    environment = cli.default_environment()

    self.assertIs(environment.load_recipe, datahub_runner.load_recipe)
    self.assertIs(environment.extract, datahub_runner.run)
    self.assertIn("mongodb", environment.profiles)
    self.assertEqual(environment.now().tzinfo, datetime.timezone.utc)


class ModuleTest(unittest.TestCase):

  def test_package_runs_as_a_module(self):
    stdout = io.StringIO()

    with mock.patch.object(sys, "argv", ["kc_connector", "--version"]):
      with contextlib.redirect_stdout(stdout):
        with self.assertRaises(SystemExit) as raised:
          runpy.run_module("kc_connector", run_name="__main__")

    self.assertEqual(raised.exception.code, 0)
    self.assertEqual(stdout.getvalue(), f"{kc_connector.__version__}\n")


if __name__ == "__main__":
  unittest.main()
