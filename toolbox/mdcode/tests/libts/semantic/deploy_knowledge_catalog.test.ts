// Tests for the semantic-model Knowledge Catalog deploy leg
// (src/libts/semantic/deploy_knowledge_catalog.ts).
//
// `deployKnowledgeCatalog` is exercised end to end over an Ossie fixture
// (loader -> IR -> emitter -> writes), with the catalog client stubbed so no
// network call is made. The focus is the publish SEQUENCE the emitter
// goldens cannot show: anchor-first entry writes (the entry group is
// provisioned at `init`, not here), idempotent upsert on re-push, delete
// reconciliation, and the dry-run plan.

import {afterEach, describe, expect, mock, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {ApiResult} from '../../../src/libts/gcp/api';
import {ApiContext} from '../../../src/libts/gcp/context';
import {fixProject, ResourceManagerClient} from '../../../src/libts/gcp/crm';
import {CatalogClient} from '../../../src/libts/gcp/dataplex';
import {applyKnowledgeCatalog, checkCatalogAspects, deployEmittedModels, deployKnowledgeCatalog, EmittedModel, MAX_ENTRY_PAYLOAD_BYTES, preflightKnowledgeCatalog,} from '../../../src/libts/semantic/deploy_knowledge_catalog';
import {modelsFromCatalogResources} from '../../../src/libts/semantic/kc_converter';
import {entryIdOf, semanticLinkId} from '../../../src/libts/semantic/kc_ids';
import {generateCatalogResources} from '../../../src/libts/semantic/knowledge_catalog';
import {loadSemanticModels} from '../../../src/libts/semantic/loader';
import {serializeModelFiles} from '../../../src/libts/semantic/osi_converter';
import {profileProblems, validateProfileCompleteness} from '../../../src/libts/semantic/resolve_profiles';
import {validatePushRequirements} from '../../../src/libts/semantic/validate';
import {withOssie03KcMetadata} from '../ossie03';

const CTX = new ApiContext('test-project', 'us', 'test-token');
const FIXTURES = path.join(__dirname, 'fixtures', 'ossie03');

// A loader-valid model: one entity (orders) + one metric (total_revenue), so a
// push writes exactly three entries (model anchor + entity + metric).
const OSSIE =
    fs.readFileSync(path.join(FIXTURES, 'sales_bq_graph_target.yaml'), 'utf8');
const DOCS = [{name: 'sales.yaml', text: OSSIE}];

// A model with a direct-FK relationship: 6 entries (anchor + 2 entities + 2
// metrics + the relationship) plus 3 entry links (the semantic-link from
// orders to customer and the relationship's 2 reference links). Used to
// exercise the link write path the OSSIE fixture (no relationship) cannot.
const STAR =
    fs.readFileSync(path.join(FIXTURES, 'star_orders_customer.yaml'), 'utf8');
const STAR_DOCS = [{name: 'star.yaml', text: STAR}];

const STAR_SEMANTIC_LINK =
    semanticLinkId('link', 'sales', 'orders', 'customer');
// The reference links from the relationship entry to its two entities.
const STAR_REFERENCES = ['source', 'target'].map(
    end => semanticLinkId('relationship', 'sales', 'orders_to_customer', end));

// A model declaring actions, used to exercise custom-type preflight checks.
const ACTIONS_DOC =
    fs.readFileSync(path.join(FIXTURES, 'actions_executors.yaml'), 'utf8');
const ACTIONS_DOCS = [{name: 'actions.yaml', text: ACTIONS_DOC}];

// The deploy leg now consumes models already parsed by loadSemanticModels
// (shared with the BigQuery leg). These tests author documents, so this helper
// parses them the way commands.ts does.
function models(docs: {name: string; text: string}[]) {
  const r = loadSemanticModels(docs);
  if (r.error) throw new Error(r.error);
  return r.models;
}

// A destination entry name for a given entry id, as the catalog returns it from
// listEntries. Reconciliation recovers the id by matching the CONTAINER's shape
// (`projects/*/locations/*/entryGroups/*/entries/`), not its exact text, so that
// a name spelling the project as a number is still recognised -- see the
// project-number test below.
function entryName(id: string, project = 'dest'): string {
  return `projects/${project}/locations/us/entryGroups/eg/entries/${id}`;
}

// propagationTries: 1 keeps the propagation retry from sleeping in tests.
const OPTS = {
  project: 'dest',
  location: 'us',
  entryGroup: 'eg',
  propagationTries: 1,
};

// The most data Dataplex stores in an aspect other than schema.
const LIMIT = 122_880;

// bun's spyOn accumulates calls across tests; restore originals after each so
// per-test call counts and ordering assertions are isolated.
afterEach(() => {
  mock.restore();
});

function ok<T>(result?: T): ApiResult<T> {
  return {status: 200, result};
}
function err(status: number, message: string): ApiResult<any> {
  return {status, message};
}
const EXISTS = () => err(409, 'already exists');
// The model entry's label during a push and after it.
const WRITING = {'kcmd-push-state': 'writing'};
const FINISHED = {'kcmd-push-state': 'finished'};

// Stubs CatalogClient entry, entry-link, and custom-type operations, returning
// the spies so a test can assert call counts and ordering.
function stubClient(opts: {
  group?: ApiResult<any>,
  // Result of getEntryGroup, the preflight's read of the destination group.
  // Default: 200.
  getGroup?: ApiResult<any>,
  create?: (entryId: string) => ApiResult<any>,
  update?: ApiResult<any>,
  // Entries the destination entry group already holds (yielded by listEntries).
  // A bare id defaults to a generic semantic entryType; pass {id, type} to
  // stage a specific one (for example, a foreign semantic-model anchor or a
  // non-semantic OKF document). Default: none.
  existing?: (string |
              {
                id: string;
                type?: string;
                parentEntry?: string;
                labels?: Record<string, string>;
                source?: Record<string, string>
              })[],
  // The message listEntries throws with, as the client does for a page that
  // fails. Default: none, the listing succeeds.
  listError?: string,
  // Custom listEntries response per 1-based call. Overrides `listed` when set.
  listEntries?: (call: number) => any[],
  // When true, successful deleteEntry removes the entry and transitively any
  // entry whose parentEntry names it from subsequent listEntries calls,
  // matching Dataplex's cascade delete.
  cascadeOnDelete?: boolean,
  // How listEntries spells the project in the names it yields. Defaults to the
  // scope's own project; set to a number to reproduce the server's inconsistent
  // id/number spelling.
  existingProject?: string,
  del?: (entryId: string) => ApiResult<any>,
  // Result of createEntryLink, keyed by the entry-link id. Default: 200.
  createLink?: (linkId: string) => ApiResult<any>,
  updateLink?: ApiResult<any>,
  // Result of getEntryLink. Default: 404, no link with that name.
  getLink?: ApiResult<any>,
  // Entry links the destination returns from lookupEntryLinks, keyed by the
  // referenced entry's full resource name. Default: none (ok, empty list).
  links?: (entry: string) => ApiResult<any>,
  // Result of deleteEntryLink, keyed by the entry-link id. Default: 200.
  delLink?: (linkId: string) => ApiResult<any>,
  // Result of getEntry, keyed by entry id. Default: 200 with no entrySource.
  getEntry?: (entryId: string) => ApiResult<any>,
  // Result of lookupEntry, push's read of an entry it is about to write, keyed
  // by entry id. Default: the listed entry with no aspects, or 404.
  lookup?: (entryId: string) => ApiResult<any>,
  // Result of getEntryType / getAspectType, keyed by typeId. Default: 200.
  entryType?: (typeId: string) => ApiResult<any>,
  aspectType?: (typeId: string) => ApiResult<any>,
  // Result of Cloud Resource Manager's getProject, keyed by project. Default:
  // project 'dest' has the number 123456789, and any other project is denied.
  project?: (project: string) => ApiResult<any>,
} = {}) {
  const group = spyOn(CatalogClient.prototype, 'createEntryGroup')
                    .mockImplementation(async () => opts.group ?? ok({}));
  const getGroup = spyOn(CatalogClient.prototype, 'getEntryGroup')
                       .mockImplementation(async () => opts.getGroup ?? ok({}));
  const create = spyOn(CatalogClient.prototype, 'createEntry')
                     .mockImplementation(
                         async (_p, _l, _eg, entryId) =>
                             (opts.create ?? (() => ok({})))(entryId));
  const update = spyOn(CatalogClient.prototype, 'updateEntry')
                     .mockImplementation(async () => opts.update ?? ok({}));
  const DEFAULT_SEMANTIC_TYPE =
      'projects/dest/locations/global/entryTypes/semantic-action';
  const listed = (opts.existing ?? []).map(e => {
    const id = typeof e === 'string' ? e : e.id;
    const entryType = typeof e === 'string' ?
        DEFAULT_SEMANTIC_TYPE :
        (e.type ?? DEFAULT_SEMANTIC_TYPE);
    const parentEntry = typeof e === 'string' ? undefined : e.parentEntry;
    const labels = typeof e === 'string' ? undefined : e.labels;
    const source = typeof e === 'string' ? undefined : e.source;
    return {
      name: entryName(id, opts.existingProject),
      entryType,
      ...(parentEntry ? {parentEntry} : {}),
      ...(labels || source ? {entrySource: {...source, labels}} : {}),
    } as any;
  });
  const activeListed = [...listed];
  let listCall = 0;
  const list = spyOn(CatalogClient.prototype, 'listEntries')
                   .mockImplementation(async function*() {
                     listCall++;
                     if (opts.listEntries) {
                       yield* opts.listEntries(listCall);
                       return;
                     }
                     if (opts.listError) {
                       throw new Error(
                           `Failed to list entries: ${opts.listError}`);
                     }
                     yield* activeListed;
                   });
  const lookup =
      spyOn(CatalogClient.prototype, 'lookupEntry')
          .mockImplementation(async (_p, _l, name: string) => {
            const id = entryIdOf(name);
            if (opts.lookup) return opts.lookup(id);
            const found = listed.find(e => entryIdOf(e.name) === id);
            return found ? ok(structuredClone(found)) : err(404, 'not found');
          });
  const del = spyOn(CatalogClient.prototype, 'deleteEntry')
                  .mockImplementation(
                      async (_p, _l, _eg, entryId) => {
                        const res = (opts.del ?? (() => ok({})))(entryId);
                        if (opts.cascadeOnDelete &&
                            (res.status === 200 || res.status === 404)) {
                          const removed = new Set<string>([entryId]);
                          let changed = true;
                          while (changed) {
                            changed = false;
                            for (let i = activeListed.length - 1; i >= 0; i--) {
                              const e = activeListed[i];
                              const id = entryIdOf(e.name);
                              const parentId = e.parentEntry ?
                                  entryIdOf(e.parentEntry) :
                                  undefined;
                              if (removed.has(id) ||
                                  (parentId && removed.has(parentId))) {
                                removed.add(id);
                                activeListed.splice(i, 1);
                                changed = true;
                              }
                            }
                          }
                        }
                        return res;
                      });
  const createLink = spyOn(CatalogClient.prototype, 'createEntryLink')
                         .mockImplementation(
                             async (_p, _l, _eg, linkId) =>
                                 (opts.createLink ?? (() => ok({})))(linkId));
  const updateLink = spyOn(CatalogClient.prototype, 'updateEntryLink')
                         .mockImplementation(
                             async () => opts.updateLink ?? ok({}));
  const getLink = spyOn(CatalogClient.prototype, 'getEntryLink')
                      .mockImplementation(
                          async () => opts.getLink ?? err(404, 'not found'));
  const lookupLinks =
      spyOn(CatalogClient.prototype, 'lookupEntryLinks')
          .mockImplementation(
              async (_p, _l, o: any) => (opts.links ?? (() => ok([])))(o.entry));
  const delLink = spyOn(CatalogClient.prototype, 'deleteEntryLink')
                      .mockImplementation(
                          async (_p, _l, _eg, linkId) =>
                              (opts.delLink ?? (() => ok({})))(linkId));
  const getEntry = spyOn(CatalogClient.prototype, 'getEntry')
                       .mockImplementation(
                           async (_p, _l, _eg, entryId) =>
                               (opts.getEntry ?? (() => ok({})))(entryId));
  const getEntryType = spyOn(CatalogClient.prototype, 'getEntryType')
                           .mockImplementation(
                               async (_p, _l, typeId) =>
                                   (opts.entryType ?? (() => ok({})))(typeId));
  const getAspectType = spyOn(CatalogClient.prototype, 'getAspectType')
                            .mockImplementation(
                                async (_p, _l, typeId) => (
                                    opts.aspectType ?? (() => ok({})))(typeId));
  const getProject =
      spyOn(ResourceManagerClient.prototype, 'getProject')
          .mockImplementation(
              async (project) => (opts.project ?? destProject)(project));
  return {
    group,
    getGroup,
    create,
    update,
    list,
    lookup,
    del,
    createLink,
    updateLink,
    getLink,
    lookupLinks,
    delLink,
    getEntry,
    getEntryType,
    getAspectType,
    getProject,
  };
}

// Cloud Resource Manager's answer for the scope's project 'dest', whose number
// is 123456789. Any other project is denied.
function destProject(project: string): ApiResult<any> {
  return project === 'dest' ?
      ok({name: 'projects/123456789', projectId: 'dest'}) :
      err(403, 'Permission denied');
}

describe('deployKnowledgeCatalog: happy path', () => {
  test('writes entries anchor-first, provisioning nothing', async () => {
    // The model entry as the push ends, with a label another writer set.
    const held =
        {displayName: 'sales', labels: {owner: 'data-team', ...WRITING}};
    const {group, create, update, getEntry} =
        stubClient({getEntry: () => ok({entrySource: held})});

    const result = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);

    expect(result.success).toBe(true);
    expect(result.created).toBe(3);
    expect(result.updated).toBe(0);

    // Push provisions neither the entry group nor any type -- both are created
    // at `init` -- so it only writes the three entries.
    expect(group).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(3);

    // The model anchor is written before its children, labeled as writing.
    expect(create.mock.calls[0][3]).toBe('sales');
    expect(create.mock.calls[0][4]!.entrySource!.labels).toEqual(WRITING);
    expect(create.mock.calls[0][4]!
               .aspects!['dataplex-types.global.semantic-model']
               .data?.specVersion)
        .toBe('0.3.0.dev0/google');
    // One more write labels it finished. It reads the entry first, sends back
    // what the entry holds then, and names only the entrySource.
    expect(getEntry.mock.calls.map(c => c.slice(3)))
        .toEqual([['sales', undefined, {keepSourceResource: true}]]);
    const finish = update.mock.calls.map(([e, mask]) => [e.entrySource, mask]);
    expect(finish).toEqual([[
      {...held, labels: {owner: 'data-team', ...FINISHED}}, ['entry_source']
    ]]);
  });

  test('writes each third-party block of a 0.3.0 model with its data as JSON ' +
           'text',
       async () => {
         const {create} = stubClient();
         const loaded = models([{
           name: 'sales.yaml',
           text: `version: "0.3.0.dev0"
name: sales
datasets:
  - name: orders
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
    primary_key: [id]
    fields:
      - name: id
        expression: {sql: id}
        nonportable_extensions:
          - {vendor_name: DBT, data: {model: orders}}
          - {vendor_name: DBT, data: {tags: [a]}}
`,
         }]);
         const result = await deployKnowledgeCatalog(loaded, CTX, OPTS);

         expect(result.success).toBe(true);
         const anchor = create.mock.calls.find(c => c[3] === 'sales')![4]!;
         expect(anchor.aspects!['dataplex-types.global.semantic-model']
                    .data?.specVersion)
             .toBe('0.3.0.dev0');
         const orders = create.mock.calls.find(c => c[3] === 'sales/entities/orders')![4]!;
         expect(orders.aspects!['dataplex-types.global.sql-expressions'].data)
             .toEqual({fieldExpressions: [{name: 'id', sql: 'id'}]});
         expect(orders.aspects![
             'dataplex-types.global.semantic-extensions@Schema.id'].data)
             .toEqual({
               customExtensions: [
                 {vendorName: 'DBT', data: '{"model":"orders"}'},
                 {vendorName: 'DBT', data: '{"tags":["a"]}'},
               ],
             });
       });
});

describe('deployKnowledgeCatalog: re-push upserts', () => {

  test('a failed entry update fails the push, naming the entry', async () => {
    stubClient({
      create: () => err(409, 'entry already exists'),
      update: err(500, 'update boom'),
    });

    const result = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);

    expect(result.success).toBe(false);
    expect(result.details).toBe('Model \'sales\': entry \'sales\': update boom');
  });
});

// A call whose request cannot be sent, such as when the network is down,
// throws: the API client lets fetch's `TypeError: fetch failed` through.
describe('deployKnowledgeCatalog: a thrown error', () => {
  const fetchFailed = (): never => {
    throw new TypeError('fetch failed');
  };

  test.each([
    ['its message', fetchFailed, 'fetch failed'],
    ['\'unknown error\' when its message is blank', (): never => {
      throw new Error(' ');
    }, 'unknown error'],
  ])('a write that throws fails the push with %s',
     async (_name, create, details) => {
       stubClient({create});

       const result = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);

       expect(result).toMatchObject({success: false, details});
     });

  test('a delete of another model that throws fails the push before any ' +
           'write',
       async () => {
         const {create} = stubClient({
           existing: [{id: 'old', type: MODEL_TYPE}],
           del: fetchFailed,
         });

         const result = await deployKnowledgeCatalog(
             models(DOCS), CTX, {...OPTS, forceRemove: true});

         expect(result).toMatchObject({success: false, details: 'fetch failed'});
         expect(create).not.toHaveBeenCalled();
       });

  test('a link lookup that throws fails the push before any write',
       async () => {
         const {create} = stubClient({
           existing: [{id: 'sales/entities/orders', type: ENTITY_TYPE}],
           links: fetchFailed,
         });

         const result = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);

         expect(result).toMatchObject({
           success: false,
           details: "Looking up entry links for 'sales/entities/orders' from " +
               "model 'sales' failed: fetch failed",
         });
         expect(create).not.toHaveBeenCalled();
       });
});

describe('deployKnowledgeCatalog: other writers\' fields', () => {
  // The entry each update call sent for entry `id`.
  const updated = (update: any, id: string) => update.mock.calls.find(
      (c: any[]) => c[0].name.endsWith(`/entries/${id}`))!;
  const ENTITY = 'sales/entities/orders';
  // Labels another writer set on the model entry and on its orders entity.
  const labeled = () => [
    {id: 'sales', type: MODEL_TYPE, labels: {'owner': 'data-team'}},
    {id: ENTITY, type: ENTITY_TYPE, labels: {'owner': 'data-team'}},
  ];
  const exists = () => err(409, 'entry already exists');

  // The update replaces the whole entrySource, so it carries them over.
  test('a re-push keeps the labels another writer set', async () => {
    const {update} = stubClient({create: exists, existing: labeled()});
    expect((await deployKnowledgeCatalog(models(DOCS), CTX, OPTS)).success)
        .toBe(true);
    const [entry, mask] = updated(update, 'sales');
    expect(entry.entrySource.labels)
        .toEqual({'owner': 'data-team', ...WRITING});
    // The mask names the entrySource, so Dataplex stores the labels.
    expect(mask).toContain('entry_source');
    expect(updated(update, ENTITY)[0].entrySource.labels)
        .toEqual({'owner': 'data-team'});
  });

  test('a re-push keeps the source fields another writer set', async () => {
    const source = {
      resource: '//bigquery.googleapis.com/projects/p/datasets/d/tables/t',
      system: 'other-tool',
      platform: 'gcp',
      createTime: '2026-01-02T03:04:05Z',
      updateTime: '2026-02-03T04:05:06Z',
    };
    // kcmd owns the display name and the description. This model sets no
    // description.
    const listed = {
      ...source,
      displayName: 'renamed in console',
      description: 'set by an earlier push',
    };
    const {create, update} = stubClient({
      create: exists,
      existing: [
        {id: 'sales', type: MODEL_TYPE, source: listed},
        {id: ENTITY, type: ENTITY_TYPE, source: listed},
      ],
    });
    expect((await deployKnowledgeCatalog(models(DOCS), CTX, OPTS)).success)
        .toBe(true);
    // kcmd's own fields come from the entry it emitted.
    const emitted = (id: string): Record<string, any> =>
        create.mock.calls.find((c: any[]) => c[3] === id)![4]!.entrySource!;
    expect(updated(update, 'sales')[0].entrySource)
        .toEqual({...source, ...emitted('sales')});
    expect(emitted('sales')).toEqual({displayName: 'sales', labels: WRITING});
    expect(updated(update, ENTITY)[0].entrySource)
        .toEqual({...source, ...emitted(ENTITY)});
  });

  // Another writer can create an entry after the listing.
  test('an entry the listing lacks is read before its update, and its ' +
           'fields are kept',
       async () => {
         const source = {
           system: 'other-tool',
           labels: {'owner': 'data-team'},
         };
         const {getEntry, update} = stubClient({
           create: exists,
           // A listed entry with no entrySource is not read again.
           existing: [{id: ENTITY, type: ENTITY_TYPE}],
           getEntry: (id) => ok(id === 'sales' ? {entrySource: source} : {}),
         });
         expect((await deployKnowledgeCatalog(models(DOCS), CTX, OPTS)).success)
             .toBe(true);
         expect(updated(update, 'sales')[0].entrySource).toEqual({
           system: 'other-tool',
           displayName: 'sales',
           labels: {'owner': 'data-team', ...WRITING},
         });
         // The read keeps the stored resource as it is.
         const read = getEntry.mock.calls.find((c: any[]) => c[3] === 'sales')!;
         expect(read[5]).toEqual({keepSourceResource: true});
         expect(getEntry.mock.calls.map((c: any[]) => c[3]))
             .not.toContain(ENTITY);

         mock.restore();
         stubClient({create: exists, getEntry: () => err(403, 'denied')});
         const failed = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);
         expect(failed.success).toBe(false);
         expect(failed.details)
             .toContain('entry \'sales\': reading it before the update: ');
       });

  // A relative `projects/<number>` name would otherwise come back with the
  // project id, which push would then write.
  test('push writes a listed resource back as stored, with no project ' +
           'lookup',
       async () => {
         const resource = 'projects/123456789/locations/us/things/t';
         const listed =
             {name: entryName('sales'), entryType: MODEL_TYPE,
              entrySource: {resource}};
         spyOn(CatalogClient.prototype, '_get')
             .mockImplementation(
                 (async (name: string) => name.endsWith('/entries') ?
                      ok({entries: [listed]}) :
                      name.endsWith(':lookupEntry') ?
                      ok(structuredClone(listed)) :
                      err(404, 'not found')) as any);
         const lookup =
             spyOn(ResourceManagerClient.prototype, 'getProject')
                 .mockResolvedValue(ok({projectId: 'other-proj'}) as any);
         const {update} = stubClient({create: exists});
         // stubClient replaces listEntries and lookupEntry; the real ones read
         // through `_get`.
         (CatalogClient.prototype.listEntries as any).mockRestore();
         (CatalogClient.prototype.lookupEntry as any).mockRestore();

         expect((await deployKnowledgeCatalog(models(DOCS), CTX, OPTS)).success)
             .toBe(true);
         expect(updated(update, 'sales')[0].entrySource.resource)
             .toBe(resource);
         expect(lookup).not.toHaveBeenCalled();
       });
});

