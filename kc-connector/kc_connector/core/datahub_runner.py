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

"""Runs DataHub's source inside the connector's own process.

This is the only module that imports DataHub. The connector runs the
extraction itself, so that it reads DataHub's failures and warnings directly,
reads only the file of this run, and cannot be given an option that skips
records.

DataHub writes to the file sink, at a path the connector chooses. The file
sink writes its file once, when the run ends, and also after a failed run; a
well-formed file is therefore no sign of a complete extraction.

DataHub's own requests: at the start of a run, DataHub asks pypi.org and
api.github.com for its latest version and gives up after two seconds. DataHub
also sends usage statistics to its maker unless the environment variable
DATAHUB_TELEMETRY_ENABLED is `false`; the connector always sets the variable
to `false`, also when the user set another value.
"""

from collections.abc import Iterator, Mapping, Sequence
import contextlib
import importlib.metadata
import logging
import os
import pathlib
import re
import threading
import traceback
from typing import Any

from kc_connector.core import errors
from kc_connector.core import extraction
from kc_connector.core import redaction

# The one DataHub version that this release of the connector was tested with.
# A new DataHub release can change its output without any error, so no other
# version is accepted. The connector's package pins the same version.
DATAHUB_VERSION = "1.7.0.17"
_DATAHUB_PACKAGE = "acryl-datahub"
_TELEMETRY_VARIABLE = "DATAHUB_TELEMETRY_ENABLED"
_INSTALL_HINT = (
    "Install the connector again in a virtual environment with the source you"
    " need (see README.md for the pip install command, or pip install"
    " '.[mongodb]' from the kc-connector directory). That installs the"
    f" extractor ({_DATAHUB_PACKAGE} {DATAHUB_VERSION}) and the client library"
    " of the source."
)
# The first line of the error with which DataHub rejects settings.
_VALIDATION_ERROR_RE = re.compile(r"\d+ validation errors? for ")
# The line below the name of a rejected setting: the reason, after two spaces.
_REASON_LINE_RE = re.compile(r"  \S")
# What DataHub puts at the start of PipelineInitError when the source or sink
# plugin cannot be loaded from its registry.
_MISSING_PLUGIN_PREFIXES = (
    "Failed to find a registered source for type ",
    "Failed to find a registered sink for type ",
)
# What DataHub's PluginRegistry puts at the start of ConfigurationError when a
# plugin's dependency is missing.
_MISSING_DEPENDENCY_RE = re.compile(
    r"^\S+ is disabled due to a missing dependency:"
)


def installed_version() -> str | None:
  """Returns the version of the installed DataHub, or None without one."""
  try:
    return importlib.metadata.version(_DATAHUB_PACKAGE)
  except importlib.metadata.PackageNotFoundError:
    return None


def check_version(installed: str | None) -> None:
  """Refuses any DataHub but the version the connector was tested with.

  Args:
    installed: The version of the installed DataHub. None: not installed.

  Raises:
    errors.RefusalError: DataHub is missing or is another version.
  """
  if installed is None:
    raise errors.RefusalError(
        f"The extractor ({_DATAHUB_PACKAGE}) is not installed in this Python"
        f" environment. {_INSTALL_HINT}"
    )
  if installed != DATAHUB_VERSION:
    raise errors.RefusalError(
        f"The installed extractor ({_DATAHUB_PACKAGE}) is version"
        f" {installed}; this connector was tested with {DATAHUB_VERSION}"
        " only, and another version can change the output without any"
        f" error. {_INSTALL_HINT}"
    )


def _before_datahub_is_used() -> None:
  """Checks DataHub's version and switches its usage statistics off."""
  check_version(installed_version())
  # DataHub reads the variable when it is imported. A value that the user set
  # is replaced: the usage statistics are off in every run.
  os.environ[_TELEMETRY_VARIABLE] = "false"


