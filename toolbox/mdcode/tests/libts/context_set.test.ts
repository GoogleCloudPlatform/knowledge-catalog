// Tests for the context set's display name and description in the workspace's
// metadata file (src/libts/context_set.ts): which file each scope takes, what
// the file may hold, how its keys are compared with the entry group, and how
// pull and push move them.

import {afterEach, beforeEach, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {CONTEXT_SET_FILE, ContextSetMetadata, contextSetOf, describeChanged, ENTRY_GROUP_FILE, loadMetadataFile, MAX_DESCRIPTION_LENGTH, MAX_DISPLAY_NAME_LENGTH, MetadataFile, metadataErrors, metadataFileName, metadataOfEntryGroup, metadataUpdate, pullContextSetMetadata, pullWorkspaceMetadata, pushContextSetMetadata, pushWorkspaceMetadata, removeReplacedMetadataFiles, writeMetadataFile} from '../../src/libts/context_set';
import {CatalogClient} from '../../src/libts/gcp/dataplex';
import * as yamlUpdate from '../../src/libts/semantic/yaml_update';

const REF = {project: 'p', location: 'us', entryGroup: 'sales'};

let dir = '';
let filePath = '';

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-context-set-'));
  filePath = path.join(dir, ENTRY_GROUP_FILE);
});

afterEach(() => {
  fs.rmSync(dir, {recursive: true, force: true});
  mock.restore();
});


// A catalog client that answers getEntryGroup with `group` and records each
// update. `updateStatus` and `opError` make the update fail.
function fakeCatalog(
    group: Record<string, unknown>|undefined,
    opts: {getStatus?: number; updateStatus?: number; opError?: string} = {}) {
  const updates: Array<{patch: unknown; mask: unknown}> = [];
  const catalog = {
    async getEntryGroup() {
      const status = opts.getStatus ?? 200;
      return status === 200 ? {status, result: group} :
                              {status, message: 'denied'};
    },
    async updateEntryGroup(
        _p: string, _l: string, _g: string, patch: unknown, mask: unknown) {
      updates.push({patch, mask});
      const status = opts.updateStatus ?? 200;
      return status === 200 ?
          {status, result: {name: 'projects/p/locations/us/operations/op'}} :
          {status, message: 'permission denied'};
    },
    async awaitOperation(_op: unknown, what: string) {
      return opts.opError && `${what}: ${opts.opError}`;
    },
  };
  return {catalog: catalog as unknown as CatalogClient, updates};
}


// An entry-group scope's metadata file that holds `metadata`, as read.
function fileWith(metadata: ContextSetMetadata): MetadataFile {
  return {name: ENTRY_GROUP_FILE, path: filePath, subject: 'entry group', metadata};
}

// The entry-group scope's metadata file in the test directory, as read.
function load(scopeType = 'entryGroup'): MetadataFile {
  const {file, error} = loadMetadataFile(dir, scopeType);
  if (error || !file) throw new Error(error ?? 'no metadata file');
  return file;
}


describe('which scopes take a metadata file, and its name', () => {
  // A source of scope type `type` and name `name`, as catalog.yaml names it.
  const source = (type: string, name: string) => ({type, name}) as any;

  test('a context-set scope takes context-set.yaml', () => {
    expect(metadataFileName('context-set')).toBe(CONTEXT_SET_FILE);
  });

  test('the other entry-group scopes take entrygroup.yaml', () => {
    for (const type of ['entryGroup', 'kb', 'semantic-model']) {
      expect(metadataFileName(type)).toBe(ENTRY_GROUP_FILE);
    }
  });

  test('a BigQuery dataset scope takes none', () => {
    expect(metadataFileName('bq-dataset')).toBeUndefined();
    expect(contextSetOf(source('bq-dataset', 'p.d'))).toBeUndefined();
  });

  test('entry group, knowledge base and semantic-model scopes', () => {
    expect(contextSetOf(source('entryGroup', 'p.us.sales')))
        .toEqual(expect.objectContaining(REF));
    expect(contextSetOf(source('kb', 'p.us.sales')))
        .toEqual(expect.objectContaining(REF));
    expect(contextSetOf(source('semantic-model', 'p.us.sales')))
        .toEqual(expect.objectContaining(REF));
  });

  test('a source that names its entry group is used as it is', () => {
    // A semantic-model scope may have more than three parts.
    expect(contextSetOf({
      type: 'semantic-model',
      name: 'p.us.sales.v2',
      project: 'p',
      location: 'us',
      entryGroup: 'sales',
    } as any)).toEqual(REF);
  });
});