describe('deployKnowledgeCatalog: a re-push reads each entry first', () => {
  const ENTITY = 'sales/entities/orders';
  const TYPES = 'projects/dataplex-types/locations/global/aspectTypes';

  // The entries a first push of DOCS with `opts` creates, by entry id, as the
  // catalog then holds them: the model entry labeled finished.
  async function pushed(opts = OPTS): Promise<Map<string, any>> {
    const {create} = stubClient();
    await deployKnowledgeCatalog(models(DOCS), CTX, opts);
    const held = new Map(create.mock.calls.map(c => {
      const entry: any = structuredClone(c[4]);
      if (entry.entrySource.labels) entry.entrySource.labels = FINISHED;
      return [c[3], entry];
    }));
    mock.restore();
    return held;
  }

  // Pushes DOCS again with `opts` over `held`. An entry `held` lacks is
  // listed, and its read fails.
  async function repush(held: Map<string, any>, ids: string[], opts = OPTS) {
    const stub = stubClient({
      create: EXISTS,
      existing: ids.map(id => ({id, type: (held.get(id) ?? {}).entryType})),
      lookup: id => held.has(id) ? ok(held.get(id)) : err(500, 'unavailable'),
    });
    const result = await deployKnowledgeCatalog(models(DOCS), CTX, opts);
    const updates = stub.update.mock.calls.map(
        ([e, mask]) => [entryIdOf(e.name), mask, e.entrySource?.labels]);
    return {result, updates, lookup: stub.lookup};
  }

  const entity = (held: Map<string, any>) => held.get(ENTITY);
  const rows: [string, (held: Map<string, any>) => void, boolean][] = [
    ['an entry held as push writes it', () => {}, false],
    ['a display name edited in the console',
     held => entity(held).entrySource.displayName = 'Orders', true],
    ['a stored location, which Dataplex sets',
     held => entity(held).entrySource.location = 'us', false],
    ['an empty list stored where the update sends none',
     held => entity(held).entrySource.ancestors = [], false],
    ['a stored source field the update drops',
     held => entity(held).entrySource.ancestors = [{name: 'a', type: 't'}],
     true],
    ['a label another writer set',
     held => entity(held).entrySource.labels = {owner: 'data-team'}, false],
    // As Dataplex returns aspects: keyed with the types project number, and
    // with their data in its own key order.
    ['aspect keys with the types project number and data in another order',
     held => entity(held).aspects = Object.fromEntries(
         Object.entries(entity(held).aspects).map(([key, a]: [string, any]) => [
           key.replace('dataplex-types.', '655216118709.'),
           {...a, data: Object.fromEntries(Object.entries(a.data).reverse())},
         ])),
     false],
    ['an aspect edited in the console',
     held => entity(held).aspects['dataplex-types.global.semantic-entity']
                 .data.primaryKey = ['o_totalprice'],
     true],
    ['a push-owned aspect push does not send',
     held => entity(held).aspects['dataplex-types.global.overview'] =
         {aspectType: `${TYPES}/overview`, data: {examples: []}},
     true],
    ['a field instance of a type the update names only at the entry',
     held => entity(held).aspects[
         'dataplex-types.global.sql-expressions@Schema.o_orderkey'] =
         {aspectType: `${TYPES}/sql-expressions`, data: {}},
     false],
    ['a field instance push does not send',
     held => entity(held).aspects[
         'dataplex-types.global.guidelines@Schema.o_orderkey'] =
         {aspectType: `${TYPES}/guidelines`, data: {instructions: 'Key.'}},
     true],
    ['a read that fails', held => held.delete(ENTITY), true],
  ];
  for (const [what, edit, written] of rows) {
    test(`${what} ${written ? 'is' : 'is not'} written`, async () => {
      const held = await pushed();
      const ids = [...held.keys()];
      edit(held);

      const {result, updates} = await repush(held, ids);

      expect(result).toMatchObject({
        success: true,
        created: 0,
        updated: written ? 1 : 0,
        unchangedEntries: written ? 2 : 3,
      });
      // The unchanged model entry gets its labels in writes of their own.
      expect(updates).toEqual(
          written ? [
            ['sales', ['entry_source'], WRITING],
            [ENTITY, ['entry_source', 'aspects'], undefined],
            ['sales', ['entry_source'], FINISHED],
          ] :
                    []);
    });
  }

  // A push that stopped before its last write leaves the label at writing.
  // One from before the label has none.
  for (const [what, labels] of [
         ['labeled writing', WRITING],
         ['with no label', undefined],
       ] as const) {
    test(`an unchanged model entry ${what} gets both labels`, async () => {
      const held = await pushed();
      held.get('sales').entrySource.labels = labels;

      const {result, updates} = await repush(held, [...held.keys()]);

      expect(result)
          .toMatchObject({success: true, updated: 0, unchangedEntries: 3});
      expect(updates).toEqual([
        ['sales', ['entry_source'], WRITING],
        ['sales', ['entry_source'], FINISHED],
      ]);
    });
  }

  // A domain-scoped project ID holds a dot.
  test('an entry whose types live in a project with a dot in its ID is read',
       async () => {
         const types = 'google.com:dataplex-autopush-types';
         const opts = {...OPTS, systemTypeProject: types};
         const held = await pushed(opts);

         const {result, updates, lookup} =
             await repush(held, [...held.keys()], opts);

         expect(result)
             .toMatchObject({success: true, updated: 0, unchangedEntries: 3});
         expect(updates).toEqual([]);
         // The planning read of the model entry follows its version read.
         const read =
             lookup.mock.calls.filter(c => c[2] === entryName('sales')).at(-1)!;
         expect(read[3]!.aspects)
             .toContain(
                 `projects/${types}/locations/global/aspectTypes/` +
                 'semantic-model');
       });

  // Dataplex spells the project of each type as a number, and the real read
  // turns it back into the project ID through Resource Manager.
  test('an entry Dataplex returns with its types project as a number is ' +
           'unchanged',
       async () => {
         const types = 'google.com:dataplex-autopush-types';
         // crm's cache outlives the test, so no other test uses this number.
         const number = '987654321098';
         const opts = {...OPTS, systemTypeProject: types};
         const held = await pushed(opts);
         const byNumber = (s: string) => s.replace(types, number);
         // The aspect types each read of the model entry names.
         const asked: string[][] = [];
         spyOn(CatalogClient.prototype, '_get')
             .mockImplementation((async (name: string, params: any) => {
               if (!name.endsWith(':lookupEntry')) return err(404, 'not found');
               const entry = held.get(entryIdOf(params.entry));
               if (entry === held.get('sales')) asked.push(params.aspectTypes);
               return ok({
                 ...structuredClone(entry),
                 entryType: byNumber(entry.entryType),
                 aspects: Object.fromEntries(
                     Object.entries(entry.aspects)
                         .map(([key, a]: [string, any]) => [
                           byNumber(key),
                           {...a, aspectType: byNumber(a.aspectType)},
                         ])),
               });
             }) as any);
         const {create, update} = stubClient({
           existing: [...held.keys()],
           project: p => p === number ?
               ok({name: `projects/${number}`, projectId: types}) :
               err(403, 'Permission denied'),
         });
         // stubClient replaces lookupEntry; the real one reads through `_get`.
         (CatalogClient.prototype.lookupEntry as any).mockRestore();
         const read = spyOn(CatalogClient.prototype, 'lookupEntry');

         const result = await deployKnowledgeCatalog(models(DOCS), CTX, opts);

         expect(result).toMatchObject(
             {success: true, created: 0, updated: 0, unchangedEntries: 3});
         expect(create).not.toHaveBeenCalled();
         expect(update).not.toHaveBeenCalled();
         // The planning read of the model entry follows its version read. It
         // names each type with the project ID, and comes back with the number
         // turned into that ID.
         expect(asked.at(-1)).toContain(
             `projects/${types}/locations/global/aspectTypes/semantic-model`);
         const reads = read.mock.calls.map(c => entryIdOf(c[2]));
         const model = (await (read.mock.results[reads.lastIndexOf('sales')]
                                   .value as Promise<any>)).result;
         expect(Object.keys(model.aspects))
             .toContain(`${types}.global.semantic-model`);
       });

  // An aspect key that names no aspect type stops the read of its entry
  // before the read is sent. Push then writes that entry as it would with no
  // read, and reads the others.
  test.each(['0', '1'] as const)(
      'an entry whose aspect key names no aspect type is written unread ' +
          '(KCMD_OSSIE_0_3_KC_METADATA=%s)',
      async (kcMeta) => {
        await withOssie03KcMetadata(kcMeta, async () => {
          const held = await pushed();
          const resources =
              generateCatalogResources(models(DOCS)[0].model, OPTS);
          resources.entries.find(e => entryIdOf(e.name) === ENTITY)!
              .aspects!['bad'] = {aspectType: 'bad', data: {}};
          const {lookup, create, update} = stubClient({
            create: EXISTS,
            existing: [...held.keys()],
            lookup: id => ok(held.get(id)),
          });

          const result = await deployEmittedModels(
              [{model: 'sales', resources}], [], CTX, OPTS);

          expect(result).toMatchObject(
              {success: true, created: 0, updated: 1, unchangedEntries: 2});
          // The model entry is also read for its version.
          expect(lookup.mock.calls.map(c => entryIdOf(c[2])).sort())
              .toEqual(['sales', 'sales', 'sales/metrics/total_revenue']);
          expect(create.mock.calls.map(c => c[3])).toEqual([ENTITY]);
          const T = 'dataplex-types.global';
          expect(update.mock.calls.map(
                     ([e, mask, keys, deleteMissing]) =>
                         [entryIdOf(e.name), mask, keys?.sort(), deleteMissing]))
              .toEqual([
                ['sales', ['entry_source'], undefined, undefined],
                [
                  ENTITY, ['entry_source', 'aspects'],
                  [
                    'bad', `${T}.guidelines`, `${T}.guidelines@*`,
                    `${T}.overview`, `${T}.overview@*`, `${T}.schema`,
                    `${T}.semantic-entity`,
                    ...(kcMeta === '1' ?
                            [`${T}.semantic-extended-metadata@*`] :
                            []),
                    `${T}.semantic-extensions`,
                    `${T}.semantic-extensions@*`, `${T}.sql-expressions`
                  ],
                  true
                ],
                ['sales', ['entry_source'], undefined, undefined],
              ]);
        });
      });

  test('a failed write of the label alone names the label', async () => {
    const held = await pushed();
    entity(held).entrySource.displayName = 'Orders';
    stubClient({
      create: EXISTS,
      update: err(503, 'Service unavailable.'),
      existing: [...held.keys()],
      lookup: id => ok(held.get(id)),
    });

    const result = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);

    expect(result.details)
        .toBe(
            'Model \'sales\': setting the kcmd-push-state label of entry ' +
            '\'sales\' to writing failed: Service unavailable. Push again ' +
            'before you pull.');
  });

  // The catalog's copy of `resources`: each entry as emitted, with the model
  // entry labeled finished.
  function storedCopy(resources: {entries: any[]}): Map<string, any> {
    return new Map(resources.entries.map((e, i) => {
      const entry = structuredClone(e);
      if (!i) entry.entrySource = {...entry.entrySource, labels: FINISHED};
      return [entryIdOf(entry.name), entry];
    }));
  }

  // A stub catalog that holds `held` and lists `others` beside it. The
  // listing carries each held entry's entrySource. `writes` records each write
  // in order: an entry update as `update:<id>:<push state it sets>`, and each
  // create, delete and link write by its id.
  function holding(
      held: Map<string, any>, more: Parameters<typeof stubClient>[0] = {},
      others: {id: string, type?: string}[] = []) {
    const stub = stubClient({
      create: EXISTS,
      existing: [
        ...[...held.values()].map(e => {
          const {labels, ...source} = e.entrySource ?? {};
          return {id: entryIdOf(e.name), type: e.entryType, labels, source};
        }),
        ...others,
      ],
      lookup: id => held.has(id) ? ok(held.get(id)) : err(404, 'not found'),
      ...more,
    });
    const writes: string[] = [];
    const record = (spy: any, name: (...args: any[]) => string) => {
      const answer = spy.getMockImplementation();
      spy.mockImplementation(async (...args: any[]) => {
        writes.push(name(...args));
        return answer(...args);
      });
    };
    record(stub.update, e => `update:${entryIdOf(e.name)}:${
                            e.entrySource?.labels?.['kcmd-push-state'] ?? ''}`);
    record(stub.create, (_p, _l, _eg, id) => `create:${id}`);
    record(stub.del, (_p, _l, _eg, id) => `delete:${id}`);
    record(stub.createLink, (_p, _l, _eg, id) => `createLink:${id}`);
    record(stub.updateLink, link => `updateLink:${entryIdOf(link.name)}`);
    record(stub.delLink, (_p, _l, _eg, id) => `deleteLink:${id}`);
    return {...stub, writes};
  }

  const emitted = (docs: typeof DOCS, opts: Record<string, any> = OPTS) =>
      generateCatalogResources(models(docs)[0].model, opts as any);
  const BRACKETED = (...writes: string[]) =>
      ['update:sales:writing', ...writes, 'update:sales:finished'];

  test('deleting another model under --force-remove writes no label on an ' +
           'unchanged model',
       async () => {
         const {update, writes} = holding(
             storedCopy(emitted(DOCS)), {}, [{id: 'other', type: MODEL_TYPE}]);
         // A label write that failed would leave the model at writing.
         let updates = 0;
         const answer = update.getMockImplementation()!;
         update.mockImplementation(
             async (...args: any[]) => ++updates === 2 ?
                 err(503, 'Service unavailable.') :
                 (answer as any)(...args));

         const result = await deployKnowledgeCatalog(
             models(DOCS), CTX, {...OPTS, forceRemove: true});

         expect(result).toMatchObject({
           success: true,
           created: 0,
           updated: 0,
           unchangedEntries: 3,
           deleted: 1,
         });
         expect(writes).toEqual(['delete:other']);
       });

  test('a model that only drops an entry deletes it between the labels',
       async () => {
         const {writes} = holding(storedCopy(emitted(DOCS)));
         const withoutMetric = [{
           name: 'sales.yaml',
           text: OSSIE.replace(/\nmetrics:[\s\S]*$/, '\n'),
         }];

         const result =
             await deployKnowledgeCatalog(models(withoutMetric), CTX, OPTS);

         expect(result).toMatchObject({
           success: true,
           created: 0,
           updated: 0,
           unchangedEntries: 2,
           deleted: 1,
         });
         expect(writes)
             .toEqual(BRACKETED('delete:sales/metrics/total_revenue'));
       });

  // STAR's links as lookupEntryLinks returns them after a push of STAR.
  // Dataplex spells a looked-up link's project with the number.
  const starLinks = () =>
      structuredClone(emitted(STAR_DOCS).entryLinks).map(link => ({
        ...link,
        name: link.name!.replace('/dest/', '/123456789/'),
        entryReferences: link.entryReferences.map(
            r => ({...r, name: r.name.replace('/dest/', '/123456789/')})),
      }));

  // Pushes STAR again over the entries `held`, by default the ones a push of
  // STAR left, while lookupEntryLinks finds `links`.
  async function repushStar(
      links: any[], held = storedCopy(emitted(STAR_DOCS))) {
    const {writes} = holding(held, {links: linksTo(...links)});
    const result = await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);
    return {result, writes};
  }

  test('a link whose aspect changed is updated between the labels',
       async () => {
         const links = starLinks();
         const edited =
             links.find(l => entryIdOf(l.name) === STAR_SEMANTIC_LINK)!;
         Object.values(edited.aspects!)[0].data = {};

         const {result, writes} = await repushStar(links);

         expect(result).toMatchObject({
           success: true,
           created: 0,
           updated: 0,
           unchangedEntries: 6,
           linked: 1,
           unchangedLinks: 2,
         });
         expect(writes).toEqual(BRACKETED(`updateLink:${STAR_SEMANTIC_LINK}`));
       });

  // An entity that no longer extends another leaves its reference link.
  test('an orphaned link is deleted between the labels', async () => {
    const id = semanticLinkId('extends', 'sales', 'orders', 'customer');
    const orphan = directed(
        'reference', id, 'sales/entities/orders', 'sales/entities/customer');

    const {result, writes} = await repushStar([...starLinks(), orphan]);

    expect(result).toMatchObject({
      success: true,
      updated: 0,
      unchangedEntries: 6,
      linked: 0,
      unchangedLinks: 3,
      unlinked: 1,
    });
    expect(writes).toEqual(BRACKETED(`deleteLink:${id}`));
  });

  // A push that changed the relationship's `from` entity from supplier to
  // orders stopped while deleting the old reference link, which kept its ID.
  // It had written every entry and deleted the semantic-link from supplier
  // to customer. The model entry is still labeled writing. The supplier
  // entity is still there, since push deletes entries last.
  test('a link whose endpoints changed is deleted and created again between ' +
           'the labels',
       async () => {
         const held = storedCopy(emitted(STAR_DOCS));
         held.get('sales').entrySource.labels = WRITING;
         const supplier = 'sales/entities/supplier';
         held.set(supplier, {
           ...structuredClone(held.get('sales/entities/customer')),
           name: entryName(supplier),
         });
         const stale = directed(
             'reference', STAR_REFERENCES[0],
             'sales/relationships/orders_to_customer', supplier);
         const target = starLinks().filter(
             l => entryIdOf(l.name) === STAR_REFERENCES[1]);

         const {result, writes} = await repushStar([...target, stale], held);

         expect(result).toMatchObject({
           success: true,
           updated: 0,
           unchangedEntries: 6,
           deleted: 1,
           linked: 2,
           unchangedLinks: 1,
           unlinked: 0,
         });
         expect(writes).toEqual(BRACKETED(
             `deleteLink:${STAR_REFERENCES[0]}`,
             `createLink:${STAR_SEMANTIC_LINK}`,
             `createLink:${STAR_REFERENCES[0]}`, `delete:${supplier}`));
       });

  // Actions live in custom types in the destination project, here a
  // domain-scoped one. The model entry also carries an overview sidecar.
  test('an unchanged model with actions and an overview sidecar gets no write',
       async () => {
         const opts = {
           ...OPTS,
           project: 'google.com:dest',
           overviews: new Map([['commerce', {content: '# Commerce'}]]),
         };
         const held = storedCopy(emitted(ACTIONS_DOCS, opts));
         const {lookup, writes} = holding(held);

         const result = await deployKnowledgeCatalog(
             models(ACTIONS_DOCS), CTX, opts);

         expect(result).toMatchObject(
             {success: true, updated: 0, unchangedEntries: held.size});
         expect(writes).toEqual([]);
         expect(lookup.mock.calls.flatMap(c => c[3]?.aspects ?? []))
             .toContain(
                 'projects/google.com:dest/locations/global/aspectTypes/' +
                 'semantic-action');
       });

  // An entity whose fields carry `aiContext`, one entry per field, and a
  // lookup that answers as Dataplex does: at most 100 aspects per read, of
  // the types and at the paths the read names.
  const wideDocs = (fields: number, aiContext: string) => [{
    name: 'sales.yaml',
    text: OSSIE.replace(/\nmetrics:[\s\S]*$/, '\n')
              .replace(/    fields:\n[\s\S]*$/, `    fields:\n${
                  Array.from({length: fields}, (_, i) =>
                      `      - name: o_orderkey${i ? i : ''}\n` +
                          '        expression: {nonportable_dialects: ' +
                          `[{dialect: ANSI_SQL, expression: o_orderkey${i}}]}\n` +
                          `        ai_context: ${aiContext}\n`)
                      .join('')}`),
  }];
  const capped = (held: Map<string, any>) =>
      async (_p: string, _l: string, name: string, read: any = {}) => {
    const entry = held.get(entryIdOf(name));
    if (!entry) return err(404, 'not found');
    const named = ([key, a]: [string, any]) =>
        read.aspects.includes(a.aspectType) &&
        (!read.paths || read.paths.includes(key.split('@')[1] ?? ''));
    const aspects = Object.entries(entry.aspects).filter(named).slice(-100);
    return ok(
        {...structuredClone(entry), aspects: Object.fromEntries(aspects)});
  };

  // Every field aspect Knowledge Catalog returns sits at a path the stored
  // schema lists, so the reads by type and by path find them all.
  test('a wide entity with 100 instances of one type is read whole and gets ' +
           'no write',
       async () => {
         const docs = wideDocs(100, '{instructions: Doc.}');
         const held = storedCopy(emitted(docs));
         const {lookup, writes} = holding(held);
         lookup.mockImplementation(capped(held) as any);

         const result = await deployKnowledgeCatalog(models(docs), CTX, OPTS);

         expect(result)
             .toMatchObject({success: true, updated: 0, unchangedEntries: 2});
         expect(writes).toEqual([]);
         // The entity's guidelines came back full, so they were read by path.
         expect(lookup.mock.calls.some(c => c[3]?.paths)).toBe(true);
       });
});

describe('deployKnowledgeCatalog: relationship entry links', () => {

  test('a link that already exists is upserted via updateEntryLink', async () => {
    // Reading the link shows it joins this model's two entities. Its
    // references spell the project with the number and its name with the ID.
    const {createLink, updateLink} = stubClient({
      createLink: starLinkExists(),
      getLink: ok(gotStarLink()),
      updateLink: ok({}),
    });

    const result = await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

    expect(result.success).toBe(true);
    expect(result.linked).toBe(3);
    // Links are written to the same destination the entries are.
    expect(createLink.mock.calls.map(c => c.slice(0, 4)))
        .toEqual([STAR_SEMANTIC_LINK, ...STAR_REFERENCES].map(
            id => ['dest', 'us', 'eg', id]));
    expect(updateLink).toHaveBeenCalledTimes(1);
    // The upsert narrows the patch to the link's aspect keys (semantic-link);
    // UpdateEntryLink has no update mask, so a stale ['aspects'] mask would 400.
    const aspectKeys = updateLink.mock.calls[0][1] ?? [];
    expect(aspectKeys.some((k: string) => k.endsWith('semantic-link'))).toBe(true);
  });

  // The reference link from STAR's relationship to its source entity, as
  // getEntryLink returns it, from when that source was supplier.
  const OLD_SOURCE_LINK = {
    ...directed(
        'reference', STAR_REFERENCES[0],
        'sales/relationships/orders_to_customer', 'sales/entities/supplier'),
    name: linkEntry(STAR_REFERENCES[0], []).name,
  };

  test(
      'a link the lookup did not return whose endpoints changed is deleted ' +
          'and created again',
      async () => {
        // A read by name finds the model's own link under this ID, joining
        // the relationship to supplier. Its references are immutable, so an
        // update would leave the old endpoints.
        let deleted = false;
        const {createLink, delLink, updateLink} = stubClient({
          createLink: (id) => deleted || id !== STAR_REFERENCES[0] ?
              ok({}) :
              err(409, 'entry link already exists'),
          getLink: ok(OLD_SOURCE_LINK),
          delLink: () => {
            deleted = true;
            return ok({});
          },
        });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result.success).toBe(true);
        expect(result.linked).toBe(3);
        expect(result.unlinked).toBe(0);
        expect(delLink.mock.calls.map(c => c[3])).toEqual([
          STAR_REFERENCES[0],
        ]);
        expect(createLink).toHaveBeenCalledTimes(4);
        expect(updateLink).not.toHaveBeenCalled();
      });

  test(
      'when creating that link again fails, the error says to push again',
      async () => {
        let deleted = false;
        stubClient({
          createLink: (id) => id !== STAR_REFERENCES[0] ? ok({}) :
              deleted ? err(500, 'create failed') :
                        err(409, 'entry link already exists'),
          getLink: ok(OLD_SOURCE_LINK),
          delLink: () => {
            deleted = true;
            return ok({});
          },
        });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result.success).toBe(false);
        expect(result.linked).toBe(2);
        expect(result.unlinked).toBe(0);
        expect(result.details)
            .toBe(
                `Model 'sales': entry link '${STAR_REFERENCES[0]}': ` +
                'create failed (push again to restore the link)');
      });

  test(
      'a thrown error creating that link again says to push again',
      async () => {
        let deleted = false;
        stubClient({
          createLink: (id) => {
            if (id !== STAR_REFERENCES[0]) return ok({});
            if (deleted) throw new Error('socket hang up');
            return err(409, 'entry link already exists');
          },
          getLink: ok(OLD_SOURCE_LINK),
          delLink: () => {
            deleted = true;
            return ok({});
          },
        });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result.success).toBe(false);
        expect(result.unlinked).toBe(0);
        expect(result.details)
            .toBe(
                `Model 'sales': entry link '${STAR_REFERENCES[0]}': ` +
                'socket hang up (push again to restore the link)');
      });

  test(
      'a failed update of a link the lookup did not return, whose type and ' +
          'endpoints match, reports the server\'s message',
      async () => {
        // The read showed a link under this ID, so the 403 cannot mean that
        // another link holds the two entries.
        stubClient({
          createLink: starLinkExists(),
          getLink: ok(gotStarLink()),
          updateLink:
              err(403, 'Permission denied on resource (or it may not exist)'),
        });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result.success).toBe(false);
        expect(result.details)
            .toBe(
                `Model 'sales': entry link '${STAR_SEMANTIC_LINK}': ` +
                'Permission denied on resource (or it may not exist)');
      });

  test(
      'a 404 on reading the link after a 409 on createEntryLink fails the ' +
          'push with the 409\'s text and no update when the lookup finds no ' +
          'link between the two entries',
      async () => {
        // No link holds the ID, so the 409 came from another link on the
        // pair, which is gone by the time push looks it up. This push deleted
        // nothing, so the error has no push-again hint.
        const {createLink, updateLink} = stubClient({
          createLink: starLinkExists(
              'EntryLink already exists, for the given entry reference and ' +
              'link type'),
          getLink: err(404, 'EntryLink does not exist.'),
          updateLink: err(403, 'Permission denied on resource'),
        });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result.success).toBe(false);
        expect(result.linked).toBe(2);
        expect(result.details)
            .toBe(
                `Model 'sales': entry link '${STAR_SEMANTIC_LINK}': ` +
                'EntryLink already exists, for the given entry reference and ' +
                'link type');
        expect(createLink).toHaveBeenCalledTimes(3);
        expect(updateLink).not.toHaveBeenCalled();
      });

  test(
      'a 403 or 503 on reading the link after a 409 fails with the read\'s ' +
          'error, and push neither updates nor deletes the link',
      async () => {
        // Push cannot tell whose link holds the ID, or whether its endpoints
        // match.
        for (const read of [
               err(403, 'Permission denied on resource'),
               err(503, 'The service is currently unavailable.'),
             ]) {
          const {updateLink, delLink} = stubClient({
            createLink: () => err(409, 'entry link already exists'),
            getLink: read,
            updateLink: ok({}),
          });

          const result =
              await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

          expect(result.success).toBe(false);
          expect(result.linked).toBe(0);
          expect(result.details)
              .toBe(
                  'Model \'sales\': reading entry link ' +
                  `'${STAR_SEMANTIC_LINK}' failed: ` + read.message);
          expect(updateLink).not.toHaveBeenCalled();
          expect(delLink).not.toHaveBeenCalled();
          mock.restore();
        }
      });

  test(
      'a thrown error reading the link after a 409 names the link and ' +
          'updates nothing',
      async () => {
        const {updateLink} = stubClient({
          createLink: () => err(409, 'entry link already exists'),
        });
        spyOn(CatalogClient.prototype, 'getEntryLink')
            .mockImplementation(async () => {
              throw new Error('socket hang up');
            });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result.success).toBe(false);
        expect(result.details)
            .toBe(
                `Model 'sales': entry link '${STAR_SEMANTIC_LINK}': ` +
                'socket hang up');
        expect(updateLink).not.toHaveBeenCalled();
      });

  test(
      'a hard failure on updateEntryLink fails the push, naming the link',
      async () => {
        stubClient({
          createLink: starLinkExists(),
          getLink: ok(gotStarLink()),
          updateLink: err(500, 'update link boom'),
        });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result.success).toBe(false);
        expect(result.details)
            .toContain(`entry link '${STAR_SEMANTIC_LINK}': update link boom`);
      });

  test('a failed link write fails the push, naming the link', async () => {
    stubClient({
      createLink: () => err(500, 'boom'),
    });

    const result = await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

    expect(result.success).toBe(false);
    expect(result.details).toContain(STAR_SEMANTIC_LINK);
  });

  test(
      'a failed link write in a batch of two keeps the partial linked count',
      async () => {
        stubClient({
          createLink: (id) =>
              id === 'sales-orders-to-lineitem' ? err(500, 'boom') : ok({}),
        });
        const emitted: EmittedModel[] = [{
          model: 'sales',
          resources: {
            entries: [
              {name: entryName('sales'), entryType: MODEL_TYPE},
            ],
            entryLinks: [
              linkEntry(
                  'sales-orders-to-customer',
                  ['sales.entities.orders', 'sales.entities.customer']),
              linkEntry(
                  'sales-orders-to-lineitem',
                  ['sales.entities.orders', 'sales.entities.lineitem']),
            ],
            ownedPrefixes: ['sales.entities.'],
            warnings: [],
          },
        }];

        const result = await deployEmittedModels(emitted, [], CTX, OPTS);

        expect(result.success).toBe(false);
        expect(result.created).toBe(1);
        expect(result.linked).toBe(1);
        expect(result.details)
            .toBe(
                'Model \'sales\': entry link \'sales-orders-to-lineitem\': ' +
                'boom');
      });

  test(
      'a thrown network error on a link write waits for other links in ' +
          'the batch and names the link',
      async () => {
        stubClient({
          createLink: (id) => {
            if (id === 'sales-orders-to-lineitem') {
              throw new Error('socket hang up');
            }
            return ok({});
          },
        });
        const emitted: EmittedModel[] = [{
          model: 'sales',
          resources: {
            entries: [
              {name: entryName('sales'), entryType: MODEL_TYPE},
            ],
            entryLinks: [
              linkEntry(
                  'sales-orders-to-customer',
                  ['sales.entities.orders', 'sales.entities.customer']),
              linkEntry(
                  'sales-orders-to-lineitem',
                  ['sales.entities.orders', 'sales.entities.lineitem']),
            ],
            ownedPrefixes: ['sales.entities.'],
            warnings: [],
          },
        }];

        const result = await deployEmittedModels(emitted, [], CTX, OPTS);

        expect(result.success).toBe(false);
        expect(result.created).toBe(1);
        expect(result.linked).toBe(1);
        expect(result.details)
            .toBe(
                'Model \'sales\': entry link \'sales-orders-to-lineitem\': ' +
                'socket hang up');
      });

  test('a model with no relationships writes no links', async () => {
    const {createLink} = stubClient();

    const result = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);

    expect(result.success).toBe(true);
    expect(result.linked).toBe(0);
    expect(createLink).not.toHaveBeenCalled();
  });
});

// Dataplex's answer to a read of an entry group the caller may not read.
const GROUP_DENIED = 'Permission \'dataplex.entryGroups.get\' denied on resource (or it may not exist)';
// Dataplex's answer to a listing of the entries of that entry group. Some
// Dataplex refusals end with ' (or it may not exist)', as GROUP_DENIED does.
const LIST_DENIED = 'Permission \'dataplex.entries.list\' denied on \'projects/dest/locations/us/entryGroups/eg\'';
const MAY_NOT_EXIST = ' (or it may not exist)';

describe('deployKnowledgeCatalog: validateOnly', () => {
  test('reads the entry group, writes nothing and returns a plan', async () => {
    // A dry run skips push's read of each listed entry it would write. It
    // reads only the model entry, for the version the catalog holds.
    const {getGroup, list, lookup, create} =
        stubClient({existing: [{id: 'sales', type: MODEL_TYPE}]});

    const result = await deployKnowledgeCatalog(
        models(DOCS), CTX, {...OPTS, validateOnly: true});

    expect(result.success).toBe(true);
    expect(result.created).toBe(0);
    expect(getGroup).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledTimes(1);
    expect(lookup.mock.calls.map(c => entryIdOf(c[2]))).toEqual(['sales']);
    expect(create).not.toHaveBeenCalled();
    expect(result.toRemove).toBeUndefined();
    expect(result.plan.join('\n')).toContain('Knowledge Catalog plan');
    expect(result.plan.join('\n')).toContain('sales');
  });

  test.each([
    ['an entry group it may neither read nor list',
     {
       getGroup: err(403, GROUP_DENIED),
       listError: LIST_DENIED + MAY_NOT_EXIST,
     },
     `listing entries in entry group 'eg': Failed to list entries: ${
         LIST_DENIED}${MAY_NOT_EXIST}`],
    ['a model whose link lookup fails',
     {
       existing: [{id: 'sales/entities/orders', type: ENTITY_TYPE}],
       links: () => err(500, 'boom'),
     },
     "Looking up entry links for 'sales/entities/orders' from model 'sales' " +
         'failed: boom'],
  ])('refuses %s, as a push does', async (_name, stub, error) => {
    stubClient(stub);

    const result = await deployKnowledgeCatalog(
        models(DOCS), CTX, {...OPTS, validateOnly: true});

    expect(result.success).toBe(false);
    expect(result.details).toContain(error);
  });
});

// The model entry `id`, with its types in `project`, whose semantic-model
// aspect holds `data`.
function modelEntry(data: object, project = 'dataplex-types', id = 'sales') {
  const type = (kind: string) =>
      `projects/${project}/locations/global/${kind}/semantic-model`;
  const aspect = {aspectType: type('aspectTypes'), data};
  return {name: entryName(id), entryType: type('entryTypes'),
          aspects: {[`${project}.global.semantic-model`]: aspect}};
}

// A read that answers each of `entries` with only the aspects of the types it
// asks for, as Dataplex does, and any other entry with no aspects.
function serving(...entries: any[]) {
  return async (_p: string, _l: string, name: string, o: any = {}) => {
    const e = entries.find(e => e.name === name) ?? {name, aspects: {}};
    return ok({...e, aspects: Object.fromEntries(Object.entries(e.aspects)
        .filter(([, a]: [string, any]) => o.aspects?.includes(a.aspectType)))});
  };
}