def _first_line(error: BaseException) -> str:
  """Returns the first line of an error's text.

  The lines after the first can quote the recipe, which may hold a credential.

  Args:
    error: An error that DataHub raised.
  """
  return (str(error).splitlines() or [""])[0]


def _exception_chain(error: BaseException) -> Iterator[BaseException]:
  """Yields an exception and each exception that caused it."""
  seen: set[int] = set()
  current: BaseException | None = error
  while current is not None and id(current) not in seen:
    seen.add(id(current))
    yield current
    if current.__cause__ is not None:
      current = current.__cause__
    elif not current.__suppress_context__:
      current = current.__context__
    else:
      break


def _is_missing_dependency(error: Exception) -> bool:
  """Returns whether an error points to a missing plugin or client library.

  DataHub wraps a missing client library in `ConfigurationError` (chained from
  `ModuleNotFoundError`) and then `PipelineInitError("Failed to find a
  registered source for type ...")`. Some sources import optional libraries
  later and raise or chain `ImportError`.

  Args:
    error: An error that DataHub raised while creating or running a pipeline.
  """
  for exc in _exception_chain(error):
    if isinstance(exc, ImportError):
      return True
    first_line = _first_line(exc)
    if first_line.startswith(
        _MISSING_PLUGIN_PREFIXES
    ) or _MISSING_DEPENDENCY_RE.match(first_line):
      return True
  return False


def _rejected_settings(error: Exception) -> Sequence[str]:
  """Returns the names of the settings that DataHub rejected.

  DataHub rejects a setting with an error whose first line gives the number
  of rejected settings. After it, each setting has its name on a line that is
  not indented, and on the next line the reason, after two spaces. Only the
  names are returned: a reason can quote the recipe. A reason of several
  lines has lines that are not indented too; they are not names, because no
  reason follows them.

  Args:
    error: An error that DataHub raised.

  Returns:
    The names in DataHub's order, each once; nothing for any other error.
  """
  lines = str(error).splitlines()
  if not lines or not _VALIDATION_ERROR_RE.search(lines[0]):
    return ()
  names = []
  for line, following in zip(lines[1:], lines[2:]):
    is_name = line and not line[0].isspace()
    if is_name and _REASON_LINE_RE.match(following):
      names.append(line.strip())
  return tuple(dict.fromkeys(names))


def _run_error_message(error: Exception, source_type: str) -> str:
  """Returns the refusal text for a failed extractor start or run.

  Args:
    error: An error that DataHub raised while creating or running a pipeline.
    source_type: The recipe's `source.type`, used in the install command.
  """
  head = (
      f"The extractor could not run ({type(error).__name__}:"
      f" {_first_line(error)})."
  )
  if _is_missing_dependency(error):
    return (
        f"{head} Check that the client library of the source is installed:"
        f" reinstall the connector with the '{source_type}' extra (see"
        f" README.md, or run pip install '.[{source_type}]' from the"
        " kc-connector directory)."
    )
  rejected = ", ".join(errors.listed(_rejected_settings(error)))
  named = f" The error names these settings: {rejected}." if rejected else ""
  return (
      f"{head}{named} Check the recipe's settings and the access to the"
      " source system."
  )


def _check_safe_yaml(path: pathlib.Path, yaml_module: Any) -> None:
  """Pre-validates a recipe file with PyYAML's safe loader.

  Rejects unsafe YAML tags (such as Python object constructors) and
  non-mapping documents before DataHub's config loader reads the file.

  Args:
    path: The recipe file.
    yaml_module: The imported PyYAML (`yaml`) module.

  Raises:
    errors.RefusalError: The file cannot be read, contains invalid or unsafe
      YAML, or does not parse to a mapping.
  """
  try:
    raw_text = path.read_text(encoding="utf-8")
    parsed = yaml_module.safe_load(raw_text)
  except (OSError, UnicodeDecodeError, yaml_module.YAMLError) as e:
    raise errors.RefusalError(
        f"The recipe {str(path)!r} cannot be read ({type(e).__name__}:"
        f" {_first_line(e)}). Check the file and the environment variables"
        " it names."
    ) from None
  if not isinstance(parsed, dict):
    raise errors.RefusalError(
        f"The recipe {str(path)!r} is not a YAML mapping. Start from the"
        " recipe template of the source."
    )