describe('loading the metadata file', () => {
  test('a missing file holds no keys', () => {
    expect(load()).toEqual(fileWith({}));
  });

  test('an empty file, or one with only comments, holds no keys', () => {
    fs.writeFileSync(filePath, '');
    expect(load().metadata).toEqual({});
    fs.writeFileSync(filePath, '# Nothing yet.\n');
    expect(load().metadata).toEqual({});
  });

  test('reads both keys', () => {
    fs.writeFileSync(filePath, 'displayName: Sales\ndescription: Orders.\n');
    expect(load().metadata)
        .toEqual({displayName: 'Sales', description: 'Orders.'});
  });

  test('a key with no value is not managed', () => {
    fs.writeFileSync(filePath, 'displayName: ~\ndescription:\n');
    expect(load().metadata).toEqual({});
  });

  test('a context-set scope reads context-set.yaml', () => {
    fs.writeFileSync(
        path.join(dir, CONTEXT_SET_FILE), 'description: The combined set.\n');
    expect(load('context-set')).toEqual({
      name: CONTEXT_SET_FILE,
      path: path.join(dir, CONTEXT_SET_FILE),
      subject: 'context set',
      metadata: {description: 'The combined set.'},
    });
  });

  test('a key the file does not take is an error', () => {
    fs.writeFileSync(filePath, 'description: d\nlabels:\n  team: sales\n');
    expect(loadMetadataFile(dir, 'entryGroup')).toEqual({
      error: 'entrygroup.yaml: key \'labels\' is not supported; it takes only ' +
          '\'displayName\' and \'description\'.',
    });
  });

  test('a value that is not text is an error', () => {
    fs.writeFileSync(filePath, 'displayName: [Sales]\n');
    expect(loadMetadataFile(dir, 'entryGroup'))
        .toEqual({error: 'entrygroup.yaml: \'displayName\' must be text.'});
  });

  test('a file that is not a mapping is an error', () => {
    fs.writeFileSync(filePath, '- Sales\n');
    expect(loadMetadataFile(dir, 'entryGroup').error)
        .toBe(
            'entrygroup.yaml: the file must be a mapping; it takes only ' +
            '\'displayName\' and \'description\'.');
  });

  test('a file that does not parse is an error naming it', () => {
    fs.writeFileSync(filePath, 'description: "unclosed\n');
    expect(loadMetadataFile(dir, 'entryGroup').error)
        .toStartWith('entrygroup.yaml: ');
  });

  test('a file under the other scope\'s name is an error', () => {
    fs.writeFileSync(path.join(dir, ENTRY_GROUP_FILE), 'description: d\n');
    expect(loadMetadataFile(dir, 'context-set')).toEqual({
      error: 'entrygroup.yaml: a \'context-set\' scope keeps its display ' +
          'name and description in context-set.yaml; rename entrygroup.yaml ' +
          'to context-set.yaml.',
    });
  });

  test('a BigQuery dataset scope refuses a metadata file', () => {
    fs.writeFileSync(path.join(dir, ENTRY_GROUP_FILE), 'description: d\n');
    expect(loadMetadataFile(dir, 'bq-dataset')).toEqual({
      error: 'entrygroup.yaml: a \'bq-dataset\' scope has no entry group, so ' +
          'it takes no display name or description; remove entrygroup.yaml.',
    });
  });

  test('a BigQuery dataset scope without one has no file', () => {
    expect(loadMetadataFile(dir, 'bq-dataset')).toEqual({});
  });

  test('both files present says to merge, not rename', () => {
    fs.writeFileSync(path.join(dir, ENTRY_GROUP_FILE), 'description: d\n');
    fs.writeFileSync(path.join(dir, CONTEXT_SET_FILE), 'displayName: S\n');
    expect(loadMetadataFile(dir, 'context-set').error)
        .toBe(
            'entrygroup.yaml: a \'context-set\' scope keeps its display name ' +
            'and description in context-set.yaml; move its values into ' +
            'context-set.yaml and remove entrygroup.yaml.');
  });

  test('several keys the file does not take are named together', () => {
    fs.writeFileSync(filePath, 'labels: {}\nowner: me\n');
    expect(loadMetadataFile(dir, 'entryGroup').error)
        .toBe(
            'entrygroup.yaml: keys \'labels\', \'owner\' are not supported; ' +
            'it takes only \'displayName\' and \'description\'.');
  });

  test('a number or boolean says to quote it', () => {
    fs.writeFileSync(filePath, 'displayName: 2024\n');
    expect(loadMetadataFile(dir, 'entryGroup').error)
        .toBe(
            'entrygroup.yaml: \'displayName\' must be text; write it in ' +
            'quotes, as in displayName: "2024".');
  });

  test('the quote hint gives the value as written, not as YAML read it', () => {
    for (const written of ['2.10', '1.0', '007', 'true']) {
      fs.writeFileSync(filePath, `displayName: ${written}   # a version\n`);
      expect(loadMetadataFile(dir, 'entryGroup').error)
          .toEndWith(`as in displayName: "${written}".`);
    }
  });

  test('a scope type that starts with a vowel takes "an"', () => {
    fs.writeFileSync(path.join(dir, CONTEXT_SET_FILE), 'description: d\n');
    expect(loadMetadataFile(dir, 'entryGroup').error)
        .toBe(
            'context-set.yaml: an \'entryGroup\' scope keeps its display ' +
            'name and description in entrygroup.yaml; rename context-set.yaml ' +
            'to entrygroup.yaml.');
  });

  test('YAML errors name the file and give the line', () => {
    fs.writeFileSync(filePath, 'description: *x\n');
    expect(loadMetadataFile(dir, 'entryGroup').error)
        .toStartWith('entrygroup.yaml: ');
    fs.writeFileSync(filePath, 'displayName: S\ndescription: "unclosed\n');
    expect(loadMetadataFile(dir, 'entryGroup').error)
        .toContain('line 2');
  });
});