describe('deployKnowledgeCatalog: stored model versions', () => {
  const UNREAD = (reason: string) =>
      "push could not read the stored model entry of 'sales' in entry group " +
      "'eg', so it cannot check the model's version and wrote nothing for " +
      `it: ${reason}`;
  const UNSUPPORTED = (model = 'sales', version = '0.4.0') =>
      `the stored version '${version}' of model '${model}' in entry group 'eg' is ` +
      'not supported by this kcmd, so push wrote nothing for it. Upgrade kcmd ' +
      'to a version that supports it, or, if losing that model is ' +
      'acceptable, delete it in Knowledge Catalog and push again.';
  const LISTED = (type = MODEL_TYPE) => ({existing: [{id: 'sales', type}]});
  const V040 = serving(modelEntry({specVersion: '0.4.0'}));
  const OTHER_V040 = serving(modelEntry({specVersion: '0.4.0'}, 'other-types'));
  // As Dataplex words its answers, a reason ends with a period.
  const denied = async () => err(403, 'Permission denied.');
  // Push reads each other model's entry, by the aspect types of its own type,
  // to name a version this kcmd does not support when it refuses the group.
  const REFUSED = "entry group 'eg' already contains model(s) this push does " +
      'not include: ';
  const REMOVE_THEM = 'Re-run with --force-remove to delete them.';
  const STORED_IN = (model: string, version: string) =>
      `Model '${model}' is stored in version '${version}', which this kcmd ` +
      'does not support. Upgrade kcmd to a version that supports it, or, if ' +
      'losing that model is acceptable, re-run with --force-remove to delete ' +
      'it.';
  // Upgrading kcmd does not make a model stored in a 0.2.0.dev0 version
  // readable, so push advises only deleting it.
  const OLDER = `the stored version '0.2.0.dev0/google' of model 'sales' in ` +
      "entry group 'eg' is not supported by this kcmd, so push wrote nothing " +
      'for it. If losing that model is acceptable, delete it in Knowledge ' +
      'Catalog and push again.';
  const OLDER_IN = (model: string) =>
      `Model '${model}' is stored in version '0.2.0.dev0', which this kcmd ` +
      'does not support. If losing that model is acceptable, re-run with ' +
      '--force-remove to delete it.';

  // Each row gives a name for what the catalog holds, the stub's options, the
  // stub's answer to each read of a model entry, and the error push reports.
  // The options may also set `docs` to push other documents than DOCS and
  // `reads` to require that push reads exactly those entries, in that order.
  test.each<[string,
             Parameters<typeof stubClient>[0] &
                 {docs?: typeof DOCS, reads?: string[]},
             any, string]>([
    ['a model entry whose read fails', LISTED(), denied,
     UNREAD('Permission denied.')],
    ['a model entry deleted after the listing', LISTED(),
     async () => err(404, 'Entry not found.'), UNREAD('Entry not found.')],
    ['a model entry whose read throws', LISTED(),
     () => Promise.reject(new Error('fetch failed')), UNREAD('fetch failed')],
    ['a model entry of version 0.4.0 whose types are in another project',
     LISTED(modelEntry({}, 'other-types').entryType), OTHER_V040,
     UNSUPPORTED()],
    // The read names the aspect types of the model entry push writes.
    ['an entry of version 0.4.0 and another type at the model entry\'s name',
     LISTED(ENTITY_TYPE), V040, UNSUPPORTED()],
    // Push checks the version of its own model first, and reads no other
    // model's entry.
    ['a model entry of version 0.4.0 in a group that also holds another model',
     {existing: ['old', 'sales'].map(id => ({id, type: MODEL_TYPE})),
      reads: ['sales']},
     V040, UNSUPPORTED()],
    ['a model entry of version 0.4.0 of a model whose custom types are missing',
     {existing: [{id: 'commerce', type: MODEL_TYPE}],
      entryType: () => err(404, 'not found'), docs: ACTIONS_DOCS},
     serving(modelEntry({specVersion: '0.4.0'}, undefined, 'commerce')),
     UNSUPPORTED('commerce')],
    ['a group that also holds a model of version 0.4.0 whose types are in ' +
         'another project',
     {existing: [{id: 'old', type: modelEntry({}, 'other-types').entryType}]},
     serving(modelEntry({specVersion: '0.4.0'}, 'other-types', 'old')),
     `${REFUSED}old. ${STORED_IN('old', '0.4.0')}`],
    ['a group that also holds a model whose read fails',
     {existing: [{id: 'old', type: MODEL_TYPE}]}, denied,
     `${REFUSED}old. ${REMOVE_THEM}`],
    ['a group that also holds a model of a supported version and one of ' +
         'version 0.4.0',
     {existing: ['old', 'older'].map(id => ({id, type: MODEL_TYPE}))},
     serving(
         modelEntry({specVersion: '0.3.0.dev0'}, undefined, 'old'),
         modelEntry({specVersion: '0.4.0'}, undefined, 'older')),
     `${REFUSED}old, older. Re-run with --force-remove to delete old. ${
         STORED_IN('older', '0.4.0')}`],
    ['a model entry of version 0.2.0.dev0/google',
     LISTED(),
     serving(modelEntry({specVersion: '0.2.0.dev0/google'})), OLDER],
    // A stored 0.4.0 model keeps the advice to upgrade.
    ['a group that also holds models of version 0.2.0.dev0, 0.4.0 and ' +
         '0.3.0.dev0/google',
     {existing: ['old', 'older', 'newer'].map(id => ({id, type: MODEL_TYPE}))},
     serving(
         modelEntry({specVersion: '0.2.0.dev0'}, undefined, 'old'),
         modelEntry({specVersion: '0.4.0'}, undefined, 'older'),
         modelEntry({specVersion: '0.3.0.dev0/google'}, undefined, 'newer')),
     `${REFUSED}old, older, newer. Re-run with --force-remove to delete ` +
         `newer. ${OLDER_IN('old')} ${STORED_IN('older', '0.4.0')}`],
  ])('push writes nothing over %s', async (_, catalog, read, error) => {
    const {docs = DOCS, reads, ...stub} = catalog;
    // Each catalog stops a dry run too.
    for (const validateOnly of [false, true]) {
      const {lookup, create, update, del, getEntryType, getAspectType} =
          stubClient(stub);
      lookup.mockImplementation(read as any);

      const result = await deployKnowledgeCatalog(
          models(docs), CTX, {...OPTS, validateOnly});

      expect(result.details).toBe(error);
      if (reads) {
        expect(lookup.mock.calls.map(c => entryIdOf(c[2]))).toEqual(reads);
      }
      // Push stops before it reads any custom type.
      expect(getEntryType).not.toHaveBeenCalled();
      expect(getAspectType).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(del).not.toHaveBeenCalled();
      mock.restore();
    }
  });
});

describe('deployKnowledgeCatalog: failures', () => {
  test('an entry group that does not exist stops the push before any write',
       async () => {
         const {getGroup, list, create} =
             stubClient({getGroup: err(404, 'not found')});

         const result = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);

         expect(result.details)
             .toBe(
                 "entry group 'eg' does not exist in location 'us' of " +
                 "project 'dest'; run 'kcmd init --semantic-model " +
                 "dest.us.eg' to create it, or correct the scope in " +
                 'catalog.yaml.');
         expect(getGroup).toHaveBeenCalledWith('dest', 'us', 'eg');
         expect(list).not.toHaveBeenCalled();
         expect(create).not.toHaveBeenCalled();
       });

  test('a missing entry group with initFlag --context-set advises kcmd init --context-set',
       async () => {
         stubClient({getGroup: err(404, 'not found')});

         const result = await deployKnowledgeCatalog(
             models(DOCS), CTX, {...OPTS, initFlag: '--context-set'});

         expect(result.details)
             .toBe(
                 "entry group 'eg' does not exist in location 'us' of " +
                 "project 'dest'; run 'kcmd init --context-set " +
                 "dest.us.eg' to create it, or correct the scope in " +
                 'catalog.yaml.');
       });

  test('a refused read of the entry group lets the push go on', async () => {
    stubClient({getGroup: err(403, GROUP_DENIED)});

    const result = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);

    expect(result.success).toBe(true);
  });

  test('after a refused read of the entry group, a failed listing stops the ' +
           'push before any write',
       async () => {
         const {create} = stubClient(
             {getGroup: err(403, GROUP_DENIED), listError: LIST_DENIED});

         const result = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);

         expect(result.details)
             .toBe(
                 "listing entries in entry group 'eg': Failed to list " +
                 `entries: ${LIST_DENIED}`);
         expect(create).not.toHaveBeenCalled();
       });

  test('a read of the entry group that throws stops the push', async () => {
    const {getGroup, list} = stubClient();
    getGroup.mockImplementation(async () => {
      throw new TypeError('fetch failed');
    });

    const result = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);

    expect(result.details).toBe("reading entry group 'eg': fetch failed");
    expect(list).not.toHaveBeenCalled();
  });

  test('a failed anchor write stops before its children', async () => {
    const {create} = stubClient({
      create: (id) => id === 'sales' ? err(500, 'boom') : ok({}),
    });

    const result = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);

    expect(result.success).toBe(false);
    expect(create).toHaveBeenCalledTimes(1);  // anchor only; children skipped
  });

  test(
      'a failed child entry write in a batch of three keeps partial created ' +
          'and updated counts',
      async () => {
        // `STAR_DOCS` writes the anchor (`sales`) first, then the two
        // independent entity entries (`sales/entities/orders` and
        // `sales/entities/customer`) and its relationship entry concurrently
        // in one batch. Let the anchor be updated in place (409 -> 200), the
        // first entity and the relationship be created (200), and the second
        // entity fail (500).
        const {create, update} = stubClient({
          create: (id) => {
            if (id === 'sales') return err(409, 'already exists');
            if (id === 'sales/entities/customer') return err(500, 'boom');
            return ok({});
          },
          update: ok({}),
        });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result.success).toBe(false);
        expect(result.created).toBe(2);  // orders and the relationship
        expect(result.updated).toBe(1);  // sales (anchor)
        expect(result.details)
            .toBe('Model \'sales\': entry \'sales/entities/customer\': boom');
        expect(create).toHaveBeenCalledTimes(4);  // dependent metrics skipped
        expect(update).toHaveBeenCalledTimes(1);
      });

  test(
      'more than one model in a single push is rejected before any write',
      async () => {
        // Only one model per entry group is supported, so a push carrying two
        // documents is rejected up front -- which also means two models can
        // never race for the same entry id.
        const {group, create} = stubClient();
        const docs = [
          {name: 'a.yaml', text: OSSIE},
          {name: 'b.yaml', text: OSSIE},
        ];

        const result = await deployKnowledgeCatalog(models(docs), CTX, OPTS);

        expect(result.success).toBe(false);
        expect(result.details).toContain('one model per entry group');
        expect(group).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
      });

  test('no documents is a hard error for a real push', async () => {
    stubClient();
    const result = await deployKnowledgeCatalog([], CTX, OPTS);
    expect(result.success).toBe(false);
    expect(result.details).toContain('No semantic model documents');
  });

  test('no documents is a clean no-op for validateOnly', async () => {
    stubClient();
    const result =
        await deployKnowledgeCatalog([], CTX, {...OPTS, validateOnly: true});
    expect(result.success).toBe(true);
  });
});

describe('deployKnowledgeCatalog: delete reconciliation', () => {
  // The fixture model 'sales' emits exactly three ids: the anchor 'sales', the
  // entity 'sales/entities/orders', and the metric 'sales/metrics/total_revenue'.
  const EMITTED = ['sales', 'sales/entities/orders', 'sales/metrics/total_revenue'];

  test('deletes entities/metrics/actions removed from the model, scoped by owner',
       async () => {
    // The group also holds three orphans owned by the 'sales' anchor (an
    // entity, a metric and an action no longer in the model) plus two entries
    // owned by a different model. Only the three orphans under 'sales' must be
    // deleted.
    const {del, list} = stubClient({
      existing: [
        ...EMITTED,
        'sales/entities/removed',
        'sales/metrics/removed',
        'sales.actions.Removed',
        'other',
        'other/entities/x',
      ],
    });

    const result = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);

    expect(result.success).toBe(true);
    expect(result.deleted).toBe(3);
    expect(list).toHaveBeenCalledTimes(1);
    const deletedIds = del.mock.calls.map(c => c[3]).sort();
    expect(deletedIds).toEqual([
      'sales.actions.Removed',
      'sales/entities/removed',
      'sales/metrics/removed',
    ]);
  });

  test('recognises owned entries when the server names the project by number',
       async () => {
    // listEntries does not always spell the project the way the scope does: the
    // server mixes ids and numbers, and _fixEntry only normalises them when its
    // Cloud Resource Manager lookup succeeds -- which silently fails for a
    // caller without resourcemanager.projects.get.
    //
    // An exact-prefix match against the scope's project therefore recovered no
    // id at all, so nothing was ever "owned", nothing was deleted, and the push
    // still reported success. Orphans accumulated invisibly.
    const {del} = stubClient({
      existing: [...EMITTED, 'sales/metrics/removed'],
      existingProject: '123456789',
    });

    const result = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);

    expect(result.success).toBe(true);
    expect(result.deleted).toBe(1);
    expect(del.mock.calls.map(c => c[3])).toEqual(['sales/metrics/removed']);
  });

  test('an empty ownedPrefixes entry cannot delete the whole entry group',
       async () => {
    // Unreachable through either current emitter -- both build prefixes from a
    // validated model name -- but deployEmittedModels is exported as the
    // seam for future origins, and it deletes on the strength of what it is
    // handed. An empty prefix matches every id, so without the guard this wipes
    // every entry in the group that the push did not re-emit.
    const {del} = stubClient({
      existing: ['mine', 'someone-elses-entry', 'bigquery.table.42'],
    });

    const result = await deployEmittedModels(
        [{
          model: 'm',
          resources: {
            entries: [{
              name: entryName('mine'),
              entryType: 'x',
              aspects: {},
            }] as any,
            entryLinks: [],
            warnings: [],
            ownedPrefixes: [''],
          },
        }],
        [], CTX, OPTS);

    expect(result.success).toBe(true);
    expect(del).not.toHaveBeenCalled();
    expect(result.deleted).toBe(0);
  });

  test(
      'an emitter that produced no entries deletes nothing even with ' +
          'non-empty ownedPrefixes',
      async () => {
        const {del, lookupLinks, delLink} = stubClient({
          existing: [
            {id: 'sales.entities.orders', type: ENTITY_TYPE},
            {id: 'sales.metrics.total_revenue', type: METRIC_TYPE},
          ],
        });

        const result = await deployEmittedModels(
            [{
              model: 'sales',
              resources: {
                entries: [],
                entryLinks: [],
                warnings: [],
                ownedPrefixes: ['sales.entities.', 'sales.metrics.'],
              },
            }],
            [], CTX, OPTS);

        expect(result.success).toBe(true);
        expect(lookupLinks).not.toHaveBeenCalled();
        expect(delLink).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
        expect(result.deleted).toBe(0);
      });

  test('deletes nothing when the model still emits every entry', async () => {
    const {del} = stubClient({existing: EMITTED});

    const result = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);

    expect(result.success).toBe(true);
    expect(result.deleted).toBe(0);
    expect(del).not.toHaveBeenCalled();
  });

  test('a 404 on an orphan is tolerated (already gone)', async () => {
    const {del} = stubClient({
      existing: [...EMITTED, 'sales/entities/removed'],
      del: () => err(404, 'not found'),
    });

    const result = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);

    expect(result.success).toBe(true);
    expect(result.deleted).toBe(1);
    expect(del).toHaveBeenCalledTimes(1);
  });

  test(
      'a failed delete fails the push, naming the orphaned entry and model ' +
          'while keeping partial counts',
      async () => {
        const {del} = stubClient({
          existing: [
            ...EMITTED,
            'sales/entities/removed',
            'sales/metrics/removed',
          ],
          del: (id) =>
              id === 'sales/metrics/removed' ? err(500, 'boom') : ok({}),
        });

        const result = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);

        expect(result.success).toBe(false);
        expect(result.created).toBe(3);
        expect(result.deleted).toBe(1);
        expect(result.details)
            .toBe(
                'Deleting orphaned entry \'sales/metrics/removed\' from model ' +
                '\'sales\' failed: boom');
        expect(del).toHaveBeenCalledTimes(2);
      });

  test('validateOnly lists the entries push would delete, sorted, and ' +
           'deletes nothing',
       async () => {
         const {del} = stubClient({
           existing: [
             {id: 'sales/metrics/removed', type: METRIC_TYPE},
             {id: 'sales/entities/removed', type: ENTITY_TYPE},
           ],
         });

         const result = await deployKnowledgeCatalog(
             models(DOCS), CTX, {...OPTS, validateOnly: true});

         expect(result.success).toBe(true);
         expect(result.deleted).toBe(0);
         expect(result.plan.slice(-3)).toEqual([
           '  2 entries to remove:',
           '    - sales/entities/removed (semantic-entity)',
           '    - sales/metrics/removed (semantic-metric)',
         ]);
         expect(result.toRemove).toEqual({entries: 2, links: 0});
         expect(del).not.toHaveBeenCalled();
       });

  test('never deletes non-semantic OKF entries whose IDs match model ' +
           'prefixes on push, dry run, or unchanged re-push',
       async () => {
         const DOC_TYPE =
             'projects/dataplex-types/locations/global/entryTypes/document';
         const QUERY_TEMPLATE_TYPE =
             'projects/dataplex-types/locations/global/entryTypes/query-template';
         const okfEntries = [
           {id: 'sales/entities/Help', type: DOC_TYPE},
           {id: 'sales.entities.Help', type: QUERY_TEMPLATE_TYPE},
           {id: 'sales/metrics/KPI', type: DOC_TYPE},
           {id: 'sales/relationships/Notes', type: DOC_TYPE},
           {id: 'sales/entities/Untyped', type: ''},
         ];
         const emitted = generateCatalogResources(models(DOCS)[0].model, OPTS);
         const held = new Map(emitted.entries.map((e, i) => {
           const copy = structuredClone(e);
           if (!i) copy.entrySource = {...copy.entrySource, labels: FINISHED};
           return [entryIdOf(copy.name), copy];
         }));
         const listedHeld = [...held.values()].map(e => {
           const {labels, ...source} = e.entrySource ?? {};
           return {id: entryIdOf(e.name), type: e.entryType, labels, source};
         });

         // Dry run sees zero entries to remove.
         const dryStub = stubClient({
           existing: [...listedHeld, ...okfEntries],
           lookup: id => held.has(id) ? ok(held.get(id)) : err(404, 'not found'),
         });
         const dry = await deployKnowledgeCatalog(
             models(DOCS), CTX, {...OPTS, validateOnly: true});
         expect(dry.success).toBe(true);
         expect(dry.toRemove).toBeUndefined();
         expect(dry.plan.join('\n')).not.toContain('Help');
         expect(dryStub.del).not.toHaveBeenCalled();
         mock.restore();

         // Unchanged re-push sends zero writes and zero deletes.
         const repushStub = stubClient({
           create: EXISTS,
           existing: [...listedHeld, ...okfEntries],
           lookup: id => held.has(id) ? ok(held.get(id)) : err(404, 'not found'),
         });
         const repush = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);
         expect(repush).toMatchObject({
           success: true,
           created: 0,
           updated: 0,
           unchangedEntries: 3,
           deleted: 0,
         });
         expect(repushStub.create).not.toHaveBeenCalled();
         expect(repushStub.update).not.toHaveBeenCalled();
         expect(repushStub.del).not.toHaveBeenCalled();
         mock.restore();

         // Real semantic orphan is deleted while OKF entries stay untouched.
         const orphan = {
           name: entryName('sales/metrics/removed'),
           entryType: METRIC_TYPE,
           aspects: {},
         };
         const mixedStub = stubClient({
           existing: [
             ...listedHeld,
             ...okfEntries,
             {id: 'sales/metrics/removed', type: METRIC_TYPE},
           ],
           lookup: id => id === 'sales/metrics/removed' ?
               ok(orphan) :
               held.has(id) ? ok(held.get(id)) : err(404, 'not found'),
         });
         const mixed = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);
         expect(mixed.success).toBe(true);
         expect(mixed.deleted).toBe(1);
         expect(mixedStub.del.mock.calls.map(c => c[3]))
             .toEqual(['sales/metrics/removed']);
       });
});

// Built-in system entry types, as the catalog reports them on existing entries.
const MODEL_TYPE =
    'projects/dataplex-types/locations/global/entryTypes/semantic-model';
const ENTITY_TYPE =
    'projects/dataplex-types/locations/global/entryTypes/semantic-entity';
const METRIC_TYPE =
    'projects/dataplex-types/locations/global/entryTypes/semantic-metric';
const RELATIONSHIP_TYPE =
    'projects/dataplex-types/locations/global/entryTypes/semantic-relationship';
const SEMANTIC_LINK_TYPE =
    'projects/dataplex-types/locations/global/entryLinkTypes/semantic-link';
const FILE_TYPE =
    'projects/dest/locations/global/entryTypes/semantic-model-file';

// A schema-join entry link, the kind an older kcmd wrote, as lookupEntryLinks
// returns it: `refIds` are the two endpoint entry ids (undirected, both
// UNSPECIFIED).
function linkEntry(id: string, refIds: string[], project = 'dest'): any {
  return {
    name: `projects/${project}/locations/us/entryGroups/eg/entryLinks/${id}`,
    entryLinkType:
        'projects/dataplex-types/locations/global/entryLinkTypes/schema-join',
    entryReferences: refIds.map(
        r => ({
          name: `projects/${project}/locations/us/entryGroups/eg/entries/${r}`,
          type: 'UNSPECIFIED',
        })),
  };
}

// STAR's entries as a second-generation push writes them.
const V2_ENTRIES = [
  {id: 'sales', type: MODEL_TYPE},
  {id: 'sales/entities/orders', type: ENTITY_TYPE},
  {id: 'sales/entities/customer', type: ENTITY_TYPE},
  {id: 'sales/metrics/total_revenue', type: METRIC_TYPE},
  {id: 'sales/metrics/order_count', type: METRIC_TYPE},
  {id: 'sales/relationships/orders_to_customer', type: RELATIONSHIP_TYPE},
];
// A link of type `type` from entry `from` to entry `to`, as
// lookupEntryLinks returns it with the project number `project`.
function directed(
    type: string, id: string, from: string, to: string, project = '123456789') {
  const ref = (entry: string, type: string) =>
      ({name: entryName(entry, project), type});
  return {
    ...linkEntry(id, [], project),
    entryLinkType: `projects/dataplex-types/locations/global/entryLinkTypes/${
        type}`,
    entryReferences: [ref(from, 'SOURCE'), ref(to, 'TARGET')],
  };
}
// A semantic-link from entity `from` to entity `to`.
const semanticLink = (id: string, from: string, to: string) => directed(
    'semantic-link', id, `sales/entities/${from}`, `sales/entities/${to}`);
// The reference links from relationship `rel` to entities `from` and `to`.
const references = (rel: string, from: string, to: string) =>
    [['source', from], ['target', to]].map(
        ([end, entity]) => directed(
            'reference', semanticLinkId('relationship', 'sales', rel, end),
            `sales/relationships/${rel}`, `sales/entities/${entity}`));
// lookupEntryLinks' answer when the catalog holds `links`: the ones that
// reference the looked-up entry.
const linksTo = (...links: any[]) => (entry: string) => ok(links.filter(
    l => l.entryReferences.some(
        (r: any) => entryIdOf(r.name) === entryIdOf(entry))));
// STAR's link from orders to customer, and a link from customer to orders.
const STAR_LINK = semanticLink(STAR_SEMANTIC_LINK, 'orders', 'customer');
const BACK_ID = semanticLinkId('link', 'sales', 'customer', 'orders');
const BACK_LINK = semanticLink(BACK_ID, 'customer', 'orders');
// The ID of a link from orders to supplier, an entity STAR does not have.
const SUPPLIER_ID = semanticLinkId('link', 'sales', 'orders', 'supplier');
// lookupEntryLinks' answer when the catalog holds the links a push of STAR
// writes: STAR_LINK and the reference links from its relationship.
const STAR_LINKS = linksTo(
    STAR_LINK, ...references('orders_to_customer', 'orders', 'customer'));

// STAR_LINK as getEntryLink returns it: Dataplex spells the name as push
// requested it, with the scope's project 'dest'. A new object on each call.
function gotStarLink(): any {
  return {
    ...semanticLink(STAR_SEMANTIC_LINK, 'orders', 'customer'),
    name: linkEntry(STAR_SEMANTIC_LINK, []).name,
  };
}

// createLink's answer when, of the links STAR emits, the catalog holds only
// STAR_LINK: 409 with `message` for it, and 200 for the reference links.
const starLinkExists = (message = 'entry link already exists') =>
    (id: string) => id === STAR_SEMANTIC_LINK ? err(409, message) : ok({});

describe('deployKnowledgeCatalog: link reconciliation', () => {
  // STAR's entity entries as an older kcmd named them, which the destination
  // still holds. The deploy pipeline looks up links via these server-known
  // entities, so they must be in the pre-write listing for a link to be
  // discoverable.
  const STAR_ENTITIES = [
    {id: 'sales.entities.orders', type: ENTITY_TYPE},
    {id: 'sales.entities.customer', type: ENTITY_TYPE},
  ];

  test(
      'a failed orphan delete after another orphan\'s delete freed the ' +
          'pair says to push again',
      async () => {
        // BACK_LINK, from customer to orders, joins the two entities
        // STAR_LINK joins.
        const dropped = semanticLink(SUPPLIER_ID, 'orders', 'supplier');
        const {createLink} = stubClient({
          existing: V2_ENTRIES,
          links: () => ok([BACK_LINK, dropped]),
          delLink: (id) => id === SUPPLIER_ID ?
              err(500, 'delete failed') :
              ok({}),
        });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result.success).toBe(false);
        expect(result.details)
            .toBe(
                `Deleting orphaned entry link '${SUPPLIER_ID}' ` +
                'from model \'sales\' failed: delete failed (push again to ' +
                'restore the link)');
        expect(createLink).not.toHaveBeenCalled();
      });

  test(
      'a failed delete of a link that still joins the pair has no push-again ' +
          'hint',
      async () => {
        // BACK_LINK still joins the two entities STAR_LINK joins, so nothing
        // is missing.
        const {createLink} = stubClient({
          existing: V2_ENTRIES,
          links: linksTo(BACK_LINK),
          delLink: () => err(500, 'delete failed'),
        });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result.success).toBe(false);
        expect(result.details)
            .toBe(
                `Deleting orphaned entry link '${BACK_ID}' from model ` +
                '\'sales\' failed: delete failed');
        expect(createLink).not.toHaveBeenCalled();
      });

  test('never deletes a link that touches an entry outside the model',
     async () => {
       // One endpoint is another model's entity: not owned, so not this model's
       // to reconcile even though it references one of our entities.
       const foreign = linkEntry(
           'sales-orders-to-external',
           ['sales.entities.orders', 'other.entities.x']);
       const {delLink} = stubClient({
         existing: STAR_ENTITIES,
         links: (entry: string) =>
             entry.endsWith('sales.entities.orders') ? ok([foreign]) : ok([]),
       });

       const result = await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

       expect(result.success).toBe(true);
       expect(result.unlinked).toBe(0);
       expect(delLink).not.toHaveBeenCalled();
     });

  test(
      'never deletes a link to an entry with one of the model\'s IDs in ' +
          'another entry group or project',
      async () => {
        // Both links are stored in this entry group, so the lookup returns
        // them. Each is a semantic-link from `orders` under the ID push gives
        // such a link, to an entry with one of the model's IDs in another
        // entry group or project.
        const otherGroup = semanticLink(SUPPLIER_ID, 'orders', 'supplier');
        otherGroup.entryReferences[1].name =
            'projects/123456789/locations/us/entryGroups/other-eg/entries/' +
            'sales/entities/supplier';
        const otherProject = semanticLink(
            semanticLinkId('link', 'sales', 'orders', 'warehouse'), 'orders',
            'warehouse');
        otherProject.entryReferences[1].name =
            entryName('sales/entities/warehouse', '987654321');
        const {delLink} = stubClient({
          existing: V2_ENTRIES,
          links: linksTo(otherGroup, otherProject, STAR_LINK),
        });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result.success).toBe(true);
        expect(result.unlinked).toBe(0);
        expect(delLink).not.toHaveBeenCalled();
      });

  test(
      'a thrown read of a new link ID before a link delete names the model ' +
          'and the link, and deletes nothing',
      async () => {
        const renamedFrom =
            references('old_orders_to_customer', 'orders', 'customer');
        const {delLink} = stubClient({
          existing: V2_ENTRIES,
          links: () => ok([STAR_LINK, ...renamedFrom]),
        });
        spyOn(CatalogClient.prototype, 'getEntryLink')
            .mockImplementation(async () => {
              throw new Error('socket hang up');
            });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result.success).toBe(false);
        expect(result.details)
            .toBe(
                `Model 'sales': entry link '${STAR_REFERENCES[0]}': ` +
                'socket hang up');
        expect(delLink).not.toHaveBeenCalled();
      });

  test(
      'a failed read of a new link ID before a link delete gives the read\'s ' +
          'error without saying the link exists, and deletes nothing',
      async () => {
        // No create has run, so nothing shows that a link holds the ID.
        const renamedFrom =
            references('old_orders_to_customer', 'orders', 'customer');
        const {createLink, delLink} = stubClient({
          existing: V2_ENTRIES,
          links: () => ok([STAR_LINK, ...renamedFrom]),
          getLink: err(503, 'backend unavailable'),
        });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result.success).toBe(false);
        expect(result.details)
            .toBe(
                'Model \'sales\': reading entry link ' +
                `'${STAR_REFERENCES[0]}' failed: backend unavailable`);
        expect(delLink).not.toHaveBeenCalled();
        expect(createLink).not.toHaveBeenCalled();
      });

  test(
      'a 404 on an orphaned link delete is tolerated (already gone) and ' +
          'counts as unlinked',
      async () => {
        const orphan = linkEntry(
            'sales-orders-to-supplier',
            ['sales.entities.orders', 'sales.entities.supplier']);
        const {delLink} = stubClient({
          existing: STAR_ENTITIES,
          links: (entry: string) =>
              entry.endsWith('sales.entities.orders') ? ok([orphan]) : ok([]),
          delLink: () => err(404, 'already gone'),
        });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result.success).toBe(true);
        expect(result.unlinked).toBe(1);
        expect(delLink).toHaveBeenCalledTimes(1);
        expect(delLink.mock.calls[0][3]).toBe('sales-orders-to-supplier');
      });

  test(
      'a failed link delete fails the push, naming the orphaned entry link ' +
          'and model while keeping partial counts',
      async () => {
        const warehouseId =
            semanticLinkId('link', 'sales', 'orders', 'warehouse');
        const orphanA = semanticLink(SUPPLIER_ID, 'orders', 'supplier');
        const orphanB = semanticLink(warehouseId, 'orders', 'warehouse');
        const {createLink, delLink} = stubClient({
          existing: V2_ENTRIES,
          links: (entry: string) => entry.endsWith('sales/entities/orders') ?
              ok([orphanA, orphanB]) :
              ok([]),
          delLink: (id) => id === warehouseId ? err(500, 'boom') : ok({}),
        });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result.success).toBe(false);
        expect(result.created).toBe(6);
        expect(result.linked).toBe(0);
        expect(result.unlinked).toBe(1);
        expect(result.details)
            .toBe(
                `Deleting orphaned entry link '${warehouseId}' ` +
                'from model \'sales\' failed: boom');
        expect(delLink).toHaveBeenCalledTimes(2);
        expect(createLink).not.toHaveBeenCalled();
      });

  // The catalog still holds entity supplier, links from orders to supplier
  // and to warehouse, and, under the ID of the reference link to orders, a
  // reference link to supplier. The lookup returns the two links from orders
  // in the reverse of their ID order.
  test('validateOnly lists the entry and links push would delete, sorted, ' +
           'and the link it would recreate, and writes nothing',
       async () => {
         const supplier = 'sales/entities/supplier';
         const stale = directed(
             'reference', STAR_REFERENCES[0],
             'sales/relationships/orders_to_customer', supplier);
         const toWarehouse =
             semanticLink('orders-to-warehouse', 'orders', 'warehouse');
         const toSupplier =
             semanticLink('orders-to-supplier', 'orders', 'supplier');
         const {create, update, del, createLink, delLink} = stubClient({
           existing: [...V2_ENTRIES, {id: supplier, type: ENTITY_TYPE}],
           links: linksTo(toWarehouse, toSupplier, stale),
         });

         const result = await deployKnowledgeCatalog(
             models(STAR_DOCS), CTX, {...OPTS, validateOnly: true});

         expect(result.success).toBe(true);
         expect(result.plan.slice(-7)).toEqual([
           '  1 entry to remove:', `    - ${supplier} (semantic-entity)`,
           '  2 links to remove:', '    - orders-to-supplier (semantic-link)',
           '    - orders-to-warehouse (semantic-link)',
           '  1 link to recreate:', `    - ${STAR_REFERENCES[0]} (reference)`,
         ]);
         // Push creates the stale link again, so it is not counted.
         expect(result.toRemove).toEqual({entries: 1, links: 2});
         for (const write of [create, update, del, createLink, delLink]) {
           expect(write).not.toHaveBeenCalled();
         }
       });

  test('deletes a link whose BOTH endpoints were removed in this push',
     async () => {
       // The dropped relationship's two endpoints are both entities removed from
       // the model, so the orphan link is reachable ONLY via those removed
       // entries in the pre-write snapshot -- never via a still-emitted entity.
       // Enumerating the snapshot (not the emitted set) is what finds it.
       const orphan = linkEntry(
           'sales-supplier-to-warehouse',
           ['sales.entities.supplier', 'sales.entities.warehouse']);
       const {delLink} = stubClient({
         existing: [
           ...STAR_ENTITIES,
           {id: 'sales.entities.supplier', type: ENTITY_TYPE},
           {id: 'sales.entities.warehouse', type: ENTITY_TYPE},
         ],
         links: (entry: string) =>
             entry.endsWith('sales.entities.supplier') ||
                 entry.endsWith('sales.entities.warehouse')
             ? ok([orphan])
             : ok([]),
       });

       const result = await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

       expect(result.success).toBe(true);
       expect(result.unlinked).toBe(1);
       expect(delLink.mock.calls.map(c => c[3]))
           .toEqual(['sales-supplier-to-warehouse']);
     });

  test('a first push (empty group) issues no link lookups', async () => {
    // No entity of the model exists on the server yet, so there are no
    // existing entity names to pass to lookupEntryLinks.
    const {lookupLinks, delLink} = stubClient();

    const result = await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

    expect(result.success).toBe(true);
    expect(lookupLinks).not.toHaveBeenCalled();
    expect(delLink).not.toHaveBeenCalled();
  });
});

