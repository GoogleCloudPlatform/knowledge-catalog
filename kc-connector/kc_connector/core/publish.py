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

"""Uploads the import file and starts the import job.

The import job reads its file from Cloud Storage and runs with entry sync
FULL and aspect sync INCREMENTAL. The connector starts the job and does not
wait for it. For every step that it leaves out, it prints the command that
does the step.
"""

from collections.abc import Callable, Sequence
import dataclasses
import datetime
import pathlib
import re
import shlex
from typing import Any

from kc_connector.core import errors
from kc_connector.core import gcp
from kc_connector.core import import_items
from kc_connector.core import shell

BUCKET_PLACEHOLDER = "YOUR_BUCKET"
_MAX_JOB_ID_CHARS = 63
_NOT_IN_JOB_ID = re.compile(r"[^a-z0-9]+")


@dataclasses.dataclass(frozen=True)
class Plan:
  """What an upload and an import of one import file need.

  Attributes:
    source_type: The recipe's source type.
    key: The top-level key of the source instance.
    entry_group: The target entry group, as the user named it.
    target: The target, with the project number.
    entry_types: The entry types in the scope of the import job.
    aspect_types: The aspect types in the scope of the import job.
    import_file: The import file.
    started: When the run started, in UTC. It names the folder and the job.
    entry_link_types: The entry link types in the scope of the import job. Empty
      if the source has no entry links.
  """

  source_type: str
  key: str
  entry_group: gcp.EntryGroup
  target: import_items.Target
  entry_types: Sequence[str]
  aspect_types: Sequence[str]
  import_file: pathlib.Path
  started: datetime.datetime
  entry_link_types: Sequence[str] = ()

  @property
  def referenced_entry_scopes(self) -> Sequence[str]:
    """Where the import job looks for the two entries of an entry link.

    Both entries of a link are entries of this import, so the project of the
    entry group is enough. Empty if the source has no entry links.
    """
    if not self.entry_link_types:
      return ()
    return (f"projects/{self.entry_group.project}",)

  @property
  def folder(self) -> str:
    """The folder of this run in the bucket; a new one for each run."""
    stamp = self.started.strftime("%Y%m%dT%H%M%SZ")
    return f"{self.source_type}/{self.key}/{stamp}/"

  @property
  def job_id(self) -> str:
    """ID of the import job: lower-case letters, digits and hyphens."""
    stamp = self.started.strftime("%Y%m%d-%H%M%S")
    prefix = _NOT_IN_JOB_ID.sub("-", f"{self.source_type}-{self.key}".lower())
    prefix = prefix.strip("-")[: _MAX_JOB_ID_CHARS - len(stamp) - 1]
    return f"{prefix.rstrip('-')}-{stamp}"

  def job(self, bucket: str) -> dict[str, Any]:
    """Returns the import job, as the API's MetadataJob.

    Args:
      bucket: Name of the bucket that holds the import file.
    """
    scope: dict[str, Any] = {
        "entryGroups": [self.target.entry_group_name],
        "entryTypes": list(self.entry_types),
        "aspectTypes": list(self.aspect_types),
    }
    if self.entry_link_types:
      scope["entryLinkTypes"] = list(self.entry_link_types)
      scope["referencedEntryScopes"] = list(self.referenced_entry_scopes)
    return {
        "type": "IMPORT",
        "importSpec": {
            "sourceStorageUri": f"gs://{bucket}/{self.folder}",
            "entrySyncMode": "FULL",
            "aspectSyncMode": "INCREMENTAL",
            "scope": scope,
        },
    }


def upload_command(plan: Plan, bucket: str) -> Sequence[str]:
  """Returns the command that uploads the import file."""
  target = f"gs://{bucket}/{plan.folder}{plan.import_file.name}"
  return shell.command_lines(
      "gcloud storage cp",
      "--if-generation-match=0",
      shlex.quote(str(plan.import_file)),
      shlex.quote(target),
  )