describe('comparing with the entry group', () => {
  test('only a key the workspace holds, and that differs, is updated', () => {
    expect(metadataUpdate({}, {description: 'remote'})).toBeUndefined();
    expect(metadataUpdate({description: 'same'}, {description: 'same'}))
        .toBeUndefined();
    expect(metadataUpdate(
               {displayName: 'Sales', description: 'new'},
               {displayName: 'Sales', description: 'old'}))
        .toEqual({patch: {description: 'new'}, updateMask: ['description']});
  });

  test('an empty value clears a set one, and matches an unset one', () => {
    expect(metadataUpdate({description: ''}, {description: 'old'}))
        .toEqual({patch: {description: ''}, updateMask: ['description']});
    expect(metadataUpdate({description: ''}, {})).toBeUndefined();
  });

  test('an entry group\'s empty or missing values are left out', () => {
    expect(metadataOfEntryGroup(
               {name: 'n', displayName: '', description: 'd', type: 'x'}))
        .toEqual({description: 'd'});
    expect(metadataOfEntryGroup(undefined)).toEqual({});
  });

  test('values longer than Knowledge Catalog allows are errors', () => {
    const file = fileWith;
    expect(metadataErrors(file({
      displayName: 'n'.repeat(MAX_DISPLAY_NAME_LENGTH),
      description: 'd'.repeat(MAX_DESCRIPTION_LENGTH),
    }))).toEqual([]);
    expect(metadataErrors(file({
      displayName: 'n'.repeat(MAX_DISPLAY_NAME_LENGTH + 1),
      description: 'd'.repeat(MAX_DESCRIPTION_LENGTH + 1),
    }))).toEqual([
      'entrygroup.yaml: the entry group\'s display name is 257 characters ' +
          'long; Knowledge Catalog allows at most 256.',
      'entrygroup.yaml: the entry group\'s description is 1025 characters ' +
          'long; Knowledge Catalog allows at most 1024.',
    ]);
  });
});