describe('deployKnowledgeCatalog: whole-model removal (--force-remove)', () => {
  test('a model already in the group that this push omits fails without the flag',
     async () => {
       const {create, del} = stubClient({
         existing: [{id: 'old', type: MODEL_TYPE}],
       });

       const result = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);

       expect(result.success).toBe(false);
       expect(result.details).toContain('old');
       expect(result.details).toContain('--force-remove');
       // Nothing is written or deleted -- the guard runs before any mutation.
       expect(create).not.toHaveBeenCalled();
       expect(del).not.toHaveBeenCalled();
     });

  test('a dry run under --force-remove lists the omitted model\'s entries ' +
           'and links and deletes nothing',
       async () => {
         // The listing gives the model entry last.
         const {del, delLink} = stubClient({
           existing: [
             {id: 'old/metrics/m', type: METRIC_TYPE},
             {id: 'old.entities.a', type: ENTITY_TYPE},
             {id: 'old', type: MODEL_TYPE},
           ],
           links: (entry: string) => entry.endsWith('old.entities.a') ?
               ok([linkEntry('old-a-to-b', ['old.entities.a', 'old.entities.b'])]) :
               ok([]),
         });

         const result = await deployKnowledgeCatalog(
             models(DOCS), CTX, {...OPTS, forceRemove: true, validateOnly: true});

         expect(result.success).toBe(true);
         expect(result.plan.slice(-6)).toEqual([
           "  3 entries of model 'old' to remove (--force-remove):",
           '    - old (semantic-model)', '    - old.entities.a (semantic-entity)',
           '    - old/metrics/m (semantic-metric)',
           "  1 link of model 'old' to remove (--force-remove):",
           '    - old-a-to-b (schema-join)',
         ]);
         expect(result.toRemove).toEqual({entries: 3, links: 1});
         expect(del).not.toHaveBeenCalled();
         expect(delLink).not.toHaveBeenCalled();
       });

  test.each([
    ['is refused', () => err(403, 'denied'), 'denied'],
    ['throws', () => {
      throw new TypeError('fetch failed');
    }, 'fetch failed'],
  ])('a dry run under --force-remove fails as push does when the omitted ' +
         'model\'s link lookup %s',
     async (_name, links, message) => {
       stubClient({
         existing: [
           {id: 'old', type: MODEL_TYPE},
           {id: 'old.entities.a', type: ENTITY_TYPE},
         ],
         links,
       });

       const result = await deployKnowledgeCatalog(
           models(DOCS), CTX, {...OPTS, forceRemove: true, validateOnly: true});

       expect(result.success).toBe(false);
       expect(result.details)
           .toBe(
               "Looking up entry links for 'old.entities.a' from removed " +
               `model 'old' failed: ${message}`);
     });

  test('--force-remove reports an error thrown while it plans the omitted ' +
           'model\'s removal, and deletes nothing',
       async () => {
         // A lookup answer that is not a list throws as push reads it.
         const {del, delLink} = stubClient({
           existing: [
             {id: 'old', type: MODEL_TYPE},
             {id: 'old.entities.a', type: ENTITY_TYPE},
           ],
           links: () => ok({} as any),
         });

         const result = await deployKnowledgeCatalog(
             models(DOCS), CTX, {...OPTS, forceRemove: true});

         expect(result.success).toBe(false);
         expect(result.details).toBeTruthy();
         expect(del).not.toHaveBeenCalled();
         expect(delLink).not.toHaveBeenCalled();
       });

  test.each([
    [
      'a link between two omitted models',
      ['old1', 'old2'],
      [
        "  2 entries of model 'old1' to remove (--force-remove):",
        '    - old1 (semantic-model)', '    - old1.entities.a (semantic-entity)',
        "  1 link of model 'old1' to remove (--force-remove):",
        '    - a-to-b (schema-join)',
        "  2 entries of model 'old2' to remove (--force-remove):",
        '    - old2 (semantic-model)', '    - old2.entities.b (semantic-entity)',
      ],
      ['old1', 'old1.entities.a', 'old2', 'old2.entities.b'],
    ],
    // The anchor ID old1 starts old1.sub's, so old1 holds old1.sub's entries.
    [
      'an entry of two omitted models',
      ['old1', 'old1.sub'],
      [
        "  4 entries of model 'old1' to remove (--force-remove):",
        '    - old1 (semantic-model)', '    - old1.entities.a (semantic-entity)',
        '    - old1.sub (semantic-model)',
        '    - old1.sub.entities.b (semantic-entity)',
        "  1 link of model 'old1' to remove (--force-remove):",
        '    - a-to-b (schema-join)',
      ],
      ['old1', 'old1.sub', 'old1.entities.a', 'old1.sub.entities.b'],
    ],
  ])('--force-remove lists, counts and deletes %s once, under the first',
     async (_name, [first, second], plan, deletes) => {
       const cross =
           linkEntry('a-to-b', [`${first}.entities.a`, `${second}.entities.b`]);
       const {del, delLink} = stubClient({
         existing: [
           {id: first, type: MODEL_TYPE},
           {id: `${first}.entities.a`, type: ENTITY_TYPE},
           {id: second, type: MODEL_TYPE},
           {id: `${second}.entities.b`, type: ENTITY_TYPE},
         ],
         links: () => ok([cross]),
       });
       const opts = {...OPTS, forceRemove: true};

       const dryRun = await deployKnowledgeCatalog(
           models(DOCS), CTX, {...opts, validateOnly: true});
       const pushed = await deployKnowledgeCatalog(models(DOCS), CTX, opts);

       expect(dryRun.plan.slice(-plan.length)).toEqual(plan);
       expect(dryRun.toRemove).toEqual({entries: 4, links: 1});
       expect(pushed.deleted).toBe(4);
       expect(pushed.unlinked).toBe(1);
       expect(del.mock.calls.map(c => c[3])).toEqual(deletes);
       expect(delLink.mock.calls.map(c => c[3])).toEqual(['a-to-b']);
     });

  test('--force-remove drops the omitted model (entries + links), then writes',
     async () => {
       const orphanLink = linkEntry(
           'old-a-to-b', ['old.entities.a', 'old.entities.b']);
       const {create, del, delLink} = stubClient({
         existing: [
           {id: 'old', type: MODEL_TYPE},
           {id: 'old.entities.a', type: ENTITY_TYPE},
           {id: 'old.entities.b', type: ENTITY_TYPE},
           {id: 'old.metrics.m', type: METRIC_TYPE},
         ],
         links: (entry: string) =>
             entry.endsWith('old.entities.a') ? ok([orphanLink]) : ok([]),
       });

       const result = await deployKnowledgeCatalog(
           models(DOCS), CTX, {...OPTS, forceRemove: true});

       expect(result.success).toBe(true);
       // The foreign model's 4 entries (anchor first, then its children) and
       // its 1 link are removed...
       expect(result.deleted).toBe(4);
       expect(result.unlinked).toBe(1);
       expect(delLink.mock.calls.map(c => c[3])).toEqual(['old-a-to-b']);
       expect(del.mock.calls.map(c => c[3])).toEqual([
         'old', 'old.entities.a', 'old.entities.b', 'old.metrics.m'
       ]);
       // ...and the current model is still written (3 entries).
       expect(create).toHaveBeenCalledTimes(3);
     });

  test('--force-remove asks Resource Manager for the project number once',
       async () => {
         // Both the removed model's links and this model's link are spelled
         // with the project number 777. The project is one no other test
         // uses, so the module's number cache cannot answer.
         const project = 'once-proj';
         const oldLink = linkEntry(
             'old-a-to-b', ['old.entities.a', 'old.entities.b'], '777');
         const own = directed(
             'semantic-link', STAR_SEMANTIC_LINK, 'sales/entities/orders',
             'sales/entities/customer', '777');
         const {getProject} = stubClient({
           existing: [
             {id: 'old', type: MODEL_TYPE},
             {id: 'old.entities.a', type: ENTITY_TYPE},
             {id: 'old.entities.b', type: ENTITY_TYPE},
             {id: 'sales', type: MODEL_TYPE},
             {id: 'sales/entities/orders', type: ENTITY_TYPE},
             {id: 'sales/entities/customer', type: ENTITY_TYPE},
           ],
           existingProject: project,
           links: (entry: string) =>
               entry.includes('old.entities.') ? ok([oldLink]) : ok([own]),
           createLink: starLinkExists('already exists'),
           project: (p) => p === project ?
               ok({name: 'projects/777', projectId: p}) :
               err(403, 'denied'),
         });

         const result = await deployKnowledgeCatalog(
             models(STAR_DOCS), CTX, {...OPTS, project, forceRemove: true});

         expect(result.success).toBe(true);
         expect(result.unlinked).toBe(1);
         expect(getProject).toHaveBeenCalledTimes(1);
       });

  // Dataplex deletes the anchor's children, and their links, with it. A push
  // that stops after the anchor delete then leaves nothing of the old model,
  // and the deletes after it get 404.
  test('--force-remove deletes the omitted model\'s anchor first, then its ' +
           'links and children',
       async () => {
         const order: string[] = [];
         const link =
             linkEntry('old-a-to-b', ['old.entities.a', 'old.entities.b']);
         const {create} = stubClient({
           existing: [
             {id: 'old.entities.a', type: ENTITY_TYPE},
             {id: 'old', type: MODEL_TYPE},
             {id: 'old.entities.b', type: ENTITY_TYPE},
             {id: 'old.files.old.yaml', type: FILE_TYPE},
           ],
           links: (entry: string) => {
             order.push(`lookup ${entry.split('/').pop()}`);
             return entry.endsWith('old.entities.a') ? ok([link]) : ok([]);
           },
           del: (id) => {
             order.push(id);
             return id === 'old' ? ok({}) : err(404, 'not found');
           },
           delLink: (id) => {
             order.push(id);
             return err(404, 'not found');
           },
         });

         const result = await deployKnowledgeCatalog(
             models(DOCS), CTX, {...OPTS, forceRemove: true});

         expect(result.success).toBe(true);
         expect(order).toEqual([
           'lookup old.entities.a', 'lookup old.entities.b', 'old',
           'old-a-to-b', 'old.entities.a', 'old.entities.b',
           'old.files.old.yaml'
         ]);
         expect(result.deleted).toBe(4);
         expect(result.unlinked).toBe(1);
         expect(create).toHaveBeenCalledTimes(3);
       });

  // Nothing else of the model is deleted either, so the catalog still holds
  // the whole model.
  test('--force-remove deletes nothing else when deleting the omitted ' +
           'model\'s anchor fails',
       async () => {
         const {del, delLink, create} = stubClient({
           existing: [
             {id: 'old', type: MODEL_TYPE},
             {id: 'old.entities.a', type: ENTITY_TYPE, parentEntry: entryName('old')},
             {id: 'old.files.old.yaml', type: FILE_TYPE},
           ],
           del: (entryId) =>
               entryId === 'old' ? err(500, 'delete boom') : ok({}),
         });

         const result = await deployKnowledgeCatalog(
             models(DOCS), CTX, {...OPTS, forceRemove: true});

         expect(result.success).toBe(false);
         expect(result.deleted).toBe(0);
         expect(result.details)
             .toBe(
                 'Deleting entry \'old\' from removed model \'old\' failed: ' +
                 'delete boom');
         expect(del.mock.calls.map(c => c[3])).toEqual(['old']);
         expect(delLink).not.toHaveBeenCalled();
         expect(create).not.toHaveBeenCalled();
       });

  test('--force-remove skips deleteEntry on children parented to a deleted ' +
           'anchor (transitively, even out of order) while still deleting ' +
           'unparented leftovers',
       async () => {
         const link =
             linkEntry('old-a-to-b', ['old.entities.a', 'old.entities.b']);
         // Place grandchild before parent so multi-pass cascade resolution runs.
         const existing = [
           {id: 'old', type: MODEL_TYPE},
           {
             id: 'old.entities.a.nested',
             type: ENTITY_TYPE,
             parentEntry: entryName('old.entities.a'),
           },
           {
             id: 'old.entities.a',
             type: ENTITY_TYPE,
             parentEntry: entryName('old'),
           },
           {
             id: 'old.metrics.m',
             type: METRIC_TYPE,
             parentEntry: entryName('old'),
           },
           {id: 'old.files.orphan', type: FILE_TYPE},
         ];
         const {del, delLink, create} = stubClient({
           existing,
           cascadeOnDelete: true,
           links: (entry: string) =>
               entry.endsWith('old.entities.a') ? ok([link]) : ok([]),
         });

         const opts = {...OPTS, forceRemove: true};
         const dryRun = await deployKnowledgeCatalog(
             models(DOCS), CTX, {...opts, validateOnly: true});
         const result = await deployKnowledgeCatalog(models(DOCS), CTX, opts);

         expect(dryRun.toRemove).toEqual({entries: 5, links: 1});
         expect(result.success).toBe(true);
         expect(result.deleted).toBe(5);
         expect(result.unlinked).toBe(1);
         expect(del.mock.calls.map(c => c[3])).toEqual([
           'old', 'old.files.orphan',
         ]);
         expect(delLink.mock.calls.map(c => c[3])).toEqual(['old-a-to-b']);
         expect(create).toHaveBeenCalledTimes(3);
       });

  test('--force-remove skips parented children across nested omitted anchors ' +
           'and skips an anchor parented to another deleted anchor',
       async () => {
         const {del} = stubClient({
           existing: [
             {id: 'old1', type: MODEL_TYPE},
             {
               id: 'old1.entities.a',
               type: ENTITY_TYPE,
               parentEntry: entryName('old1'),
             },
             {
               id: 'old1.sub',
               type: MODEL_TYPE,
               parentEntry: entryName('old1'),
             },
             {
               id: 'old1.sub.entities.b',
               type: ENTITY_TYPE,
               parentEntry: entryName('old1.sub'),
             },
           ],
           cascadeOnDelete: true,
         });

         const result = await deployKnowledgeCatalog(
             models(DOCS), CTX, {...OPTS, forceRemove: true});

         expect(result.success).toBe(true);
         expect(result.deleted).toBe(4);
         expect(del.mock.calls.map(c => c[3])).toEqual(['old1']);
       });

  test('--force-remove deletes leftover subtrees root-first and skips their ' +
           'cascaded descendants',
       async () => {
         const {del} = stubClient({
           existing: [
             {id: 'old', type: MODEL_TYPE},
             // Listed child-before-parent to verify root-first selection.
             {
               id: 'old.files.child',
               type: FILE_TYPE,
               parentEntry: entryName('old.files.root'),
             },
             {id: 'old.files.root', type: FILE_TYPE},
           ],
           cascadeOnDelete: true,
         });

         const result = await deployKnowledgeCatalog(
             models(DOCS), CTX, {...OPTS, forceRemove: true});

         expect(result.success).toBe(true);
         expect(result.deleted).toBe(3);
         expect(del.mock.calls.map(c => c[3])).toEqual([
           'old', 'old.files.root',
         ]);
       });

  const parentedOldModel = () => {
    const existing = [
      {id: 'old', type: MODEL_TYPE},
      {id: 'old.entities.a', type: ENTITY_TYPE, parentEntry: entryName('old')},
      {id: 'old.metrics.m', type: METRIC_TYPE, parentEntry: entryName('old')},
    ];
    const entries = existing.map(
        e => ({
          name: entryName(e.id),
          entryType: e.type,
          ...(e.parentEntry ? {parentEntry: e.parentEntry} : {}),
        }));
    return {existing, entries};
  };

  test('--force-remove polls until delayed async cascade finishes before ' +
           'writing the new model',
       async () => {
         const {existing, entries} = parentedOldModel();
         // Call 1: preflight listing (all 3 active).
         // Call 2: poll 0 (anchor gone, children still cascading).
         // Call 3: poll 1 (cascade finished, empty).
         const {del, list} = stubClient({
           existing,
           listEntries: (call) => call === 1 ?
               entries :
               call === 2 ? entries.slice(1) : [],
         });

         const result = await deployKnowledgeCatalog(models(DOCS), CTX, {
           ...OPTS,
           forceRemove: true,
           propagationTries: 3,
           propagationRetryMs: 0,
         });

         expect(result.success).toBe(true);
         expect(result.deleted).toBe(3);
         expect(del.mock.calls.map(c => c[3])).toEqual(['old']);
         expect(list).toHaveBeenCalledTimes(3);
       });

  test('--force-remove falls back to explicit deleteEntry for cascaded ' +
           'children that survive polling',
       async () => {
         const {existing, entries} = parentedOldModel();
         // `old.entities.a` disappears during polling; `old.metrics.m` sticks.
         const {del} = stubClient({
           existing,
           listEntries: (call) => call === 1 ? entries : [entries[2]],
         });

         const survived = await deployKnowledgeCatalog(models(DOCS), CTX, {
           ...OPTS,
           forceRemove: true,
           propagationTries: 2,
           propagationRetryMs: 0,
         });

         expect(survived.success).toBe(true);
         expect(survived.deleted).toBe(3);
         expect(del.mock.calls.map(c => c[3])).toEqual([
           'old', 'old.metrics.m',
         ]);
       });

  test('--force-remove falls back to explicit deleteEntry for all cascaded ' +
           'children when polling fails',
       async () => {
         const {existing, entries} = parentedOldModel();
         const {del: delOnErr, list: listOnErr} = stubClient({
           existing,
           listEntries: (call) => {
             if (call > 1) throw new Error('listing unavailable');
             return entries;
           },
         });

         const onErr = await deployKnowledgeCatalog(models(DOCS), CTX, {
           ...OPTS,
           forceRemove: true,
           propagationTries: 3,
           propagationRetryMs: 0,
         });

         expect(onErr.success).toBe(true);
         expect(onErr.deleted).toBe(3);
         expect(listOnErr).toHaveBeenCalledTimes(2);
         expect(delOnErr.mock.calls.map(c => c[3])).toEqual([
           'old', 'old.entities.a', 'old.metrics.m',
         ]);
       });

  test('--force-remove reports partial counts and stops before writes when ' +
           'survivor cleanup fails',
       async () => {
         const {existing, entries} = parentedOldModel();
         const {del, create} = stubClient({
           existing,
           listEntries: (call) => call === 1 ? entries : [entries[2]],
           del: (id) =>
               id === 'old.metrics.m' ? err(500, 'survivor boom') : ok({}),
         });

         const res = await deployKnowledgeCatalog(models(DOCS), CTX, {
           ...OPTS,
           forceRemove: true,
           propagationTries: 2,
           propagationRetryMs: 0,
         });

         expect(res.success).toBe(false);
         // Anchor deleted (1) + old.entities.a confirmed cascaded (1).
         expect(res.deleted).toBe(2);
         expect(res.details).toBe(
             "Deleting entry 'old.metrics.m' from removed model 'old' " +
             'failed: survivor boom');
         expect(del.mock.calls.map(c => c[3])).toEqual(['old', 'old.metrics.m']);
         expect(create).not.toHaveBeenCalled();
       });

  test.each([
    [
      'project number resolved via CRM',
      'dest',
      entryName('old', '123456789'),
      destProject,
      ['old'],
    ],
    [
      'matching numeric project on both anchor and parentEntry when CRM denies',
      '123456789',
      entryName('old', '123456789'),
      () => err(403, 'denied'),
      ['old'],
    ],
    [
      'unresolvable numeric parentEntry when anchor uses project ID and ' +
          'CRM denies (not skipped)',
      'dest',
      entryName('old', '123456789'),
      () => err(403, 'denied'),
      ['old', 'old.entities.a'],
    ],
    [
      'different project ID (not skipped)',
      'dest',
      entryName('old', 'other-proj'),
      destProject,
      ['old', 'old.entities.a'],
    ],
    [
      'different project number (not skipped)',
      'dest',
      entryName('old', '999999999'),
      destProject,
      ['old', 'old.entities.a'],
    ],
    [
      'different entry group (not skipped)',
      'dest',
      'projects/dest/locations/us/entryGroups/other-eg/entries/old',
      destProject,
      ['old', 'old.entities.a'],
    ],
    [
      'non-deleted parent entry (not skipped)',
      'dest',
      entryName('sales'),
      destProject,
      ['old', 'old.entities.a'],
    ],
  ])('--force-remove parentEntry cascade matching handles %s',
     async (_name, existingProject, parentEntry, project, expectedDeletes) => {
       const {del} = stubClient({
         existing: [
           {id: 'old', type: MODEL_TYPE},
           {id: 'old.entities.a', type: ENTITY_TYPE, parentEntry},
         ],
         existingProject,
         project,
         cascadeOnDelete: true,
       });

       const result = await deployKnowledgeCatalog(
           models(DOCS), CTX, {...OPTS, forceRemove: true});

       expect(result.success).toBe(true);
       expect(result.deleted).toBe(2);
       expect(del.mock.calls.map(c => c[3])).toEqual(expectedDeletes);
     });

  test('--force-remove stops before deleting leftovers or counting unverified ' +
           'cascaded children when link delete fails after anchor delete',
       async () => {
         const link =
             linkEntry('old-a-to-b', ['old.entities.a', 'old.entities.b']);
         const {del} = stubClient({
           existing: [
             {id: 'old', type: MODEL_TYPE},
             {
               id: 'old.entities.a',
               type: ENTITY_TYPE,
               parentEntry: entryName('old'),
             },
             {id: 'old.files.orphan', type: FILE_TYPE},
           ],
           links: () => ok([link]),
           delLink: () => err(500, 'link boom'),
           cascadeOnDelete: true,
         });

         const result = await deployKnowledgeCatalog(
             models(DOCS), CTX, {...OPTS, forceRemove: true});

         expect(result.success).toBe(false);
         expect(result.deleted).toBe(1);
         expect(del.mock.calls.map(c => c[3])).toEqual(['old']);
         expect(result.details)
             .toBe(
                 'Deleting entry link \'old-a-to-b\' from removed model ' +
                 '\'old\' failed: link boom');
       });

  test(
      '--force-remove does not call deleteEntryLink on a non-relationship ' +
          'link',
      async () => {
        const orphanRelLink =
            linkEntry('old-a-to-b', ['old.entities.a', 'old.entities.b']);
        const synonymLink = {
          ...linkEntry('old-synonym', ['old.entities.a', 'old.entities.b']),
          entryLinkType:
              'projects/dataplex-types/locations/global/entryLinkTypes/synonym',
        };
        const {delLink} = stubClient({
          existing: [
            {id: 'old', type: MODEL_TYPE},
            {id: 'old.entities.a', type: ENTITY_TYPE},
            {id: 'old.entities.b', type: ENTITY_TYPE},
          ],
          links: (entry: string) => entry.endsWith('old.entities.a') ?
              ok([orphanRelLink, synonymLink]) :
              ok([]),
        });

        const result = await deployKnowledgeCatalog(
            models(DOCS), CTX, {...OPTS, forceRemove: true});

        expect(result.success).toBe(true);
        expect(result.unlinked).toBe(1);
        expect(delLink.mock.calls.map(c => c[3])).toEqual(['old-a-to-b']);
      });

  test('a foreign model whose ids use a different scheme is removed whole',
     async () => {
       // The foreign model is by definition not in this push, so its emitter's
       // ownedPrefixes are unavailable and ownership has to be inferred from
       // the anchor. Naming the segments (`.entities.` / `.metrics.`) matches
       // only one id scheme: a model published with path-form ids keeps all of
       // its children, and because its anchor is gone no later push sees a
       // foreign model, so nothing ever owns them again.
       const {del} = stubClient({
         existing: [
           {id: 'old', type: MODEL_TYPE},
           {id: 'old/entities/customers', type: ENTITY_TYPE},
           {id: 'old/metrics/customers/count', type: METRIC_TYPE},
           {id: 'old/explores/all', type: ENTITY_TYPE},
         ],
         links: () => ok([]),
       });

       const result = await deployKnowledgeCatalog(
           models(DOCS), CTX, {...OPTS, forceRemove: true});

       expect(result.success).toBe(true);
       expect(result.deleted).toBe(4);
       expect(del.mock.calls.map(c => c[3]).sort()).toEqual([
         'old', 'old/entities/customers', 'old/explores/all',
         'old/metrics/customers/count',
       ]);
     });

  test('--force-remove deletes a foreign model without touching OKF ' +
           'documents under the old model prefix',
       async () => {
         const DOC_TYPE =
             'projects/dataplex-types/locations/global/entryTypes/document';
         const {del} = stubClient({
           existing: [
             {id: 'old', type: MODEL_TYPE},
             {id: 'old/entities/customers', type: ENTITY_TYPE},
             {id: 'old/entities/Help', type: DOC_TYPE},
             {id: 'old.guide', type: DOC_TYPE},
             {id: 'sales/entities/Help', type: DOC_TYPE},
           ],
           links: () => ok([]),
         });

         const result = await deployKnowledgeCatalog(
             models(DOCS), CTX, {...OPTS, forceRemove: true});

         expect(result.success).toBe(true);
         expect(result.deleted).toBe(2);
         expect(del.mock.calls.map(c => c[3]).sort()).toEqual([
           'old',
           'old/entities/customers',
         ]);
       });

  test('an existing anchor this push re-emits is not treated as foreign',
     async () => {
       // The group already holds the same model being pushed: a normal re-push,
       // no --force-remove required, nothing removed.
       const {del} = stubClient({
         existing: [
           {id: 'sales', type: MODEL_TYPE},
           {id: 'sales/entities/orders', type: ENTITY_TYPE},
           {id: 'sales/metrics/total_revenue', type: METRIC_TYPE},
         ],
       });

       const result = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);

       expect(result.success).toBe(true);
       expect(result.deleted).toBe(0);
       expect(del).not.toHaveBeenCalled();
     });
});