def import_command(plan: Plan, bucket: str) -> Sequence[str]:
  """Returns the command that starts the import job."""
  group = plan.entry_group
  link_scope = []
  if plan.entry_link_types:
    link_types = ",".join(plan.entry_link_types)
    scopes = ",".join(plan.referenced_entry_scopes)
    link_scope = [
        f"--import-entry-link-types={shlex.quote(link_types)}",
        f"--import-referenced-entry-scopes={shlex.quote(scopes)}",
    ]
  return shell.command_lines(
      f"gcloud dataplex metadata-jobs create {plan.job_id}",
      f"--project={shlex.quote(group.project)}",
      f"--location={shlex.quote(group.location)}",
      "--type=IMPORT",
      "--import-source-storage-uri="
      + shlex.quote(f"gs://{bucket}/{plan.folder}"),
      "--import-entry-sync-mode=FULL",
      "--import-aspect-sync-mode=INCREMENTAL",
      f"--import-entry-groups={shlex.quote(plan.target.entry_group_name)}",
      f"--import-entry-types={shlex.quote(','.join(plan.entry_types))}",
      f"--import-aspect-types={shlex.quote(','.join(plan.aspect_types))}",
      *link_scope,
  )


def status_command(plan: Plan) -> Sequence[str]:
  """Returns the command that shows the state of the import job."""
  group = plan.entry_group
  return shell.command_lines(
      f"gcloud dataplex metadata-jobs describe {plan.job_id}",
      f"--project={shlex.quote(group.project)}",
      f"--location={shlex.quote(group.location)}",
  )


def publish(
    client: gcp.Client,
    plan: Plan,
    bucket: str | None,
    start_import: bool,
    say: Callable[[str], None],
) -> None:
  """Uploads and imports as far as the flags say, and prints the rest.

  For every step that is left out or that fails, the command that does the
  step is printed. The import file has passed every check at this point.

  Args:
    client: Sends the requests.
    plan: What to upload and import.
    bucket: Name of the bucket. None: do not upload.
    start_import: Whether to start the import job after the upload.
    say: Prints one progress line.

  Raises:
    errors.RefusalError: The upload or the start of the job failed.
  """
  if bucket is None:
    say(
        "not uploaded and not imported: no --bucket was given. To import,"
        f" replace {BUCKET_PLACEHOLDER} with your bucket and run:"
    )
    _say_all(say, upload_command(plan, BUCKET_PLACEHOLDER))
    _say_all(say, import_command(plan, BUCKET_PLACEHOLDER))
    return
  object_name = f"{plan.folder}{plan.import_file.name}"
  say(f"uploading the import file to gs://{bucket}/{object_name}")
  try:
    gcp.upload(client, bucket, object_name, plan.import_file)
  except errors.RefusalError:
    say(
        "not uploaded and not imported: the upload failed. The import file"
        " is complete. To upload and import it once the cause is fixed, run:"
    )
    _say_all(say, upload_command(plan, bucket))
    _say_all(say, import_command(plan, bucket))
    raise
  if not start_import:
    say("uploaded and not imported: --no-import was given. To import, run:")
    _say_all(say, import_command(plan, bucket))
    return
  say(f"starting the import job {plan.job_id}")
  try:
    job_name = gcp.create_import_job(
        client, plan.entry_group, plan.job_id, plan.job(bucket)
    )
  except errors.RefusalError:
    say(
        "uploaded; the start of the import job failed. To see whether the"
        " job exists all the same, run:"
    )
    _say_all(say, status_command(plan))
    say("If it does not exist, start it once the cause is fixed with:")
    _say_all(say, import_command(plan, bucket))
    raise
  say("to see the state of the import job, run:")
  _say_all(say, status_command(plan))
  say(
      f"import job started, not finished: {job_name}. Whether it succeeds"
      " shows in its state."
  )


def _say_all(say: Callable[[str], None], lines: Sequence[str]) -> None:
  for line in lines:
    say(line)