describe('writing the metadata file', () => {
  test('creates a missing file with the keys in block style', () => {
    expect(writeMetadataFile(
               load(), {displayName: 'Sales', description: 'Line one\nline two'}))
        .toEqual({changed: ['displayName', 'description']});
    expect(fs.readFileSync(filePath, 'utf8'))
        .toBe('displayName: Sales\ndescription: |-\n  Line one\n  line two\n');
  });

  test('creates no file when there is nothing to put in it', () => {
    expect(writeMetadataFile(load(), {})).toEqual({changed: []});
    expect(fs.existsSync(filePath)).toBe(false);
  });

  test('keeps a comment-only file\'s comments above the keys it adds', () => {
    fs.writeFileSync(filePath, '# Owned by the sales team.');
    writeMetadataFile(load(), {description: 'Orders.'});
    expect(fs.readFileSync(filePath, 'utf8'))
        .toBe('# Owned by the sales team.\ndescription: Orders.\n');
  });

  test('sets the keys and keeps every comment', () => {
    fs.writeFileSync(
        filePath,
        '# The sales context set.\ndisplayName: Old   # shown in Studio\n');
    expect(writeMetadataFile(
               load(), {displayName: 'Sales', description: 'Orders.'}))
        .toEqual({changed: ['displayName', 'description']});
    const text = fs.readFileSync(filePath, 'utf8');
    expect(text).toStartWith('# The sales context set.\n');
    expect(text).toContain('# shown in Studio');
    expect(load().metadata)
        .toEqual({displayName: 'Sales', description: 'Orders.'});
  });

  test('removes a key the entry group does not set', () => {
    fs.writeFileSync(filePath, 'displayName: Sales\ndescription: old\n');
    expect(writeMetadataFile(load(), {displayName: 'Sales'}))
        .toEqual({changed: ['description']});
    expect(fs.readFileSync(filePath, 'utf8')).toBe('displayName: Sales\n');
  });

  test('removing the last key leaves only the file\'s comments', () => {
    fs.writeFileSync(filePath, '# Owned by sales.\r\ndescription: old\r\n');
    expect(writeMetadataFile(load(), {})).toEqual({changed: ['description']});
    expect(fs.readFileSync(filePath, 'utf8')).toBe('# Owned by sales.\r\n');
    expect(load().metadata).toEqual({});
  });

  test('leaves the file untouched when nothing changes', () => {
    const text = 'description:   "same"   # quoted\n';
    fs.writeFileSync(filePath, text);
    expect(writeMetadataFile(load(), {description: 'same'})).toEqual({changed: []});
    expect(fs.readFileSync(filePath, 'utf8')).toBe(text);
  });

  test('keeps CRLF line endings', () => {
    fs.writeFileSync(filePath, '# Sales.\r\ndisplayName: Sales\r\n');
    writeMetadataFile(load(), {displayName: 'Sales', description: 'Orders.'});
    const text = fs.readFileSync(filePath, 'utf8');
    expect(text).toStartWith('# Sales.\r\ndisplayName: Sales\r\n');
    expect(text.replace(/\r\n/g, '')).not.toContain('\n');
  });

  test('keeps a byte order mark outside the keys it adds', () => {
    fs.writeFileSync(filePath, '\uFEFFdisplayName: Sales\n');
    writeMetadataFile(load(), {displayName: 'Sales', description: 'Orders.'});
    expect(fs.readFileSync(filePath, 'utf8'))
        .toBe('\uFEFFdisplayName: Sales\ndescription: Orders.\n');
    expect(load().metadata)
        .toEqual({displayName: 'Sales', description: 'Orders.'});
  });

  test('an empty value is kept while the entry group sets none', () => {
    const text = 'description: ""\n';
    fs.writeFileSync(filePath, text);
    expect(writeMetadataFile(load(), {})).toEqual({changed: []});
    expect(fs.readFileSync(filePath, 'utf8')).toBe(text);
  });

  test('an empty value is kept when the other key changes', () => {
    fs.writeFileSync(filePath, 'displayName: Old\ndescription: ""\n');
    expect(writeMetadataFile(load(), {displayName: 'New'}))
        .toEqual({changed: ['displayName']});
    expect(load().metadata).toEqual({displayName: 'New', description: ''});
  });

  test('keeps a multi-line description', () => {
    fs.writeFileSync(filePath, 'displayName: Sales\n');
    const description = 'Semantic model `sales`:\norders and refunds.';
    writeMetadataFile(load(), {displayName: 'Sales', description});
    expect(load().metadata).toEqual({displayName: 'Sales', description});
  });

  test('a file holding an empty document keeps its comments, not the document',
       () => {
         fs.writeFileSync(filePath, '# Sales.\n~\n');
         writeMetadataFile(load(), {description: 'Orders.'});
         expect(fs.readFileSync(filePath, 'utf8'))
             .toBe('# Sales.\ndescription: Orders.\n');
         fs.writeFileSync(filePath, '# Sales.\n...\n');
         writeMetadataFile(load(), {description: 'Orders.'});
         expect(fs.readFileSync(filePath, 'utf8'))
             .toBe('# Sales.\ndescription: Orders.\n');
       });

  test('a new file reads back every value as written', () => {
    const values = {displayName: 'Sales', description: ' \n'};
    expect(writeMetadataFile(load(), values))
        .toEqual({changed: ['displayName', 'description']});
    expect(load().metadata).toEqual(values);
  });

  test('a write that would not read back leaves the file and says so', () => {
    const text = 'displayName: Sales\n';
    fs.writeFileSync(filePath, text);
    spyOn(yamlUpdate, 'updateText').mockReturnValue('displayName: Other\n');
    expect(writeMetadataFile(load(), {displayName: 'Shop'})).toEqual({
      changed: [],
      error: 'entrygroup.yaml: could not write the entry group\'s display ' +
          'name so that the file reads back the same; set it by hand.',
    });
    expect(fs.readFileSync(filePath, 'utf8')).toBe(text);
  });

  test('a comment-only CRLF file keeps CRLF for the keys it adds', () => {
    fs.writeFileSync(filePath, '# Sales.\r\n');
    writeMetadataFile(load(), {displayName: 'Sales', description: 'a\nb'});
    const text = fs.readFileSync(filePath, 'utf8');
    expect(text).toStartWith('# Sales.\r\n');
    expect(text.replace(/\r\n/g, '')).not.toContain('\n');
    expect(load().metadata).toEqual({displayName: 'Sales', description: 'a\nb'});
  });
});