def load_recipe(path: pathlib.Path) -> Mapping[str, Any]:
  """Reads a recipe the way DataHub does, with environment variables filled.

  Args:
    path: The recipe file.

  Returns:
    The parsed recipe. It holds the credentials of the source; never print
    it.

  Raises:
    errors.RefusalError: DataHub is not installed in the tested version, or
      the recipe cannot be read.
  """
  _before_datahub_is_used()
  try:
    # DataHub and PyYAML are imported only where they are used, so that
    # everything else works, and is tested, without them.
    from datahub.configuration import config_loader  # pylint: disable=g-import-not-at-top
    from datahub.masking import bootstrap  # pylint: disable=g-import-not-at-top
    import yaml  # pylint: disable=g-import-not-at-top
  except ImportError as e:
    raise errors.RefusalError(
        f"The extractor ({_DATAHUB_PACKAGE}) cannot be imported ({e})."
        f" {_INSTALL_HINT}"
    ) from e
  # With masking on, DataHub replaces the values it fills in from environment
  # variables in everything that this process prints.
  bootstrap.initialize_secret_masking()
  _check_safe_yaml(path, yaml)
  try:
    # Only `${ENV_VAR}` expansion is enabled; standard input, remote URLs, and
    # DataHub directives (file includes and secret resolvers) are disabled.
    recipe = config_loader.load_config_file(
        path,
        allow_stdin=False,
        allow_remote=False,
        process_directives=False,
        resolve_env_vars=True,
    )
  # DataHub raises errors of many unrelated types for an unreadable recipe.
  except Exception as e:  # pylint: disable=broad-exception-caught
    raise errors.RefusalError(
        f"The recipe {str(path)!r} cannot be read ({type(e).__name__}:"
        f" {_first_line(e)}). Check the file and the environment variables"
        " it names."
    ) from e
  if not isinstance(recipe, dict):
    raise errors.RefusalError(
        f"The recipe {str(path)!r} is not a YAML mapping. Start from the"
        " recipe template of the source."
    )
  return recipe


class _SecretLoggingFilter(logging.Filter):
  """Redacts inline recipe secrets and OAuth tokens from log records."""

  def __init__(self, secrets: Sequence[str]):
    super().__init__()
    self._secrets = tuple(secrets)

  def filter(self, record: logging.LogRecord) -> bool:
    try:
      message = record.getMessage()
    except Exception:  # pylint: disable=broad-exception-caught
      message = str(record.msg)
    record.msg = redaction.redact_traceback(message, self._secrets)
    record.args = None
    if (
        isinstance(record.exc_info, tuple)
        and len(record.exc_info) == 3
        and record.exc_info[0] is not None
    ):
      formatted = "".join(traceback.format_exception(*record.exc_info)).rstrip(
          "\n"
      )
      record.exc_text = redaction.redact_traceback(formatted, self._secrets)
      record.exc_info = None
    elif record.exc_text:
      record.exc_text = redaction.redact_traceback(
          record.exc_text, self._secrets
      )
    if isinstance(record.stack_info, str):
      record.stack_info = redaction.redact_traceback(
          record.stack_info, self._secrets
      )
    return True