describe('deployKnowledgeCatalog: old file copies on a re-push', () => {
  // An older kcmd stored copies under the model's `.files.` prefix, so the
  // model owns them and a push, which stores none, deletes them. A copy is
  // not an entity, so no link lookup goes through it.
  test('deletes every old copy and looks up links only through entities',
       async () => {
         const {del, lookupLinks, delLink} = stubClient({
           existing: [
             {id: 'sales', type: MODEL_TYPE},
             {id: 'sales/entities/orders', type: ENTITY_TYPE},
             {id: 'sales/entities/customer', type: ENTITY_TYPE},
             {id: 'sales.files.star.yaml', type: FILE_TYPE},
             {id: 'sales.files.star.profile.prod.yaml', type: FILE_TYPE},
           ],
           links: () => ok([STAR_LINK]),
         });

         const result =
             await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

         expect(result.success).toBe(true);
         expect(lookupLinks.mock.calls.map(c => (c[2] as any).entry).sort())
             .toEqual([
               entryName('sales/entities/customer'),
               entryName('sales/entities/orders'),
             ]);
         expect(delLink).not.toHaveBeenCalled();
         expect(del.mock.calls.map(c => c[3]).sort()).toEqual([
           'sales.files.star.profile.prod.yaml',
           'sales.files.star.yaml',
         ]);
         expect(result.deleted).toBe(2);
       });
});

describe('preflightKnowledgeCatalog and applyKnowledgeCatalog', () => {
  test(
      'fails preflight before any write when a custom entry type is missing',
      async () => {
        // The model declares actions (`semantic-action`), which is a custom
        // type that `kcmd init --semantic-model` provisions in the destination
        // project (`global` location). Simulate a project where
        // `semantic-action` has not been provisioned (404 on getEntryType).
        const {
          create,
          update,
          del,
          createLink,
          updateLink,
          delLink,
          getEntryType,
          getAspectType,
        } = stubClient({
          entryType: (typeId) =>
              typeId === 'semantic-action' ? err(404, 'not found') : ok({}),
        });

        const pre =
            await preflightKnowledgeCatalog(models(ACTIONS_DOCS), CTX, OPTS);

        // Preflight returns a failure result without writing any entry.
        expect(pre.prepared).toBeUndefined();
        expect(pre.result?.success).toBe(false);
        expect(pre.result?.details)
            .toBe(
                'Custom type \'semantic-action\' not found in project \'dest\'; ' +
                'run \'kcmd init --semantic-model dest.us.eg\' first.');
        expect(getEntryType)
            .toHaveBeenCalledWith('dest', 'global', 'semantic-action');
        expect(getAspectType)
            .toHaveBeenCalledWith('dest', 'global', 'semantic-action');
        expect(create).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
        expect(createLink).not.toHaveBeenCalled();
        expect(updateLink).not.toHaveBeenCalled();
        expect(delLink).not.toHaveBeenCalled();
      });

  test(
      'fails preflight before any write when a custom aspect type is missing',
      async () => {
        // Simulate a project where the `semantic-action` entry type exists but
        // its companion aspect type has not been provisioned (404 on
        // getAspectType).
        const {create, update, getEntryType, getAspectType} = stubClient({
          aspectType: (typeId) =>
              typeId === 'semantic-action' ? err(404, 'not found') : ok({}),
        });

        const pre =
            await preflightKnowledgeCatalog(models(ACTIONS_DOCS), CTX, OPTS);

        expect(pre.prepared).toBeUndefined();
        expect(pre.result?.success).toBe(false);
        expect(pre.result?.details)
            .toBe(
                'Custom type \'semantic-action\' not found in project \'dest\'; ' +
                'run \'kcmd init --semantic-model dest.us.eg\' first.');
        expect(getEntryType)
            .toHaveBeenCalledWith('dest', 'global', 'semantic-action');
        expect(getAspectType)
            .toHaveBeenCalledWith('dest', 'global', 'semantic-action');
        expect(create).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
      });

  test(
      'advises kcmd init --context-set with scope ID when a custom type is missing in a context-set workspace',
      async () => {
        stubClient({
          entryType: (typeId) =>
              typeId === 'semantic-action' ? err(404, 'not found') : ok({}),
        });

        const pre = await preflightKnowledgeCatalog(
            models(ACTIONS_DOCS), CTX, {...OPTS, initFlag: '--context-set'});

        expect(pre.prepared).toBeUndefined();
        expect(pre.result?.success).toBe(false);
        expect(pre.result?.details)
            .toBe(
                'Custom type \'semantic-action\' not found in project \'dest\'; ' +
                'run \'kcmd init --context-set dest.us.eg\' first.');
      });

  test(
      'fails preflight naming the status when getEntryType or getAspectType ' +
          'returns a non-404 error',
      async () => {
        // Only HTTP 404 reports the type as missing ('run kcmd init'); any
        // other non-200 status (e.g. 403 or 500) still fails preflight naming
        // the status and error rather than proceeding to writes.
        const {create} = stubClient({
          entryType: () => err(403, 'permission denied'),
          aspectType: () => ok({}),
        });

        const entryErr =
            await preflightKnowledgeCatalog(models(ACTIONS_DOCS), CTX, OPTS);
        expect(entryErr.prepared).toBeUndefined();
        expect(entryErr.result?.success).toBe(false);
        expect(entryErr.result?.details)
            .toBe(
                'checking entry type \'semantic-action\' (HTTP 403): ' +
                'permission denied');
        expect(create).not.toHaveBeenCalled();

        mock.restore();
        stubClient({
          entryType: () => ok({}),
          aspectType: () => err(500, 'internal error'),
        });

        const aspectErr =
            await preflightKnowledgeCatalog(models(ACTIONS_DOCS), CTX, OPTS);
        expect(aspectErr.prepared).toBeUndefined();
        expect(aspectErr.result?.success).toBe(false);
        expect(aspectErr.result?.details)
            .toBe(
                'checking aspect type \'semantic-action\' (HTTP 500): ' +
                'internal error');
      });

  test.each([['entry', 'entryType'], ['aspect', 'aspectType']])(
      'fails preflight naming the %s type when its read throws',
      async (kind, read) => {
        stubClient({
          [read]: () => {
            throw new TypeError('fetch failed');
          },
        });

        const pre =
            await preflightKnowledgeCatalog(models(ACTIONS_DOCS), CTX, OPTS);

        expect(pre.result?.details)
            .toBe(`checking ${kind} type 'semantic-action': fetch failed`);
      });

  test(
      'skips getEntryType and getAspectType when no custom types are used, ' +
          'and succeeds when used custom types exist',
      async () => {
        const {getEntryType, getAspectType} = stubClient();

        const pre = await preflightKnowledgeCatalog(models(DOCS), CTX, OPTS);

        expect(pre.result).toBeUndefined();
        expect(pre.prepared).toBeDefined();
        expect(getEntryType).not.toHaveBeenCalled();
        expect(getAspectType).not.toHaveBeenCalled();

        const actionsPre =
            await preflightKnowledgeCatalog(models(ACTIONS_DOCS), CTX, OPTS);
        expect(actionsPre.result).toBeUndefined();
        expect(actionsPre.prepared).toBeDefined();
        // Only the custom type the model uses is looked up.
        for (const spy of [getEntryType, getAspectType]) {
          expect(spy.mock.calls.map(c => c[2])).toEqual(['semantic-action']);
        }
      });

  test(
      'preflight performs no deletions under --force-remove until apply runs',
      async () => {
        // Stage a foreign model ('old') in the entry group and run preflight
        // with `forceRemove: true`. Preflight must succeed without calling
        // `deleteEntry` or `deleteEntryLink`; only `applyKnowledgeCatalog`
        // performs the deletions and writes.
        const {create, del, delLink} = stubClient({
          existing: [
            {id: 'old', type: MODEL_TYPE},
            {id: 'old.entities.a', type: ENTITY_TYPE},
          ],
        });
        const forceOpts = {...OPTS, forceRemove: true};

        const pre =
            await preflightKnowledgeCatalog(models(DOCS), CTX, forceOpts);

        // Preflight makes zero mutations.
        expect(pre.result).toBeUndefined();
        expect(pre.prepared).toBeDefined();
        expect(create).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
        expect(delLink).not.toHaveBeenCalled();

        const applied =
            await applyKnowledgeCatalog(pre.prepared!, CTX, forceOpts);

        // Apply deletes the foreign model and creates the new entries.
        expect(applied.success).toBe(true);
        expect(applied.deleted).toBe(2);
        expect(applied.created).toBe(3);
        expect(del).toHaveBeenCalledTimes(2);
        expect(create).toHaveBeenCalledTimes(3);
      });

  test(
      'apply fails under --force-remove when lookupEntryLinks fails on a ' +
          'foreign model',
      async () => {
        const forceOpts = {...OPTS, forceRemove: true};
        stubClient({
          existing: [
            {id: 'old', type: MODEL_TYPE},
            {id: 'old.entities.a', type: ENTITY_TYPE},
            {id: 'old.entities.b', type: ENTITY_TYPE},
          ],
          links: () => err(500, 'lookup failed'),
        });

        const pre =
            await preflightKnowledgeCatalog(models(DOCS), CTX, forceOpts);
        const applied =
            await applyKnowledgeCatalog(pre.prepared!, CTX, forceOpts);

        expect(applied.success).toBe(false);
        expect(applied.details)
            .toBe(
                'Looking up entry links for \'old.entities.a\' from removed ' +
                'model \'old\' failed: lookup failed');
      });

  test(
      'apply fails under --force-remove when deleteEntryLink fails on a ' +
          'foreign model',
      async () => {
        const forceOpts = {...OPTS, forceRemove: true};
        const foreignLinkA =
            linkEntry('old-a-to-b', ['old.entities.a', 'old.entities.b']);
        const foreignLinkB =
            linkEntry('old-a-to-c', ['old.entities.a', 'old.entities.c']);
        stubClient({
          existing: [
            {id: 'old', type: MODEL_TYPE},
            {id: 'old.entities.a', type: ENTITY_TYPE},
            {id: 'old.entities.b', type: ENTITY_TYPE},
            {id: 'old.entities.c', type: ENTITY_TYPE},
          ],
          links: () => ok([foreignLinkA, foreignLinkB]),
          delLink: (id) =>
              id === 'old-a-to-c' ? err(500, 'delete link failed') : ok({}),
        });

        const pre =
            await preflightKnowledgeCatalog(models(DOCS), CTX, forceOpts);
        const applied =
            await applyKnowledgeCatalog(pre.prepared!, CTX, forceOpts);

        expect(applied.success).toBe(false);
        expect(applied.unlinked).toBe(1);
        expect(applied.details)
            .toBe(
                'Deleting entry link \'old-a-to-c\' from removed model ' +
                '\'old\' failed: delete link failed');
      });

  test(
      'apply fails under --force-remove when deleteEntry fails on a ' +
          'foreign model\'s child, after deleting its anchor',
      async () => {
        const forceOpts = {...OPTS, forceRemove: true};
        const {del} = stubClient({
          existing: [
            {id: 'old', type: MODEL_TYPE},
            {id: 'old.entities.a', type: ENTITY_TYPE},
            {id: 'old.entities.b', type: ENTITY_TYPE},
          ],
          del: (id) => id === 'old.entities.b' ?
              err(500, 'delete entry failed') :
              ok({}),
        });

        const pre =
            await preflightKnowledgeCatalog(models(DOCS), CTX, forceOpts);
        const applied =
            await applyKnowledgeCatalog(pre.prepared!, CTX, forceOpts);

        expect(applied.success).toBe(false);
        expect(applied.deleted).toBe(2);
        expect(del.mock.calls.map(c => c[3])).toEqual([
          'old',
          'old.entities.a',
          'old.entities.b',
        ]);
        expect(applied.details)
            .toBe(
                'Deleting entry \'old.entities.b\' from removed model ' +
                '\'old\' failed: delete entry failed');
      });

  // The listing retries a not-yet-visible error up to three times in all.
  const RETRY = {...OPTS, propagationTries: 3, propagationRetryMs: 0};
  const ORPHAN = {
    name: entryName('sales/metrics/old'),
    entryType: METRIC_TYPE,
  } as any;

  // Each row gives the entries the first listing reads before its error,
  // then those the second listing reads.
  test.each([
    ['an empty group', [], [], undefined],
    ['the group\'s entries', [], [ORPHAN], {entries: 1, links: 0}],
    // The first listing reads an entry, then fails on its next page.
    ['the group\'s entries once, after a later page fails', [ORPHAN],
     [ORPHAN], {entries: 1, links: 0}],
  ])('a not-yet-visible listing error that clears on a retry gives %s',
     async (_name, readFirst, listed, toRemove) => {
       stubClient();
       const list = spyOn(CatalogClient.prototype, 'listEntries')
                        .mockImplementationOnce(async function*() {
                          yield* readFirst;
                          throw new Error(
                              `Failed to list entries: ${LIST_DENIED}${
                                  MAY_NOT_EXIST}`);
                        })
                        .mockImplementationOnce(async function*() {
                          yield* listed;
                        });

       const result = await deployKnowledgeCatalog(
           models(DOCS), CTX, {...RETRY, validateOnly: true});

       expect(result.success).toBe(true);
       expect(result.toRemove).toEqual(toRemove);
       expect(list).toHaveBeenCalledTimes(2);
     });

  test.each([
    ['the dry run', {validateOnly: true}],
    ['the push', {}],
  ])('a not-yet-visible listing error that persists stops %s with the ' +
         'listing error',
     async (_name, mode) => {
       const {list, create} = stubClient({
         getGroup: err(403, GROUP_DENIED),
         listError: LIST_DENIED + MAY_NOT_EXIST,
       });

       const result =
           await deployKnowledgeCatalog(models(DOCS), CTX, {...RETRY, ...mode});

       expect(result.details)
           .toBe(
               "listing entries in entry group 'eg': Failed to list " +
               `entries: ${LIST_DENIED}${MAY_NOT_EXIST}`);
       expect(list).toHaveBeenCalledTimes(3);
       expect(create).not.toHaveBeenCalled();
     });

  test('another listing error stops the push without a retry', async () => {
    const {list} = stubClient({listError: 'backend unavailable'});

    const result = await deployKnowledgeCatalog(models(DOCS), CTX, RETRY);

    expect(result.details)
        .toBe(
            "listing entries in entry group 'eg': Failed to list entries: " +
            'backend unavailable');
    expect(list).toHaveBeenCalledTimes(1);
  });

  test(
      'retries createEntry on transient entry-group propagation errors and ' +
          'stops on non-propagation 404s',
      async () => {
        let calls = 0;
        const {create} = stubClient({
          create: () => {
            calls++;
            return calls === 1 ? err(404, 'entry group eg not found') : ok({});
          },
        });
        const retryOpts = {
          ...OPTS,
          propagationTries: 2,
          propagationRetryMs: 0,
        };

        const recovered =
            await deployKnowledgeCatalog(models(DOCS), CTX, retryOpts);
        expect(recovered.success).toBe(true);
        expect(create).toHaveBeenCalledTimes(4);

        mock.restore();
        const {create: createFatal} = stubClient({
          create: () => err(404, 'aspect type not found'),
        });
        const fatal =
            await deployKnowledgeCatalog(models(DOCS), CTX, retryOpts);
        expect(fatal.success).toBe(false);
        expect(createFatal).toHaveBeenCalledTimes(1);
      });

  test(
      'planSummary groups entry links by linkTypeId from the links themselves',
      async () => {
        stubClient();
        const emitted: EmittedModel[] = [{
          model: 'sales',
          resources: {
            entries: [
              {name: entryName('sales'), entryType: MODEL_TYPE},
            ],
            entryLinks: [
              {
                ...linkEntry(
                    'sales-orders-to-customer',
                    ['sales/entities/orders', 'sales/entities/customer']),
                entryLinkType:
                    'projects/dataplex-types/locations/global/entryLinkTypes/' +
                    'semantic-relationship',
              },
              {
                ...linkEntry(
                    'sales-orders-to-lineitem',
                    ['sales/entities/orders', 'sales/entities/lineitem']),
                entryLinkType:
                    'projects/dataplex-types/locations/global/entryLinkTypes/' +
                    'semantic-relationship',
              },
              linkEntry(
                  'sales-legacy-join',
                  ['sales.entities.orders', 'sales.entities.customer']),
            ],
            ownedPrefixes: ['sales/entities/'],
            warnings: [],
          },
        }];

        const result = await deployEmittedModels(
            emitted, [], CTX, {...OPTS, validateOnly: true});

        expect(result.success).toBe(true);
        expect(result.plan.join('\n'))
            .toContain(
                '  2 semantic-relationship links:\n' +
                '    - sales-orders-to-customer\n' +
                '    - sales-orders-to-lineitem\n' +
                '  1 schema-join link:\n' +
                '    - sales-legacy-join');
      });
});

describe('deployKnowledgeCatalog: aspect removal on update', () => {
  test.each(['0', '1'] as const)(
      'updating model, entity, metric, and action entries passes the ' +
          'exact aspectKeys list and deleteMissingAspects: true ' +
          '(KCMD_OSSIE_0_3_KC_METADATA=%s)',
      async (kcMeta) => {
        await withOssie03KcMetadata(kcMeta, async () => {
          // Force every `createEntry` call to return 409 ALREADY_EXISTS so
          // `writeEntry` falls back to `updateEntry`.
          const events: string[] = [];
          const {create, update} = stubClient({
            create: (id) =>
                (events.push(`create:${id}`), err(409, 'already exists')),
            update: ok({}),
          });

          const salesResult =
              await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);
          // The fourth update labels the model entry finished.
          expect(salesResult)
              .toMatchObject({success: true, created: 0, updated: 3});
          expect(create).toHaveBeenCalledTimes(3);
          expect(update).toHaveBeenCalledTimes(4);

          events.length = 0;
          const actionsResult = await deployKnowledgeCatalog(
              models(ACTIONS_DOCS), CTX,
              {...OPTS, onWarnings: (warnings) => events.push(...warnings)});

          expect(actionsResult.success).toBe(true);
          // The emitter's warning reaches onWarnings before the first write.
          expect(events.slice(0, 2)).toEqual([
            '[commerce] model \'commerce\': push publishes 4 action(s) as ' +
                'semantic-action entries (Knowledge Catalog is the only ' +
                'system an action reaches).',
            'create:commerce',
          ]);

          const modelUpdateCall = update.mock.calls.find(
              c => (c[0].name as string).endsWith('/entries/sales'));
          const entityUpdateCall = update.mock.calls.find(
              c => (c[0].name as string).endsWith('sales/entities/orders'));
          const metricUpdateCall = update.mock.calls.find(
              c => (c[0].name as string).endsWith('sales/metrics/total_revenue'));
          const actionUpdateCall = update.mock.calls.find(
              c =>
                  (c[0].name as string).endsWith('commerce.actions.RefundOrder'));

          expect(modelUpdateCall).toBeDefined();
          expect(entityUpdateCall).toBeDefined();
          expect(metricUpdateCall).toBeDefined();
          expect(actionUpdateCall).toBeDefined();

          expect(modelUpdateCall![2]).toEqual([
            'dataplex-types.global.semantic-model',
            'dataplex-types.global.guidelines',
            'dataplex-types.global.semantic-extensions',
            'dataplex-types.global.overview',
          ]);
          expect(modelUpdateCall![3]).toBe(true);

          expect(entityUpdateCall![2]).toEqual([
            'dataplex-types.global.semantic-entity',
            'dataplex-types.global.schema',
            'dataplex-types.global.sql-expressions',
            'dataplex-types.global.guidelines',
            'dataplex-types.global.semantic-extensions',
            'dataplex-types.global.overview',
            ...(kcMeta === '1' ?
                    ['dataplex-types.global.semantic-extended-metadata@*'] :
                    []),
            'dataplex-types.global.guidelines@*',
            'dataplex-types.global.semantic-extensions@*',
            'dataplex-types.global.overview@*',
          ]);
          expect(entityUpdateCall![3]).toBe(true);

          expect(metricUpdateCall![2]).toEqual([
            'dataplex-types.global.semantic-metric',
            'dataplex-types.global.sql-expressions',
            'dataplex-types.global.guidelines',
            'dataplex-types.global.semantic-extensions',
            'dataplex-types.global.overview',
            ...(kcMeta === '1' ?
                    ['dataplex-types.global.semantic-extended-metadata'] :
                    []),
          ]);
          expect(metricUpdateCall![3]).toBe(true);

          expect(actionUpdateCall![2]).toEqual([
            'dest.global.semantic-action',
            'dataplex-types.global.guidelines',
          ]);
          expect(actionUpdateCall![3]).toBe(true);
        });
      });
});

describe(
    'deployKnowledgeCatalog: link recreation when references change',
    () => {
      // STAR's relationship orders_to_customer once ran from supplier, which
      // the model no longer has. The previous push left supplier's entry, the
      // semantic-link from supplier to customer and the relationship's
      // reference links. The source one, under the ID push still emits, points
      // at supplier.
      const FROM_SUPPLIER =
          semanticLinkId('link', 'sales', 'supplier', 'customer');
      const SOURCE_LINKS = [
        semanticLink(FROM_SUPPLIER, 'supplier', 'customer'),
        ...references('orders_to_customer', 'supplier', 'customer'),
      ];
      const SOURCE_MOVED = {
        existing: [
          ...V2_ENTRIES, {id: 'sales/entities/supplier', type: ENTITY_TYPE},
        ],
        links: linksTo(...SOURCE_LINKS),
        // The target reference link still exists.
        createLink: (id: string) =>
            id === STAR_REFERENCES[1] ? EXISTS() : ok({}),
      };

      test(
          'a relationship that keeps its name and changes an endpoint has ' +
              'its link deleted and created again',
          async () => {
            // The lookup through supplier's entry finds the source reference
            // link, with the project spelled by number ('123456789').
            const callOrder: string[] = [];
            const {createLink, updateLink} = stubClient({
              ...SOURCE_MOVED,
              createLink: (id) => {
                callOrder.push(`createLink:${id}`);
                return SOURCE_MOVED.createLink(id);
              },
              delLink: (id) => {
                callOrder.push(`delLink:${id}`);
                return ok({});
              },
              del: (id) => {
                callOrder.push(`delEntry:${id}`);
                return ok({});
              },
            });

            const result =
                await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

            expect(result.success).toBe(true);
            expect(result.linked).toBe(2);
            expect(result.unchangedLinks).toBe(1);
            expect(result.unlinked).toBe(1);
            const source =
                createLink.mock.calls.find(c => c[3] === STAR_REFERENCES[0])!;
            expect((source[4] as any).entryReferences.map((r: any) => r.name))
                .toEqual([
                  entryName('sales/relationships/orders_to_customer'),
                  entryName('sales/entities/orders'),
                ]);
            // Both old links are deleted before any link is written, and
            // supplier's entry last.
            expect(callOrder).toEqual([
              `delLink:${FROM_SUPPLIER}`,
              `delLink:${STAR_REFERENCES[0]}`,
              `createLink:${STAR_SEMANTIC_LINK}`,
              `createLink:${STAR_REFERENCES[0]}`,
              'delEntry:sales/entities/supplier',
            ]);
            // The lookup returned the target reference link with the same
            // ends, and it has no aspect, so push sends no request for it.
            expect(updateLink).not.toHaveBeenCalled();
          });

      test(
          'a link that lookupEntryLinks does not return is updated in place',
          async () => {
            const {createLink, updateLink, delLink} = stubClient({
              existing: [
                {id: 'sales', type: MODEL_TYPE},
                {id: 'sales/entities/orders', type: ENTITY_TYPE},
                {id: 'sales/entities/customer', type: ENTITY_TYPE},
              ],
              links: () => ok([]),
              createLink: starLinkExists('already exists'),
              getLink: ok(gotStarLink()),
              updateLink: ok({}),
            });

            const result =
                await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

            expect(result.success).toBe(true);
            expect(result.linked).toBe(3);
            expect(createLink).toHaveBeenCalledTimes(3);
            expect(updateLink).toHaveBeenCalledTimes(1);
            expect(delLink).not.toHaveBeenCalled();
          });

      test(
          'a 403 on updating a link the lookup returned reports the ' +
              'server\'s message and does not blame another link',
          async () => {
            // Dataplex also answers 403 to a caller that may not update the
            // link. The lookup shows the link exists, so no other link is
            // involved.
            stubClient({
              existing: V2_ENTRIES,
              links: () => ok([
                STAR_LINK,
                ...references('orders_to_customer', 'orders', 'customer'),
              ]),
              createLink: EXISTS,
              updateLink:
                  err(403, 'Permission denied on resource (or it may not exist)'),
            });

            const result =
                await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

            expect(result.success).toBe(false);
            expect(result.details)
                .toBe(
                    `Model 'sales': entry link '${STAR_SEMANTIC_LINK}': ` +
                    'Permission denied on resource (or it may not exist)');
          });

      // The create of the source reference link, whose stale link the push
      // deleted, returns 409 and the read returns 404: another link held the
      // two entries. FOREIGN is another tool's link between them, which
      // push's lookup through the entities leaves alone. Each case fails with
      // `details`.
      const DUPLICATE =
          'EntryLink already exists, for the given entry reference and link type';
      const FOREIGN = directed(
          'reference', 'catalog-reference-1',
          'sales/relationships/orders_to_customer', 'sales/entities/orders');
      // A link of another type between the same two entries, which does not
      // block a reference link.
      const RELATED = {...FOREIGN, entryLinkType: FOREIGN.entryLinkType.replace(
          /reference$/, 'related')};
      for (const [name, links, createLink, details] of [
        ['a 409 on creating the ID of a deleted stale link names the other ' +
             'link and says to delete it, with no push-again hint',
         linksTo(...SOURCE_LINKS, FOREIGN),
         (id: string) => id === STAR_REFERENCES[0] ? err(409, DUPLICATE) :
                                                      SOURCE_MOVED.createLink(id),
         `Model 'sales': failed to create entry link '${STAR_REFERENCES[0]}' ` +
             `because another 'reference' link 'catalog-reference-1' already ` +
             `goes from 'sales/relationships/orders_to_customer' to ` +
             `'sales/entities/orders'; delete that link, then push again`],
        ['a 409 on creating the ID of a deleted stale link, with no other ' +
             'link of its type between the two entries any more, gives the ' +
             '409\'s text and the push-again hint',
         linksTo(...SOURCE_LINKS, RELATED),
         (id: string) => id === STAR_REFERENCES[0] ? err(409, DUPLICATE) :
                                                      SOURCE_MOVED.createLink(id),
         `Model 'sales': entry link '${STAR_REFERENCES[0]}': ${DUPLICATE} ` +
             `(push again to restore the link)`],
        ['a link a deleted orphan made way for still gets the push-again ' +
             'hint when another link is blocked',
         linksTo(...SOURCE_LINKS, BACK_LINK, FOREIGN),
         (id: string) => id === STAR_SEMANTIC_LINK ?
             err(500, 'backend unavailable') :
             id === STAR_REFERENCES[0] ? err(409, DUPLICATE) :
                                         SOURCE_MOVED.createLink(id),
         `Model 'sales': entry link '${STAR_SEMANTIC_LINK}': backend ` +
             `unavailable (push again to restore the link)`],
      ] as [string, Stubs['links'], Stubs['createLink'], string][]) {
        test(name, async () => {
          stubClient({
            ...SOURCE_MOVED,
            links,
            createLink,
            getLink: err(404, 'EntryLink does not exist.'),
          });

          const result =
              await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

          expect(result).toMatchObject({success: false, details});
        });
      }

      test(
          'returns an error when deleting a link with changed references fails',
          async () => {
            const {createLink} = stubClient({
              ...SOURCE_MOVED,
              delLink: (id) => id === STAR_REFERENCES[0] ?
                  err(500, 'delete failed') :
                  ok({}),
            });

            const result =
                await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

            expect(result.success).toBe(false);
            expect(result.details)
                .toBe(
                    'Deleting stale entry link ' +
                    `'${STAR_REFERENCES[0]}' from model 'sales' ` +
                    'failed: delete failed');
            expect(createLink).not.toHaveBeenCalled();
          });

      test(
          'a thrown error on a link delete after an earlier delete in the ' +
              'same batch names the link, keeps the count and says to push ' +
              'again',
          async () => {
            // The first orphan, BACK_LINK, joins the two entities STAR_LINK
            // joins, so its delete leaves the pair without a link.
            const dropped = semanticLink(SUPPLIER_ID, 'orders', 'supplier');
            stubClient({
              existing: [
                {id: 'sales', type: MODEL_TYPE},
                {id: 'sales/entities/orders', type: ENTITY_TYPE},
                {id: 'sales/entities/customer', type: ENTITY_TYPE},
              ],
              links: () => ok([BACK_LINK, dropped]),
              delLink: (id) => {
                if (id === SUPPLIER_ID) {
                  throw new Error('socket hang up');
                }
                return ok({});
              },
            });

            const result =
                await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

            expect(result.success).toBe(false);
            expect(result.unlinked).toBe(1);
            expect(result.details)
                .toBe(
                    'Deleting orphaned entry link ' +
                    `'${SUPPLIER_ID}' from model 'sales' ` +
                    'failed: socket hang up (push again to restore the link)');
          });

      test(
          'returns an error when recreating a link after deletion fails',
          async () => {
            // A 404 on a delete counts as deleted.
            stubClient({
              ...SOURCE_MOVED,
              delLink: () => err(404, 'already gone'),
              createLink: (id) => id === STAR_REFERENCES[0] ?
                  err(500, 'recreate failed') :
                  SOURCE_MOVED.createLink(id),
            });

            const result =
                await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

            expect(result.success).toBe(false);
            expect(result.details)
                .toBe(
                    'Model \'sales\': entry link ' +
                    `'${STAR_REFERENCES[0]}': recreate failed ` +
                    '(push again to restore the link)');
          });

      test(
          'an error on one link after another replaced a deleted link has ' +
              'no push-again hint',
          async () => {
            // `sales-old-a` joins the pair `sales-a` takes, and `sales-a` is
            // written. The stored `sales-b` lacks its aspect, so push updates
            // it. That update fails, and the link still exists.
            const linkA = linkEntry(
                'sales-a', ['sales.entities.orders', 'sales.entities.customer']);
            const linkB = {
              ...linkEntry(
                  'sales-b',
                  ['sales.entities.orders', 'sales.entities.supplier']),
              aspects: {'dataplex-types.global.schema-join': {data: {}}},
            };
            stubClient({
              existing: [
                {id: 'sales', type: MODEL_TYPE},
                {id: 'sales.entities.orders', type: ENTITY_TYPE},
              ],
              links: () => ok([
                linkEntry(
                    'sales-old-a',
                    ['sales.entities.orders', 'sales.entities.customer']),
                {...linkB, aspects: undefined},
              ]),
              updateLink: err(500, 'backend error'),
            });
            const emitted: EmittedModel[] = [{
              model: 'sales',
              resources: {
                entries: [{name: entryName('sales'), entryType: MODEL_TYPE}],
                entryLinks: [linkA, linkB],
                ownedPrefixes: ['sales.entities.'],
                warnings: [],
              },
            }];

            const result = await deployEmittedModels(emitted, [], CTX, OPTS);

            expect(result.success).toBe(false);
            expect(result.details)
                .toBe('Model \'sales\': entry link \'sales-b\': backend error');
          });
    });

