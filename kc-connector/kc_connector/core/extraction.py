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

"""What DataHub reported about one extraction, and whether the run may go on.

DataHub keeps running after a warning and writes a well-formed file after a
failure, so the file alone says nothing about whether the extraction was
complete. The core therefore reads DataHub's failures and warnings and refuses
unless there is no failure and every warning is one that the profile lists as
normal for its source, or one that the core leaves to a later check.
"""

from collections.abc import Sequence
import dataclasses

from kc_connector.core import errors
from kc_connector.core import model


@dataclasses.dataclass(frozen=True)
class LogEntry:
  """One kind of failure or warning that DataHub's source reported.

  Attributes:
    title: The title. None if the source gave none.
    message: The message.
    contexts: Where it happened. DataHub keeps a sample only.
  """

  title: str | None
  message: str
  contexts: tuple[str, ...] = ()

  def text(self) -> str:
    """The entry on one line, with its first context."""
    text = f"{self.title}: {self.message}" if self.title else self.message
    if self.contexts:
      text += f" ({self.contexts[0]})"
    return text


@dataclasses.dataclass(frozen=True)
class Extraction:
  """The result of one DataHub run.

  DataHub keeps only a sample of the kinds of failure and warning when there
  are many, so the totals can be larger than the lists.

  Attributes:
    failures: The kinds of failure the source reported.
    failure_total: How many kinds of failure there were.
    warnings: The kinds of warning the source reported.
    warning_total: How many kinds of warning there were.
    sink_failures: The failures the file sink reported.
    sink_warnings: The warnings the file sink reported.
    records_written: Number of records the file sink says it wrote.
  """

  failures: tuple[LogEntry, ...] = ()
  failure_total: int = 0
  warnings: tuple[LogEntry, ...] = ()
  warning_total: int = 0
  sink_failures: tuple[str, ...] = ()
  sink_warnings: tuple[str, ...] = ()
  records_written: int = 0


# A warning of DataHub itself, not of one source: DataHub reports it for every
# source that uses its standard workunit processors, which includes `mongodb`,
# when the source gave nothing. It does not stop the run here, because the
# check for an empty result decides. It is left to that check only when no
# record was written; see `_reports_no_records`.
_NO_RECORDS_WARNING = model.WarningRule(
    title="No metadata was produced by the source",
    message="Please check the source configuration, filters, and permissions.",
    meaning=(
        "the extractor produced no records; the check for an empty result"
        " decides whether the run continues"
    ),
)


def check(
    extraction: Extraction, normal_warnings: Sequence[model.WarningRule]
) -> Sequence[str]:
  """Refuses unless DataHub reported a complete extraction.

  Args:
    extraction: What DataHub reported.
    normal_warnings: The warnings that are normal for the source.

  Returns:
    One line for each warning that did not stop the run: it is normal for the
    source, or a later check decides.

  Raises:
    errors.RefusalError: DataHub reported a failure, or a warning that is
      neither listed as normal nor left to a later check, or it reported more
      kinds of warning than it kept. The no-records warning is left to a
      later check only when no record was written.
  """
  if extraction.failure_total or extraction.failures:
    raise errors.RefusalError(
        "The extractor reported a failure, so the extraction is not"
        " complete. Importing it would delete the entries it is missing. Fix"
        " the cause and run the command again.",
        [f"extractor failure: {entry.text()}" for entry in extraction.failures],
    )
  if extraction.sink_failures or extraction.sink_warnings:
    raise errors.RefusalError(
        "The extractor could not write all of its output, so the extraction"
        " is not complete. Fix the cause and run the command again.",
        [
            f"extractor output file: {text}"
            for text in extraction.sink_failures + extraction.sink_warnings
        ],
    )
  accepted = []
  refused = []
  for entry in extraction.warnings:
    normal_rule = _matching_rule(entry, normal_warnings)
    if normal_rule is not None:
      accepted.append(
          "extractor warning accepted as normal for this source:"
          f" {entry.text()}. It means: {normal_rule.meaning}."
      )
    elif _reports_no_records(entry, extraction):
      # This message ends with a period; the line adds its own.
      accepted.append(
          "extractor warning left to a later check:"
          f" {entry.text().removesuffix('.')}. It means:"
          f" {_NO_RECORDS_WARNING.meaning}."
      )
    else:
      refused.append(f"extractor warning: {entry.text()}")
  if refused:
    raise errors.RefusalError(
        "The extractor reported a warning that is not known to be harmless"
        " for this source, so the extraction may not be complete. Fix the"
        " cause and run the command again.",
        refused,
    )
  if extraction.warning_total > len(extraction.warnings):
    raise errors.RefusalError(
        f"The extractor reported {extraction.warning_total} kinds of warning"
        f" and kept only {len(extraction.warnings)} of them, so the others"
        " cannot be checked. Fix the causes of the warnings above and run"
        " the command again.",
        accepted,
    )
  return accepted


def _matching_rule(
    entry: LogEntry, rules: Sequence[model.WarningRule]
) -> model.WarningRule | None:
  for rule in rules:
    if rule.title == entry.title and rule.message == entry.message:
      return rule
  return None


def _reports_no_records(entry: LogEntry, extraction: Extraction) -> bool:
  """Returns whether the warning is the no-records warning of an empty run.

  With records written, the warning does not mean what the connector says it
  means, so it is refused like any warning that is not listed.

  Args:
    entry: The warning.
    extraction: What DataHub reported.
  """
  return (
      not extraction.records_written
      and _matching_rule(entry, (_NO_RECORDS_WARNING,)) is not None
  )
