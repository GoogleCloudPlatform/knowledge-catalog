"""Unit and security tests for enrichment.metadata.snapshot."""

import contextlib
import importlib
import importlib.util
import io
import os
import pathlib
import sys
import tempfile
import types
import unittest
from unittest import mock


def _load_snapshot_module():
  try:
    has_dataplex = (
      importlib.util.find_spec('google.cloud.dataplex_v1') is not None
    )
  except ModuleNotFoundError:
    has_dataplex = False

  if not has_dataplex and 'google.cloud.dataplex_v1' not in sys.modules:
    import google
    from google.protobuf import struct_pb2

    cloud_pkg = sys.modules.get('google.cloud')
    if cloud_pkg is None:
      cloud_pkg = types.ModuleType('google.cloud')
      cloud_pkg.__path__ = []
      sys.modules['google.cloud'] = cloud_pkg
      setattr(google, 'cloud', cloud_pkg)

    dataplex_mod = types.ModuleType('google.cloud.dataplex_v1')

    class _CatalogServiceClient:
      def search_entries(self, request=None):
        raise NotImplementedError

      def list_entries(self, request=None):
        raise NotImplementedError

      def get_entry(self, request=None):
        raise NotImplementedError

      def update_entry(self, request=None):
        raise NotImplementedError

    class _EntrySource:
      def __init__(self, location='', resource=''):
        self.location = location
        self.resource = resource

    class _Entry:
      def __init__(self, name='', entry_source=None):
        self.name = name
        self.entry_source = entry_source or _EntrySource()
        # Store the backing proto on a non-_pb attribute so tests catch
        # regressions that bypass dataplex.Entry.pb(...).
        self._proto = struct_pb2.Struct()
        data = {}
        if name:
          data['name'] = name
        if self.entry_source.resource:
          data['entrySource'] = {'resource': self.entry_source.resource}
        self._proto.update(data)

      @classmethod
      def pb(cls, entry):
        return entry._proto

    class _Message(types.SimpleNamespace):
      pass

    dataplex_mod.CatalogServiceClient = _CatalogServiceClient
    dataplex_mod.EntrySource = _EntrySource
    dataplex_mod.Entry = _Entry
    dataplex_mod.SearchEntriesRequest = _Message
    dataplex_mod.SearchEntriesResult = _Message
    dataplex_mod.SearchEntriesResponse = _Message
    dataplex_mod.ListEntriesRequest = _Message
    dataplex_mod.ListEntriesResponse = _Message
    dataplex_mod.GetEntryRequest = _Message
    dataplex_mod.UpdateEntryRequest = _Message

    sys.modules['google.cloud.dataplex_v1'] = dataplex_mod
    setattr(cloud_pkg, 'dataplex_v1', dataplex_mod)

  return importlib.import_module('enrichment.metadata.snapshot')


snapshot = _load_snapshot_module()


SAMPLE_ENTRY_MD = """---
name: projects/my-proj/locations/us/entryGroups/@bigquery/entries/my_table
resource: projects/my-proj/datasets/my_ds/tables/my_table
---
# my-proj.my_ds.my_table
## Overview

Original documentation.
"""