describe('deployKnowledgeCatalog: both relationship link types', () => {
  // The STAR model's anchor and entity entries, as a re-push finds them after
  // a first-generation push.
  const STAR_ENTITY_ENTRIES = [
    {id: 'sales', type: MODEL_TYPE},
    {id: 'sales.entities.orders', type: ENTITY_TYPE},
    {id: 'sales.entities.customer', type: ENTITY_TYPE},
  ];

  test(
      'lookupEntryLinks omits entryLinkTypes and filters to schema-join and ' +
          'semantic-link links',
      async () => {
        // Stage orphaned `schema-join` and `semantic-link` links and a
        // non-relationship `synonym` link on the model's entities.
        const orphanSchemaJoin = linkEntry(
            'sales-old-join',
            ['sales.entities.orders', 'sales.entities.customer']);
        const orphanSemanticLink = {
          ...linkEntry(
              'sales-old-rel',
              ['sales.entities.orders', 'sales.entities.customer']),
          entryLinkType: SEMANTIC_LINK_TYPE,
        };
        const unrelatedLink = {
          ...linkEntry(
              'sales-synonym-link',
              ['sales.entities.orders', 'sales.entities.customer']),
          entryLinkType:
              'projects/dataplex-types/locations/global/entryLinkTypes/synonym',
        };
        const {lookupLinks, delLink} = stubClient({
          existing: [
            {id: 'sales', type: MODEL_TYPE},
            {id: 'sales.entities.orders', type: ENTITY_TYPE},
            {id: 'sales.entities.customer', type: ENTITY_TYPE},
          ],
          links: (entry: string) => entry.endsWith('sales.entities.orders') ?
              ok([orphanSchemaJoin, orphanSemanticLink, unrelatedLink]) :
              ok([]),
        });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        // `lookupEntryLinks` omitted `entryLinkTypes` and only the two
        // relationship orphans were deleted.
        expect(result.success).toBe(true);
        expect(result.unlinked).toBe(2);
        expect(lookupLinks.mock.calls.map(c => c[2])).toEqual([
          {entry: entryName('sales.entities.orders')},
          {entry: entryName('sales.entities.customer')},
        ]);
        expect(delLink.mock.calls.map(c => c[3]).sort()).toEqual([
          'sales-old-join',
          'sales-old-rel',
        ]);
      });

  test(
      'looks up links only through entity entries, skipping model, metric ' +
          'and relationship entries',
      async () => {
        // A re-push over STAR's entries and links as a push writes them.
        const {lookupLinks, result} = await pushAgain(STAR_DOCS, V2_ENTRIES, {
          createLink: EXISTS,
          links: STAR_LINKS,
        });

        expect(result.success).toBe(true);
        expect(lookupLinks.mock.calls.map(c => c[2])).toEqual([
          {entry: entryName('sales/entities/orders')},
          {entry: entryName('sales/entities/customer')},
        ]);
      });

  test(
      'lookupEntryLinks skips relationship links stored in a sibling entry ' +
          'group',
      async () => {
        // A relationship link created in a sibling entry group (`other-eg`)
        // that references this model's entities must not shadow the model's
        // own link on update or be treated as an orphan to delete in `eg`.
        // `link` stored in `other-eg`, with its second reference there too.
        const inSibling = (link: any) => {
          const sibling = structuredClone(link);
          sibling.name = sibling.name.replace(
              '/entryGroups/eg/', '/entryGroups/other-eg/');
          sibling.entryReferences[1].name =
              sibling.entryReferences[1].name.replace(
                  '/entryGroups/eg/', '/entryGroups/other-eg/');
          return sibling;
        };
        // One holds the ID of STAR's link, and one joins its two entities.
        const siblingSameIdLink =
            inSibling(semanticLink(STAR_SEMANTIC_LINK, 'orders', 'supplier'));
        const siblingOrphanCandidate =
            inSibling(semanticLink(SUPPLIER_ID, 'orders', 'customer'));
        const {createLink, updateLink, delLink} = stubClient({
          existing: V2_ENTRIES,
          links: linksTo(siblingSameIdLink, siblingOrphanCandidate),
          createLink: starLinkExists(),
          getLink: ok(gotStarLink()),
          updateLink: ok({}),
        });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result).toMatchObject({success: true, linked: 3, unlinked: 0});
        expect(createLink).toHaveBeenCalledTimes(3);
        expect(updateLink).toHaveBeenCalledTimes(1);
        expect(delLink).not.toHaveBeenCalled();
      });

  test(
      'lookupEntryLinks skips relationship links stored in another ' +
          'project\'s entry group of the same name',
      async () => {
        // Dataplex spells link names with project numbers. The scope's project
        // 'dest' has the number 123456789, so 987654321 is another project.
        const otherProjectLink = {
          ...linkEntry(
              'sales-other-proj-link',
              ['sales.entities.orders', 'sales.entities.customer'],
              '987654321'),
          entryReferences: [
            {
              name: entryName('sales.entities.orders', '123456789'),
              type: 'UNSPECIFIED',
            },
            {
              name: entryName('sales.entities.customer', '987654321'),
              type: 'UNSPECIFIED',
            },
          ],
        };
        const {delLink, getProject} = stubClient({
          existing: [
            {id: 'sales', type: MODEL_TYPE},
            {id: 'sales.entities.orders', type: ENTITY_TYPE},
            {id: 'sales.entities.customer', type: ENTITY_TYPE},
          ],
          links: (entry: string) =>
              entry.endsWith('/entries/sales.entities.orders') ?
              ok([otherProjectLink]) :
              ok([]),
        });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result.success).toBe(true);
        expect(result.unlinked).toBe(0);
        expect(delLink).not.toHaveBeenCalled();
        expect(getProject.mock.calls.map(c => c[0])).toEqual(['dest']);

        // Also when `opts.project` is given as a numeric project number
        // ('123456789'), a link stored in another numeric project ('987654321')
        // is skipped.
        const otherNumericLink = {
          ...linkEntry(
              'sales-other-num-link',
              ['sales.entities.orders', 'sales.entities.customer'],
              '987654321'),
          entryReferences: [
            {
              name: entryName('sales.entities.orders', '123456789'),
              type: 'UNSPECIFIED',
            },
            {
              name: entryName('sales.entities.customer', '987654321'),
              type: 'UNSPECIFIED',
            },
          ],
        };
        const {delLink: delNumericLink} = stubClient({
          existing: [
            {id: 'sales', type: MODEL_TYPE},
            {id: 'sales.entities.orders', type: ENTITY_TYPE},
            {id: 'sales.entities.customer', type: ENTITY_TYPE},
          ],
          existingProject: '123456789',
          links: (entry: string) =>
              entry.endsWith('/entries/sales.entities.orders') ?
              ok([otherNumericLink]) :
              ok([]),
        });

        const numericResult = await deployKnowledgeCatalog(
            models(STAR_DOCS), CTX, {...OPTS, project: '123456789'});

        expect(numericResult.success).toBe(true);
        expect(numericResult.unlinked).toBe(0);
        expect(delNumericLink).not.toHaveBeenCalled();
      });

  test(
      'a link read back with its references under a project number is ' +
          'updated in place, with no Resource Manager call',
      async () => {
        // The listing spells the project as requested, so it gives no number,
        // and the read spells the references with one. Push compares the
        // references by entry ID, so it needs no project number.
        const project = 'unresolved-proj';
        const got = {
          ...directed(
              'semantic-link', STAR_SEMANTIC_LINK, 'sales/entities/orders',
              'sales/entities/customer', '555'),
          name: `projects/${project}/locations/us/entryGroups/eg/entryLinks/` +
              STAR_SEMANTIC_LINK,
        };
        const {updateLink, delLink, getProject} = stubClient({
          existing: [{id: 'sales', type: MODEL_TYPE}],
          existingProject: project,
          project: () => err(403, 'Permission denied'),
          createLink: starLinkExists(),
          getLink: ok(got),
          updateLink: ok({}),
        });

        const result = await deployKnowledgeCatalog(
            models(STAR_DOCS), CTX, {...OPTS, project});

        expect(result.success).toBe(true);
        expect(updateLink).toHaveBeenCalledTimes(1);
        expect(delLink).not.toHaveBeenCalled();
        expect(getProject).not.toHaveBeenCalled();
      });

  test(
      'lookupEntryLinks keeps a link whose references spell its own ' +
          'project when the scope\'s project number cannot be found',
      async () => {
        // Neither the scope nor the listing spells a number, and Resource
        // Manager denies the lookup. The link's references spell its own
        // project, so push keeps it.
        const orphan = linkEntry(
            'sales-orders-to-supplier',
            ['sales.entities.orders', 'sales.entities.supplier'], '987654321');
        const {delLink, getProject} = stubClient({
          existing: STAR_ENTITY_ENTRIES,
          links: () => ok([orphan]),
          project: () => err(403, 'Permission denied'),
        });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result.success).toBe(true);
        expect(delLink.mock.calls.map(c => c[3])).toEqual([
          'sales-orders-to-supplier',
        ]);
        expect(getProject).toHaveBeenCalledTimes(1);
      });

  test(
      'lookupEntryLinks keeps a link whose references spell its own ' +
          'project when Resource Manager throws',
      async () => {
        const orphan = linkEntry(
            'sales-orders-to-supplier',
            ['sales.entities.orders', 'sales.entities.supplier'], '987654321');
        const {delLink} = stubClient({
          existing: STAR_ENTITY_ENTRIES,
          links: () => ok([orphan]),
          project: () => {
            throw new TypeError('fetch failed');
          },
        });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result.success).toBe(true);
        expect(delLink.mock.calls.map(c => c[3])).toEqual([
          'sales-orders-to-supplier',
        ]);
      });

  test(
      'lookupEntryLinks takes the scope\'s project number that fixProject ' +
          'cached, with no second Resource Manager call',
      async () => {
        // The listing's _fixEntry resolves the number to the ID through
        // fixProject, which caches the pair. The cache outlives a test, so
        // this test uses a project no other test uses.
        const ownOrphan = linkEntry(
            'sales-orders-to-supplier',
            ['sales.entities.orders', 'sales.entities.supplier'], '555000111');
        const otherProjectOrphan = linkEntry(
            'sales-orders-to-warehouse',
            ['sales.entities.orders', 'sales.entities.warehouse'], '987654321');
        const {delLink, getProject} = stubClient({
          existing: STAR_ENTITY_ENTRIES,
          existingProject: 'cached-proj',
          links: () => ok([ownOrphan, otherProjectOrphan]),
          project: (p) => p === '555000111' ?
              ok({name: 'projects/555000111', projectId: 'cached-proj'}) :
              err(403, 'Permission denied'),
        });
        expect(await fixProject('projects/555000111', CTX))
            .toBe('projects/cached-proj');

        const result = await deployKnowledgeCatalog(
            models(STAR_DOCS), CTX, {...OPTS, project: 'cached-proj'});

        expect(result.success).toBe(true);
        expect(delLink.mock.calls.map(c => c[3])).toEqual([
          'sales-orders-to-supplier',
        ]);
        expect(getProject.mock.calls.map(c => c[0])).toEqual(['555000111']);
      });

  test(
      'lookupEntryLinks skips links stored in another location or in an ' +
          'entry group whose name starts with the destination\'s',
      async () => {
        const otherLocationLink = {
          ...linkEntry(
              'sales-other-location-link',
              ['sales.entities.orders', 'sales.entities.customer']),
          name: 'projects/dest/locations/eu/entryGroups/eg/entryLinks/' +
              'sales-other-location-link',
        };
        const longerGroupLink = {
          ...linkEntry(
              'sales-longer-group-link',
              ['sales.entities.orders', 'sales.entities.customer']),
          name: 'projects/dest/locations/us/entryGroups/eg2/entryLinks/' +
              'sales-longer-group-link',
          entryReferences: [
            {name: entryName('sales.entities.orders'), type: 'UNSPECIFIED'},
            {
              name: 'projects/dest/locations/us/entryGroups/eg2/entries/' +
                  'sales.entities.customer',
              type: 'UNSPECIFIED',
            },
          ],
        };
        const {delLink} = stubClient({
          existing: STAR_ENTITY_ENTRIES,
          links: () => ok([otherLocationLink, longerGroupLink]),
        });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result.success).toBe(true);
        expect(result.unlinked).toBe(0);
        expect(delLink).not.toHaveBeenCalled();
      });

  test('a lookupEntryLinks call that returns 404 fails the push', async () => {
    stubClient({
      existing: [
        {id: 'sales', type: MODEL_TYPE},
        {id: 'sales.entities.orders', type: ENTITY_TYPE},
      ],
      links: () => err(404, 'not found'),
    });

    const result = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);

    expect(result.success).toBe(false);
    expect(result.details)
        .toBe(
            'Looking up entry links for \'sales.entities.orders\' from ' +
            'model \'sales\' failed: not found');
  });

  test(
      'returns an error when lookupEntryLinks fails while snapshotting ' +
          'existing links, before any write',
      async () => {
        const {create, update} = stubClient({
          existing: [
            {id: 'sales', type: MODEL_TYPE},
            {id: 'sales.entities.orders', type: ENTITY_TYPE},
          ],
          links: () => err(500, 'lookup failed'),
        });

        const result = await deployKnowledgeCatalog(models(DOCS), CTX, OPTS);

        expect(result.success).toBe(false);
        expect(result.details)
            .toBe(
                'Looking up entry links for \'sales.entities.orders\' from ' +
                'model \'sales\' failed: lookup failed');
        expect(create).not.toHaveBeenCalled();
        expect(update).not.toHaveBeenCalled();
      });
});

describe('deployKnowledgeCatalog: a relationship with no join columns', () => {
  // `previous_department` and `requested_department` have no join columns.
  // `assignment` joins `employee` to `department` on `department_id`.
  const HR_DOCS = [{
    name: 'hr.yaml',
    text: `
version: "0.3.0.dev0/google"
name: hr
entities:
  - name: employee
    source: bigquery.googleapis.com/projects/demo/datasets/hr/tables/employee
    primary_key: [employee_id]
    fields:
      - name: employee_id
        expression:
          nonportable_dialects: [{ dialect: BIGQUERY, expression: employee_id }]
      - name: department_id
        expression:
          nonportable_dialects: [{ dialect: BIGQUERY, expression: department_id }]
  - name: department
    source: bigquery.googleapis.com/projects/demo/datasets/hr/tables/department
    primary_key: [department_id]
    fields:
      - name: department_id
        expression:
          nonportable_dialects: [{ dialect: BIGQUERY, expression: department_id }]
relationships:
  - {name: previous_department, from: employee, to: department}
  - {name: requested_department, from: employee, to: department}
  - name: assignment
    from: employee
    to: department
    from_columns: [department_id]
    to_columns: [department_id]
`,
  }];

  test('validateOnly plans its entry and reference links, with no warning',
       async () => {
         const {create, createLink} = stubClient();

         const result = await deployKnowledgeCatalog(
             models(HR_DOCS), CTX, {...OPTS, validateOnly: true});

         expect(result.success).toBe(true);
         expect(result.warnings).toEqual([]);
         expect(result.plan).toContain(
             '    - hr/relationships/previous_department ' +
             '(semantic-relationship)');
         // One semantic-link for the pair, and two reference links for each
         // of the three relationships.
         expect(result.plan).toContain('  1 semantic-link link:');
         expect(result.plan).toContain('  6 reference links:');
         expect(create).not.toHaveBeenCalled();
         expect(createLink).not.toHaveBeenCalled();
       });
});

describe('deployEmittedModels', () => {
  test('passes the warnings to onWarnings before the first write',
       async () => {
         const events: string[] = [];
         stubClient({create: (id) => (events.push(`create:${id}`), ok({}))});
         const resources = {
           entries: [{name: entryName('hr'), entryType: MODEL_TYPE}],
           entryLinks: [], ownedPrefixes: ['hr.'], warnings: [],
         };

         const result = await deployEmittedModels(
             [{model: 'hr', resources}], ['a warning'], CTX,
             {...OPTS, onWarnings: (warnings) => events.push(...warnings)});

         expect(result.success).toBe(true);
         expect(events).toEqual(['a warning', 'create:hr']);
       });
});

describe('deployKnowledgeCatalog: cross-layout V1 -> V2 cleanup', () => {
  test(
      'pushing into an entry group holding V1 entries and schema-join ' +
          'links creates V2 entries and links and deletes old V1 entries ' +
          'and links',
      async () => {
        // The entry group holds what a first-generation push of a model with
        // relationships from orders to customer and to supplier left: the
        // dotted entries and two `schema-join` links.
        const {create, update, del, createLink, delLink} = stubClient({
          existing: [
            {id: 'sales', type: MODEL_TYPE},
            {id: 'sales.entities.orders', type: ENTITY_TYPE},
            {id: 'sales.entities.customer', type: ENTITY_TYPE},
            {id: 'sales.entities.supplier', type: ENTITY_TYPE},
            {id: 'sales.metrics.total_revenue', type: METRIC_TYPE},
            {id: 'sales.metrics.order_count', type: METRIC_TYPE},
          ],
          create: (id) => id === 'sales' ? err(409, 'already exists') : ok({}),
          links: linksTo(
              linkEntry(
                  'sales-orders-to-customer',
                  ['sales.entities.orders', 'sales.entities.customer']),
              linkEntry(
                  'sales-orders-to-supplier',
                  ['sales.entities.orders', 'sales.entities.supplier'])),
          createLink: () => ok({}),
        });

        const result =
            await deployKnowledgeCatalog(models(STAR_DOCS), CTX, OPTS);

        expect(result.success).toBe(true);
        expect(result.updated).toBe(1);  // anchor 'sales'
        // 2 slash entities, 2 slash metrics and the relationship entry.
        expect(result.created).toBe(5);
        // The pair's semantic-link and the relationship's reference links.
        expect(result.linked).toBe(3);
        expect(result.deleted).toBe(5);   // the 5 old dotted entries
        expect(result.unlinked).toBe(2);  // both V1 schema-join links deleted
        // The anchor, and the label that says the push finished.
        expect(update).toHaveBeenCalledTimes(2);
        expect(createLink.mock.calls.map(c => c[3]))
            .toEqual([STAR_SEMANTIC_LINK, ...STAR_REFERENCES]);
        expect(create.mock.calls.map(c => c[3]).sort()).toEqual([
          'sales',
          'sales/entities/customer',
          'sales/entities/orders',
          'sales/metrics/order_count',
          'sales/metrics/total_revenue',
          'sales/relationships/orders_to_customer',
        ]);
        expect(del.mock.calls.map(c => c[3]).sort()).toEqual([
          'sales.entities.customer',
          'sales.entities.orders',
          'sales.entities.supplier',
          'sales.metrics.order_count',
          'sales.metrics.total_revenue',
        ]);
        expect(delLink.mock.calls.map(c => c[3]).sort()).toEqual([
          'sales-orders-to-customer',
          'sales-orders-to-supplier',
        ]);
      });
});

type Stubs = NonNullable<Parameters<typeof stubClient>[0]>;
// Pushes `docs` over a catalog that lists `existing` and answers each create
// with 409. `stubs` overrides any stub.
async function pushAgain(
    docs: {name: string; text: string}[], existing: Stubs['existing'],
    stubs: Stubs = {}) {
  const spies = stubClient(
      {create: EXISTS, ...stubs, existing: stubs.existing ?? existing});
  const result = await deployKnowledgeCatalog(models(docs), CTX, OPTS);
  return {...spies, result};
}

describe('deployKnowledgeCatalog: relationship entries and links', () => {
  // Pushes `docs` again over STAR's entries, whose entry and link creates
  // return 409.
  const rePush = (stubs: Stubs, docs = STAR_DOCS) =>
      pushAgain(docs, V2_ENTRIES, {createLink: EXISTS, ...stubs});

  test('a relationship dropped from the model has its entry deleted, its ' +
           'reference links, and its semantic-link when it was the last on ' +
           'its pair; a reference link push did not name is kept, and one ' +
           'unchanged is not updated',
       async () => {
         const dropped = references('customer_orders', 'customer', 'orders');
         const callOrder: string[] = [];
         const {updateLink, result} = await rePush({
           existing: [
             ...V2_ENTRIES,
             {id: 'sales/relationships/customer_orders',
              type: RELATIONSHIP_TYPE},
           ],
           links: () => ok([
             STAR_LINK, BACK_LINK, ...dropped,
             ...references('orders_to_customer', 'orders', 'customer'),
             directed('reference', 'my-note', 'sales/entities/customer',
                      'sales/entities/orders'),
           ]),
           delLink: (id) => (callOrder.push(`delLink:${id}`), ok({})),
           createLink: (id) => (callOrder.push(`createLink:${id}`), EXISTS()),
           del: (id) => (callOrder.push(`delEntry:${id}`), ok({})),
         });

         expect(result.success).toBe(true);
         expect(result.deleted).toBe(1);
         expect(result.unlinked).toBe(3);
         expect(result.linked).toBe(1);
         expect(result.unchangedLinks).toBe(2);
         // The orphaned links go first, and the orphaned entry goes last.
         // The lookup returned STAR's links with the same ends, so push
         // creates none of them. STAR_LINK is stored without its aspect, so
         // it gets the one update.
         expect(callOrder).toEqual([
           ...[BACK_ID, ...dropped.map(l => l.name.split('/').pop())].map(
               id => `delLink:${id}`),
           'delEntry:sales/relationships/customer_orders',
         ]);
         expect(updateLink).toHaveBeenCalledTimes(1);
       });

  // STAR_LINK as the lookup returns it after a push: its aspect is keyed with
  // the types project `project`, holds `relationships`, and carries the
  // fields Dataplex adds.
  const storedLink = (project: string, relationships: string[]) => ({
    ...STAR_LINK,
    aspects: {
      [`${project}.global.semantic-link`]: {
        aspectType:
            `projects/${project}/locations/global/aspectTypes/semantic-link`,
        createTime: '2026-11-07T00:35:40Z',
        updateTime: '2026-11-07T00:35:40Z',
        aspectSource: {},
        data: {relationships},
      },
    },
  });
  const [SOURCE_REF, TARGET_REF] =
      references('orders_to_customer', 'orders', 'customer');
  // `link` as stored in another project, 987654321, from that project's
  // entry with the ID of the link's source. The lookup of the link's target
  // returns it.
  const inOtherProject = (link: any) => {
    const other = structuredClone(link);
    for (const r of [other, other.entryReferences[0]]) {
      r.name = r.name.replace('projects/123456789/', 'projects/987654321/');
    }
    return other;
  };
  // Resource Manager does not give the scope's project number.
  const NO_NUMBER = {project: () => err(403, 'Permission denied')};
  // Each case pushes STAR again over the links `links` with the stubs `stubs`
  // and expects creates of the link IDs `created` and updates of `updated`.
  // STAR's other links count as unchanged.
  for (const [name, links, created, updated, stubs] of [
    ['an unchanged re-push sends no entry link write',
     [storedLink('655216118709', ['orders_to_customer']), SOURCE_REF,
      TARGET_REF],
     [], []],
    ['an aspect keyed with the types project ID counts as unchanged',
     [storedLink('dataplex-types', ['orders_to_customer']), SOURCE_REF,
      TARGET_REF],
     [], []],
    ['a link whose aspect changed gets an update and no create',
     [storedLink('655216118709', ['old_name']), SOURCE_REF, TARGET_REF], [],
     [STAR_SEMANTIC_LINK]],
    ['a link the lookup did not return is created',
     [storedLink('655216118709', ['orders_to_customer']), SOURCE_REF],
     [STAR_REFERENCES[1]], []],
    ['with no project number, a link in another project that holds the ' +
         'aspect does not count as unchanged',
     [inOtherProject(storedLink('655216118709', ['orders_to_customer'])),
      SOURCE_REF, TARGET_REF],
     [STAR_SEMANTIC_LINK], [], NO_NUMBER],
    ['with no project number, a link in another project whose aspect ' +
         'differs gets no update',
     [inOtherProject(storedLink('655216118709', ['old_name'])), SOURCE_REF,
      TARGET_REF],
     [STAR_SEMANTIC_LINK], [], NO_NUMBER],
    ['with no project number, a link in another project does not hide the ' +
         'project\'s own',
     [inOtherProject(storedLink('655216118709', ['orders_to_customer'])),
      storedLink('655216118709', ['old_name']), SOURCE_REF, TARGET_REF],
     [], [STAR_SEMANTIC_LINK], NO_NUMBER],
  ] as [string, object[], string[], string[], Stubs?][]) {
    test(name, async () => {
      const {createLink, updateLink, result} = await rePush(
          {links: () => ok(links), createLink: () => ok({}), ...stubs});
      const linked = created.length + updated.length;
      expect(result).toMatchObject(
          {success: true, linked, unchangedLinks: 3 - linked});
      expect(createLink.mock.calls.map(c => c[3])).toEqual(created);
      expect(updateLink.mock.calls.map(c => c[0].name!.split('/').pop()))
          .toEqual(updated);
    });
  }

  // STAR with its relationship turned to run from customer to orders.
  const FLIPPED = [{
    name: 'star.yaml',
    text: STAR.replace(
        'from: orders\n    to: customer\n' +
            '    from_columns: [o_custkey]\n' +
            '    to_columns: [c_custkey]',
        'from: customer\n    to: orders\n' +
            '    from_columns: [c_custkey]\n' +
            '    to_columns: [o_orderkey]'),
  }];

  test('a relationship that changes direction has its link and both ' +
           'reference links deleted before any link is written',
       async () => {
         // The reference links keep their IDs and swap entities, so the new
         // source link joins the two entries the old target link joins.
         const callOrder: string[] = [];
         const record = (call: string) => (id: string) => {
           callOrder.push(`${call}:${id}`);
           return ok({});
         };
         const {result} = await rePush(
             {
               links: STAR_LINKS,
               createLink: record('createLink'),
               delLink: record('delLink'),
             },
             FLIPPED);

         expect(result).toMatchObject({success: true, linked: 3, unlinked: 1});
         expect(callOrder).toEqual([
           `delLink:${STAR_SEMANTIC_LINK}`,
           ...STAR_REFERENCES.map(id => `delLink:${id}`),
           `createLink:${BACK_ID}`,
           ...STAR_REFERENCES.map(id => `createLink:${id}`),
         ]);
       });

  // Each case pushes `docs` again with `stubs`, tries to delete the links
  // `deleted`, deletes only the first, and fails with `details`.
  for (const [name, stubs, docs, deleted, details] of [
    ['a failed update of a kept link gives no push-again hint when only ' +
         'the link in the other direction was deleted',
     {
       links: () => ok([STAR_LINK, BACK_LINK]),
       updateLink: err(500, 'backend unavailable'),
     },
     STAR_DOCS, [BACK_ID],
     `Model 'sales': entry link '${STAR_SEMANTIC_LINK}': backend unavailable`],
    ['a relationship that changes direction, whose new link fails to ' +
         'write, says to push again',
     {
       links: () => ok([STAR_LINK]),
       createLink: () => err(500, 'backend unavailable'),
     },
     FLIPPED, [STAR_SEMANTIC_LINK],
     `Model 'sales': entry link '${BACK_ID}': backend unavailable ` +
         `(push again to restore the link)`],
    ['a relationship that changes direction, whose stale reference link ' +
         'fails to delete after its link was deleted, says to push again',
     {
       links: STAR_LINKS,
       delLink: (id: string) =>
           id === STAR_REFERENCES[0] ? err(500, 'delete failed') : ok({}),
     },
     FLIPPED, [STAR_SEMANTIC_LINK, STAR_REFERENCES[0]],
     `Deleting stale entry link '${STAR_REFERENCES[0]}' from model 'sales' ` +
         `failed: delete failed (push again to restore the link)`],
    ['a failed orphan delete gives no push-again hint when the read ' +
         'before the deletes found the kept link unchanged',
     {
       links: () => ok(
           [BACK_LINK, semanticLink(SUPPLIER_ID, 'orders', 'supplier')]),
       // getEntryLink returns the kept link unchanged.
       getLink: ok(gotStarLink()),
       delLink: (id: string) =>
           id === SUPPLIER_ID ? err(500, 'delete failed') : ok({}),
     },
     STAR_DOCS, [BACK_ID, SUPPLIER_ID],
     `Deleting orphaned entry link '${SUPPLIER_ID}' from model 'sales' ` +
         `failed: delete failed`],
  ] as [string, Stubs, typeof STAR_DOCS, string[], string][]) {
    test(name, async () => {
      const {delLink, result} = await rePush(stubs, docs);
      expect(delLink.mock.calls.map(c => c[3])).toEqual(deleted);
      expect(result).toMatchObject({success: false, unlinked: 1, details});
    });
  }
});

