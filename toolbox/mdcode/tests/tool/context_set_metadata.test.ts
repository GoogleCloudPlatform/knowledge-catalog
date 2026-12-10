// Tests that pull and push move the context set's display name and
// description between the workspace's metadata file (entrygroup.yaml, or
// context-set.yaml for a context-set scope) and the entry group, in
// semantic-model, standard entry-group, OKF and context-set workspaces
// (src/tool/commands.ts).

import {afterEach, beforeEach, describe, expect, Mock, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import * as kcmd from '../../src/libts';
import {CONTEXT_SET_FILE, ContextSetMetadata, ENTRY_GROUP_FILE, loadMetadataFile} from '../../src/libts/context_set';
import {ApiContext} from '../../src/libts/gcp/context';
import * as crm from '../../src/libts/gcp/crm';
import {CatalogClient} from '../../src/libts/gcp/dataplex';
import * as bqLeg from '../../src/libts/semantic/deploy_bigquery';
import * as kc from '../../src/libts/semantic/deploy_knowledge_catalog';
import * as pullKc from '../../src/libts/semantic/pull_kc';
import * as commands from '../../src/tool/commands';

import {passGraphChecks} from '../libts/mocks';
import {pinOssie03} from '../libts/ossie03';
import {CTX, kcResult, PREPARED, writeScope} from './two_phase/harness';

pinOssie03('0');

const SEMANTIC_SCOPE = 'scope: semantic-model.test-project.us.commerce_eg\n';
const ENTRY_GROUP_SCOPE = 'scope: entryGroup.test-project.us.commerce_eg\n';
const GROUP = 'projects/test-project/locations/us/entryGroups/commerce_eg';

let dir = '';
let cwd = '';
let printed: string[] = [];
let errors: string[] = [];
let events: string[] = [];
let group: Record<string, unknown> = {};
let updateGroup: Mock<(...a: any[]) => any>;

beforeEach(() => {
  cwd = process.cwd();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-context-set-cmd-'));
  process.chdir(dir);
  printed = [];
  errors = [];
  events = [];
  group = {name: GROUP, displayName: 'Commerce', description: 'In KC.'};
  spyOn(console, 'log').mockImplementation((...a) => {
    printed.push(a.join(' '));
  });
  spyOn(console, 'warn').mockImplementation(() => {});
  spyOn(console, 'error').mockImplementation((...a) => {
    errors.push(a.join(' '));
  });
  spyOn(ApiContext, 'default').mockReturnValue(CTX);
  spyOn(globalThis, 'fetch').mockImplementation((async () => {
    throw new Error('a test made a network call');
  }) as any);
  spyOn(CatalogClient.prototype, 'getEntryGroup').mockImplementation(async () => {
    events.push('getEntryGroup');
    return {status: 200, result: group as any};
  });
  updateGroup = spyOn(CatalogClient.prototype, 'updateEntryGroup')
                    .mockImplementation(async (_p, _l, _g, patch) => {
                      events.push('updateEntryGroup');
                      group = {...group, ...patch};
                      return {status: 200, result: {name: `${GROUP}/op`}};
                    });
  spyOn(CatalogClient.prototype, 'getOperation')
      .mockImplementation(async () => ({status: 200, result: {done: true}}));
  // The file-copy type check push makes before a catalog write.
  spyOn(CatalogClient.prototype, 'getEntryType')
      .mockImplementation(async () => ({status: 200, result: {} as any}));
  spyOn(CatalogClient.prototype, 'getAspectType')
      .mockImplementation(async () => ({status: 200, result: {} as any}));
  spyOn(kc, 'preflightKnowledgeCatalog').mockImplementation(async () => {
    events.push('preflight');
    return {prepared: PREPARED as any, result: kcResult() as kc.KcDeployResult};
  });
  // A dry run plans the catalog write, to list what push would remove.
  spyOn(kc, 'planKnowledgeCatalog').mockImplementation(async () => {
    events.push('plan');
    return kcResult() as kc.KcDeployResult;
  });
  spyOn(kc, 'applyKnowledgeCatalog').mockImplementation(async () => {
    events.push('apply');
    return kcResult() as kc.KcDeployResult;
  });
});

afterEach(() => {
  process.chdir(cwd);
  fs.rmSync(dir, {recursive: true, force: true});
  mock.restore();
});

// Writes catalog.yaml naming `scope` and, when there are `keys`, the metadata
// file that scope takes holding them.
function writeWorkspace(scope: string, keys = ''): void {
  fs.writeFileSync('catalog.yaml', scope);
  if (keys) fs.writeFileSync(metadataFileOf(scope), keys);
}

// The metadata file a workspace of `scope` takes.
function metadataFileOf(scope: string): string {
  return scope.startsWith('scope: context-set.') ? CONTEXT_SET_FILE :
                                                   ENTRY_GROUP_FILE;
}

// The keys the metadata file `name` holds.
function metadataIn(name = ENTRY_GROUP_FILE): ContextSetMetadata {
  const scopeType = name === CONTEXT_SET_FILE ? 'context-set' : 'entryGroup';
  const {file, error} = loadMetadataFile('.', scopeType);
  if (error || !file) throw new Error(error ?? 'no metadata file');
  return file.metadata;
}

// A semantic-model workspace whose entrygroup.yaml holds `keys`, with the
// deployments `deployments` names (BigQuery graphs).
function semanticWorkspace(keys = '', deployments: string[] = []): void {
  writeScope(dir, {deployments});
  writeWorkspace(SEMANTIC_SCOPE, keys);
}


describe('semantic-model push', () => {
  test('writes a changed description after the catalog write', async () => {
    semanticWorkspace('description: Edited locally.\n');
    expect(await commands.push({skipSourceCheck: true})).toBe(0);
    expect(events).toEqual(
        ['preflight', 'apply', 'getEntryGroup', 'updateEntryGroup']);
    expect(updateGroup.mock.calls[0].slice(3)).toEqual(
        [{description: 'Edited locally.'}, ['description']]);
    expect(printed).toContain('Updated the entry group\'s description.');
  });

  test('validate-only reports the change and writes nothing', async () => {
    semanticWorkspace('displayName: Shop\ndescription: In KC.\n');
    expect(await commands.push({skipSourceCheck: true, validateOnly: true}))
        .toBe(0);
    expect(updateGroup).not.toHaveBeenCalled();
    expect(events).not.toContain('apply');
    expect(printed).toContain('Would update the entry group\'s display name.');
  });

  test('validate-only reports the context set before the summary line',
       async () => {
         semanticWorkspace('displayName: Shop\n');
         expect(await commands.push({skipSourceCheck: true, validateOnly: true}))
             .toBe(0);
         const pending =
             printed.indexOf('Would update the entry group\'s display name.');
         const summary =
             printed.indexOf('Validation complete; no changes applied.');
         expect(pending).toBeGreaterThanOrEqual(0);
         expect(pending).toBeLessThan(summary);
       });

  test('validate-only fails before the summary when the context set cannot be read',
       async () => {
         semanticWorkspace('displayName: Shop\n');
         spyOn(CatalogClient.prototype, 'getEntryGroup')
             .mockImplementation(async () => ({status: 404, message: 'Not found'}));
         expect(await commands.push({skipSourceCheck: true, validateOnly: true}))
             .toBe(1);
         expect(errors).toEqual([
           'Error: reading entry group \'test-project.us.commerce_eg\': ' +
               'Not found',
         ]);
         expect(printed).not.toContain('Validation complete; no changes applied.');
       });

  test('validate-only reports a failed plan and runs no final step',
       async () => {
         semanticWorkspace('displayName: Shop\n');
         spyOn(kc, 'planKnowledgeCatalog').mockImplementation(async () => ({
           ...(kcResult() as kc.KcDeployResult),
           success: false,
           details: 'the plan failed',
         }));
         expect(await commands.push({skipSourceCheck: true, validateOnly: true}))
             .toBe(1);
         expect(errors.join('\n')).toContain('the plan failed');
         expect(events).not.toContain('getEntryGroup');
         expect(printed.join('\n')).not.toContain('Would update');
       });

  test('a model or flag error comes before an over-long value', async () => {
    semanticWorkspace(`description: ${'d'.repeat(1025)}\n`);
    expect(await commands.push({deployment: ['g1', false] as any})).toBe(1);
    expect(errors).toEqual(
        ['Error: Cannot combine --no-deployment with --deployment.']);
  });

  test('without the keys, the entry group is not read', async () => {
    semanticWorkspace();
    expect(await commands.push({skipSourceCheck: true})).toBe(0);
    expect(events).toEqual(['preflight', 'apply']);
  });

  test('a key the metadata file does not take stops push before any call',
       async () => {
         semanticWorkspace('description: d\nlabels:\n  team: sales\n');
         expect(await commands.push({skipSourceCheck: true})).toBe(1);
         expect(events).toEqual([]);
         expect(errors).toEqual([
           'Error: entrygroup.yaml: key \'labels\' is not supported; it takes ' +
               'only \'displayName\' and \'description\'.',
         ]);
       });

  test('an over-long description fails before any write', async () => {
    semanticWorkspace(`description: ${'d'.repeat(1025)}\n`);
    expect(await commands.push({skipSourceCheck: true})).toBe(1);
    expect(events).toEqual([]);
    expect(errors).toEqual([expect.stringContaining('1025 characters long')]);
  });

  test('updates the context set after every graph deploys', async () => {
    semanticWorkspace('description: Edited locally.\n', ['g']);
    passGraphChecks();
    const real = bqLeg.deployBigQuery;
    spyOn(bqLeg, 'deployBigQuery').mockImplementation(async (m, c, o) => {
      if (o?.validateOnly) return real(m, c, o);
      events.push('deploy');
      return {success: true, ddl: [], warnings: [], deployed: 1} as any;
    });
    expect(await commands.push({skipSourceCheck: true})).toBe(0);
    expect(events).toEqual(
        ['preflight', 'apply', 'deploy', 'getEntryGroup', 'updateEntryGroup']);
  });

  test('kcmd profiles reports an over-long description as push would',
       async () => {
         semanticWorkspace(`description: ${'d'.repeat(1025)}\n`);
         expect(await commands.profiles()).toBe(1);
         expect(errors.join('\n')).toContain('1025 characters long');
       });

  test('a refused update fails the push', async () => {
    semanticWorkspace('description: Edited locally.\n');
    updateGroup.mockImplementation(
        async () => ({status: 403, message: 'permission denied'}));
    expect(await commands.push({skipSourceCheck: true})).toBe(1);
    expect(errors).toEqual([
      'Error: updating entry group \'test-project.us.commerce_eg\': ' +
          'permission denied',
    ]);
  });
});


describe('semantic-model pull', () => {
  test('sets the keys from the entry group, keeping the scope', async () => {
    semanticWorkspace('# Sales context set.\ndescription: Stale.\n');
    spyOn(pullKc, 'pullKnowledgeCatalog')
        .mockImplementation(async () => ({models: [], warnings: []} as any));
    expect(await commands.pull()).toBe(0);
    expect(metadataIn())
        .toEqual({displayName: 'Commerce', description: 'In KC.'});
    expect(fs.readFileSync(ENTRY_GROUP_FILE, 'utf8'))
        .toStartWith('# Sales context set.\n');
    // catalog.yaml is the workspace's configuration, which pull leaves alone.
    expect(fs.readFileSync('catalog.yaml', 'utf8')).toBe(SEMANTIC_SCOPE);
    expect(printed).toContain(
        'Updated the entry group\'s display name and description in ' +
        'entrygroup.yaml.');
  });

  test('a dry run writes no metadata file', async () => {
    semanticWorkspace();
    spyOn(pullKc, 'pullKnowledgeCatalog')
        .mockImplementation(async () => ({models: [], warnings: []} as any));
    expect(await commands.pull({dryRun: true})).toBe(0);
    expect(fs.existsSync(ENTRY_GROUP_FILE)).toBe(false);
    expect(printed).toContain(
        'Would update the entry group\'s display name and description in ' +
        'entrygroup.yaml.');
  });
});


describe('entry-group workspace', () => {
  beforeEach(() => {
    fs.mkdirSync(path.join('catalog', 'EntryGroups', 'commerce_eg'),
                 {recursive: true});
  });

  test('push writes a changed display name after the entries', async () => {
    writeWorkspace(ENTRY_GROUP_SCOPE, 'displayName: Shop\n');
    spyOn(kcmd.CatalogSync.prototype, 'push').mockImplementation(async () => {
      events.push('sync.push');
      return {success: true} as any;
    });
    expect(await commands.push({})).toBe(0);
    expect(events.slice(-3))
        .toEqual(['sync.push', 'getEntryGroup', 'updateEntryGroup']);
    expect(updateGroup.mock.calls[0].slice(3))
        .toEqual([{displayName: 'Shop'}, ['displayName']]);
  });

  test('pull stops on a metadata file it cannot update, before the entries',
       async () => {
         writeWorkspace(ENTRY_GROUP_SCOPE, 'description: d\nowner: me\n');
         const pull = spyOn(kcmd.CatalogSync.prototype, 'pull');
         expect(await commands.pull()).toBe(1);
         expect(pull).not.toHaveBeenCalled();
         expect(errors).toEqual([
           'Error: entrygroup.yaml: key \'owner\' is not supported; it takes ' +
               'only \'displayName\' and \'description\'.',
         ]);
       });

  test('init for another scope removes the old scope\'s metadata file',
       async () => {
         writeWorkspace(
             'scope: entryGroup.test-project.us.old_eg\n', 'description: Old.\n');
         expect(await commands.init({entryGroup: 'test-project.us.commerce_eg'}))
             .toBe(0);
         expect(fs.existsSync(ENTRY_GROUP_FILE)).toBe(false);
         expect(printed).toContain(
             'Removed entrygroup.yaml, which held the display name and ' +
             'description of \'entryGroup.test-project.us.old_eg\'; kcmd pull ' +
             'sets them for the new scope.');
         // So a push no longer writes the old group's values to this one.
         spyOn(kcmd.CatalogSync.prototype, 'push')
             .mockImplementation(async () => ({success: true} as any));
         expect(await commands.push({})).toBe(0);
         expect(updateGroup).not.toHaveBeenCalled();
       });

  test('init for the same scope keeps the metadata file', async () => {
    writeWorkspace(ENTRY_GROUP_SCOPE, 'description: Edited.\n');
    expect(await commands.init({entryGroup: 'test-project.us.commerce_eg'}))
        .toBe(0);
    expect(fs.readFileSync(ENTRY_GROUP_FILE, 'utf8')).toBe('description: Edited.\n');
  });

  test('pull sets the keys after the entries', async () => {
    writeWorkspace(ENTRY_GROUP_SCOPE);
    spyOn(kcmd.CatalogSync.prototype, 'pull').mockImplementation(async () => {
      events.push('sync.pull');
      return {success: true} as any;
    });
    expect(await commands.pull()).toBe(0);
    // The first read is the manifest load's own look-up of the group.
    expect(events.slice(-2)).toEqual(['sync.pull', 'getEntryGroup']);
    expect(metadataIn())
        .toEqual({displayName: 'Commerce', description: 'In KC.'});
  });
});


describe('OKF workspace', () => {
  const OKF_SCOPE = ENTRY_GROUP_SCOPE + 'layout: okf\n';
  // A bundle root whose own title, description and body differ from
  // entrygroup.yaml's; push no longer reads them for the context set.
  const INDEX = '---\nokf_version: "0.2"\ntitle: Bundle title\n' +
      'description: Bundle description.\n---\n# Bundle title\n\n' +
      'The bundle overview.\n';
  let updateEntry: Mock<(...a: any[]) => any>;

  beforeEach(() => {
    fs.mkdirSync('bundle', {recursive: true});
    fs.writeFileSync(path.join('bundle', 'index.md'), INDEX);
    spyOn(kcmd.CatalogSync.prototype, 'push').mockImplementation(async () => {
      events.push('sync.push');
      return {success: true} as any;
    });
    spyOn(crm, 'projectNumber').mockImplementation(async () => '123');
    updateEntry = spyOn(CatalogClient.prototype, 'updateEntry')
                      .mockImplementation(async () => {
                        events.push('updateEntry');
                        return {status: 200, result: {} as any};
                      });
  });

  test('push writes entrygroup.yaml\'s values, not the bundle root\'s, after the entries',
       async () => {
         writeWorkspace(OKF_SCOPE, 'description: From entrygroup.yaml.\n');
         expect(await commands.push({})).toBe(0);
         expect(updateGroup.mock.calls.map(c => c.slice(3))).toEqual(
             [[{description: 'From entrygroup.yaml.'}, ['description']]]);
         expect(events.indexOf('sync.push'))
             .toBeLessThan(events.indexOf('updateEntryGroup'));
         // The bundle root's body is still the context set's overview.
         expect(JSON.stringify(updateEntry.mock.calls[0][0]))
             .toContain('The bundle overview.');
       });

  test('without the keys, push leaves the entry group\'s name and description alone',
       async () => {
         writeWorkspace(OKF_SCOPE);
         expect(await commands.push({})).toBe(0);
         expect(updateGroup).not.toHaveBeenCalled();
       });

  test('a push that creates the context set gives it entrygroup.yaml\'s values',
       async () => {
         writeWorkspace(OKF_SCOPE, 'displayName: Shop\ndescription: From entrygroup.yaml.\n');
         let created = false;
         spyOn(CatalogClient.prototype, 'getEntryGroup')
             .mockImplementation(async () => created ?
                                     {status: 200, result: group as any} :
                                     {status: 404, message: 'not found'});
         const create = spyOn(CatalogClient.prototype, 'createEntryGroup')
                            .mockImplementation(async () => {
                              created = true;
                              return {status: 200, result: {name: GROUP}};
                            });
         expect(await commands.push({})).toBe(0);
         expect<unknown>(create.mock.calls[0][3]).toEqual({
           type: 'context-set',
           displayName: 'Shop',
           description: 'From entrygroup.yaml.',
         });
         expect(updateGroup).not.toHaveBeenCalled();
       });

  test('a create whose operation fails stops push before any entry', async () => {
    writeWorkspace(OKF_SCOPE, 'description: d\n');
    spyOn(CatalogClient.prototype, 'getEntryGroup')
        .mockImplementation(async () => ({status: 404, message: 'not found'}));
    const op = 'projects/test-project/locations/us/operations/op-1';
    spyOn(CatalogClient.prototype, 'createEntryGroup')
        .mockImplementation(async () => ({status: 200, result: {name: op}}));
    spyOn(CatalogClient.prototype, 'getOperation')
        .mockImplementation(async () => ({
                              status: 200,
                              result: {
                                name: op,
                                done: true,
                                error: {code: 7, message: 'Permission denied'},
                              },
                            }));
    expect(await commands.push({})).toBe(1);
    expect(errors).toEqual([
      'Error: creating context set \'test-project.us.commerce_eg\': ' +
          'Permission denied',
    ]);
    expect(events).not.toContain('sync.push');
  });

  test('warns when an untyped index.md names what entrygroup.yaml does not', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    writeWorkspace(OKF_SCOPE);
    expect(await commands.push({})).toBe(0);
    expect(warn.mock.calls.map(c => String(c[0]))).toEqual([
      'Warning: bundle/index.md\'s \'title\' no longer sets the entry ' +
          'group\'s display name; add \'displayName:\' to entrygroup.yaml, or run ' +
          'kcmd pull.',
      'Warning: bundle/index.md\'s \'description\' no longer sets the ' +
          'entry group\'s description; add \'description:\' to entrygroup.yaml, ' +
          'or run kcmd pull.',
    ]);

    warn.mockClear();
    writeWorkspace(OKF_SCOPE, 'displayName: Shop\ndescription: d\n');
    expect(await commands.push({})).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  test('a typed agents.md root gives no warning', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    fs.writeFileSync(
        path.join('bundle', 'agents.md'),
        '---\ntype: Knowledge Base Root\ntitle: Agents\n' +
            'description: The root entry.\n---\n# Agents\n\nThe overview.\n');
    writeWorkspace(OKF_SCOPE);
    expect(await commands.push({})).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  test('init without --pull leaves the keys unset and reads nothing more',
       async () => {
         fs.rmSync('bundle', {recursive: true, force: true});
         const pull = spyOn(kcmd.CatalogSync.prototype, 'pull');
         expect(await commands.init({
           format: 'okf',
           entryGroup: 'test-project.us.commerce_eg',
           pull: false,
         })).toBe(0);
         expect(pull).not.toHaveBeenCalled();
         expect(metadataIn()).toEqual({});
         // The one read is init's own check that the entry group exists.
         expect(events.filter(e => e === 'getEntryGroup')).toHaveLength(1);
       });

  test('init for another scope sets the metadata file for the new group',
       async () => {
         fs.rmSync('bundle', {recursive: true, force: true});
         writeWorkspace(
             'scope: entryGroup.test-project.us.old_eg\nlayout: okf\n',
             'displayName: Old\ndescription: Old.\n');
         spyOn(kcmd.CatalogSync.prototype, 'pull')
             .mockImplementation(async () => ({success: true} as any));
         expect(await commands.init(
                    {format: 'okf', entryGroup: 'test-project.us.commerce_eg'}))
             .toBe(0);
         expect(metadataIn())
             .toEqual({displayName: 'Commerce', description: 'In KC.'});
       });

  test('init of an existing context set sets the keys', async () => {
    fs.rmSync('bundle', {recursive: true, force: true});
    spyOn(kcmd.CatalogSync.prototype, 'pull')
        .mockImplementation(async () => ({success: true} as any));
    expect(await commands.init(
               {format: 'okf', entryGroup: 'test-project.us.commerce_eg'}))
        .toBe(0);
    expect(metadataIn())
        .toEqual({displayName: 'Commerce', description: 'In KC.'});
  });

  test('push updates the entry group after the overview', async () => {
    writeWorkspace(OKF_SCOPE, 'description: Edited.\n');
    expect(await commands.push({})).toBe(0);
    expect(events.indexOf('updateEntry'))
        .toBeLessThan(events.indexOf('updateEntryGroup'));
  });

  test('a refused update still leaves the overview written', async () => {
    writeWorkspace(OKF_SCOPE, 'description: Edited.\n');
    updateGroup.mockImplementation(
        async () => ({status: 403, message: 'permission denied'}));
    expect(await commands.push({})).toBe(1);
    expect(updateEntry).toHaveBeenCalled();
    expect(errors).toEqual([
      'Error: updating entry group \'test-project.us.commerce_eg\': ' +
          'permission denied',
    ]);
  });

  test('warns when catalog.yaml still holds the keys push read before',
       async () => {
         const warn = spyOn(console, 'warn').mockImplementation(() => {});
         fs.writeFileSync(
             'catalog.yaml',
             OKF_SCOPE + 'displayName: Shop\ndescription: Old home.\n');
         // A bundle root that names neither, so only catalog.yaml warns.
         fs.writeFileSync(
             path.join('bundle', 'index.md'),
             '---\nokf_version: "0.2"\n---\n# Root\n\nThe overview.\n');
         expect(await commands.push({})).toBe(0);
         expect(warn.mock.calls.map(c => String(c[0]))).toEqual([
           'Warning: catalog.yaml\'s \'displayName\' no longer sets the entry ' +
               'group\'s display name; add \'displayName:\' to ' +
               'entrygroup.yaml, or run kcmd pull.',
           'Warning: catalog.yaml\'s \'description\' no longer sets the entry ' +
               'group\'s description; add \'description:\' to ' +
               'entrygroup.yaml, or run kcmd pull.',
         ]);
         expect(updateGroup).not.toHaveBeenCalled();
       });

  test('a metadata file push cannot load stops it before any call',
       async () => {
         writeWorkspace(OKF_SCOPE, 'displayName: [Shop]\n');
         expect(await commands.push({})).toBe(1);
         expect(events).toEqual([]);
         expect(errors).toEqual(
             ['Error: entrygroup.yaml: \'displayName\' must be text.']);
       });

  test('pull stops on a metadata file it cannot update, before the bundle',
       async () => {
         writeWorkspace(OKF_SCOPE, 'labels: {}\n');
         const pull = spyOn(kcmd.CatalogSync.prototype, 'pull');
         expect(await commands.pull()).toBe(1);
         expect(pull).not.toHaveBeenCalled();
       });

  test('init stops on a metadata file it cannot update, before the bundle',
       async () => {
         fs.rmSync('bundle', {recursive: true, force: true});
         fs.writeFileSync(ENTRY_GROUP_FILE, 'labels: {}\n');
         const pull = spyOn(kcmd.CatalogSync.prototype, 'pull');
         expect(await commands.init(
                    {format: 'okf', entryGroup: 'test-project.us.commerce_eg'}))
             .toBe(1);
         expect(pull).not.toHaveBeenCalled();
       });

  test('init fails when it cannot read the display name and description',
       async () => {
         fs.rmSync('bundle', {recursive: true, force: true});
         let pulled = false;
         spyOn(kcmd.CatalogSync.prototype, 'pull').mockImplementation(async () => {
           pulled = true;
           return {success: true} as any;
         });
         // init's own reads of the group pass; the metadata read after the
         // bundle is refused.
         spyOn(CatalogClient.prototype, 'getEntryGroup')
             .mockImplementation(async () => !pulled ?
                                     {status: 200, result: group as any} :
                                     {status: 403, message: 'denied'});
         expect(await commands.init(
                    {format: 'okf', entryGroup: 'test-project.us.commerce_eg'}))
             .toBe(1);
         expect(errors).toEqual([
           'Error: reading entry group \'test-project.us.commerce_eg\': denied',
         ]);
       });

  test('pull sets the keys after the bundle', async () => {
    writeWorkspace(OKF_SCOPE);
    spyOn(kcmd.CatalogSync.prototype, 'pull').mockImplementation(async () => {
      events.push('sync.pull');
      return {success: true} as any;
    });
    expect(await commands.pull()).toBe(0);
    expect(events.slice(-2)).toEqual(['sync.pull', 'getEntryGroup']);
    expect(metadataIn())
        .toEqual({displayName: 'Commerce', description: 'In KC.'});
    expect(fs.readFileSync('catalog.yaml', 'utf8')).toBe(OKF_SCOPE);
  });
});


describe('context-set workspace', () => {
  const SPLIT_SCOPE = 'scope: context-set.test-project.us.commerce_eg\n';

  beforeEach(() => {
    fs.mkdirSync(path.join('catalog', 'EntryGroups', 'commerce_eg'),
                 {recursive: true});
    fs.mkdirSync('bundle', {recursive: true});
    spyOn(kcmd.CatalogSync.prototype, 'checkPush').mockImplementation(async () => {
      events.push('sync.checkPush');
      return {success: true} as any;
    });
    spyOn(kcmd.CatalogSync.prototype, 'push').mockImplementation(async () => {
      events.push('sync.push');
      return {success: true} as any;
    });
    spyOn(kcmd.CatalogSync.prototype, 'pull').mockImplementation(async () => {
      events.push('sync.pull');
      return {success: true} as any;
    });
  });

  test('pull sets the keys after the model and the bundle', async () => {
    writeWorkspace(SPLIT_SCOPE);
    spyOn(pullKc, 'pullKnowledgeCatalog').mockImplementation(async () => {
      events.push('pullModel');
      return {models: [], warnings: []} as any;
    });
    expect(await commands.pull()).toBe(0);
    expect(events).toEqual(['pullModel', 'sync.pull', 'getEntryGroup']);
    expect(metadataIn(CONTEXT_SET_FILE))
        .toEqual({displayName: 'Commerce', description: 'In KC.'});
  });

  test('push updates the context set after the bundle, with no model',
       async () => {
         writeWorkspace(SPLIT_SCOPE, 'displayName: Shop\n');
         expect(await commands.push({})).toBe(0);
         expect(events).toEqual(
             ['sync.push', 'getEntryGroup', 'updateEntryGroup']);
         expect(updateGroup.mock.calls[0].slice(3))
             .toEqual([{displayName: 'Shop'}, ['displayName']]);
       });

  test('push with a model updates the context set after both legs',
       async () => {
         writeScope(dir, {});
         fs.renameSync(
             path.join('catalog', 'EntryGroups', 'commerce_eg', 'commerce.yaml'),
             path.join('catalog', 'EntryGroups', 'commerce_eg', 'model.yaml'));
         fs.mkdirSync('bundle', {recursive: true});
         writeWorkspace(SPLIT_SCOPE, 'description: Edited locally.\n');
         expect(await commands.push({skipSourceCheck: true})).toBe(0);
         // The bundle half's checks run before the model half writes.
         expect(events).toEqual([
           'sync.checkPush', 'preflight', 'apply', 'sync.push',
           'getEntryGroup', 'updateEntryGroup',
         ]);
       });

  test('validate-only stops on a failed bundle check, with no summary',
       async () => {
         writeScope(dir, {});
         fs.renameSync(
             path.join('catalog', 'EntryGroups', 'commerce_eg', 'commerce.yaml'),
             path.join('catalog', 'EntryGroups', 'commerce_eg', 'model.yaml'));
         writeWorkspace(SPLIT_SCOPE, 'description: Edited locally.\n');
         spyOn(kcmd.CatalogSync.prototype, 'push')
             .mockImplementation(async () => ({
                                   success: false,
                                   details: 'the bundle check failed',
                                 } as any));
         expect(await commands.push({skipSourceCheck: true, validateOnly: true}))
             .toBe(1);
         expect(errors).toEqual(['Error: the bundle check failed']);
         expect(printed).not.toContain(
             'Validation complete; no changes applied.');
         expect(events).not.toContain('getEntryGroup');
       });

  test('an over-long display name fails before any write, with no model',
       async () => {
         writeWorkspace(SPLIT_SCOPE, `displayName: ${'n'.repeat(257)}\n`);
         expect(await commands.push({})).toBe(1);
         expect(events).toEqual([]);
         expect(errors).toEqual(
             [expect.stringContaining('257 characters long')]);
       });

  test('pull writes context-set.yaml and leaves catalog.yaml alone',
       async () => {
         writeWorkspace(SPLIT_SCOPE);
         spyOn(pullKc, 'pullKnowledgeCatalog')
             .mockImplementation(async () => ({models: [], warnings: []} as any));
         expect(await commands.pull()).toBe(0);
         expect(fs.readFileSync(CONTEXT_SET_FILE, 'utf8'))
             .toBe('displayName: Commerce\ndescription: In KC.\n');
         expect(fs.readFileSync('catalog.yaml', 'utf8')).toBe(SPLIT_SCOPE);
         expect(fs.existsSync(ENTRY_GROUP_FILE)).toBe(false);
       });

  test('an entrygroup.yaml it would ignore stops push before any write',
       async () => {
         writeWorkspace(SPLIT_SCOPE);
         fs.writeFileSync(ENTRY_GROUP_FILE, 'displayName: Shop\n');
         expect(await commands.push({})).toBe(1);
         expect(events).toEqual([]);
         expect(errors).toEqual([
           'Error: entrygroup.yaml: a \'context-set\' scope keeps its display ' +
               'name and description in context-set.yaml; rename ' +
               'entrygroup.yaml to context-set.yaml.',
         ]);
       });
});