class TestSnapshot(unittest.TestCase):
  def setUp(self):
    self._tmpdir = tempfile.TemporaryDirectory()
    self.root = pathlib.Path(self._tmpdir.name)
    self.snap_dir = self.root / 'snap'
    self.out_dir = self.root / 'out'
    self.snap_dir.mkdir()
    self.out_dir.mkdir()

  def tearDown(self):
    self._tmpdir.cleanup()

  def test_list_entries_returns_markdown_stems(self):
    (self.snap_dir / 'proj.ds.t1.md').write_text(SAMPLE_ENTRY_MD)
    (self.snap_dir / 'proj.ds.t2.md').write_text(SAMPLE_ENTRY_MD)
    (self.snap_dir / 'notes.txt').write_text('ignored')

    self.assertCountEqual(
      snapshot.list_entries(self.snap_dir),
      ['proj.ds.t1', 'proj.ds.t2'],
    )

  def test_update_entry_valid_table_name(self):
    table_name = 'my-proj.my_ds.my_table'
    (self.snap_dir / f'{table_name}.md').write_text(SAMPLE_ENTRY_MD)

    snapshot.update_entry(
      self.snap_dir, self.out_dir, table_name, 'Updated overview.'
    )

    out_path = self.out_dir / f'{table_name}.md'
    self.assertTrue(out_path.exists())
    updated = out_path.read_text()
    self.assertIn('# my-proj.my_ds.my_table', updated)
    self.assertIn('Updated overview.', updated)
    self.assertNotIn('Original documentation.', updated)
    self.assertIn(
      'name: projects/my-proj/locations/us/entryGroups/@bigquery/entries/my_table',
      updated,
    )

  def test_update_entry_in_place(self):
    table_name = 'my-proj.my_ds.my_table'
    entry_path = self.snap_dir / f'{table_name}.md'
    entry_path.write_text(SAMPLE_ENTRY_MD)

    snapshot.update_entry(
      self.snap_dir, self.snap_dir, table_name, 'In-place update.'
    )

    updated = entry_path.read_text()
    self.assertIn('# my-proj.my_ds.my_table', updated)
    self.assertIn('In-place update.', updated)

  def test_show_entry_valid_table_name(self):
    table_name = 'my-proj.my_ds.my_table'
    (self.snap_dir / f'{table_name}.md').write_text(SAMPLE_ENTRY_MD)

    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
      snapshot.show_entry(self.snap_dir, table_name)

    self.assertIn('Original documentation.', buf.getvalue())

  def test_publish_entries_valid_snapshot_uses_entry_pb(self):
    (self.snap_dir / 'my-proj.my_ds.my_table.md').write_text(SAMPLE_ENTRY_MD)
    fake_client = mock.create_autospec(
      snapshot.dataplex.CatalogServiceClient, instance=True
    )

    with (
      mock.patch.object(
        snapshot.dataplex,
        'CatalogServiceClient',
        return_value=fake_client,
      ),
      mock.patch.object(
        snapshot.dataplex.Entry,
        'pb',
        wraps=snapshot.dataplex.Entry.pb,
      ) as mock_entry_pb,
    ):
      snapshot.publish_entries(self.snap_dir)

    mock_entry_pb.assert_called_once()
    fake_client.update_entry.assert_called_once()
    req = fake_client.update_entry.call_args.kwargs['request']
    self.assertEqual(req.aspect_keys, [snapshot.OVERVIEW_ASPECT_KEY])
    published_dict = snapshot.jsonpb.MessageToDict(
      snapshot.dataplex.Entry.pb(req.entry)
    )
    self.assertEqual(
      published_dict['name'],
      'projects/my-proj/locations/us/entryGroups/@bigquery/entries/my_table',
    )
    self.assertEqual(
      published_dict['aspects'][snapshot.OVERVIEW_ASPECT_KEY]['data']['content'],
      'Original documentation.',
    )

  def test_publish_entries_validates_all_files_before_updating_catalog(self):
    # Ensure a valid entry sorting before a symlinked entry is NOT published
    # when a later file in the snapshot directory is invalid.
    (self.snap_dir / 'a_valid.md').write_text(SAMPLE_ENTRY_MD)
    outside = self.root / 'secret.md'
    outside.write_text(SAMPLE_ENTRY_MD)
    (self.snap_dir / 'z_evil.md').symlink_to(outside)

    fake_client = mock.create_autospec(
      snapshot.dataplex.CatalogServiceClient, instance=True
    )
    with mock.patch.object(
      snapshot.dataplex,
      'CatalogServiceClient',
      return_value=fake_client,
    ):
      with self.assertRaisesRegex(
        ValueError, 'table_name must not be a symlink'
      ):
        snapshot.publish_entries(self.snap_dir)
    fake_client.update_entry.assert_not_called()

  def test_dot_md_file_rejected_as_empty_table_name(self):
    (self.snap_dir / '.md').write_text(SAMPLE_ENTRY_MD)

    with self.assertRaisesRegex(ValueError, 'table_name must not be empty'):
      snapshot.list_entries(self.snap_dir)

    fake_client = mock.create_autospec(
      snapshot.dataplex.CatalogServiceClient, instance=True
    )
    with mock.patch.object(
      snapshot.dataplex,
      'CatalogServiceClient',
      return_value=fake_client,
    ):
      with self.assertRaisesRegex(ValueError, 'table_name must not be empty'):
        snapshot.publish_entries(self.snap_dir)
    fake_client.update_entry.assert_not_called()

  def test_safe_table_path_rejects_traversal_payloads(self):
    sibling_dir = self.root / 'snap_evil'
    sibling_dir.mkdir()
    (sibling_dir / 'secret.md').write_text(SAMPLE_ENTRY_MD)

    nested_dir = self.snap_dir / 'nested'
    nested_dir.mkdir()
    (nested_dir / 'inner.md').write_text(SAMPLE_ENTRY_MD)

    cases = [
      ('../secret', 'path separators or traversal segments'),
      ('../../etc/passwd', 'path separators or traversal segments'),
      ('../snap_evil/secret', 'path separators or traversal segments'),
      ('a/../../secret', 'path separators or traversal segments'),
      ('/etc/passwd', 'path separators or traversal segments'),
      (str(self.root / 'secret'), 'path separators or traversal segments'),
      ('..\\secret', 'path separators or traversal segments'),
      ('nested/inner', 'path separators or traversal segments'),
      ('nested\\inner', 'path separators or traversal segments'),
      ('', 'must not be empty'),
      ('.', 'path separators or traversal segments'),
      ('..', 'path separators or traversal segments'),
      ('valid\x00evil', 'must not contain NUL bytes'),
    ]

    for payload, expected_msg in cases:
      with self.subTest(payload=payload):
        with self.assertRaisesRegex(ValueError, expected_msg):
          snapshot._safe_table_path(self.snap_dir, payload)

  def test_update_and_show_entry_block_path_traversal(self):
    outside = self.root / 'secret.md'
    outside.write_text(SAMPLE_ENTRY_MD)

    with self.assertRaisesRegex(
      ValueError, 'path separators or traversal segments'
    ):
      snapshot.update_entry(self.snap_dir, self.out_dir, '../secret', 'PWNED')
    self.assertEqual(outside.read_text(), SAMPLE_ENTRY_MD)

    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
      with self.assertRaisesRegex(
        ValueError, 'path separators or traversal segments'
      ):
        snapshot.show_entry(self.snap_dir, '../secret')
    self.assertEqual(buf.getvalue(), '')

  def test_symlink_escape_is_blocked(self):
    outside = self.root / 'secret.md'
    outside.write_text(SAMPLE_ENTRY_MD)
    (self.snap_dir / 'evil.md').symlink_to(outside)

    valid_snap_dir = self.root / 'valid_snap'
    valid_snap_dir.mkdir()
    (valid_snap_dir / 'evil.md').write_text(SAMPLE_ENTRY_MD)
    (self.out_dir / 'evil.md').symlink_to(outside)

    with self.assertRaisesRegex(ValueError, 'must not be a symlink'):
      snapshot.show_entry(self.snap_dir, 'evil')

    with self.assertRaisesRegex(ValueError, 'must not be a symlink'):
      snapshot.list_entries(self.snap_dir)

    fake_client = mock.create_autospec(
      snapshot.dataplex.CatalogServiceClient, instance=True
    )
    with mock.patch.object(
      snapshot.dataplex,
      'CatalogServiceClient',
      return_value=fake_client,
    ):
      with self.assertRaisesRegex(ValueError, 'must not be a symlink'):
        snapshot.publish_entries(self.snap_dir)
    fake_client.update_entry.assert_not_called()

    with self.assertRaisesRegex(ValueError, 'must not be a symlink'):
      snapshot.update_entry(self.snap_dir, valid_snap_dir, 'evil', 'PWNED')

    with self.assertRaisesRegex(ValueError, 'must not be a symlink'):
      snapshot.update_entry(valid_snap_dir, self.out_dir, 'evil', 'PWNED')
    self.assertEqual(outside.read_text(), SAMPLE_ENTRY_MD)

  def test_dangling_symlink_escape_in_out_dir_is_blocked(self):
    table_name = 'my-proj.my_ds.my_table'
    (self.snap_dir / f'{table_name}.md').write_text(SAMPLE_ENTRY_MD)

    outside_target = self.root / 'pwned.md'
    (self.out_dir / f'{table_name}.md').symlink_to(outside_target)

    with self.assertRaisesRegex(ValueError, 'must not be a symlink'):
      snapshot.update_entry(self.snap_dir, self.out_dir, table_name, 'PWNED')
    self.assertFalse(outside_target.exists())

  def test_intra_directory_and_circular_symlinks_are_blocked(self):
    target = self.snap_dir / 'proj.ds.other.md'
    target.write_text(SAMPLE_ENTRY_MD)
    (self.snap_dir / 'proj.ds.alias.md').symlink_to(target)
    (self.snap_dir / 'proj.ds.loop.md').symlink_to(
      self.snap_dir / 'proj.ds.loop.md'
    )

    for symlink_stem in ('proj.ds.alias', 'proj.ds.loop'):
      with self.subTest(symlink_stem=symlink_stem):
        with self.assertRaisesRegex(ValueError, 'must not be a symlink'):
          snapshot.show_entry(self.snap_dir, symlink_stem)

    with self.assertRaisesRegex(ValueError, 'must not be a symlink'):
      snapshot.list_entries(self.snap_dir)

  @unittest.skipUnless(
    hasattr(os, 'O_NOFOLLOW') and os.open in os.supports_dir_fd,
    'O_NOFOLLOW with dir_fd is required for TOCTOU symlink defense',
  )
  def test_toctou_symlink_swap_rejected_by_o_nofollow(self):
    table_name = 'my-proj.my_ds.my_table'
    outside = self.root / 'secret.md'
    outside.write_text(SAMPLE_ENTRY_MD)

    # Simulate a symlink swapped into place right after _safe_table_path passes.
    entry_link = self.snap_dir / f'{table_name}.md'
    entry_link.symlink_to(outside)
    with mock.patch.object(
      snapshot, '_safe_table_path', return_value=entry_link
    ):
      with self.assertRaisesRegex(ValueError, 'must not be a symlink'):
        snapshot._read_entry_text(self.snap_dir, table_name)
      with self.assertRaisesRegex(ValueError, 'must not be a symlink'):
        snapshot._write_entry_text(self.snap_dir, table_name, 'PWNED')
    self.assertEqual(outside.read_text(), SAMPLE_ENTRY_MD)

  def test_download_entries_rejects_traversal_resource_name(self):
    fake_client = mock.create_autospec(
      snapshot.dataplex.CatalogServiceClient, instance=True
    )
    dataset_entry = snapshot.dataplex.Entry(
      name='projects/proj/locations/us/entryGroups/@bigquery/entries/ds',
      entry_source=snapshot.dataplex.EntrySource(location='us'),
    )
    fake_client.search_entries.return_value = (
      snapshot.dataplex.SearchEntriesResponse(
        results=[
          snapshot.dataplex.SearchEntriesResult(dataplex_entry=dataset_entry)
        ]
      )
    )
    malicious_entry = snapshot.dataplex.Entry(
      name='projects/proj/locations/us/entryGroups/@bigquery/entries/tbl',
      entry_source=snapshot.dataplex.EntrySource(
        resource='projects/proj/datasets/ds/tables/..\\outside'
      ),
    )
    fake_client.list_entries.return_value = (
      snapshot.dataplex.ListEntriesResponse(entries=[malicious_entry])
    )
    fake_client.get_entry.return_value = malicious_entry

    with mock.patch.object(
      snapshot.dataplex,
      'CatalogServiceClient',
      return_value=fake_client,
    ):
      with self.assertRaisesRegex(
        ValueError, 'path separators or traversal segments'
      ):
        snapshot.download_entries(self.snap_dir, 'proj.ds')


if __name__ == '__main__':
  unittest.main()