describe('deployKnowledgeCatalog: the size of an aspect', () => {
  type Opts = Parameters<typeof deployKnowledgeCatalog>[2];
  // Pushes OSSIE with `instructions` on the model and `description` on field
  // o_orderkey.
  const push = (instructions: string, opts: Opts = OPTS,
                description = 'd') =>
      deployKnowledgeCatalog(models([{
        name: 'sales.yaml',
        text: OSSIE
            .replace(/^name: sales\n/m, 'name: sales\nai_context: ' +
                     `{instructions: ${JSON.stringify(instructions)}}\n`)
            .replace('- name: o_orderkey\n', '- name: o_orderkey\n' +
                     `        description: ${description}\n`),
      }]), CTX, opts);
  // The error for aspect `key` of `owner`, whose data takes `bytes` bytes.
  const tooLarge = (key: string, owner: string, bytes: number, limit = LIMIT) =>
      `aspect 'dataplex-types.global.${key}' of ${owner} is too large to ` +
      `store in Knowledge Catalog: its data takes ${bytes} bytes, and one ` +
      `aspect holds at most ${limit}.`;
  // The JSON around the instructions in the guidelines aspect.
  const ENVELOPE = JSON.stringify({instructions: '', userManaged: true}).length;
  // Instructions of `ch` just past the limit, where Dataplex stores each `ch`
  // in `width` bytes, and the error for them.
  const over = (ch: string, width: number) => {
    const count = Math.ceil((LIMIT - ENVELOPE) / width) + 1;
    const bytes = count * width + ENVELOPE;
    return [ch.repeat(count), tooLarge('guidelines', 'entry \'sales\'', bytes)];
  };

  // A push that fails lists and writes nothing.
  for (const [name, [instructions, details], opts, description] of [
    ['an aspect exactly at the limit fits', ['x'.repeat(LIMIT - ENVELOPE)]],
    ['an aspect one byte over the limit fails', over('x', 1)],
    // JSON.stringify writes é in two bytes, < > & = and ' in one and U+2028
    // and U+2029 in three, and Dataplex writes each of the last seven in six.
    ['the size counts UTF-8 bytes and Dataplex\'s escapes',
     over('é<>&=\'\u2028\u2029', 44)],
    ['a schema aspect over 120 KiB and under 2 MiB fits', ['x'], OPTS,
     'd'.repeat(LIMIT)],
    ['a schema aspect over 2 MiB fails',
     ['x', tooLarge('schema', 'entry \'sales/entities/orders\'', 2_097_313,
                    2 * 1024 * 1024)],
     {...OPTS, validateOnly: true}, 'd'.repeat(2 * 1024 * 1024)],
  ] as [string, string[], Opts?, string?][]) {
    test(name, async () => {
      const {list, create} = stubClient();
      expect(await push(instructions, opts, description))
          .toMatchObject(details ? {success: false, details} : {success: true});
      if (details) {
        expect(list).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
      }
    });
  }

  // OSSIE with n more fields on orders, f0 to f<n-1>, each with an example.
  const wide = (n: number) => models([{
    name: 'sales.yaml',
    text: OSSIE.replace('- name: o_orderkey\n', Array.from(
        {length: n}, (_, i) => `- { name: f${i}, expression: ` +
            `{nonportable_dialects: [{dialect: ANSI_SQL, expression: f${i}}]}, ` +
            'ai_context: {examples: [e]} }\n      ').join('') +
        '- name: o_orderkey\n'),
  }]);

  test('an entry with 100 or more instances of one aspect type is pushed',
       async () => {
         stubClient();
         expect(await deployKnowledgeCatalog(wide(100), CTX, OPTS))
             .toMatchObject({success: true});
       });

  test('a semantic-link aspect is checked too', async () => {
    stubClient();
    const relationships = ['r'.repeat(LIMIT)];
    const entryLinks = [{
      ...linkEntry('sales-link', []), entryLinkType: SEMANTIC_LINK_TYPE,
      aspects: {'dataplex-types.global.semantic-link': {data: {relationships}}},
    }];
    const resources =
        {entries: [], entryLinks, ownedPrefixes: [], warnings: []};
    const details = tooLarge(
        'semantic-link', 'entry link \'sales-link\'',
        LIMIT + JSON.stringify({relationships: ['']}).length);
    expect(await deployEmittedModels([{model: 'sales', resources}], [], CTX,
                                     {...OPTS, validateOnly: true}))
        .toMatchObject({success: false, details});
  });

  const payloadTooLarge = (owner: string, bytes: number) =>
      `${owner} is too large to store in Knowledge Catalog: its serialized ` +
      `request payload takes ${bytes} bytes, and one request holds at most ${MAX_ENTRY_PAYLOAD_BYTES}.`;
  const utf8JsonBytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;

  test('total entry payload over 2 MiB fails even when every aspect fits its limit', async () => {
    const multiAspect = models([{
      name: 'sales.yaml',
      text: OSSIE.replace('- name: o_orderkey\n', Array.from({length: 19}, (_, i) =>
          `- { name: f${i}, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: f${i}}]}, ` +
          `ai_context: {instructions: ${JSON.stringify('x'.repeat(115_000))}} }\n      `).join('') +
          '- name: o_orderkey\n'),
    }]);
    const multiBytes = utf8JsonBytes(generateCatalogResources(multiAspect[0].model, OPTS).entries[1]);
    expect(multiBytes).toBeGreaterThan(MAX_ENTRY_PAYLOAD_BYTES);
    const multiErr = payloadTooLarge("entry 'sales/entities/orders'", multiBytes);
    expect(checkCatalogAspects(multiAspect, OPTS).error).toBe(multiErr);
    for (const validateOnly of [true, false]) {
      mock.restore();
      const {list, create} = stubClient();
      expect(await deployKnowledgeCatalog(multiAspect, CTX, {...OPTS, validateOnly}))
          .toMatchObject({success: false, details: multiErr});
      expect([list.mock.calls.length, create.mock.calls.length]).toEqual([0, 0]);
    }

    const nearSchema = models([{
      name: 'sales.yaml',
      text: OSSIE.replace('- name: o_orderkey\n',
          `- name: o_orderkey\n        description: ${'d'.repeat(MAX_ENTRY_PAYLOAD_BYTES - 300)}\n`),
    }]);
    const nearBytes = utf8JsonBytes(generateCatalogResources(nearSchema[0].model, OPTS).entries[1]);
    expect(nearBytes).toBeGreaterThan(MAX_ENTRY_PAYLOAD_BYTES);
    expect(checkCatalogAspects(nearSchema, OPTS).error).toBe(
        payloadTooLarge("entry 'sales/entities/orders'", nearBytes));
  });

  const sizedEntityModel = (tailInstructions: string) => models([{
    name: 'sales.yaml',
    text: OSSIE.replace('- name: o_orderkey\n', Array.from({length: 18}, (_, i) =>
        `- { name: f${i}, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: f${i}}]}, ` +
        `ai_context: {instructions: ${JSON.stringify('x'.repeat(110_000))}} }\n      `).join('') +
        `- { name: f18, expression: {nonportable_dialects: [{dialect: ANSI_SQL, expression: f18}]}, ` +
        `ai_context: {instructions: ${JSON.stringify(tailInstructions)}} }\n      ` +
        '- name: o_orderkey\n'),
  }]);

  test('entry payload limit counts UTF-8 bytes at the exact 2 MiB boundary', async () => {
    const baseLen = utf8JsonBytes(generateCatalogResources(sizedEntityModel('x')[0].model, OPTS).entries[1]) - 1;
    const rem = MAX_ENTRY_PAYLOAD_BYTES - baseLen;
    const pad = 'é'.repeat(Math.floor(rem / 2)) + (rem % 2 ? 'x' : '');
    const exact = sizedEntityModel(pad);
    const over = sizedEntityModel(`${pad}x`);
    expect(utf8JsonBytes(generateCatalogResources(exact[0].model, OPTS).entries[1])).toBe(MAX_ENTRY_PAYLOAD_BYTES);
    expect(utf8JsonBytes(generateCatalogResources(over[0].model, OPTS).entries[1])).toBe(MAX_ENTRY_PAYLOAD_BYTES + 1);
    stubClient();
    expect(checkCatalogAspects(exact, OPTS).error).toBeUndefined();
    expect(await deployKnowledgeCatalog(exact, CTX, {...OPTS, validateOnly: true}))
        .toMatchObject({success: true});
    expect(await deployKnowledgeCatalog(over, CTX, {...OPTS, validateOnly: true})).toMatchObject({
      success: false, details: payloadTooLarge("entry 'sales/entities/orders'", MAX_ENTRY_PAYLOAD_BYTES + 1),
    });
  });

  test('merged updateBody over 2 MiB fails before writes or --force-remove deletes', async () => {
    const baseLen = utf8JsonBytes(generateCatalogResources(sizedEntityModel('x')[0].model, OPTS).entries[1]) - 1;
    const nearModel = sizedEntityModel('x'.repeat(MAX_ENTRY_PAYLOAD_BYTES - baseLen - 50));
    const emitted = generateCatalogResources(nearModel[0].model, OPTS);
    const [anchor, orders] = emitted.entries;
    expect(utf8JsonBytes(orders)).toBe(MAX_ENTRY_PAYLOAD_BYTES - 50);
    const storedSource = {
      resource: 'projects/dest/locations/us/datasets/d/tables/orders', system: 'BIGQUERY',
      platform: 'GCP', createTime: '2026-01-01T00:00:00Z', updateTime: '2026-01-02T00:00:00Z',
    };
    const mergedBytes = utf8JsonBytes({...orders, entrySource: {...storedSource, ...orders.entrySource}});
    expect(mergedBytes).toBeGreaterThan(MAX_ENTRY_PAYLOAD_BYTES);
    for (const validateOnly of [true, false]) {
      mock.restore();
      const {create, update, del} = stubClient({
        existing: [
          {id: 'sales', type: anchor.entryType, labels: FINISHED},
          {id: 'sales/entities/orders', type: orders.entryType, source: storedSource},
          {id: 'old_model', type: anchor.entryType},
        ],
        lookup: id => id === 'sales' ?
            ok({...anchor, entrySource: {...anchor.entrySource, labels: FINISHED}}) :
            id === 'sales/entities/orders' ? ok({...orders, entrySource: storedSource, aspects: {}}) :
            err(404, 'not found'),
      });
      const res = await deployKnowledgeCatalog(nearModel, CTX, {...OPTS, validateOnly, forceRemove: true});
      expect(res.success, `v=${validateOnly}`).toBe(false);
      expect(res.details).toBe(payloadTooLarge("entry 'sales/entities/orders'", mergedBytes));
      if (!validateOnly) expect(res.mutatedCatalog).toBe(false);
      expect([create.mock.calls.length, update.mock.calls.length, del.mock.calls.length]).toEqual([0, 0, 0]);
    }
  });
});

