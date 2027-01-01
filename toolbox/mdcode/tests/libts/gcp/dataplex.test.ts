// Behavior spec for the entry-link client methods added for KC push
// reconciliation: CatalogClient.lookupEntryLinks (paginated, location-scoped
// custom verb) and CatalogClient.deleteEntryLink. Spies on the low-level
// _get/_delete so it pins the exact URL + query-param shape without a live
// Dataplex.

import {describe, expect, spyOn, test} from 'bun:test';

import {ApiContext} from '../../../src/libts/gcp/context';
import {ResourceManagerClient} from '../../../src/libts/gcp/crm';
import {_fixEntry, _typeRefToName, CatalogClient, createContextSet, createEntryGroupAndWait, Entry, EntryLink, FixOptions, isOperation} from '../../../src/libts/gcp/dataplex';

const CTX = new ApiContext('test-project', 'us', 'test-token');
const SCHEMA_JOIN =
    'projects/dataplex-types/locations/global/entryLinkTypes/schema-join';
const GUIDELINES_TYPE =
    'projects/dataplex-types/locations/global/aspectTypes/guidelines';
const ENTRY = 'projects/proj/locations/us/entryGroups/g/entries/e1';

function link(id: string): EntryLink {
  return {
    name: `projects/proj/locations/us/entryGroups/g/entryLinks/${id}`,
    entryLinkType: SCHEMA_JOIN,
    entryReferences: [],
  };
}

function idOf(l: EntryLink): string {
  return l.name!.split('/').pop()!;
}

describe('CatalogClient.lookupEntryLinks', () => {
  test('issues a location-scoped :lookupEntryLinks GET with entry + filters',
     async () => {
       const client = new CatalogClient(CTX);
       const get = spyOn(client as any, '_get')
                       .mockImplementation(
                           async () =>
                               ({status: 200, result: {entryLinks: [link('a')]}}));

       const res = await client.lookupEntryLinks('proj', 'us', {
         entry: ENTRY,
         entryLinkTypes: [SCHEMA_JOIN],
         entryMode: 'SOURCE',
       });

       expect(res.status).toBe(200);
       expect(res.result?.map(idOf)).toEqual(['a']);
       expect(get).toHaveBeenCalledTimes(1);
       const [url, params] = get.mock.calls[0] as [string, any];
       expect(url).toBe('projects/proj/locations/us:lookupEntryLinks');
       expect(params.entry).toBe(ENTRY);
       expect(params.entryLinkTypes).toEqual([SCHEMA_JOIN]);
       expect(params.entryMode).toBe('SOURCE');
       expect(params.pageSize).toBe(10);
     });

  test('drains every page and flattens the links', async () => {
    const client = new CatalogClient(CTX);
    let call = 0;
    const get = spyOn(client as any, '_get').mockImplementation(async () => {
      call++;
      if (call === 1) {
        return {
          status: 200,
          result: {entryLinks: [link('a'), link('b')], nextPageToken: 'T'},
        };
      }
      return {status: 200, result: {entryLinks: [link('c')]}};
    });

    const res = await client.lookupEntryLinks('proj', 'us', {entry: ENTRY});

    expect(get).toHaveBeenCalledTimes(2);
    // The second page must carry the token the first page returned.
    expect((get.mock.calls[1][1] as any).pageToken).toBe('T');
    expect(res.result?.map(idOf)).toEqual(['a', 'b', 'c']);
  });

  test('a non-200 page aborts and is returned as-is', async () => {
    const client = new CatalogClient(CTX);
    const failed = {status: 403, message: 'denied', body: '{}'};
    const get = spyOn(client as any, '_get').mockResolvedValue(failed);

    const res = await client.lookupEntryLinks('proj', 'us', {entry: ENTRY});

    expect(res).toEqual(failed);
    expect(get).toHaveBeenCalledTimes(1);
  });

  test('an entry with no links returns an empty list, not undefined',
     async () => {
       const client = new CatalogClient(CTX);
       spyOn(client as any, '_get')
           .mockImplementation(async () => ({status: 200, result: {}}));

       const res = await client.lookupEntryLinks('proj', 'us', {entry: ENTRY});

       expect(res.status).toBe(200);
       expect(res.result).toEqual([]);
     });
});

