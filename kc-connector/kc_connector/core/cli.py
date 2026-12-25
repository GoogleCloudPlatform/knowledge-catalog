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

"""The command line: `kc-connector run`.

Exit status: 0 success; 1 a refusal or a failure; 2 a command line that
cannot be used as it is. After an import, 0 means that the import job was
started, not that it succeeded.

Progress lines and the printed commands go to standard output. A refusal ends
with one line on standard error that says what was refused, why, and what to
do.

A run that is stopped with SIGTERM ends in the way of a run that is stopped
with Ctrl+C (SIGINT): with one line on standard error, with status 1, and
without the temporary folder of the run.
"""

import argparse
from collections.abc import Callable, Iterator, Sequence
import contextlib
import datetime
import math
import pathlib
import signal
import sys
import textwrap
import threading
import traceback
import types

import kc_connector
from kc_connector import profiles
from kc_connector.core import datahub_runner
from kc_connector.core import errors
from kc_connector.core import gcp
from kc_connector.core import redaction
from kc_connector.core import run as run_lib
from kc_connector.core import target as target_lib

EXIT_OK = 0
EXIT_REFUSED = 1
EXIT_USAGE = 2

_EPILOG = textwrap.dedent("""\
    Requests to Google Cloud, made with your credentials:
      always         look up the project number (Cloud Resource Manager;
                     permission resourcemanager.projects.get), unless
                     --entry-group names the project by its number
      always         list the entries of the entry group (Dataplex;
                     permission dataplex.entries.list)
      with --bucket  upload the import file (Cloud Storage; write access to
                     the bucket)
      with --bucket, unless --no-import
                     create the metadata import job (Dataplex; your account
                     also needs read and list access to the bucket)
    Only the last two change anything.

    Credentials: Application Default Credentials (set up with
    `gcloud auth application-default login`, GOOGLE_APPLICATION_CREDENTIALS,
    or an attached service account); the connector prints which credentials
    it uses.

    Other requests: the extractor connects to the source system. At the start
    of the extraction, the extractor also asks pypi.org and api.github.com
    for its latest version and goes on after two seconds without an answer.

    Exit status: 0 success (an import job was started, not finished); 1 a
    refusal or a failure; 2 a command line that cannot be used.
    """)


def _entry_group(value: str) -> gcp.EntryGroup:
  try:
    return gcp.EntryGroup.parse(value)
  except errors.UsageError as e:
    raise argparse.ArgumentTypeError(str(e)) from e


def _bucket(value: str) -> str:
  name = value.removeprefix("gs://").rstrip("/")
  if not name or "/" in name or any(c.isspace() for c in name):
    raise argparse.ArgumentTypeError(
        f"{value!r} is not a bucket. Pass the bucket's name, with or without"
        " gs://, and no folder."
    )
  return name


def _percent(value: str) -> float:
  try:
    number = float(value)
  except ValueError as e:
    raise argparse.ArgumentTypeError(f"{value!r} is not a number") from e
  # NaN compares false with everything and would switch the check off.
  if math.isnan(number) or not 0 <= number <= 100:
    raise argparse.ArgumentTypeError(
        f"{value!r} is not a percentage from 0 to 100"
    )
  return number


def build_parser() -> argparse.ArgumentParser:
  """Returns the parser of the command line."""
  parser = argparse.ArgumentParser(
      prog="kc-connector",
      description=(
          "Brings the metadata of a source system into Knowledge Catalog."
      ),
      allow_abbrev=False,
  )
  parser.add_argument(
      "--version", action="version", version=kc_connector.__version__
  )
  commands = parser.add_subparsers(dest="command", required=True)
  run = commands.add_parser(
      "run",
      help="extract, convert, upload and start the import",
      description=(
          "Runs the extraction with the recipe, turns the output into a"
          " metadata import file, checks which entries an import would"
          " delete, uploads the file and starts the import job."
      ),
      epilog=_EPILOG,
      formatter_class=argparse.RawDescriptionHelpFormatter,
      allow_abbrev=False,
  )
  run.add_argument(
      "--version", action="version", version=kc_connector.__version__
  )
  run.add_argument(
      "--recipe",
      required=True,
      type=pathlib.Path,
      help="the extraction recipe: how to reach the source and what to extract",
  )
  run.add_argument(
      "--entry-group",
      required=True,
      type=_entry_group,
      help=(
          "resource name of the target entry group:"
          " projects/PROJECT/locations/LOCATION/entryGroups/ENTRY_GROUP"
      ),
  )
  run.add_argument(
      "--bucket",
      type=_bucket,
      help=(
          "Cloud Storage bucket, with or without gs://. With it, the import"
          " file is uploaded and the import job is started; without it, the"
          " file is only written"
      ),
  )
  run.add_argument(
      "--no-import",
      action="store_true",
      help="do not start the import job; every check still runs",
  )
  run.add_argument(
      "--output",
      type=pathlib.Path,
      help=(
          "path of the import file (default: kc_import_<run ID>_<time>.jsonl"
          " in the current folder)"
      ),
  )
  run.add_argument(
      "--max-delete-percent",
      type=_percent,
      default=target_lib.DEFAULT_MAX_DELETE_PERCENT,
      help=(
          "refuse if the import would delete more than this share of the"
          " existing entries; 0 to 100 (default: %(default)g)"
      ),
  )
  run.add_argument(
      "--allow-empty",
      action="store_true",
      help="accept an extraction with no objects below the top level",
  )
  run.add_argument(
      "--keep-extractor-output",
      action="store_true",
      help=(
          "keep a sanitized copy of the extractor's JSON output next to the"
          " import file (owner-only permissions)"
      ),
  )
  return parser