describe('deployKnowledgeCatalog: 0.3.0 entity metrics, reconciliation, cardinality and extended metadata', () => {
  const TBL = (t: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${t}`;
  const doc = (body: string) => models([{name: 'retail.yaml', text: `version: "0.3.0.dev0/google"\nname: retail\n${body}`}]);
  const CUST = `- {name: customers, source: ${TBL('customers')}, primary_key: [customer_id], fields: [{name: customer_id, expression: {sql: c_id}}]}`;

  test('writes nested metrics in wave 2, drops entity with 2 metrics (404 delete ok), moves metric, and idempotent re-push writes nothing', async () => {
    const m1 = doc(`entities:\n  - name: orders\n    source: ${TBL('orders')}\n    primary_key: [order_id]\n    fields: [{name: order_id, expression: {sql: o_id}}, {name: parent_id, expression: {sql: o_parent_id}}]\n    metrics: [{name: rev, expression: {sql: "SUM(order_id)"}}, {name: cnt, expression: {sql: "COUNT(order_id)"}}]\n  ${CUST}\nrelationships:\n  - {name: parent_order, from: orders, to: orders, from_columns: [parent_id], to_columns: [order_id]}\nmetrics:\n  - {name: total_cust, expression: {sql: "COUNT(customers.customer_id)"}}\n`);
    const created: string[] = [];
    stubClient({create: id => { created.push(id); return ok({}); }});
    expect(await deployKnowledgeCatalog(m1, CTX, OPTS)).toMatchObject({success: true, created: 7, linked: 1});
    expect(created.indexOf('retail/entities/orders')).toBeLessThan(created.indexOf('retail/entities/orders/metrics/rev'));
    expect(created.indexOf('retail/entities/orders')).toBeLessThan(created.indexOf('retail/entities/orders/metrics/cnt'));

    mock.restore();
    const first = generateCatalogResources(m1[0].model, OPTS);
    const byId = new Map(first.entries.map(e => [entryIdOf(e.name), e]));
    const {create, update, del, createLink, delLink} = stubClient({
      existing: first.entries.map(e => ({id: entryIdOf(e.name), type: e.entryType, ...(entryIdOf(e.name) === 'retail' ? {labels: FINISHED} : {})})),
      lookup: id => {
        const e = byId.get(id)!;
        return ok(id === 'retail' ? {...e, entrySource: {...e.entrySource, labels: FINISHED}} : e);
      },
      links: name => ok(name.endsWith('/orders') ? first.entryLinks : []),
    });
    expect(await deployKnowledgeCatalog(m1, CTX, OPTS)).toMatchObject({success: true, created: 0, updated: 0, deleted: 0, linked: 0, unlinked: 0});
    expect([create, update, del, createLink, delLink].map(s => s.mock.calls.length)).toEqual([0, 0, 0, 0, 0]);

    mock.restore();
    const dropped = doc(`entities:\n  ${CUST}\nmetrics:\n  - {name: total_cust, expression: {sql: "COUNT(customers.customer_id)"}}\n`);
    const deletedIds: string[] = [];
    stubClient({
      existing: first.entries.map(e => ({id: entryIdOf(e.name), type: e.entryType})),
      lookup: id => byId.has(id) ? ok(byId.get(id)) : err(404, 'not found'),
      del: id => { deletedIds.push(id); return id.includes('/orders/metrics/') ? err(404, 'cascaded') : ok({}); },
    });
    expect(await deployKnowledgeCatalog(dropped, CTX, OPTS)).toMatchObject({success: true, deleted: 4});
    expect(deletedIds.sort()).toEqual([
      'retail/entities/orders', 'retail/entities/orders/metrics/cnt',
      'retail/entities/orders/metrics/rev', 'retail/relationships/parent_order',
    ]);

    mock.restore();
    const moved = doc(`entities:\n  - {name: customers, source: ${TBL('customers')}, primary_key: [customer_id], fields: [{name: customer_id, expression: {sql: c_id}}], metrics: [{name: total_cust, expression: {sql: "COUNT(customer_id)"}}]}\n`);
    const movedCreated: string[] = [], movedDeleted: string[] = [];
    const before = generateCatalogResources(dropped[0].model, OPTS);
    const beforeById = new Map(before.entries.map(e => [entryIdOf(e.name), e]));
    stubClient({
      existing: before.entries.map(e => ({id: entryIdOf(e.name), type: e.entryType})),
      lookup: id => beforeById.has(id) ? ok(beforeById.get(id)) : err(404, 'not found'),
      create: id => { movedCreated.push(id); return ok({}); },
      del: id => { movedDeleted.push(id); return ok({}); },
    });
    expect(await deployKnowledgeCatalog(moved, CTX, OPTS)).toMatchObject({success: true, created: 1, deleted: 1});
    expect([movedCreated, movedDeleted]).toEqual([['retail/entities/customers/metrics/total_cust'], ['retail/metrics/total_cust']]);
  });

  test('changing a 0.3.0 relationship from non-self to self deletes old semantic-link and target reference link, and opposite-direction 409 does not blame reverse link', async () => {
    const pairBody = (rels: string) => `entities:\n  - {name: orders, source: ${TBL('orders')}, primary_key: [id], fields: [{name: id, expression: {sql: o_id}}, {name: cid, expression: {sql: o_cid}}]}\n  - {name: customers, source: ${TBL('customers')}, primary_key: [id], fields: [{name: id, expression: {sql: c_id}}, {name: oid, expression: {sql: c_oid}}]}\nrelationships:\n${rels}`;
    const nonSelf = doc(pairBody('  - {name: rel, from: orders, to: customers, from_columns: [cid], to_columns: [id]}\n'));
    const selfDoc = doc(pairBody('  - {name: rel, from: orders, to: orders, from_columns: [cid], to_columns: [id]}\n'));
    const prev = generateCatalogResources(nonSelf[0].model, OPTS);
    const prevById = new Map(prev.entries.map(e => [entryIdOf(e.name), e]));
    const delLinks: string[] = [];
    stubClient({
      existing: prev.entries.map(e => ({id: entryIdOf(e.name), type: e.entryType})),
      lookup: id => ok(prevById.get(id)!),
      links: name => ok(prev.entryLinks.filter(l => l.entryReferences.some(r => r.name === name))),
      delLink: id => { delLinks.push(id); return ok({}); },
    });
    expect(await deployKnowledgeCatalog(selfDoc, CTX, OPTS)).toMatchObject({success: true, linked: 0, unchangedLinks: 1, unlinked: 2});
    expect(delLinks.sort()).toEqual([
      semanticLinkId('link', 'retail', 'orders', 'customers'),
      semanticLinkId('relationship', 'retail', 'rel', 'target'),
    ].sort());

    // Opposite-direction pair: a 409+404 on orders->customers must not match customers->orders as blocked.
    mock.restore();
    const opp = doc(pairBody('  - {name: fwd, from: orders, to: customers, from_columns: [cid], to_columns: [id]}\n  - {name: rev, from: customers, to: orders, from_columns: [oid], to_columns: [id]}\n'));
    const oppRes = generateCatalogResources(opp[0].model, OPTS);
    const fwdId = semanticLinkId('link', 'retail', 'orders', 'customers');
    const revLink = oppRes.entryLinks.find(l => entryIdOf(l.name!) === semanticLinkId('link', 'retail', 'customers', 'orders'))!;
    stubClient({
      links: () => ok([revLink]),
      createLink: id => id === fwdId ? err(409, 'duplicate link') : ok({}),
      getLink: err(404, 'not found'),
    });
    const res = await deployKnowledgeCatalog(opp, CTX, OPTS);
    expect(res.success).toBe(false);
    expect(res.details).toBe(`Model 'retail': entry link '${fwdId}': duplicate link`);
  });

  test('checkCatalogAspects and deployKnowledgeCatalog refuse 0.3.0 cardinality, display_name and extended_metadata when KCMD_OSSIE_0_3_KC_METADATA is off, and push and delete them when on', async () => {
    const fullBody = `entities:
  - name: orders
    source: ${TBL('orders')}
    primary_key: [id]
    fields:
      - {name: id, expression: {sql: o_id}, display_name: Order ID}
      - {name: amt, expression: {sql: o_amt}, extended_metadata: {default_aggregation: sum}}
      - {name: both, expression: {sql: o_both}, display_name: Both, extended_metadata: {hidden: true}}
    metrics:
      - {name: em_d, expression: {sql: "SUM(amt)"}, display_name: Em D}
      - {name: em_m, expression: {sql: "COUNT(id)"}, extended_metadata: {desired_direction: higher_is_better}}
      - {name: em_b, expression: {sql: "COUNT(id)"}, display_name: Em B, extended_metadata: {desired_direction: lower_is_better, group_labels: [KPI], hidden: false}}
  - {name: customer, source: ${TBL('customer')}, primary_key: [id], fields: [{name: id, expression: {sql: c_id}}]}
relationships:
  - {name: r_otm, from: customer, to: orders, from_columns: [id], to_columns: [id], cardinality: OneToMany}
  - {name: r_mto, from: orders, to: customer, from_columns: [id], to_columns: [id], cardinality: ManyToOne}
  - {name: r_oto, from: orders, to: customer, from_columns: [id], to_columns: [id], cardinality: OneToOne}
metrics:
  - {name: m_b, expression: {sql: "SUM(orders.amt)"}, display_name: M B, extended_metadata: {hidden: true}}
`;
    const fullDoc = doc(fullBody);
    const unstorableOversized = doc(`ai_context: {instructions: ${JSON.stringify('x'.repeat(LIMIT))}}\n${fullBody}`);
    const expectedRefusal =
        "Knowledge Catalog cannot store these parts of model 'retail' yet; change them to push: " +
        "relationship 'r_otm' declares 'cardinality: OneToMany' (write it from 'orders' to 'customer' with no 'cardinality', swapping from_columns and to_columns wherever they are bound); " +
        "relationship 'r_mto' declares 'cardinality: ManyToOne' (remove 'cardinality'); " +
        "relationship 'r_oto' declares 'cardinality: OneToOne' (remove 'cardinality'); " +
        "field 'orders.id' sets 'display_name' (remove it); field 'orders.amt' sets 'extended_metadata' (remove it); " +
        "field 'orders.both' sets 'display_name' and 'extended_metadata' (remove them); " +
        "metric 'orders.em_d' sets 'display_name' (remove it); metric 'orders.em_m' sets 'extended_metadata' (remove it); " +
        "metric 'orders.em_b' sets 'display_name' and 'extended_metadata' (remove them); " +
        "metric 'm_b' sets 'display_name' and 'extended_metadata' (remove them).";

    // Flag off (unset and '0'): unstorable refusal runs before aspect sizes and offline before any KC call.
    const cleanGoogle = doc(`nonportable_extensions: [{vendor_name: DBT, data: {k: 1}}]\nentities:\n  ${CUST}\n`);
    const cleanVanilla = models([{
      name: 'v.yaml',
      text: `version: "0.3.0.dev0"\nname: v\nnonportable_extensions:\n  - {vendor_name: DBT, data: {k: 1}}\n  - {vendor_name: GOOGLE, data: {profiles: [{name: prod, entities: [{name: e, source: ${TBL('e')}, fields: [{name: id, expression: {sql: id, nonportable_dialects: [{dialect: BIGQUERY, expression: id}]}}]}]}]}}\ndatasets:\n  - {name: e, source: ${TBL('e')}, primary_key: [id], fields: [{name: id, expression: {sql: id, nonportable_dialects: [{dialect: BIGQUERY, expression: id}]}}]}\n`,
    }]);
    for (const flag of [undefined, '0'] as const) {
      await withOssie03KcMetadata(flag, async () => {
        expect(checkCatalogAspects(unstorableOversized, OPTS).error).toBe(expectedRefusal);
        mock.restore();
        const {list, create} = stubClient();
        expect(await preflightKnowledgeCatalog(unstorableOversized, CTX, OPTS))
            .toMatchObject({result: {success: false, details: expectedRefusal}});
        expect(await deployKnowledgeCatalog(unstorableOversized, CTX, OPTS))
            .toMatchObject({success: false, details: expectedRefusal});
        expect([list.mock.calls.length, create.mock.calls.length]).toEqual([0, 0]);
        expect([checkCatalogAspects(cleanGoogle, OPTS).error, checkCatalogAspects(cleanVanilla, OPTS).error])
            .toEqual([undefined, undefined]);
      });
    }

    // Flag on: push, unchanged re-push, and removal updates all work.
    await withOssie03KcMetadata('1', async () => {
      expect(checkCatalogAspects(fullDoc, OPTS).error).toBeUndefined();

      // Oversized aspect still fails checkCatalogAspects.
      const oversized = doc(`ai_context: {instructions: ${JSON.stringify('x'.repeat(LIMIT))}}\nentities:\n  ${CUST}\n`);
      expect(checkCatalogAspects(oversized, OPTS).error).toContain('too large to store in Knowledge Catalog');

      // Initial push creates all entries with cardinality and semantic-extended-metadata.
      mock.restore();
      const emitted = generateCatalogResources(fullDoc[0].model, OPTS);
      const {create} = stubClient();
      expect(await deployKnowledgeCatalog(fullDoc, CTX, OPTS)).toMatchObject({success: true});
      expect(create.mock.calls.length).toBe(emitted.entries.length);

      // Re-pushing unchanged entries skips all updates (even if KC returns extendedMetadata keys in another order).
      mock.restore();
      const storedEntries = structuredClone(emitted.entries);
      const reorderedMetric = storedEntries.find(e => entryIdOf(e.name) === 'retail/entities/orders/metrics/em_b')!;
      reorderedMetric.aspects!['dataplex-types.global.semantic-extended-metadata'].data = {
        extendedMetadata: {hidden: false, group_labels: ['KPI'], desired_direction: 'lower_is_better'},
        displayName: 'Em B',
      };
      const byId = new Map(storedEntries.map(e => [entryIdOf(e.name), e]));
      const existing = storedEntries.map(e => ({
        id: entryIdOf(e.name),
        type: e.entryType,
        ...(entryIdOf(e.name) === 'retail' ? {labels: FINISHED} : {}),
      }));
      const lookupStored = (id: string) => {
        const e = byId.get(id)!;
        return ok(id === 'retail' ? {...e, entrySource: {...e.entrySource, labels: FINISHED}} : e);
      };
      const unchangedStub = stubClient({
        existing,
        lookup: lookupStored,
        links: name => ok(emitted.entryLinks.filter(l => l.entryReferences.some(r => r.name === name))),
      });
      expect(await deployKnowledgeCatalog(fullDoc, CTX, OPTS)).toMatchObject({success: true, created: 0, updated: 0});
      expect([unchangedStub.create.mock.calls.length, unchangedStub.update.mock.calls.length]).toEqual([0, 0]);

      // Removing display_name, extended_metadata, and cardinality updates the affected entries.
      mock.restore();
      const stripped = doc(`entities:
  - name: orders
    source: ${TBL('orders')}
    primary_key: [id]
    fields:
      - {name: id, expression: {sql: o_id}}
      - {name: amt, expression: {sql: o_amt}}
      - {name: both, expression: {sql: o_both}, display_name: Both, extended_metadata: {hidden: true}}
    metrics:
      - {name: em_d, expression: {sql: "SUM(amt)"}}
      - {name: em_m, expression: {sql: "COUNT(id)"}}
      - {name: em_b, expression: {sql: "COUNT(id)"}}
  - {name: customer, source: ${TBL('customer')}, primary_key: [id], fields: [{name: id, expression: {sql: c_id}}]}
relationships:
  - {name: r_otm, from: customer, to: orders, from_columns: [id], to_columns: [id], cardinality: OneToMany}
  - {name: r_mto, from: orders, to: customer, from_columns: [id], to_columns: [id], cardinality: ManyToOne}
  - {name: r_oto, from: orders, to: customer, from_columns: [id], to_columns: [id]}
metrics:
  - {name: m_b, expression: {sql: "SUM(orders.amt)"}}
`);
      const stripStub = stubClient({
        existing,
        create: () => err(409, 'exists'),
        lookup: lookupStored,
        links: name => ok(emitted.entryLinks.filter(l => l.entryReferences.some(r => r.name === name))),
      });
      expect(await deployKnowledgeCatalog(stripped, CTX, OPTS)).toMatchObject({success: true, updated: 6});
      const updatedCallById = new Map(stripStub.update.mock.calls.map((c: any[]) => [entryIdOf(c[0].name), c]));
      for (const [id, key] of [
        ['retail/entities/orders', 'dataplex-types.global.semantic-extended-metadata@*'],
        ['retail/metrics/m_b', 'dataplex-types.global.semantic-extended-metadata'],
        ['retail/entities/orders/metrics/em_d', 'dataplex-types.global.semantic-extended-metadata'],
      ] as const) {
        expect(updatedCallById.get(id)![2]).toContain(key);
        expect(updatedCallById.get(id)![3]).toBe(true);
      }
      const ordersAspects = updatedCallById.get('retail/entities/orders')![0].aspects;
      expect(ordersAspects['dataplex-types.global.semantic-extended-metadata@Schema.both']?.data).toEqual({
        displayName: 'Both', extendedMetadata: {hidden: true},
      });
      expect('dataplex-types.global.semantic-extended-metadata@Schema.id' in ordersAspects).toBe(false);
      expect('dataplex-types.global.semantic-extended-metadata@Schema.amt' in ordersAspects).toBe(false);
      expect(updatedCallById.get('retail/relationships/r_oto')![2]).toContain(
          'dataplex-types.global.semantic-relationship');
      expect(
          updatedCallById.get('retail/relationships/r_oto')![0]
              .aspects['dataplex-types.global.semantic-relationship'].data)
          .not.toHaveProperty('cardinality');
    });

    // With KCMD_OSSIE_0_3_KC_METADATA off, a fresh push (no sync record)
    // refuses before writing when a stored 0.3.0 semantic-relationship holds
    // a recognized cardinality, and ignores CARDINALITY_UNSPECIFIED.
    await withOssie03KcMetadata('0', async () => {
      const plain03 = doc(`entities:
  - name: orders
    source: ${TBL('orders')}
    primary_key: [id]
    fields: [{name: id, expression: {sql: o_id}}]
  - {name: customer, source: ${TBL('customer')}, primary_key: [id], fields: [{name: id, expression: {sql: c_id}}]}
relationships:
  - {name: r_otm, from: orders, to: customer, from_columns: [id], to_columns: [id]}
`);
      const storedWithCard = withOssie03KcMetadata('1', () => generateCatalogResources(
          doc(`entities:
  - name: orders
    source: ${TBL('orders')}
    primary_key: [id]
    fields: [{name: id, expression: {sql: o_id}}]
  - {name: customer, source: ${TBL('customer')}, primary_key: [id], fields: [{name: id, expression: {sql: c_id}}]}
relationships:
  - {name: r_otm, from: orders, to: customer, from_columns: [id], to_columns: [id], cardinality: OneToMany}
`)[0].model,
          OPTS));
      const existingCard = storedWithCard.entries.map(e => ({
        id: entryIdOf(e.name), type: e.entryType,
        ...(e.parentEntry ? {parentEntry: e.parentEntry} : {}),
      }));
      const byId = new Map(storedWithCard.entries.map(e => [entryIdOf(e.name), e]));

      mock.restore();
      const refusedStub = stubClient({
        existing: existingCard,
        create: () => err(409, 'exists'),
        lookup: name => {
          const e = byId.get(entryIdOf(name));
          return e ? ok(e) : err(404, 'missing');
        },
        links: name => ok(storedWithCard.entryLinks.filter(l => l.entryReferences.some(r => r.name === name))),
      });
      for (const validateOnly of [false, true]) {
        const refused = await deployKnowledgeCatalog(
            plain03, CTX, {...OPTS, validateOnly});
        expect(refused.success).toBe(false);
        expect(refused.details).toBe(
            "relationship 'r_otm': stored 'cardinality' (ONE_TO_MANY) is not supported by this kcmd yet");
      }
      expect([
        refusedStub.create.mock.calls.length,
        refusedStub.update.mock.calls.length,
        refusedStub.del.mock.calls.length,
        refusedStub.getEntryType.mock.calls.length,
        refusedStub.getAspectType.mock.calls.length,
      ]).toEqual([0, 0, 0, 0, 0]);
      // Relationship preflight requests only semantic-relationship, not overview/guidelines/extensions.
      const relLookups = refusedStub.lookup.mock.calls.filter(
          c => entryIdOf(c[2]) === 'retail/relationships/r_otm');
      expect(relLookups.length).toBeGreaterThan(0);
      for (const call of relLookups) {
        expect(call[3]?.aspects).toEqual([
          'projects/dataplex-types/locations/global/aspectTypes/semantic-relationship',
        ]);
      }

      // Dropping or renaming a stored relationship holding cardinality still refuses.
      const droppedRel03 = doc(`entities:
  - name: orders
    source: ${TBL('orders')}
    primary_key: [id]
    fields: [{name: id, expression: {sql: o_id}}]
  - {name: customer, source: ${TBL('customer')}, primary_key: [id], fields: [{name: id, expression: {sql: c_id}}]}
`);
      for (const validateOnly of [false, true]) {
        const dropped = await deployKnowledgeCatalog(
            droppedRel03, CTX, {...OPTS, validateOnly});
        expect(dropped.success).toBe(false);
        expect(dropped.details).toBe(
            "relationship 'r_otm': stored 'cardinality' (ONE_TO_MANY) is not supported by this kcmd yet");
      }
      expect([
        refusedStub.create.mock.calls.length,
        refusedStub.update.mock.calls.length,
        refusedStub.del.mock.calls.length,
      ]).toEqual([0, 0, 0]);

      // Lookup HTTP 500 and thrown errors on a stored 0.3.0 relationship fail closed.
      for (const [label, relLookup, expectedErr] of [
        ['HTTP 500', () => err(500, 'backend failed'), 'backend failed'],
        ['thrown error', () => { throw new Error('network reset'); }, 'network reset'],
      ] as const) {
        mock.restore();
        const failStub = stubClient({
          existing: existingCard,
          create: () => err(409, 'exists'),
          lookup: name => {
            const id = entryIdOf(name);
            if (id === 'retail/relationships/r_otm') return relLookup();
            const e = byId.get(id);
            return e ? ok(e) : err(404, 'missing');
          },
        });
        for (const validateOnly of [false, true]) {
          const failed = await deployKnowledgeCatalog(
              plain03, CTX, {...OPTS, validateOnly});
          expect(failed.success, `${label} validateOnly=${validateOnly}`).toBe(false);
          expect(failed.details).toBe(
              "push could not read the stored relationship entry 'retail/relationships/r_otm' " +
              "of 'retail' in entry group 'eg', so it cannot check stored cardinality " +
              `and wrote nothing for it: ${expectedErr}`);
        }
        expect([
          failStub.create.mock.calls.length,
          failStub.update.mock.calls.length,
          failStub.del.mock.calls.length,
        ]).toEqual([0, 0, 0]);
      }

      // With KCMD_OSSIE_0_3_KC_METADATA=1, dry-run preflight skips stored-metadata lookups.
      await withOssie03KcMetadata('1', async () => {
        mock.restore();
        const flagOnStub = stubClient({
          existing: existingCard,
          lookup: name => {
            const e = byId.get(entryIdOf(name));
            return e ? ok(e) : err(404, 'missing');
          },
          links: name => ok(storedWithCard.entryLinks.filter(l => l.entryReferences.some(r => r.name === name))),
        });
        const dryOn = await deployKnowledgeCatalog(
            plain03, CTX, {...OPTS, validateOnly: true});
        expect(dryOn.success).toBe(true);
        expect(flagOnStub.lookup.mock.calls.map(c => entryIdOf(c[2]))).toEqual(['retail']);
      });

      // Unrecognized CARDINALITY_UNSPECIFIED does not refuse push.
      const unspecRel = structuredClone(byId.get('retail/relationships/r_otm')!);
      unspecRel.aspects!['dataplex-types.global.semantic-relationship'].data!.cardinality =
          'CARDINALITY_UNSPECIFIED';
      const byIdUnspec = new Map(byId);
      byIdUnspec.set('retail/relationships/r_otm', unspecRel);
      mock.restore();
      stubClient({
        existing: existingCard,
        create: () => err(409, 'exists'),
        lookup: name => {
          const e = byIdUnspec.get(entryIdOf(name));
          return e ? ok(e) : err(404, 'missing');
        },
        links: name => ok(storedWithCard.entryLinks.filter(l => l.entryReferences.some(r => r.name === name))),
      });
      expect((await deployKnowledgeCatalog(plain03, CTX, {...OPTS, validateOnly: true})).success).toBe(true);
      expect((await deployKnowledgeCatalog(plain03, CTX, OPTS)).success).toBe(true);

      // Stored semantic-extended-metadata refuses overwrite push (kept, renamed/removed, or dropped).
      const extType = 'projects/dataplex-types/locations/global/aspectTypes/semantic-extended-metadata';
      const extKey = 'dataplex-types.global.semantic-extended-metadata';
      const richStored = withOssie03KcMetadata('0', () => generateCatalogResources(doc(`entities:
  - name: orders
    source: ${TBL('orders')}
    primary_key: [id]
    fields: [{name: id, expression: {sql: o_id}}, {name: old_f, expression: {sql: o_old}}]
    metrics: [{name: em, expression: {sql: "COUNT(id)"}}]
  - {name: legacy, source: ${TBL('legacy')}, primary_key: [id], fields: [{name: id, expression: {sql: l_id}}]}
metrics:
  - {name: old_mm, expression: {sql: "COUNT(orders.id)"}}
`)[0].model, OPTS));
      const trimmedDoc = doc(`entities:
  - name: orders
    source: ${TBL('orders')}
    primary_key: [id]
    fields: [{name: id, expression: {sql: o_id}}]
    metrics: [{name: em, expression: {sql: "COUNT(id)"}}]
`);
      const richExisting = richStored.entries.map(e => ({
        id: entryIdOf(e.name), type: e.entryType,
        ...(e.parentEntry ? {parentEntry: e.parentEntry} : {}),
      }));
      for (const [targetId, aspectKey, loc] of [
        ['retail/entities/orders', `${extKey}@Schema.id`, "field 'orders.id'"],
        ['retail/entities/orders', `${extKey}@Schema.old_f`, "field 'orders.old_f'"],
        ['retail/entities/orders/metrics/em', extKey, "metric 'orders.em'"],
        ['retail/metrics/old_mm', extKey, "metric 'old_mm'"],
        ['retail/entities/legacy', `${extKey}@Schema.id`, "field 'legacy.id'"],
      ] as const) {
        const clone = new Map(structuredClone(richStored.entries).map(e => [entryIdOf(e.name), e]));
        clone.get(targetId)!.aspects![aspectKey] = {aspectType: extType, data: {}};
        mock.restore();
        const stub = stubClient({
          existing: richExisting,
          create: () => err(409, 'exists'),
          lookup: name => {
            const e = clone.get(entryIdOf(name));
            return e ? ok(e) : err(404, 'missing');
          },
        });
        for (const validateOnly of [false, true]) {
          const res = await deployKnowledgeCatalog(trimmedDoc, CTX, {...OPTS, validateOnly});
          expect(res.success, `${targetId} ${aspectKey} v=${validateOnly}`).toBe(false);
          expect(res.details).toBe(`${loc}: stored 'semantic-extended-metadata' is not supported by this kcmd yet`);
        }
        expect([stub.create.mock.calls.length, stub.update.mock.calls.length, stub.del.mock.calls.length]).toEqual([0, 0, 0]);
        const targetLookups = stub.lookup.mock.calls.filter(c => entryIdOf(c[2]) === targetId);
        expect(targetLookups.length).toBeGreaterThan(0);
        for (const call of targetLookups) {
          expect(call[3]?.aspects).toEqual([extType]);
        }
      }

      // Deterministic entryId ordering ignores listing order; 120 aspects take 1 lookupEntry call.
      const richById = new Map(richStored.entries.map(e => [entryIdOf(e.name), e]));
      const wideClone = new Map(structuredClone(richStored.entries).map(e => [entryIdOf(e.name), e]));
      const wideOrders = wideClone.get('retail/entities/orders')!;
      for (let i = 0; i < 120; i++) {
        wideOrders.aspects![`${extKey}@Schema.f${String(i).padStart(3, '0')}`] = {aspectType: extType, data: {}};
      }
      wideClone.get('retail/metrics/old_mm')!.aspects![extKey] = {aspectType: extType, data: {}};
      mock.restore();
      const wideStub = stubClient({
        existing: [...richExisting].reverse(),
        lookup: name => {
          const e = wideClone.get(entryIdOf(name));
          return e ? ok(e) : err(404, 'missing');
        },
      });
      const wideRes = await deployKnowledgeCatalog(trimmedDoc, CTX, {...OPTS, validateOnly: true});
      expect(wideRes.success).toBe(false);
      expect(wideRes.details).toBe("field 'orders.f000': stored 'semantic-extended-metadata' is not supported by this kcmd yet");
      expect(wideStub.lookup.mock.calls.filter(c => entryIdOf(c[2]) === 'retail/entities/orders')).toHaveLength(1);

      // Entity and metric lookup failures (HTTP 500, 500 with body, 200 without result, thrown) fail closed.
      for (const [failId, noun] of [
        ['retail/entities/orders', 'entity'],
        ['retail/entities/orders/metrics/em', 'metric'],
      ] as const) {
        for (const [resFn, expectedErr] of [
          [() => err(500, 'boom'), 'boom'],
          [() => ({status: 500, message: 'boom', result: richById.get(failId)}), 'boom'],
          [() => ({status: 200}), 'HTTP 200'],
          [() => { throw new Error('reset'); }, 'reset'],
        ] as const) {
          mock.restore();
          const stub = stubClient({
            existing: richExisting,
            lookup: name => {
              const id = entryIdOf(name);
              if (id === failId) return resFn();
              const e = richById.get(id);
              return e ? ok(e) : err(404, 'missing');
            },
          });
          for (const validateOnly of [false, true]) {
            const res = await deployKnowledgeCatalog(trimmedDoc, CTX, {...OPTS, validateOnly});
            expect(res.success).toBe(false);
            expect(res.details).toBe(
                `push could not read the stored ${noun} entry '${failId}' of 'retail' ` +
                `in entry group 'eg', so it cannot check stored extended metadata ` +
                `and wrote nothing for it: ${expectedErr}`);
          }
          expect([stub.create.mock.calls.length, stub.update.mock.calls.length, stub.del.mock.calls.length]).toEqual([0, 0, 0]);
        }
      }
    });
  });

  const ordersWithMetrics = () => doc(`entities:\n  - name: orders\n    source: ${TBL('orders')}\n    primary_key: [order_id]\n    fields: [{name: order_id, expression: {sql: o_id}}]\n    metrics: [{name: rev, expression: {sql: "SUM(order_id)"}}, {name: cnt, expression: {sql: "COUNT(order_id)"}}]\n  ${CUST}\n`);

  test('0.3.0 --force-remove skips Dataplex-cascaded entities, entity metrics, and relationships', async () => {
    const foreign = models([{
      name: 'old_retail.yaml',
      text: `version: "0.3.0.dev0/google"\nname: old_retail\nentities:\n  - name: orders\n    source: ${TBL('orders')}\n    primary_key: [order_id]\n    fields: [{name: order_id, expression: {sql: o_id}}, {name: parent_id, expression: {sql: o_parent_id}}]\n    metrics: [{name: rev, expression: {sql: "SUM(order_id)"}}, {name: cnt, expression: {sql: "COUNT(order_id)"}}]\nrelationships:\n  - {name: parent_order, from: orders, to: orders, from_columns: [parent_id], to_columns: [order_id]}\n`,
    }]);
    const foreignRes = generateCatalogResources(foreign[0].model, OPTS);
    const replacement = doc(`entities:\n  ${CUST}\n`);
    const {del: forceDel, delLink} = stubClient({
      existing: foreignRes.entries.map(e => ({
        id: entryIdOf(e.name),
        type: e.entryType,
        ...(e.parentEntry ? {parentEntry: e.parentEntry} : {}),
      })),
      links: name => ok(name.endsWith('/orders') ? foreignRes.entryLinks : []),
      cascadeOnDelete: true,
    });

    const replaced = await deployKnowledgeCatalog(
        replacement, CTX, {...OPTS, forceRemove: true});
    expect(replaced).toMatchObject({
      success: true,
      deleted: foreignRes.entries.length,
      unlinked: foreignRes.entryLinks.length,
      created: 2,
    });
    // Only the foreign anchor is explicitly deleted; entities, 2-hop entity
    // metrics, and relationship entries cascade.
    expect(forceDel.mock.calls.map(c => c[3])).toEqual(['old_retail']);
    expect(delLink).toHaveBeenCalledTimes(1);
  });

  test('0.3.0 orphaned entity drop skips Dataplex-cascaded entity metrics', async () => {
    const replacement = doc(`entities:\n  ${CUST}\n`);
    const initial = generateCatalogResources(ordersWithMetrics()[0].model, OPTS);
    const byId = new Map(initial.entries.map(e => [entryIdOf(e.name), e]));
    const {del: orphanDel} = stubClient({
      // Reverse order puts entity-scoped metrics before their parent entity.
      existing: [...initial.entries].reverse().map(e => ({
        id: entryIdOf(e.name),
        type: e.entryType,
        ...(e.parentEntry ? {parentEntry: e.parentEntry} : {}),
      })),
      lookup: id => byId.has(id) ? ok(byId.get(id)) : err(404, 'not found'),
      cascadeOnDelete: true,
    });

    const pruned = await deployKnowledgeCatalog(replacement, CTX, OPTS);
    expect(pruned).toMatchObject({success: true, deleted: 3});
    expect(orphanDel.mock.calls.map(c => c[3])).toEqual([
      'retail/entities/orders',
    ]);
  });

  test('0.3.0 orphaned entity drop polls delayed cascade, falls back for survivors, and stops before marking finished on failure', async () => {
    const replacement = doc(`entities:\n  ${CUST}\n`);
    const initial = generateCatalogResources(ordersWithMetrics()[0].model, OPTS);
    const byId = new Map(initial.entries.map(e => [entryIdOf(e.name), e]));
    const revEntry = initial.entries.find(e => e.name.endsWith('/metrics/rev'))!;
    const cntEntry = initial.entries.find(e => e.name.endsWith('/metrics/cnt'))!;
    const {del, update, list} = stubClient({
      listEntries: (call) =>
          call === 1 ? initial.entries :
          call === 2 ? [revEntry, cntEntry] : [revEntry],
      lookup: id => byId.has(id) ? ok(byId.get(id)) : err(404, 'not found'),
      del: id => id.endsWith('/metrics/rev') ? err(500, 'cleanup boom') : ok({}),
    });

    const res = await deployKnowledgeCatalog(replacement, CTX, {
      ...OPTS,
      propagationTries: 2,
      propagationRetryMs: 0,
    });
    expect(res.success).toBe(false);
    // Parent entity deleted + cnt confirmed cascaded on poll 2; rev failed.
    expect(res.deleted).toBe(2);
    expect(list).toHaveBeenCalledTimes(3);
    expect(res.details).toBe(
        "Deleting orphaned entry 'retail/entities/orders/metrics/rev' from " +
        "model 'retail' failed: cleanup boom");
    expect(del.mock.calls.map(c => c[3])).toEqual([
      'retail/entities/orders',
      'retail/entities/orders/metrics/rev',
    ]);
    const finishedUpdates = update.mock.calls.filter(
        ([e]) => e.entrySource?.labels?.['kcmd-push-state'] === 'finished');
    expect(finishedUpdates).toHaveLength(0);
  });

  test('push of pulled or original files writes nothing for reordered links and normalized keys', async () => {
    const t = (name: string) => `bigquery.googleapis.com/projects/p/datasets/d/tables/${name}`;
    const flds = (...ns: string[]) => `[${ns.map(n => `{name: ${n}, expression: {sql: ${n}}}`).join(', ')}]`;
    const raw = `version: "0.3.0.dev0"
name: m
nonportable_extensions: [{vendor_name: GOOGLE, data: {profiles: [{name: prod, entities: [{name: items, source: ${t('items_p')}, primary_key: ['"CODE"'], unique_keys: [[Id]], fields: ${flds('id', 'code')}}, {name: sales, source: ${t('sales_p')}, fields: ${flds('id', 'item_id')}}], relationships: [{name: c_sold, from_columns: [Item_Id], to_columns: ['"CODE"']}]}]}}]
datasets:
  - {name: items, source: ${t('items')}, primary_key: ['"ID"'], unique_keys: [[CODE]], fields: [{name: id, expression: {sql: id}}, {name: code, expression: {sql: code}}]}
  - {name: sales, source: ${t('sales')}, primary_key: [ID], fields: [{name: id, expression: {sql: id}}, {name: item_id, expression: {sql: item_id}}]}
relationships:
  - {name: c_sold, from: sales, to: items, from_columns: ['"ITEM_ID"'], to_columns: [Id]}
  - {name: a_returned, from: sales, to: items, from_columns: [ITEM_ID], to_columns: ['"ID"']}
  - {name: b_swapped, from: sales, to: items, from_columns: [item_id], to_columns: [id]}
`;
    const initial = models([{name: 'm.yaml', text: raw}]);
    expect(validatePushRequirements(initial)).toEqual([]);
    expect(profileProblems(initial[0].model, initial[0].model.profiles![0])).toEqual([]);
    expect(validateProfileCompleteness(initial[0].model, initial[0].model.profiles![0])).toEqual([]);
    const pushed = generateCatalogResources(initial[0].model, OPTS);
    const storedEntries = pushed.entries.map(e => entryIdOf(e.name) === 'm' ?
        {...e, entrySource: {...e.entrySource, labels: {'kcmd-push-state': 'finished'}}} : e);
    const byId = new Map(storedEntries.map(e => [entryIdOf(e.name), e]));
    const pulledText = serializeModelFiles(modelsFromCatalogResources(storedEntries).models[0]).files[0].content;
    expect(pulledText).not.toContain('"ID"');
    expect(pulledText).not.toContain('"CODE"');
    expect(pulledText).not.toContain('"ITEM_ID"');
    for (const loaded of [models([{name: 'm.yaml', text: pulledText}]), initial]) {
      mock.restore();
      const {create, update, createLink, updateLink} = stubClient({
        existing: storedEntries.map(e => ({id: entryIdOf(e.name), type: e.entryType, labels: e.entrySource?.labels})),
        lookup: id => byId.has(id) ? ok(byId.get(id)) : err(404, 'not found'),
        getEntry: id => byId.has(id) ? ok(byId.get(id)) : err(404, 'not found'),
        links: () => ok(pushed.entryLinks),
      });
      expect(await deployKnowledgeCatalog(loaded, CTX, OPTS)).toMatchObject({
        success: true, created: 0, updated: 0, linked: 0, deleted: 0, unlinked: 0,
        unchangedEntries: storedEntries.length, unchangedLinks: pushed.entryLinks.length,
      });
      expect(create.mock.calls.length + update.mock.calls.length).toBe(0);
      expect(createLink.mock.calls.length + updateLink.mock.calls.length).toBe(0);
    }
  });

  test('reports mutatedCatalog and anchorUpdateTime across write, unchanged, partial, pre-write, and thrown-RPC outcomes', async () => {
    const simple = models([{
      name: 'sales.yaml',
      text: `version: "0.3.0.dev0"
name: sales
datasets:
  - name: orders
    source: bigquery.googleapis.com/projects/p/datasets/d/tables/orders
    fields:
      - {name: id, expression: {sql: id}}
`,
    }]);
    const emitted = generateCatalogResources(simple[0].model, OPTS);

    // 1. Successful write returns the PUSH_FINISHED anchor updateTime.
    {
      const {update} = stubClient({
        create: id => ok({updateTime: id === 'sales' ? 't-writing' : 't-child'}),
      });
      update.mockImplementation(async () => ok({updateTime: 't-finished'} as any));
      const res = await deployKnowledgeCatalog(simple, CTX, OPTS);
      expect(res).toMatchObject({
        success: true,
        mutatedCatalog: true,
        anchorUpdateTime: 't-finished',
      });
    }

    // 2. Unchanged push returns mutatedCatalog: false and storedAnchor.updateTime.
    mock.restore();
    {
      const storedEntries = emitted.entries.map(e => entryIdOf(e.name) === 'sales' ?
          {
            ...e,
            updateTime: 't-stored',
            entrySource: {...e.entrySource, labels: {'kcmd-push-state': 'finished'}},
          } : e);
      const byId = new Map(storedEntries.map(e => [entryIdOf(e.name), e]));
      stubClient({
        existing: storedEntries.map(e => ({
          id: entryIdOf(e.name),
          type: e.entryType,
          labels: e.entrySource?.labels,
        })),
        lookup: id => byId.has(id) ? ok(byId.get(id)) : err(404, 'not found'),
        getEntry: id => byId.has(id) ? ok(byId.get(id)) : err(404, 'not found'),
      });
      const res = await deployKnowledgeCatalog(simple, CTX, OPTS);
      expect(res).toMatchObject({
        success: true,
        mutatedCatalog: false,
        anchorUpdateTime: 't-stored',
      });
    }

    // 3. PUSH_FINISHED failure preserves mutatedCatalog: true and the writing updateTime.
    mock.restore();
    {
      const {update} = stubClient({
        create: id => ok({updateTime: id === 'sales' ? 't-writing' : 't-child'}),
      });
      update.mockImplementation(async () => err(500, 'finish failed'));
      const res = await deployKnowledgeCatalog(simple, CTX, OPTS);
      expect(res).toMatchObject({
        success: false,
        mutatedCatalog: true,
        anchorUpdateTime: 't-writing',
      });
    }

    // 4. Deterministic pre-write 4xx leaves mutatedCatalog: false and no anchorUpdateTime.
    mock.restore();
    {
      stubClient({create: () => err(403, 'permission denied')});
      const res = await deployKnowledgeCatalog(simple, CTX, OPTS);
      expect(res.success).toBe(false);
      expect(res.mutatedCatalog).toBe(false);
      expect(res.anchorUpdateTime).toBeUndefined();
    }

    // 5. Ambiguous 5xx on the first anchor write conservatively marks
    //    mutatedCatalog: true because the server may have committed it.
    mock.restore();
    {
      stubClient({create: () => err(503, 'deadline exceeded')});
      const res = await deployKnowledgeCatalog(simple, CTX, OPTS);
      expect(res.success).toBe(false);
      expect(res.mutatedCatalog).toBe(true);
      expect(res.anchorUpdateTime).toBeUndefined();
    }

    // 6. Retried DELETE returning 404 after a prior 5xx marks mutatedCatalog: true.
    mock.restore();
    {
      const foreign = generateCatalogResources(
          {...simple[0].model, name: 'old_model'}, OPTS);
      stubClient({
        existing: foreign.entries.map(e => ({
          id: entryIdOf(e.name),
          type: e.entryType,
          parentEntry: e.parentEntry,
          labels: e.entrySource?.labels,
        })),
        del: () => ({status: 404, message: 'not found', retriedServerError: true}),
        create: () => err(403, 'blocked after delete'),
      });
      const res = await deployKnowledgeCatalog(simple, CTX, {...OPTS, forceRemove: true});
      expect(res.success).toBe(false);
      expect(res.mutatedCatalog).toBe(true);
    }

    // 7. Propagation retry on createEntry after a 5xx followed by 4xx marks mutatedCatalog: true.
    mock.restore();
    {
      let calls = 0;
      stubClient({
        create: () => ++calls === 1 ?
            err(500, 'entry group may not exist') :
            err(403, 'permission denied'),
      });
      const res = await deployKnowledgeCatalog(
          simple, CTX, {...OPTS, propagationTries: 2, propagationRetryMs: 0});
      expect(calls).toBe(2);
      expect(res.success).toBe(false);
      expect(res.mutatedCatalog).toBe(true);
    }

    // 8. Transport error thrown by the first anchor write RPC conservatively
    //    marks mutatedCatalog: true because server state is unknown.
    mock.restore();
    {
      const {create} = stubClient();
      create.mockImplementation(async () => {
        throw new Error('socket hang up');
      });
      const res = await deployKnowledgeCatalog(simple, CTX, OPTS);
      expect(res.success).toBe(false);
      expect(res.mutatedCatalog).toBe(true);
      expect(res.anchorUpdateTime).toBeUndefined();
    }
  });

  test('redacted aspects fail closed in storedVersionError, storedUnsupportedMetadataError, and writePlans', async () => {
    const modelDocs = doc(`entities:\n  - {name: orders, source: ${TBL('orders')}, primary_key: [id], fields: [{name: id, expression: {sql: o_id}}], metrics: [{name: em, expression: {sql: "COUNT(id)"}}]}\n  ${CUST}\nrelationships:\n  - {name: r_ord, from: orders, to: customers, from_columns: [id], to_columns: [customer_id]}\n`);
    const emitted = generateCatalogResources(modelDocs[0].model, OPTS);
    const byId = new Map(emitted.entries.map(e => [entryIdOf(e.name), e]));
    const existing = emitted.entries.map(e => ({
      id: entryIdOf(e.name), type: e.entryType,
      ...(e.parentEntry ? {parentEntry: e.parentEntry} : {}),
      ...(entryIdOf(e.name) === 'retail' ? {labels: FINISHED} : {}),
    }));
    const redactedMsg = (type: string, id: string) =>
        `Knowledge Catalog redacted aspect type '${type}' on entry '${byId.get(id)!.name}'. ` +
        'Grant dataplex.entries.getData on the entry group and try again.';

    // 1. storedVersionError and 2. storedUnsupportedMetadataError (flag off).
    await withOssie03KcMetadata('0', async () => {
      for (const [targetId, prefix, aspectKey, bare] of [
        ['retail', "push could not read the stored model entry of 'retail' in entry group 'eg', so it cannot check the model's version and wrote nothing for it: ",
         'dataplex-types.global.semantic-model', 'semantic-model'],
        ['retail/relationships/r_ord', "push could not read the stored relationship entry 'retail/relationships/r_ord' of 'retail' in entry group 'eg', so it cannot check stored cardinality and wrote nothing for it: ",
         'dataplex-types.global.semantic-relationship', 'semantic-relationship'],
        ['retail/entities/orders', "push could not read the stored entity entry 'retail/entities/orders' of 'retail' in entry group 'eg', so it cannot check stored extended metadata and wrote nothing for it: ",
         'dataplex-types.global.semantic-extended-metadata@Schema.id', 'semantic-extended-metadata'],
        ['retail/entities/orders/metrics/em', "push could not read the stored metric entry 'retail/entities/orders/metrics/em' of 'retail' in entry group 'eg', so it cannot check stored extended metadata and wrote nothing for it: ",
         'dataplex-types.global.semantic-extended-metadata', 'semantic-extended-metadata'],
      ] as const) {
        for (const validateOnly of [true, false]) {
          mock.restore();
          const {create, update, del} = stubClient({
            existing,
            lookup: id => id === targetId ?
                {...ok({...byId.get(id)!, aspects: {}}), redactedAspects: [aspectKey]} : ok(byId.get(id)),
          });
          const res = await deployKnowledgeCatalog(modelDocs, CTX, {...OPTS, validateOnly});
          expect(res.success, `${targetId} v=${validateOnly}`).toBe(false);
          expect(res.details).toBe(`${prefix}${redactedMsg(bare, targetId)}`);
          expect([create.mock.calls.length, update.mock.calls.length, del.mock.calls.length]).toEqual([0, 0, 0]);
        }
      }
    });

    // 3. writePlans (readStored) fails closed before any writes or --force-remove deletes.
    await withOssie03KcMetadata('1', async () => {
      mock.restore();
      const {create, update, del} = stubClient({
        existing: [...existing, {id: 'old_model', type: emitted.entries[0].entryType}],
        lookup: id => id === 'retail/entities/orders' ?
            {...ok({...byId.get(id)!, aspects: {}}), redactedAspects: ['dataplex-types.global.sql-expressions']} :
            ok(byId.get(id)),
      });
      const res = await deployKnowledgeCatalog(modelDocs, CTX, {...OPTS, forceRemove: true});
      expect(res.success).toBe(false);
      expect(res.mutatedCatalog).toBe(false);
      expect(res.details).toBe(`Model 'retail': ${redactedMsg('sql-expressions', 'retail/entities/orders')}`);
      expect([create.mock.calls.length, update.mock.calls.length, del.mock.calls.length]).toEqual([0, 0, 0]);
    });
  });
});