describe('CatalogClient.deleteEntryLink', () => {
  test('DELETEs the fully-qualified entry-link resource', async () => {
    const client = new CatalogClient(CTX);
    const del = spyOn(client as any, '_delete')
                    .mockImplementation(async () => ({status: 200}));

    await client.deleteEntryLink('proj', 'us', 'grp', 'my-link');

    expect(del).toHaveBeenCalledTimes(1);
    expect(del.mock.calls[0][0])
        .toBe('projects/proj/locations/us/entryGroups/grp/entryLinks/my-link');
  });

  test('disables transient retries when {retry: false} is passed', async () => {
    const client = new CatalogClient(CTX);
    const fetchSpy = spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response('boom', {status: 500}))
        .mockResolvedValueOnce(new Response('{}', {status: 200}));
    try {
      const res = await client.deleteEntryLink(
          'proj', 'us', 'grp', 'my-link', {retry: false});

      expect(res.status).toBe(500);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0][0])).toEndWith(
          '/v1/projects/proj/locations/us/entryGroups/grp/entryLinks/my-link');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('_fixEntry path-keyed aspects', () => {
  test('writing: keeps entity-level and two field-level guidelines keys, normalises aspectType, and keeps path',
     async () => {
       const entry: Entry = {
         name: ENTRY,
         entryType: 'projects/dataplex-types/locations/global/entryTypes/generic',
         aspects: {
           'dataplex-types.global.guidelines': {
             data: {instructions: 'Orders entity instructions'},
           },
           'dataplex-types.global.guidelines@Schema.order_id': {
             path: 'Schema.order_id',
             data: {instructions: 'Unique order ID'},
           },
           'dataplex-types.global.guidelines@Schema.customer_id': {
             path: 'Schema.customer_id',
             data: {instructions: 'Customer foreign key'},
           },
         },
       };

       await _fixEntry(entry, CTX);

       expect(Object.keys(entry.aspects!)).toEqual([
         'dataplex-types.global.guidelines',
         'dataplex-types.global.guidelines@Schema.order_id',
         'dataplex-types.global.guidelines@Schema.customer_id',
       ]);
       expect(entry.aspects!['dataplex-types.global.guidelines']).toEqual({
         aspectType: GUIDELINES_TYPE,
         data: {instructions: 'Orders entity instructions'},
       });
       expect(entry.aspects!['dataplex-types.global.guidelines@Schema.order_id'])
           .toEqual({
             aspectType: GUIDELINES_TYPE,
             path: 'Schema.order_id',
             data: {instructions: 'Unique order ID'},
           });
       expect(entry.aspects!['dataplex-types.global.guidelines@Schema.customer_id'])
           .toEqual({
             aspectType: GUIDELINES_TYPE,
             path: 'Schema.customer_id',
             data: {instructions: 'Customer foreign key'},
           });
     });

  test('reading: handles @Schema.<field> keys when API omits path and when numeric project id is normalised via crm.fixProject',
     async () => {
       const entry: Entry = {
         name: ENTRY,
         entryType: 'projects/655216118709/locations/global/entryTypes/generic',
         aspects: {
           'dataplex-types.global.guidelines@Schema.order_id': {
             aspectType: GUIDELINES_TYPE,
             data: {instructions: 'Unique order ID'},
           },
           '655216118709.global.guidelines@Schema.customer_id': {
             aspectType:
                 'projects/655216118709/locations/global/aspectTypes/guidelines',
             path: 'Schema.customer_id',
             data: {instructions: 'Customer foreign key'},
           },
         },
       };

       await _fixEntry(entry, CTX);

       expect(Object.keys(entry.aspects!)).toEqual([
         'dataplex-types.global.guidelines@Schema.order_id',
         'dataplex-types.global.guidelines@Schema.customer_id',
       ]);
       expect(entry.aspects!['dataplex-types.global.guidelines@Schema.order_id'])
           .toEqual({
             aspectType: GUIDELINES_TYPE,
             path: 'Schema.order_id',
             data: {instructions: 'Unique order ID'},
           });
       expect(entry.aspects!['dataplex-types.global.guidelines@Schema.customer_id'])
           .toEqual({
             aspectType: GUIDELINES_TYPE,
             path: 'Schema.customer_id',
             data: {instructions: 'Customer foreign key'},
           });
     });
});

// An update with deleteMissingAspects answers with each aspect it removed
// listed under its key with an empty value.
describe('_fixEntry removed aspects', () => {
  test('drops an aspect whose value is empty or null, at entry level and at ' +
           'a field path, and keeps the others',
       async () => {
         const lookup = spyOn(ResourceManagerClient.prototype, 'getProject')
                            .mockResolvedValue(
                                {status: 200, result: {projectId: 'types'}} as
                                any);
         const entry: Entry = {
           name: ENTRY,
           entryType:
               'projects/655216118709/locations/global/entryTypes/generic',
           aspects: {
             '655216118709.global.schema': {
               aspectType:
                   'projects/655216118709/locations/global/aspectTypes/schema',
               data: {fields: []},
             },
             '418487367933.global.guidelines': {},
             '418487367933.global.guidelines@Schema.amount': {},
             '418487367933.global.sql-expressions': null as any,
           },
         };

         expect(await _fixEntry(entry, CTX)).toEqual([]);

         expect(entry.aspects).toEqual({
           'dataplex-types.global.schema': {
             aspectType:
                 'projects/dataplex-types/locations/global/aspectTypes/schema',
             data: {fields: []},
           },
         });
         // A removed aspect needs no project lookup.
         expect(lookup).not.toHaveBeenCalled();
         lookup.mockRestore();
       });

  test('recordRedacted normalizes empty aspects, caches unreadable projects, and falls back cleanly',
       async () => {
         const lookup = spyOn(ResourceManagerClient.prototype, 'getProject')
             .mockImplementation(async (proj: string) => {
               if (proj === '222') throw new Error('network down');
               return {status: 403} as any;
             });
         const entry: Entry = {
           name: ENTRY,
           entryType: 'projects/655216118709/locations/global/entryTypes/generic',
           aspects: {
             '655216118709.global.sql-expressions': {},
             '655216118709.global.sql-expressions@Schema.amount': {},
             '111.global.custom-aspect@Schema.a': {},
             '111.global.custom-aspect@Schema.b': null as any,
             '222.global.thrown-aspect': {},
             'not-a-type-ref': {},
           },
         };
         const redacted = await _fixEntry(entry, CTX, {recordRedacted: true});
         expect(entry.aspects).toEqual({});
         expect(redacted).toEqual([
           'dataplex-types.global.sql-expressions',
           'dataplex-types.global.sql-expressions@Schema.amount',
           '111.global.custom-aspect@Schema.a',
           '111.global.custom-aspect@Schema.b',
           '222.global.thrown-aspect',
           'not-a-type-ref',
         ]);
         expect(lookup.mock.calls.map(c => c[0])).toEqual(['111', '222']);
         lookup.mockRestore();
       });
});

describe('redacted aspects on reads and writes', () => {
  const rawEntry = (projectNumber: string): Entry => ({
    name: ENTRY,
    entryType: 'projects/655216118709/locations/global/entryTypes/generic',
    aspects: {
      '655216118709.global.overview': {
        aspectType: 'projects/655216118709/locations/global/aspectTypes/overview',
        data: {content: 'ok'},
      },
      [`${projectNumber}.global.sql-expressions`]: {},
    },
  });

  test.each([
    ['lookupEntry CUSTOM records redactedAspects', '910000000001', (c: CatalogClient) => c.lookupEntry('proj', 'us', ENTRY, {aspects: [GUIDELINES_TYPE]}), true],
    ['lookupEntry ALL records redactedAspects', '910000000002', (c: CatalogClient) => c.lookupEntry('proj', 'us', ENTRY, {view: 'ALL'}), true],
    ['lookupEntry BASIC omits redactedAspects', '910000000003', (c: CatalogClient) => c.lookupEntry('proj', 'us', ENTRY, {view: 'BASIC'}), false],
    ['lookupEntry FULL omits redactedAspects', '910000000004', (c: CatalogClient) => c.lookupEntry('proj', 'us', ENTRY, {view: 'FULL' as any}), false],
    ['getEntry CUSTOM records redactedAspects', '910000000005', (c: CatalogClient) => c.getEntry('proj', 'us', 'g', 'e1', [GUIDELINES_TYPE]), true],
    ['getEntry BASIC omits redactedAspects', '910000000006', (c: CatalogClient) => c.getEntry('proj', 'us', 'g', 'e1'), false],
  ])('%s', async (_, projectNumber, call, expected) => {
    const client = new CatalogClient(CTX);
    spyOn(client as any, '_get').mockImplementation(async () => ({status: 200, result: rawEntry(projectNumber)}));
    const lookup = spyOn(ResourceManagerClient.prototype, 'getProject')
        .mockResolvedValue({status: 200, result: {projectId: 'types'}} as any);
    try {
      const res = await call(client);
      expect(Object.keys(res.result!.aspects!)).toEqual(['dataplex-types.global.overview']);
      expect('redactedAspects' in res.result!).toBe(false);
      expect(res.redactedAspects).toEqual(expected ? ['types.global.sql-expressions'] : undefined);
      if (!expected) expect(lookup).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
    }
  });

  test.each([
    ['updateEntry', '_patch', '910000000007', (c: CatalogClient) => c.updateEntry(
        {name: ENTRY, entryType: 't', aspects: {}}, ['aspects'], ['types.global.sql-expressions'], true)],
    ['modifyEntry', '_post', '910000000008', (c: CatalogClient) => c.modifyEntry(
        'proj', 'us', {name: ENTRY, entryType: 't', aspects: {}}, ['aspects'])],
    ['createEntry', '_post', '910000000009', (c: CatalogClient) => c.createEntry(
        'proj', 'us', 'g', 'e1', {name: ENTRY, entryType: 't', aspects: {}})],
  ])('%s drops removed {} aspects with no redactedAspects and no CRM call',
     async (_, method, projectNumber, call) => {
       const client = new CatalogClient(CTX);
       spyOn(client as any, method).mockImplementation(async () => ({status: 200, result: rawEntry(projectNumber)}));
       const lookup = spyOn(ResourceManagerClient.prototype, 'getProject')
           .mockResolvedValue({status: 403} as any);
       try {
         const res = await call(client);
         expect(res.redactedAspects).toBeUndefined();
         expect(lookup).not.toHaveBeenCalled();
       } finally {
         lookup.mockRestore();
       }
     });
});


describe('CatalogClient.lookupEntryAspectTypes', () => {
  test('reads the FULL view and names each aspect type once, with a project ID',
       async () => {
         const client = new CatalogClient(CTX);
         const get = spyOn(client as any, '_get').mockImplementation(async () => ({
           status: 200,
           result: {
             name: ENTRY,
             aspects: {
               // A FULL read gives no data to an aspect the type does not require.
               'dataplex-types.global.overview': {},
               '655216118709.global.guidelines@Schema.order_id': {},
               'dataplex-types.global.guidelines@Schema.customer_id': {},
             },
           },
         }));

         const res = await client.lookupEntryAspectTypes('proj', 'us', ENTRY);

         expect(get.mock.calls[0].slice(0, 2)).toEqual(
             ['projects/proj/locations/us:lookupEntry', {entry: ENTRY, view: 'FULL'}]);
         expect(res).toEqual({
           status: 200,
           result: ['dataplex-types.global.overview', 'dataplex-types.global.guidelines'],
         });
       });

  test('looks up an unreadable project once per aspect type', async () => {
    const client = new CatalogClient(CTX);
    spyOn(client as any, '_get').mockImplementation(async () => ({
      status: 200,
      result: {
        name: ENTRY,
        aspects: {
          '111.global.guidelines@Schema.order_id': {},
          '111.global.guidelines@Schema.customer_id': {},
        },
      },
    }));
    // Resource Manager cannot read the project, and crm caches only the
    // projects it can read.
    const lookup = spyOn(ResourceManagerClient.prototype, 'getProject')
                       .mockResolvedValue({status: 403} as any);

    const res = await client.lookupEntryAspectTypes('proj', 'us', ENTRY);

    expect(res.result).toEqual(['111.global.guidelines']);
    expect(lookup).toHaveBeenCalledTimes(1);
    lookup.mockRestore();
  });

  test('a failed read is returned as-is', async () => {
    const client = new CatalogClient(CTX);
    const failed = {status: 403, message: 'denied', body: '{}'};
    spyOn(client as any, '_get').mockResolvedValue(failed);

    expect(await client.lookupEntryAspectTypes('proj', 'us', ENTRY))
        .toEqual(failed);
  });
});


test('CatalogClient.lookupEntry sends each path as a paths parameter',
     async () => {
       const client = new CatalogClient(CTX);
       const get = spyOn(client as any, '_get')
                       .mockImplementation(async () => ({status: 404}));
       await client.lookupEntry('proj', 'us', ENTRY, {
         aspects: [GUIDELINES_TYPE],
         paths: ['', 'Schema.a'],
       });
       expect(get.mock.calls[0][1]).toEqual({
         entry: ENTRY,
         view: 'CUSTOM',
         aspectTypes: [GUIDELINES_TYPE],
         paths: ['', 'Schema.a'],
       });
     });

test('CatalogClient.lookupEntry supports {view: "ALL"}', async () => {
  const client = new CatalogClient(CTX);
  const get = spyOn(client as any, '_get')
                  .mockImplementation(async () => ({status: 404}));
  await client.lookupEntry('proj', 'us', ENTRY, {view: 'ALL'});
  expect(get.mock.calls[0][1]).toEqual({
    entry: ENTRY,
    view: 'ALL',
  });
});


// Dataplex keeps an aspect that aspectKeys names and the body leaves out
// unless deleteMissingAspects is set, so a caller that means to remove one has
// to send it.
describe('CatalogClient.updateEntry', () => {
  test('sends deleteMissingAspects only when asked to', async () => {
    const client = new CatalogClient(CTX);
    const patch = spyOn(client as any, '_patch')
                      .mockImplementation(async () => ({status: 404}));
    const entry = {name: ENTRY, aspects: {}} as Entry;

    await client.updateEntry(entry, ['aspects'], ['p.global.guidelines'], true);
    await client.updateEntry(entry, ['aspects'], ['p.global.guidelines']);

    expect(patch.mock.calls[0][2]).toEqual({
      updateMask: 'aspects',
      aspectKeys: ['p.global.guidelines'],
      deleteMissingAspects: true,
    });
    expect(patch.mock.calls[1][2]).toEqual({
      updateMask: 'aspects',
      aspectKeys: ['p.global.guidelines'],
    });
  });

  test('returns the updated entry without the aspects the update removed',
       async () => {
         const client = new CatalogClient(CTX);
         // The response Dataplex gives for an update that removed guidelines.
         spyOn(client as any, '_patch').mockImplementation(async () => ({
           status: 200,
           result: {
             name: ENTRY,
             entryType:
                 'projects/655216118709/locations/global/entryTypes/generic',
             aspects: {
               '655216118709.global.overview': {
                 aspectType: 'projects/655216118709/locations/global/' +
                     'aspectTypes/overview',
                 data: {content: 'text'},
               },
               '655216118709.global.guidelines': {},
             },
           },
         }));
         const entry = {name: ENTRY, aspects: {}} as Entry;

         const res = await client.updateEntry(
             entry, ['aspects'],
             ['dataplex-types.global.overview', 'dataplex-types.global.guidelines'],
             true);

         expect(res.status).toBe(200);
         expect(Object.keys(res.result!.aspects!)).toEqual([
           'dataplex-types.global.overview',
         ]);
       });
});


describe('entrySource.resource on a read', () => {
  // A relative name whose project is a number.
  const RESOURCE = 'projects/97531/locations/us/things/t';
  const REWRITTEN = 'projects/other-proj/locations/us/things/t';
  const raw = (): Entry => ({
    name: 'projects/proj/locations/us/entryGroups/g/entries/e',
    entryType: 'projects/dataplex-types/locations/global/entryTypes/x',
    entrySource: {resource: RESOURCE},
  });

  // Push passes keepSourceResource, since it writes the value back. Every
  // other caller gets the project id.
  test('listEntries and getEntry rewrite it by default and keep it as ' +
           'stored on request',
       async () => {
         const client = new CatalogClient(CTX);
         spyOn(client as any, '_get')
             .mockImplementation(
                 async (name: string) => name.endsWith('/entries') ?
                     {status: 200, result: {entries: [raw()]}} :
                     {status: 200, result: raw()});
         const lookup =
             spyOn(ResourceManagerClient.prototype, 'getProject')
                 .mockResolvedValue(
                     {status: 200, result: {projectId: 'other-proj'}} as any);
         const listed = async (fix?: FixOptions) => {
           const resources: (string|undefined)[] = [];
           for await (const e of client.listEntries('proj', 'us', 'g', fix)) {
             resources.push(e.entrySource?.resource);
           }
           return resources[0];
         };
         const got = async (fix?: FixOptions) =>
             (await client.getEntry('proj', 'us', 'g', 'e', undefined, fix))
                 .result?.entrySource?.resource;

         expect(await listed()).toBe(REWRITTEN);
         expect(await got()).toBe(REWRITTEN);
         expect(await listed({keepSourceResource: true})).toBe(RESOURCE);
         expect(await got({keepSourceResource: true})).toBe(RESOURCE);
         lookup.mockRestore();
       });
});

// With GCP_LOG set, a request is logged as its method and URL, with its body
// on the next line.
test('GCP_LOG logs each request as its method and URL, with any body on ' +
         'the next line',
     async () => {
       const client = new CatalogClient(CTX);
       spyOn(client as any, '_requestCore')
           .mockImplementation(async () => new Response('{}'));
       const log = spyOn(console, 'log').mockImplementation(() => {});
       process.env.GCP_LOG = '1';
       await client.getEntryGroup('proj', 'us', 'g');
       await (client as any)._post('projects/proj/x', {a: 1});
       delete process.env.GCP_LOG;
       // mockRestore empties log.mock.calls, so copy them first.
       const calls = [...log.mock.calls];
       log.mockRestore();
       const endpoint =
           process.env.DATAPLEX_ENDPOINT || 'https://dataplex.googleapis.com';
       const v1 = `${endpoint}/v1/projects/proj`;
       // Each request line is followed by its response's.
       expect(calls.filter((_, i) => i % 2 === 0)).toEqual([
         [`[GCP_LOG] GET ${v1}/locations/us/entryGroups/g`, ''],
         [`[GCP_LOG] POST ${v1}/x\n`, '{"a":1}'],
       ]);
     });


describe('_typeRefToName', () => {
  // A domain-scoped project ID holds a dot.
  test('reads a project ID that holds a dot', () => {
    expect(_typeRefToName('google.com:types.global.overview', 'aspect'))
        .toBe('projects/google.com:types/locations/global/aspectTypes/overview');
  });

  for (const [what, ref] of [
    ['an aspect key with its path', 'dataplex-types.global.guidelines@Schema.id'],
    ['an empty part in the project', 'google.com..global.overview'],
    ['an empty project', '.global.guidelines'],
    ['a resource name',
     'projects/corp.google.com:types/locations/global/aspectTypes/overview'],
    ['a type ID with a dot', 'dataplex-types.global.semantic.model'],
    ['a dot after the colon', 'google.com:my.types.global.overview'],
    ['an empty project after the colon', 'google.com:.global.overview'],
    ['an empty domain', ':types.global.overview'],
  ]) {
    test(`refuses ${what}`, () => {
      expect(() => _typeRefToName(ref, 'aspect'))
          .toThrow(`Invalid type reference: ${ref}`);
    });
  }
});


describe('isOperation', () => {
  test('is true for a long-running operation only', () => {
    expect(isOperation({name: 'projects/p/locations/l/operations/x'}))
        .toBe(true);
    expect(isOperation({name: 'projects/p/locations/l/entryGroups/g'}))
        .toBe(false);
    expect(isOperation(undefined)).toBe(false);
    expect(isOperation(null)).toBe(false);
    expect(isOperation({})).toBe(false);
    expect(isOperation({name: 7})).toBe(false);
  });
});


// A client whose create answers `create`, whose group reads answer `lookups`
// in turn (the last one repeats), and whose operation poll answers `poll`.
function creatingClient(
    create: {status: number; result?: unknown; message?: string},
    lookups: Array<{status: number; result?: unknown; message?: string}> =
        [{status: 404, message: 'not found'}],
    poll: {operation?: unknown; error?: string; unreadable?: boolean} = {}) {
  const c = new CatalogClient(CTX);
  const createSpy = spyOn(c, 'createEntryGroup')
                        .mockImplementation(async () => create as any);
  let read = 0;
  const lookupSpy = spyOn(c, 'getEntryGroup')
                        .mockImplementation(
                            async () => lookups[Math.min(read++, lookups.length - 1)] as any);
  const pollSpy =
      spyOn(c, 'pollOperation').mockImplementation(async () => poll as any);
  return {c, createSpy, lookupSpy, pollSpy};
}

const OP = 'projects/p/locations/us/operations/op-1';
const UNREADABLE = {
  error: `creating entry group 'p.us.g': reading ${OP}: permission denied`,
  unreadable: true,
};


describe('createEntryGroupAndWait', () => {
  test('creates a plain group and waits for the operation', async () => {
    const {c, createSpy, pollSpy} =
        creatingClient({status: 200, result: {name: OP}});
    expect(await createEntryGroupAndWait(c, 'p', 'us', 'g'))
        .toEqual({created: true});
    expect(createSpy.mock.calls[0]).toEqual(['p', 'us', 'g', undefined]);
    expect(pollSpy.mock.calls[0])
        .toEqual([{name: OP}, 'creating entry group \'p.us.g\'', 120000]);
  });

  test('a create whose operation fails returns the operation\'s error once',
       async () => {
         const {c} = creatingClient(
             {status: 200, result: {name: OP}}, undefined,
             {error: 'creating entry group \'p.us.g\': boom'});
         expect(await createEntryGroupAndWait(c, 'p', 'us', 'g')).toEqual({
           created: false,
           error: 'creating entry group \'p.us.g\': boom',
         });
       });

  test('an unreadable operation falls back to reading the group', async () => {
    const {c, lookupSpy} = creatingClient(
        {status: 200, result: {name: OP}},
        [{status: 404, message: 'not found'}, {status: 200, result: {name: 'g'}}],
        UNREADABLE);
    expect(await createEntryGroupAndWait(c, 'p', 'us', 'g'))
        .toEqual({created: true});
    expect(lookupSpy).toHaveBeenCalledTimes(2);
  });

  test('a group that never shows up within the time is an error', async () => {
    const {c} = creatingClient(
        {status: 200, result: {name: OP}}, undefined, UNREADABLE);
    expect(await createEntryGroupAndWait(
               c, 'p', 'us', 'g', undefined, undefined, 100))
        .toEqual({
          created: false,
          error: `${UNREADABLE.error}; the entry group was not ready within ` +
              '100ms either',
        });
  });

  test('a group that exists is success without a lookup', async () => {
    const {c, lookupSpy} = creatingClient({status: 409});
    expect(await createEntryGroupAndWait(c, 'p', 'us', 'g'))
        .toEqual({created: false});
    expect(lookupSpy).not.toHaveBeenCalled();
  });

  test('a refused create is success only for a group the caller can read',
       async () => {
         const group = {name: 'g'};
         expect(await createEntryGroupAndWait(
                    creatingClient({status: 403, message: 'denied'},
                                   [{status: 200, result: group}]).c,
                    'p', 'us', 'g'))
             .toEqual({created: false, existing: group});
         expect(await createEntryGroupAndWait(
                    creatingClient({status: 403, message: 'denied'}).c, 'p',
                    'us', 'g'))
             .toEqual({
               created: false,
               error: 'creating entry group \'p.us.g\': denied',
             });
       });

  test('a result that is not an operation is not waited on', async () => {
    const {c, pollSpy} = creatingClient({status: 200, result: {name: 'g'}});
    expect(await createEntryGroupAndWait(c, 'p', 'us', 'g'))
        .toEqual({created: true});
    expect(pollSpy).not.toHaveBeenCalled();
  });
});


describe('createContextSet', () => {
  test('creates the group typed context-set, with the metadata, and waits',
       async () => {
         const {c, createSpy, pollSpy} =
             creatingClient({status: 200, result: {name: OP}});
         expect(await createContextSet(
                    c, 'p', 'us', 'g', {displayName: 'Sales', description: 'd'}))
             .toEqual({created: true});
         expect(createSpy.mock.calls[0]).toEqual([
           'p', 'us', 'g',
           {
             type: 'context-set',
             displayName: 'Sales',
             description: 'd',
           },
         ]);
         expect(pollSpy.mock.calls[0][1])
             .toBe('creating context set \'p.us.g\'');
       });

  test('an unreadable operation waits until the group reads back typed',
       async () => {
         const {c, lookupSpy} = creatingClient(
             {status: 200, result: {name: OP}},
             [
               {status: 200, result: {name: 'g'}},
               {status: 200, result: {name: 'g', type: 'context-set'}},
             ],
             UNREADABLE);
         expect(await createContextSet(c, 'p', 'us', 'g'))
             .toEqual({created: true});
         expect(lookupSpy).toHaveBeenCalledTimes(2);
       });

  test('an existing context set is success, and is returned', async () => {
    const group = {name: 'g', type: 'context-set'};
    expect(await createContextSet(
               creatingClient({status: 409}, [{status: 200, result: group}]).c,
               'p', 'us', 'g'))
        .toEqual({created: false, existing: group});
  });

  test('an existing group of another type is an error', async () => {
    const group = {name: 'g'};
    expect(await createContextSet(
               creatingClient({status: 409}, [{status: 200, result: group}]).c,
               'p', 'us', 'g'))
        .toEqual({
          created: false,
          existing: group,
          error: 'entry group \'p.us.g\' exists but is not a context set, ' +
              'and an entry group\'s type cannot be changed; use a new ' +
              'context set ID.',
        });
  });

  test('a denied create returns Dataplex\'s error as it is', async () => {
    const denied = 'Permission \'dataplex.entryGroups.createContextSet\' denied';
    expect(await createContextSet(
               creatingClient({status: 403, message: denied}).c, 'p', 'us',
               'g'))
        .toEqual({
          created: false,
          error: `creating context set 'p.us.g': ${denied}`,
        });
  });
});