describe('pullContextSetMetadata', () => {
  test('writes the entry group\'s values to the metadata file', async () => {
    const {catalog} =
        fakeCatalog({name: 'n', displayName: 'Sales', description: 'Orders.'});
    expect(await pullContextSetMetadata(catalog, REF, load()))
        .toEqual({changed: ['displayName', 'description']});
    expect(load().metadata)
        .toEqual({displayName: 'Sales', description: 'Orders.'});
  });

  test('a dry run reports what would change and writes nothing', async () => {
    const text = 'description: local\n';
    fs.writeFileSync(filePath, text);
    const {catalog} = fakeCatalog({name: 'n', description: 'remote'});
    expect(await pullContextSetMetadata(catalog, REF, load(), {dryRun: true}))
        .toEqual({changed: ['description']});
    expect(fs.readFileSync(filePath, 'utf8')).toBe(text);
  });

  test('a failed read is an error and writes nothing', async () => {
    const {catalog} = fakeCatalog(undefined, {getStatus: 403});
    expect(await pullContextSetMetadata(catalog, REF, load())).toEqual({
      changed: [],
      error: 'reading entry group \'p.us.sales\': denied',
    });
    expect(fs.existsSync(filePath)).toBe(false);
  });
});


describe('pullWorkspaceMetadata', () => {
  test('reports what it wrote, naming the file', async () => {
    const {catalog} = fakeCatalog({name: 'n', description: 'Orders.'});
    expect(await pullWorkspaceMetadata(catalog, REF, load('context-set')))
        .toEqual({
          report: 'Updated the context set\'s description in context-set.yaml.',
        });
    expect(fs.readFileSync(path.join(dir, CONTEXT_SET_FILE), 'utf8'))
        .toBe('description: Orders.\n');
  });

  test('a dry run says what it would write', async () => {
    const {catalog} = fakeCatalog({name: 'n', displayName: 'Sales'});
    expect(await pullWorkspaceMetadata(catalog, REF, load(), {dryRun: true}))
        .toEqual({
          report: 'Would update the entry group\'s display name in ' +
              'entrygroup.yaml.',
        });
    expect(fs.existsSync(filePath)).toBe(false);
  });

  test('nothing to change reports nothing', async () => {
    const {catalog} = fakeCatalog({name: 'n'});
    expect(await pullWorkspaceMetadata(catalog, REF, load())).toEqual({});
  });

  test('a failed read is its error', async () => {
    const {catalog} = fakeCatalog(undefined, {getStatus: 403});
    expect(await pullWorkspaceMetadata(catalog, REF, load()))
        .toEqual({error: 'reading entry group \'p.us.sales\': denied'});
  });
});


