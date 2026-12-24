# Catalog metadata snapshot
#

import errno
import os
import pathlib
import typing as t

import google.cloud.dataplex_v1 as dataplex
import google.protobuf.field_mask_pb2 as field_mask_pb2
import google.protobuf.json_format as jsonpb

import enrichment.util.markdown as markdown


OVERVIEW_ASPECT_RESOURCE = 'projects/dataplex-types/locations/global/aspectTypes/overview'
OVERVIEW_ASPECT_KEY = '655216118709.global.overview'


def _entry_to_md(entry: t.Dict[str, t.Any]) -> t.Tuple[str, str]:
  table_name_parts = entry['entrySource']['resource'].split('/')
  table_name = f'{table_name_parts[1]}.{table_name_parts[3]}.{table_name_parts[5]}'

  aspects = entry.get('aspects', {})
  overview = aspects.get(OVERVIEW_ASPECT_KEY, {}).get('data', {})

  md = [
    f'---',
    f'name: {entry["name"]}',
    f'resource: {entry["entrySource"]["resource"]}',
    f'---',
    f'# {table_name}',
    f'## Overview\n',
    overview.get('content', '')
  ]

  return table_name, '\n'.join(md)


def _md_to_entry(md: str) -> t.Dict[str, t.Any]:
  frontmatter, body = markdown.parse(md)

  overview = ''
  if '## Overview' in body:
    overview = body.split('## Overview', 1)[1].strip()

  return {
    'name': frontmatter['name'],
    'aspects': {
      OVERVIEW_ASPECT_KEY: {
        'aspectType': OVERVIEW_ASPECT_RESOURCE,
        'data': {
          'content': overview,
          'contentType': 'MARKDOWN'
        }
      }
    },
    'entrySource': {
      'resource': frontmatter['resource']
    }
  }


def _snapshot_table_name(table_path: pathlib.Path) -> str:
  """Extracts the table stem from a `*.md` snapshot filename."""
  # Use removesuffix rather than .stem so a literal '.md' filename yields ''
  # instead of '.md' (which would otherwise probe '.md.md').
  return table_path.name.removesuffix('.md')


def _safe_table_path(base: pathlib.Path, table_name: str) -> pathlib.Path:
  """Resolves `<base>/<table_name>.md` and verifies directory containment.

  Args:
    base: Snapshot directory expected to contain the entry Markdown file.
    table_name: Flat table identifier stem (`<project>.<dataset>.<table>`).

  Returns:
    The resolved path to `<table_name>.md` directly inside `base`.

  Raises:
    ValueError: If `table_name` is empty, contains NUL bytes, contains path
      separators or traversal segments (`.` / `..`), refers to a symlink, or
      resolves outside `base`.
  """
  if not table_name:
    raise ValueError(f'table_name must not be empty: {table_name!r}')
  if '\x00' in table_name:
    raise ValueError(f'table_name must not contain NUL bytes: {table_name!r}')
  if table_name in {'.', '..'} or '/' in table_name or '\\' in table_name:
    raise ValueError(
      'table_name must not contain path separators or traversal segments: '
      f'{table_name!r}'
    )
  resolved_base = base.resolve()
  candidate = resolved_base / f'{table_name}.md'
  if candidate.is_symlink():
    raise ValueError(f'table_name must not be a symlink: {table_name!r}')
  if candidate.resolve() != candidate:
    raise ValueError(
      f'table_name resolves outside snapshot directory: {table_name!r}'
    )
  return candidate


def _open_snapshot_dir_fd(base: pathlib.Path) -> int:
  """Opens the resolved snapshot directory as an fd without following symlinks."""
  flags = os.O_RDONLY
  if hasattr(os, 'O_DIRECTORY'):
    flags |= os.O_DIRECTORY
  if hasattr(os, 'O_NOFOLLOW'):
    flags |= os.O_NOFOLLOW
  return os.open(base.resolve(), flags)


def _read_entry_text(base: pathlib.Path, table_name: str) -> str:
  """Reads `<base>/<table_name>.md` safely without following symlinks."""
  table_path = _safe_table_path(base, table_name)
  if hasattr(os, 'O_NOFOLLOW') and os.open in os.supports_dir_fd:
    dir_fd = _open_snapshot_dir_fd(base)
    try:
      fd = os.open(
        table_path.name,
        os.O_RDONLY | os.O_NOFOLLOW,
        dir_fd=dir_fd,
      )
    except OSError as exc:
      if exc.errno == errno.ELOOP:
        raise ValueError(
          f'table_name must not be a symlink: {table_name!r}'
        ) from exc
      raise
    finally:
      os.close(dir_fd)
    with os.fdopen(fd, 'r', encoding='utf-8') as f:
      return f.read()
  return table_path.read_text(encoding='utf-8')