@contextlib.contextmanager
def _redact_logging(secrets: Sequence[str]) -> Iterator[None]:
  """Installs a temporary secret-redacting filter on active logging handlers.

  Covers existing logger handlers, `logging.lastResort`, and any handlers added
  dynamically while extraction runs. Always runs even when `secrets` is empty
  so HTTP Bearer/Basic credentials and OAuth tokens are still masked.
  """
  log_filter = _SecretLoggingFilter(secrets)
  lock = threading.Lock()
  attached: list[logging.Handler] = []
  seen: set[int] = set()

  def attach(handler: logging.Handler) -> None:
    with lock:
      if id(handler) not in seen:
        seen.add(id(handler))
        handler.addFilter(log_filter)
        attached.append(handler)

  loggers: list[logging.Logger] = [logging.getLogger()]
  for candidate in list(logging.root.manager.loggerDict.values()):
    if isinstance(candidate, logging.Logger):
      loggers.append(candidate)
  for logger in loggers:
    for handler in list(logger.handlers):
      attach(handler)
  if isinstance(logging.lastResort, logging.Handler):
    attach(logging.lastResort)

  original_add_handler = logging.Logger.addHandler

  def wrapped_add_handler(
      self: logging.Logger, hdlr: logging.Handler
  ) -> None:
    attach(hdlr)
    original_add_handler(self, hdlr)

  logging.Logger.addHandler = wrapped_add_handler  # type: ignore[method-assign]
  try:
    yield
  finally:
    logging.Logger.addHandler = original_add_handler  # type: ignore[method-assign]
    with lock:
      for handler in attached:
        handler.removeFilter(log_filter)


def run(
    recipe: Mapping[str, Any],
    output_path: pathlib.Path,
    secrets: Sequence[str] = (),
) -> extraction.Extraction:
  """Runs DataHub's source with the recipe and the file sink.

  Args:
    recipe: The checked recipe. It names no sink.
    output_path: Where the file sink writes.
    secrets: Sensitive values from the recipe to mask in DataHub's secret
      registry and Python log output during extraction.

  Returns:
    What DataHub reported about the run.

  Raises:
    errors.RefusalError: DataHub is not installed in the tested version, or
      the run could not start or end.
  """
  _before_datahub_is_used()
  try:
    from datahub.ingestion.run import pipeline as pipeline_lib  # pylint: disable=g-import-not-at-top
    from datahub.masking import bootstrap  # pylint: disable=g-import-not-at-top
    from datahub.masking import secret_registry  # pylint: disable=g-import-not-at-top
  except ImportError as e:
    raise errors.RefusalError(
        f"The extractor ({_DATAHUB_PACKAGE}) cannot be imported ({e})."
        f" {_INSTALL_HINT}"
    ) from e
  bootstrap.initialize_secret_masking()
  if secrets:
    secret_registry.SecretRegistry.get_instance().register_secrets_batch({
        f"KC_CONNECTOR_SECRET_{index}": value
        for index, value in enumerate(secrets)
    })
  config = dict(recipe)
  config["sink"] = {"type": "file", "config": {"filename": str(output_path)}}
  try:
    with _redact_logging(secrets):
      pipeline = pipeline_lib.Pipeline.create(
          config, report_to=None, no_progress=True
      )
      # DataHub turns an error of the source into a failure in its report. An
      # error raised here is from closing the source or the sink.
      pipeline.run()
  # DataHub raises errors of many unrelated types, for example for a setting
  # it does not know or a source whose client library is not installed.
  except Exception as e:  # pylint: disable=broad-exception-caught
    raise errors.RefusalError(
        _run_error_message(e, recipe["source"]["type"])
    ) from e
  source_report = pipeline.source.get_report()
  sink_report = pipeline.sink.get_report()
  failures = source_report.failures
  warnings = source_report.warnings
  return extraction.Extraction(
      failures=tuple(_entry(entry) for entry in failures),
      # The length of DataHub's list counts the kinds it did not keep too.
      failure_total=len(failures),
      warnings=tuple(_entry(entry) for entry in warnings),
      warning_total=len(warnings),
      sink_failures=tuple(str(item) for item in sink_report.failures),
      sink_warnings=tuple(str(item) for item in sink_report.warnings),
      records_written=sink_report.total_records_written,
  )


def _entry(entry: Any) -> extraction.LogEntry:
  """Copies one of DataHub's structured log entries."""
  return extraction.LogEntry(
      title=entry.title,
      message=entry.message,
      contexts=tuple(str(context) for context in entry.context),
  )