describe('pushContextSetMetadata', () => {
  test('updates only what differs, with an update mask', async () => {
    const {catalog, updates} =
        fakeCatalog({name: 'n', displayName: 'Sales', description: 'old'});
    expect(await pushContextSetMetadata(
               catalog, REF, fileWith({displayName: 'Sales', description: 'new'})))
        .toEqual({changed: ['description']});
    expect(updates).toEqual(
        [{patch: {description: 'new'}, mask: ['description']}]);
  });

  test('no keys, or no difference, calls nothing to update', async () => {
    const {catalog, updates} = fakeCatalog({name: 'n', description: 'same'});
    expect(await pushContextSetMetadata(catalog, REF, fileWith({})))
        .toEqual({changed: []});
    expect(await pushContextSetMetadata(
               catalog, REF, fileWith({description: 'same'})))
        .toEqual({changed: []});
    expect(updates).toEqual([]);
  });

  test('validate-only reports the change and writes nothing', async () => {
    const {catalog, updates} = fakeCatalog({name: 'n'});
    expect(await pushContextSetMetadata(
               catalog, REF, fileWith({displayName: 'Sales'}),
               {validateOnly: true}))
        .toEqual({changed: ['displayName']});
    expect(updates).toEqual([]);
  });

  test('a failed read, a refused update and a failed operation are errors',
       async () => {
         const unread = fakeCatalog(undefined, {getStatus: 404}).catalog;
         expect(await pushContextSetMetadata(
                    unread, REF, fileWith({description: 'd'})))
             .toEqual({
               changed: [],
               error: 'reading entry group \'p.us.sales\': denied',
             });
         const refused = fakeCatalog({name: 'n'}, {updateStatus: 403}).catalog;
         expect(await pushContextSetMetadata(
                    refused, REF, fileWith({description: 'd'})))
             .toEqual({
               changed: [],
               error: 'updating entry group \'p.us.sales\': permission denied',
             });
         const failed = fakeCatalog({name: 'n'}, {opError: 'boom'}).catalog;
         expect(await pushContextSetMetadata(
                    failed, REF, fileWith({description: 'd'})))
             .toEqual({
               changed: [],
               error: 'updating entry group \'p.us.sales\': boom',
             });
       });

  test('a status with no message gives the HTTP status', async () => {
    const catalog = {
      async getEntryGroup() {
        return {status: 502};
      },
    } as unknown as CatalogClient;
    expect((await pushContextSetMetadata(
                catalog, REF, fileWith({description: 'd'})))
               .error)
        .toBe('reading entry group \'p.us.sales\': HTTP 502');
  });
});


describe('pushWorkspaceMetadata', () => {
  test('says what it updated, or would update', async () => {
    const {catalog} = fakeCatalog({name: 'n'});
    expect(await pushWorkspaceMetadata(
               catalog, REF, fileWith({displayName: 'S', description: 'd'})))
        .toEqual({
          report: 'Updated the entry group\'s display name and description.',
        });
    expect(await pushWorkspaceMetadata(
               catalog, REF, fileWith({displayName: 'S'}), {validateOnly: true}))
        .toEqual({report: 'Would update the entry group\'s display name.'});
  });

  test('describeChanged names the context set in a context-set workspace',
       () => {
         expect(describeChanged(load('context-set'), ['description']))
             .toBe('the context set\'s description');
       });
});


describe('removeReplacedMetadataFiles', () => {
  const OLD = 'entryGroup.p.us.a';

  test('removes the files when init replaced the scope, and says so', () => {
    fs.writeFileSync(path.join(dir, ENTRY_GROUP_FILE), 'description: A.\n');
    expect(removeReplacedMetadataFiles(dir, OLD, 'semantic-model.p.us.b'))
        .toEqual([
          'Removed entrygroup.yaml, which held the display name and ' +
              'description of \'entryGroup.p.us.a\'; kcmd pull sets them for ' +
              'the new scope.',
        ]);
    expect(fs.existsSync(path.join(dir, ENTRY_GROUP_FILE))).toBe(false);
  });

  test('keeps them for the same scope, or when there was no scope', () => {
    fs.writeFileSync(path.join(dir, ENTRY_GROUP_FILE), 'description: A.\n');
    expect(removeReplacedMetadataFiles(dir, OLD, OLD)).toEqual([]);
    expect(removeReplacedMetadataFiles(dir, undefined, OLD)).toEqual([]);
    expect(removeReplacedMetadataFiles(
               dir, ['bq-dataset.p.d1'], ['bq-dataset.p.d1']))
        .toEqual([]);
    expect(fs.existsSync(path.join(dir, ENTRY_GROUP_FILE))).toBe(true);
  });

  test('a new scope with no entry group gets no pull clause', () => {
    fs.writeFileSync(path.join(dir, ENTRY_GROUP_FILE), 'description: A.\n');
    expect(removeReplacedMetadataFiles(dir, OLD, 'bq-dataset.p.d')).toEqual([
      'Removed entrygroup.yaml, which held the display name and description ' +
          'of \'entryGroup.p.us.a\'.',
    ]);
  });

  test('removes nothing when there is no metadata file', () => {
    expect(removeReplacedMetadataFiles(dir, OLD, 'entryGroup.p.us.b'))
        .toEqual([]);
  });
});