def _write_entry_text(
  base: pathlib.Path, table_name: str, content: str
) -> None:
  """Writes `<base>/<table_name>.md` safely without following symlinks."""
  table_path = _safe_table_path(base, table_name)
  if hasattr(os, 'O_NOFOLLOW') and os.open in os.supports_dir_fd:
    dir_fd = _open_snapshot_dir_fd(base)
    try:
      fd = os.open(
        table_path.name,
        os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW,
        0o666,
        dir_fd=dir_fd,
      )
    except OSError as exc:
      if exc.errno == errno.ELOOP:
        raise ValueError(
          f'table_name must not be a symlink: {table_name!r}'
        ) from exc
      raise
    finally:
      os.close(dir_fd)
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
      f.write(content)
    return
  table_path.write_text(content, encoding='utf-8')


def download_entries(dir: pathlib.Path, dataset: str):
  project_id, dataset_id = dataset.split('.')
  dataset_entry = None
  location_id = ''

  catalog = dataplex.CatalogServiceClient()

  search_entries_response = catalog.search_entries(
    request=dataplex.SearchEntriesRequest(
      name=f'projects/{project_id}/locations/global',
      scope=f'projects/{project_id}',
      query=f'type=dataset name={dataset_id}',
      page_size=1,
      semantic_search=True,
    )
  )
  for result in search_entries_response.results:
    dataset_entry = result.dataplex_entry
    location_id = dataset_entry.entry_source.location

  entry_filter = f'parent_entry="{dataset_entry.name}"'
  entry_group = f'projects/{project_id}/locations/{location_id}/entryGroups/@bigquery'

  list_entries_response = catalog.list_entries(
    request=dataplex.ListEntriesRequest(
      parent=entry_group,
      filter=entry_filter,
    )
  )

  for entry in list_entries_response.entries:
    entry = catalog.get_entry(
      request=dataplex.GetEntryRequest(
        name=entry.name,
        view='CUSTOM',
        aspect_types=[
          OVERVIEW_ASPECT_RESOURCE,
        ],
      )
    )

    table_name, entry_markdown = _entry_to_md(
      jsonpb.MessageToDict(dataplex.Entry.pb(entry))
    )
    _write_entry_text(dir, table_name, entry_markdown)
    print(f'Downloaded {table_name}')


def publish_entries(dir: pathlib.Path):
  # Validate and read all snapshot files before issuing any Catalog updates so
  # an invalid or symlinked file never leaves a partially published snapshot.
  entries_to_publish = []
  for table_path in sorted(dir.glob('*.md')):
    table_name = _snapshot_table_name(table_path)
    entry_data = _md_to_entry(_read_entry_text(dir, table_name))
    entries_to_publish.append((table_name, entry_data))

  catalog = dataplex.CatalogServiceClient()
  for table_name, entry_data in entries_to_publish:
    updated_entry = dataplex.Entry()
    jsonpb.ParseDict(
      entry_data,
      dataplex.Entry.pb(updated_entry),
      ignore_unknown_fields=True,
    )

    catalog.update_entry(
      request=dataplex.UpdateEntryRequest(
        entry=updated_entry,
        update_mask=field_mask_pb2.FieldMask(paths=['aspects']),
        aspect_keys=[OVERVIEW_ASPECT_KEY],
      )
    )

    print(f'Published {table_name}')


def list_entries(dir: pathlib.Path):
  return [
    _snapshot_table_name(_safe_table_path(dir, _snapshot_table_name(table_path)))
    for table_path in dir.glob('*.md')
  ]


def update_entry(dir: pathlib.Path, out_dir: pathlib.Path, table_name: str, content: str):
  entry_data = _md_to_entry(_read_entry_text(dir, table_name))
  entry_data['aspects'][OVERVIEW_ASPECT_KEY]['data']['content'] = content

  _, entry_markdown = _entry_to_md(entry_data)
  _write_entry_text(out_dir, table_name, entry_markdown)


def show_entry(dir: pathlib.Path, table_name: str):
  print(_read_entry_text(dir, table_name))
