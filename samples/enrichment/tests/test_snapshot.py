"""Unit and security tests for enrichment.metadata.snapshot."""

import contextlib
import importlib
import importlib.util
import io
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
        self._pb = struct_pb2.Struct()
        data = {}
        if name:
          data['name'] = name
        if self.entry_source.resource:
          data['entrySource'] = {'resource': self.entry_source.resource}
        self._pb.update(data)

      @classmethod
      def pb(cls, entry):
        return entry._pb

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
resource: //bigquery.googleapis.com/projects/my-proj/datasets/my_ds/tables/my_table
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

    self.assertIn('In-place update.', entry_path.read_text())

  def test_show_entry_valid_table_name(self):
    table_name = 'my-proj.my_ds.my_table'
    (self.snap_dir / f'{table_name}.md').write_text(SAMPLE_ENTRY_MD)

    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
      snapshot.show_entry(self.snap_dir, table_name)

    self.assertIn('Original documentation.', buf.getvalue())

  def test_safe_table_path_rejects_traversal_payloads(self):
    sibling_dir = self.root / 'snap_evil'
    sibling_dir.mkdir()
    (sibling_dir / 'secret.md').write_text(SAMPLE_ENTRY_MD)

    nested_dir = self.snap_dir / 'nested'
    nested_dir.mkdir()
    (nested_dir / 'inner.md').write_text(SAMPLE_ENTRY_MD)

    payloads = [
      '../secret',
      '../../etc/passwd',
      '../snap_evil/secret',
      'a/../../secret',
      '/etc/passwd',
      str(self.root / 'secret'),
      '..\\secret',
      'nested/inner',
      'nested\\inner',
      '',
      '.',
      '..',
      'valid\x00evil',
    ]

    for payload in payloads:
      with self.subTest(payload=payload):
        with self.assertRaisesRegex(
          ValueError, 'table_name resolves outside snapshot directory'
        ):
          snapshot._safe_table_path(self.snap_dir, payload)

  def test_update_and_show_entry_block_path_traversal(self):
    outside = self.root / 'secret.md'
    outside.write_text(SAMPLE_ENTRY_MD)

    with self.assertRaisesRegex(
      ValueError, 'table_name resolves outside snapshot directory'
    ):
      snapshot.update_entry(self.snap_dir, self.out_dir, '../secret', 'PWNED')
    self.assertEqual(outside.read_text(), SAMPLE_ENTRY_MD)

    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
      with self.assertRaisesRegex(
        ValueError, 'table_name resolves outside snapshot directory'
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

    with self.assertRaisesRegex(
      ValueError, 'table_name resolves outside snapshot directory'
    ):
      snapshot.show_entry(self.snap_dir, 'evil')

    with self.assertRaisesRegex(
      ValueError, 'table_name resolves outside snapshot directory'
    ):
      snapshot.list_entries(self.snap_dir)

    fake_client = mock.create_autospec(
      snapshot.dataplex.CatalogServiceClient, instance=True
    )
    with mock.patch.object(
      snapshot.dataplex,
      'CatalogServiceClient',
      return_value=fake_client,
    ):
      with self.assertRaisesRegex(
        ValueError, 'table_name resolves outside snapshot directory'
      ):
        snapshot.publish_entries(self.snap_dir)
    fake_client.update_entry.assert_not_called()

    with self.assertRaisesRegex(
      ValueError, 'table_name resolves outside snapshot directory'
    ):
      snapshot.update_entry(self.snap_dir, valid_snap_dir, 'evil', 'PWNED')

    with self.assertRaisesRegex(
      ValueError, 'table_name resolves outside snapshot directory'
    ):
      snapshot.update_entry(valid_snap_dir, self.out_dir, 'evil', 'PWNED')
    self.assertEqual(outside.read_text(), SAMPLE_ENTRY_MD)

  def test_dangling_symlink_escape_in_out_dir_is_blocked(self):
    table_name = 'my-proj.my_ds.my_table'
    (self.snap_dir / f'{table_name}.md').write_text(SAMPLE_ENTRY_MD)

    outside_target = self.root / 'pwned.md'
    (self.out_dir / f'{table_name}.md').symlink_to(outside_target)

    with self.assertRaisesRegex(
      ValueError, 'table_name resolves outside snapshot directory'
    ):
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
        with self.assertRaisesRegex(
          ValueError, 'table_name resolves outside snapshot directory'
        ):
          snapshot.show_entry(self.snap_dir, symlink_stem)

    with self.assertRaisesRegex(
      ValueError, 'table_name resolves outside snapshot directory'
    ):
      snapshot.list_entries(self.snap_dir)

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
        ValueError, 'table_name resolves outside snapshot directory'
      ):
        snapshot.download_entries(self.snap_dir, 'proj.ds')


if __name__ == '__main__':
  unittest.main()