def _say(line: str) -> None:
  print(line, flush=True)


def default_environment() -> run_lib.Environment:
  """Returns the environment of a real run."""
  return run_lib.Environment(
      load_recipe=datahub_runner.load_recipe,
      extract=datahub_runner.run,
      client=gcp.Client(gcp.Credentials(_say)),
      profiles=profiles.by_source_type(),
      now=lambda: datetime.datetime.now(datetime.timezone.utc),
      say=_say,
  )


def main(
    argv: Sequence[str] | None = None,
    environment: Callable[[], run_lib.Environment] = default_environment,
) -> int:
  """Runs the command line.

  Args:
    argv: The arguments. None: those of the process.
    environment: Returns the environment of the run.

  Returns:
    The exit status.
  """
  try:
    args = build_parser().parse_args(argv)
  except SystemExit as e:
    # argparse has printed the help, the version or the error.
    return e.code if isinstance(e.code, int) else EXIT_USAGE
  options = run_lib.Options(
      recipe=args.recipe,
      entry_group=args.entry_group,
      bucket=args.bucket,
      start_import=not args.no_import,
      output=args.output,
      max_delete_percent=args.max_delete_percent,
      allow_empty=args.allow_empty,
      keep_extractor_output=args.keep_extractor_output,
  )
  secrets: list[str] = []
  try:
    with _sigterm_as_interrupt():
      run_lib.run(options, environment(), secrets_out=secrets)
  except errors.RefusalError as e:
    for line in e.details:
      _say(redaction.redact_traceback(line, secrets))
    _end("refused", redaction.redact_traceback(str(e), secrets))
    return EXIT_REFUSED
  except KeyboardInterrupt:
    _end(
        "interrupted",
        "The run was stopped before it ended. If an upload or an import had"
        " begun, the lines above say so.",
    )
    return EXIT_REFUSED
  # Whatever goes wrong, the run ends with one line and with status 1.
  except Exception as e:  # pylint: disable=broad-exception-caught
    print(
        redaction.redact_traceback(traceback.format_exc(), secrets),
        file=sys.stderr,
        end="",
        flush=True,
    )
    _end(
        "failed",
        f"The connector ran into an error of its own ({type(e).__name__})."
        " If an upload or an import had begun, the lines above say so."
        " Report the error, with the lines above, to the maintainers of the"
        " connector.",
    )
    return EXIT_REFUSED
  return EXIT_OK


def _raise_interrupt(signal_number: int, frame: types.FrameType | None) -> None:
  """Handles SIGTERM in the way Python handles SIGINT.

  A second SIGTERM is ignored, so that it does not break off the clean-up
  that the first one started.

  Args:
    signal_number: The number of the signal.
    frame: Where the signal arrived; not needed.

  Raises:
    KeyboardInterrupt: Always; it ends the run as Ctrl+C does.
  """
  del frame
  signal.signal(signal_number, signal.SIG_IGN)
  raise KeyboardInterrupt


@contextlib.contextmanager
def _sigterm_as_interrupt() -> Iterator[None]:
  """Lets SIGTERM end the run in the way of Ctrl+C, while the block runs.

  Without a handler, SIGTERM ends the process at once: with no last line, and
  with the temporary folder of the run left behind.

  Only the default handling is replaced, and it is put back at the end. A
  handler of a program that calls `main`, and a SIGTERM that the parent
  process set to be ignored, stay as they are. So does everything outside
  the main thread, where Python can set no handler.

  Yields:
    Nothing.
  """
  in_main_thread = threading.current_thread() is threading.main_thread()
  if not in_main_thread or signal.getsignal(signal.SIGTERM) != signal.SIG_DFL:
    yield
    return
  signal.signal(signal.SIGTERM, _raise_interrupt)
  try:
    yield
  finally:
    signal.signal(signal.SIGTERM, signal.SIG_DFL)


def _end(how: str, message: str) -> None:
  """Prints the one line on standard error that ends a run without success."""
  # On one line, whatever text of another program the message quotes.
  print(f"{how}: {' '.join(message.split())}", file=sys.stderr, flush=True)
