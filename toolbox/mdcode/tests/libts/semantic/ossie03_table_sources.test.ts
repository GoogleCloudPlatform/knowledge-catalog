// Tests for Apache Ossie's table source, `source: {kind: table, identifier:
// [...]}` (Ossie #704), in 0.3.0 files. A model or profile file kcmd reads
// takes a source only as a string, so its load refuses the mapping, and any
// kind other than `table`, naming the source to write. Third-party `kcmd
// import` reads a table source as the bare table name its parts form, each
// part one name as stored, and completes it as it completes a bare name. A
// third-party 0.3.0 file is vanilla, since import refuses a Google-flavor one,
// and `--flavor` names the owner in what import says.
// Every message's advice is applied and passes.

import {beforeAll, describe, expect, test} from 'bun:test';

import {importSemanticModelYaml} from '../../../src/libts/semantic/import_model';
import {loadModels} from '../../../src/libts/semantic/loader';
import {loadProfileFile} from '../../../src/libts/semantic/resolve_profiles';
import {loadSqlEngine} from '../../../src/libts/semantic/sql_parser';
import {pinOssie03, withOssie03} from '../ossie03';

pinOssie03('1');
beforeAll(loadSqlEngine);

const BQ_PROJECT = 'bigquery.googleapis.com/projects/p';
const BQ_DATASET = `${BQ_PROJECT}/datasets/d`;
const BQ_TABLE = `${BQ_DATASET}/tables/orders`;
const ENTRY = 'projects/p/locations/us/entryGroups/sf/entries/orders';
const ALLOYDB_DB = 'alloydb.googleapis.com/projects/p/locations/us-central1/clusters/c/databases/db';
const CLOUDSQL_DB = 'cloudsql.googleapis.com/projects/p/locations/us/instances/i/databases/db';
// What a file takes in place of a mapping `source`.
const NAMES = "the table's GCP resource name, without a leading '//', such as " +
    "'bigquery.googleapis.com/projects/<project>/datasets/<dataset>/tables/<table>', or, for a " +
    'table outside Google Cloud, the entry name of its Knowledge Catalog entry ' +
    "('projects/<p>/locations/<l>/entryGroups/<g>/entries/<id>')";
const IS_TABLE = `'source' is a table source ({kind: table}); kcmd takes ${NAMES}`;
const THIRD_PARTY = 'A table outside Google Cloud is written as the entry name of its ' +
    "Knowledge Catalog entry, 'projects/<p>/locations/<l>/entryGroups/<g>/entries/<id>'.";

type Flavor = 'ossie'|'google';
// A 0.3.0 model of `flavor` whose one entity, orders, has source `source`.
const model = (flavor: Flavor, source: string) =>
    `version: "${flavor === 'ossie' ? '0.3.0.dev0' : '0.3.0.dev0/google'}"\nname: retail\n` +
    `${flavor === 'ossie' ? 'datasets' : 'entities'}:\n  - name: orders\n    source: ${source}\n` +
    '    primary_key: [order_id]\n    fields:\n      - name: order_id\n' +
    '        expression: {sql: o_id, nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}\n';
const owner = (flavor: Flavor) => flavor === 'ossie' ? "dataset 'orders'" : "entity 'orders'";
const loadError = (text: string) => {
  try {
    loadModels(text);
    return undefined;
  } catch (err) {
    return (err as Error).message;
  }
};
const source = (text: string) => loadModels(text).models[0].entities[0].authoredSource;

describe('the 0.3.0 load refuses a mapping source', () => {
  const cases: Array<[string, string, string]> = [
    ['a table source', '{kind: table, identifier: [p, d, orders]}', IS_TABLE],
    ['a table source without an identifier', '{kind: table}', IS_TABLE],
    ['another kind', '{kind: view, identifier: [p, d, orders]}',
     `'source' has kind 'view', which kcmd does not support; write ${NAMES}`],
    ['a kind in another letter case', '{kind: Table, identifier: [orders]}',
     `'source' has kind 'Table', which kcmd does not support; write ${NAMES}`],
    ['no kind', '{identifier: [p, d, orders]}', `'source' is a mapping with no 'kind'; write ${NAMES}`],
    ['null kind', '{kind: null, identifier: [p, d, orders]}', `'source' is a mapping with no 'kind'; write ${NAMES}`],
    ['multiline kind', `{kind: "line1\\nline2"}`, `'source' has kind "line1\\nline2", which kcmd does not support; write ${NAMES}`],
    ['a kind that is not a string', '{kind: [table]}',
     `'source' has a 'kind' that is a list, which kcmd does not support; write ${NAMES}`],
  ];
  for (const flavor of ['ossie', 'google'] as const) {
    for (const [what, written, reason] of cases) {
      test(`in a ${flavor} file: ${what}, and takes the source the message names`, () => {
        expect(loadError(model(flavor, written)))
            .toBe(`Semantic model load error: ${owner(flavor)}: ${reason}`);
        // The message's advice: the table's GCP resource name, or the entry
        // name of a table outside Google Cloud.
        expect(source(model(flavor, BQ_TABLE))).toBe(BQ_TABLE);
        expect(source(model(flavor, ENTRY))).toBe(ENTRY);
      });
    }
  }

  test('a list keeps its message', () => {
    expect(loadError(model('google', `[${BQ_TABLE}]`)))
        .toBe("Semantic model load error: entity 'orders': 'source' is a list; it takes a string");
  });

  test('an abstract Google-flavor entity with a mapping source advises removing source', () => {
    const abstractModel = (written?: string) =>
        'version: "0.3.0.dev0/google"\nname: retail\nentities:\n' +
        '  - name: party\n    abstract: true\n' +
        (written === undefined ? '' : `    source: ${written}\n`) +
        '    fields:\n      - name: party_id\n        datatype: String\n';
    for (const written of ['{kind: table, identifier: [p, d, party]}', '{kind: view, identifier: [party]}', '{}']) {
      const err = loadError(abstractModel(written));
      expect(err).toBe("Semantic model load error: entity 'party': an abstract entity has no table; remove 'source'");
      expect(err).not.toContain('GCP resource name');
    }
    const loaded = loadModels(abstractModel());
    expect(loaded.warnings).toEqual([]);
    expect(loaded.models[0].entities[0].abstract).toBe(true);
    expect(loaded.models[0].entities[0].authoredSource).toBeUndefined();
    // Vanilla has no abstract entities, and abstract: false is concrete.
    expect(loadError(model('ossie', '{kind: table, identifier: [p, d, orders]}')
        .replace('  - name: orders\n', '  - name: orders\n    abstract: true\n')))
        .toBe(`Semantic model load error: dataset 'orders': ${IS_TABLE}`);
    expect(loadError(model('google', '{kind: table, identifier: [p, d, orders]}')
        .replace('  - name: orders\n', '  - name: orders\n    abstract: false\n')))
        .toBe(`Semantic model load error: entity 'orders': ${IS_TABLE}`);
  });
});

describe('a 0.3.0 profile refuses a mapping source', () => {
  const profile = (written: string) =>
      `name: prod\nentities:\n  - name: orders\n    source: ${written}\n`;
  test('in a profile file, and takes the source the message names', () => {
    expect(() => loadProfileFile(profile('{kind: table, identifier: [p, d, orders]}'), 'prod'))
        .toThrow(`profile 'prod': entity 'orders' ${IS_TABLE}`);
    expect(() => loadProfileFile(profile('{kind: view, identifier: [orders]}'), 'prod'))
        .toThrow(`profile 'prod': entity 'orders' 'source' has kind 'view', which kcmd does not support; write ${NAMES}`);
    for (const written of [BQ_TABLE, ENTRY]) {
      expect(loadProfileFile(profile(written), 'prod').entities[0].source).toBe(written);
    }
  });

  test('in a vanilla GOOGLE block', () => {
    const block = (written: string) => model('ossie', BQ_TABLE).replace(
        'name: retail\n',
        'name: retail\nnonportable_extensions:\n  - vendor_name: GOOGLE\n    data:\n      profiles:\n' +
        `        - name: prod\n          entities:\n            - {name: orders, source: ${written}}\n`);
    expect(loadError(block('{kind: table, identifier: [p, d, orders]}'))).toBe(
        `Semantic model load error: model 'retail': profile 'prod': entity 'orders' ${IS_TABLE}`);
    expect(loadModels(block(BQ_TABLE)).models[0].profiles?.[0].entities[0].source).toBe(BQ_TABLE);
  });

  test('flag off: a profile file keeps its message', () => {
    withOssie03('0', () => {
      expect(() => loadProfileFile(profile('{kind: table, identifier: [orders]}'), 'prod'))
          .toThrow("profile 'prod': entity 'orders' 'source' must be a string");
    });
  });
});

describe('third-party import reads a table source as a bare table name', () => {
  const imported = (text: string, opts: Parameters<typeof importSemanticModelYaml>[1] = {}) =>
      importSemanticModelYaml(text, opts);
  // The source of the file an import wrote, which loads as push loads it
  // when it names a table in an accepted form.
  const written = (content: string) => /^ {4}source: (.*)$/m.exec(content)![1];
  const tableSource = (parts: string) => `{kind: table, identifier: ${parts}}`;

  for (const flavor of ['ossie', 'google'] as const) {
    test(`with --source-prefix (--flavor ${flavor})`, async () => {
      const res = await imported(model('ossie', tableSource('[d, orders]')), {sourcePrefix: BQ_PROJECT, flavor});
      expect(res.errors).toEqual([]);
      expect(res.warnings).toEqual([
        `${owner(flavor)}: rewrote table source identifier ['d', 'orders'] to '${BQ_TABLE}'.`,
      ]);
      expect(written(res.files[0].content)).toBe(BQ_TABLE);
      expect(source(res.files[0].content)).toBe(BQ_TABLE);
    });
  }

  test('a one-part identifier with a dataset prefix', async () => {
    const res = await imported(model('ossie', tableSource('[orders]')), {sourcePrefix: BQ_DATASET, flavor: 'google'});
    expect(res.warnings).toEqual([`entity 'orders': rewrote table source identifier ['orders'] to '${BQ_TABLE}'.`]);
    expect(written(res.files[0].content)).toBe(BQ_TABLE);
  });

  // Each part is one name as stored, so PostgreSQL's lower-case reading of an
  // unquoted name does not apply.
  test('keeps the letter case of each part against an AlloyDB prefix', async () => {
    const res = await imported(model('ossie', tableSource('[Sales, Orders]')), {sourcePrefix: ALLOYDB_DB, flavor: 'google'});
    const table = `${ALLOYDB_DB}/schemas/Sales/tables/Orders`;
    expect(res.errors).toEqual([]);
    expect(res.warnings[0]).toBe(
        `entity 'orders': rewrote table source identifier ['Sales', 'Orders'] to '${table}'.`);
    expect(written(res.files[0].content)).toBe(table);
  });

  // --source-prefix qualifies the table source before --transpile runs, so
  // --transpile sees the completed BigQuery table and adds a BIGQUERY entry.
  test('qualifies a table source before --transpile runs', async () => {
    const text = model('ossie', tableSource('[d, orders]')).replace(
        '{sql: o_id, nonportable_dialects: [{dialect: BIGQUERY, expression: o_id}]}',
        '{sql: o_id}');
    const res = await imported(text, {sourcePrefix: BQ_PROJECT, transpile: true});
    expect(res.errors).toEqual([]);
    expect(written(res.files[0].content)).toBe(BQ_TABLE);
    expect(res.files[0].content).toContain('dialect: BIGQUERY');
    expect(source(res.files[0].content)).toBe(BQ_TABLE);
  });

  test('completes a block-style YAML table source', async () => {
    const text = model('ossie', 'x').replace(
        'source: x', 'source:\n      kind: table\n      identifier:\n        - d\n        - orders');
    const res = await imported(text, {sourcePrefix: BQ_PROJECT, flavor: 'google'});
    expect(res.errors).toEqual([]);
    expect(written(res.files[0].content)).toBe(BQ_TABLE);
    expect(source(res.files[0].content)).toBe(BQ_TABLE);
  });

  const GROUP = 'projects/123/locations/us/entryGroups/sf';
  const ENTRIES = [
    {name: `${GROUP}/entries/orders`, fullyQualifiedName: 'snowflake:acme.retail.public.orders'},
    {name: `${GROUP}/entries/orders-upper`, fullyQualifiedName: 'snowflake:acme.RETAIL.PUBLIC.ORDERS'},
  ];
  const listEntries = async function*() {
    yield* ENTRIES;
  };
  for (const [parts, entry] of [['[public, orders]', 0], ['[PUBLIC, ORDERS]', 1]] as const) {
    test(`with entry group completion, matching each part as stored: ${parts}`, async () => {
      const res = await imported(model('ossie', tableSource(parts)), {sourcePrefix: GROUP, listEntries});
      const {name, fullyQualifiedName} = ENTRIES[entry];
      expect(res.errors).toEqual([]);
      expect(res.warnings[0]).toBe(
          `dataset 'orders': rewrote table source identifier ${parts.replace(/(\w+)/g, "'$1'")} to ` +
          `'${name}', the entry whose fullyQualifiedName is '${fullyQualifiedName}'.`);
      expect(written(res.files[0].content)).toBe(name);
    });
  }

  test('with an entry group that has no matching entry', async () => {
    const res = await imported(model('ossie', tableSource('[Public, orders]')), {sourcePrefix: GROUP, listEntries});
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([
      `dataset 'orders': wrote table source identifier ['Public', 'orders'] as bare source '"Public"."orders"'.`,
      `dataset 'orders': left bare source '"Public"."orders"' as written, since no entry for a table or ` +
          `view in entry group '${GROUP}' has a fullyQualifiedName that ends in it. 'kcmd push' rejects ` +
          `the file until the source is the table's GCP resource name. ${THIRD_PARTY}`,
    ]);
    // The advice: repoint the source.
    expect(source(res.files[0].content.replace(`'"Public"."orders"'`, ENTRY))).toBe(ENTRY);
  });

  for (const flavor of ['ossie', 'google'] as const) {
    test(`without --source-prefix (--flavor ${flavor}), and both pieces of advice pass`, async () => {
      const res = await imported(model('ossie', tableSource('[p, d, orders]')), {flavor});
      const bare = '"p"."d"."orders"';
      expect(res.errors).toEqual([]);
      expect(res.warnings).toEqual([
        `${owner(flavor)}: wrote table source identifier ['p', 'd', 'orders'] as bare source '${bare}'.`,
        `${owner(flavor)}: source '${bare}' is not a valid GCP resource name; 'kcmd push' rejects the ` +
            `file until it is repointed, or until 'kcmd import' runs again with '--source-prefix'. ${THIRD_PARTY}`,
      ]);
      const content = res.files[0].content;
      expect(written(content)).toBe(`'${bare}'`);
      // Push refuses the bare name.
      expect(loadError(content)).toContain(`bare table name '${bare}' is not a valid source.`);
      // Repointed, the file loads as push loads it.
      expect(source(content.replace(`'${bare}'`, BQ_TABLE))).toBe(BQ_TABLE);
      // Imported again with --source-prefix, the bare name is completed. A
      // Google-flavor file is read back with --input first-party, as the
      // refusal of a third-party run says.
      const rerun = {sourcePrefix: BQ_PROJECT, flavor};
      if (flavor === 'google') {
        expect((await imported(content, rerun)).errors).toEqual([
          "Document is a '0.3.0.dev0/google' model (written for kcmd); use '--input first-party' to import a first-party model.",
        ]);
      }
      const again = await imported(content, {...rerun, strict: flavor === 'google'});
      expect(again.warnings).toEqual([`${owner(flavor)}: rewrote bare source '${bare}' to '${BQ_TABLE}'.`]);
      expect(source(again.files[0].content)).toBe(BQ_TABLE);
    });
  }

  test('a part count the prefix does not take', async () => {
    const res = await imported(model('ossie', tableSource('[x, p, d, orders]')), {sourcePrefix: BQ_DATASET});
    const bare = '"x"."p"."d"."orders"';
    expect(res.warnings).toEqual([
      `dataset 'orders': wrote table source identifier ['x', 'p', 'd', 'orders'] as bare source '${bare}'.`,
      `dataset 'orders': source '${bare}' is not a valid GCP resource name; 'kcmd push' rejects the ` +
          `file until it is repointed. ${THIRD_PARTY}`,
    ]);
    expect(source(res.files[0].content.replace(`'${bare}'`, BQ_TABLE))).toBe(BQ_TABLE);
  });

  test('a one-part identifier with a project prefix names no dataset', async () => {
    const res = await imported(model('ossie', tableSource('[orders]')), {sourcePrefix: BQ_PROJECT});
    expect(res.warnings).toEqual([
      `dataset 'orders': wrote table source identifier ['orders'] as bare source '"orders"'.`,
      `dataset 'orders': source '"orders"' names no dataset, and neither does '--source-prefix', so ` +
          `import cannot complete it; add the dataset to the source or to '--source-prefix'.`,
    ]);
    // Either addition completes it.
    const content = res.files[0].content;
    for (const [text, prefix] of [
      [content.replace(`'"orders"'`, `'"d"."orders"'`), BQ_PROJECT],
      [content, BQ_DATASET],
    ]) {
      const again = await imported(text, {sourcePrefix: prefix});
      expect(source(again.files[0].content)).toBe(BQ_TABLE);
    }
  });

  // A part with a dot goes through the bare-name path as a quoted name does:
  // one name, dot included. Where a resource name or an entry can hold it,
  // import completes it.
  const DOTTED_GROUP = [{name: `${GROUP}/entries/dotted`, fullyQualifiedName: 'snowflake:acme.retail.public.`my.orders`'}];
  const listDotted = async function*() {
    yield* DOTTED_GROUP;
  };
  for (const [where, parts, opts, completed] of [
    ['an entry group', '[public, my.orders]', {sourcePrefix: GROUP, listEntries: listDotted},
     `'${GROUP}/entries/dotted', the entry whose fullyQualifiedName is 'snowflake:acme.retail.public.\`my.orders\`'`],
    ['an AlloyDB schema prefix', '[my.orders]', {sourcePrefix: `${ALLOYDB_DB}/schemas/s`},
     `'${ALLOYDB_DB}/schemas/s/tables/my.orders'`],
    ['a Cloud SQL database prefix', '[my.orders]', {sourcePrefix: CLOUDSQL_DB},
     `'${CLOUDSQL_DB}/tables/my.orders'`],
  ] as const) {
    test(`a part with a dot is completed against ${where}`, async () => {
      const res = await imported(model('ossie', tableSource(parts)), {...opts, flavor: 'google'});
      expect(res.errors).toEqual([]);
      expect(res.warnings[0]).toBe(
          `entity 'orders': rewrote table source identifier ${parts.replace(/([\w.]+)/g, "'$1'")} to ${completed}.`);
      const name = completed.split("'")[1];
      expect(written(res.files[0].content)).toBe(name);
      expect(source(res.files[0].content)).toBe(name);
    });
  }

  test('a part with a dot against a BigQuery prefix gets the bare-name message', async () => {
    const res = await imported(model('ossie', tableSource('[d, my.orders]')), {sourcePrefix: BQ_PROJECT});
    const bare = '"d"."my.orders"';
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([
      `dataset 'orders': wrote table source identifier ['d', 'my.orders'] as bare source '${bare}'.`,
      `dataset 'orders': source '${bare}' is not a valid GCP resource name; the quoted name 'my.orders' ` +
          'is one table name, and a BigQuery table name cannot hold a dot. Write the table\'s GCP resource ' +
          "name instead, such as 'bigquery.googleapis.com/projects/<project>/datasets/<dataset>/tables/<table>'. " +
          `'kcmd push' rejects the file until it is repointed. ${THIRD_PARTY}`,
    ]);
    expect(written(res.files[0].content)).toBe(`'${bare}'`);
    for (const name of [BQ_TABLE, ENTRY]) {
      expect(source(res.files[0].content.replace(`'${bare}'`, name))).toBe(name);
    }
  });

  test('a part with a dot without a prefix, and a prefix that completes it', async () => {
    const res = await imported(model('ossie', tableSource('[d, my.orders]')));
    const bare = '"d"."my.orders"';
    expect(res.warnings).toEqual([
      `dataset 'orders': wrote table source identifier ['d', 'my.orders'] as bare source '${bare}'.`,
      `dataset 'orders': source '${bare}' is not a valid GCP resource name; 'kcmd push' rejects the ` +
          `file until it is repointed, or until 'kcmd import' runs again with '--source-prefix'. ${THIRD_PARTY}`,
    ]);
    const prefix = CLOUDSQL_DB.replace(/db$/, 'd');
    const again = await imported(res.files[0].content, {sourcePrefix: prefix});
    expect(source(again.files[0].content)).toBe(`${prefix}/tables/my.orders`);
  });

  // No Spanner table or schema name holds a dot, so a Spanner prefix, which
  // reads 'a.b' as schema 'a' and table 'b', completes no table or schema part
  // with one, in a table source or in a quoted name of a 0.3.0 file.
  const SPANNER_DB = 'spanner.googleapis.com/projects/p/instances/i/databases/db';
  const spannerDot = (ownerLabel: string, bare = '"my.orders"', part = 'my.orders') =>
      `${ownerLabel}: source '${bare}' is not a valid GCP resource name; the quoted name '${part}' ` +
      'is one name, and a Spanner table or schema name cannot hold a dot, so import cannot complete it ' +
      `in a Spanner database. 'kcmd push' rejects the file until it is repointed. ${THIRD_PARTY}`;
  const SPANNER_TABLE = `${SPANNER_DB}/tables/orders`;
  test('a part with a dot against a Spanner prefix is refused in a table source', async () => {
    const res = await imported(model('ossie', tableSource('[my.orders]')), {sourcePrefix: SPANNER_DB});
    expect([res.errors, res.warnings]).toEqual([[], [
      "dataset 'orders': wrote table source identifier ['my.orders'] as bare source '\"my.orders\"'.",
      spannerDot("dataset 'orders'"),
    ]]);
    expect(written(res.files[0].content)).toBe(`'"my.orders"'`);
    expect(source(res.files[0].content.replace(`'"my.orders"'`, SPANNER_TABLE))).toBe(SPANNER_TABLE);
  });

  test('a quoted name with a dot against a Spanner prefix is refused in a 0.3.0 string source', async () => {
    const res = await imported(model('ossie', `'"my.orders"'`), {sourcePrefix: SPANNER_DB});
    expect([res.errors, res.warnings]).toEqual([[], [spannerDot("dataset 'orders'")]]);
    expect(written(res.files[0].content)).toBe(`'"my.orders"'`);
    expect(source(res.files[0].content.replace(`'"my.orders"'`, SPANNER_TABLE))).toBe(SPANNER_TABLE);
    const strict = await imported(model('google', `'"my.orders"'`), {strict: true, flavor: 'google', sourcePrefix: SPANNER_DB});
    expect([strict.ok, strict.errors]).toEqual([false, [spannerDot("entity 'orders'")]]);
    // A name with no quoted dot keeps its Spanner completion.
    const plain = await imported(model('ossie', 'ops.stations'), {sourcePrefix: SPANNER_DB});
    expect(written(plain.files[0].content)).toBe(`${SPANNER_DB}/tables/ops.stations`);
  });

  // A part in a container's place is not written into the table's name, so a
  // dot in it takes the bare-name path, as on the base.
  test('a dot in a container part takes the bare-name path', async () => {
    const rerun = (bare: string) =>
        `dataset 'orders': source '${bare}' is not a valid GCP resource name; 'kcmd push' rejects the ` +
        `file until it is repointed, or until 'kcmd import' runs again with a different '--source-prefix'. ` +
        THIRD_PARTY;
    for (const [text, bare] of [
      [tableSource('[acme.com, inst, db, orders]'), '"acme.com"."inst"."db"."orders"'],
      [`'"acme.com".inst.db.orders'`, '"acme.com".inst.db.orders'],
      [`'"x.y".db.orders'`, '"x.y".db.orders'],
    ]) {
      const res = await imported(model('ossie', text), {sourcePrefix: SPANNER_DB});
      expect([res.errors, res.warnings.at(-1)]).toEqual([[], rerun(bare)]);
    }
    // A quote in the table's name gets its own message.
    const quoted = await imported(model('ossie', `'"acme.com".inst.db."or""ders"'`), {sourcePrefix: SPANNER_DB});
    expect(quoted.warnings).toEqual([
      `dataset 'orders': source '"acme.com".inst.db."or""ders"' is not a valid GCP resource name, and kcmd ` +
          `cannot name a table whose name holds a quote. 'kcmd push' rejects the file until it is repointed. ` +
          THIRD_PARTY,
    ]);
    // Containers that differ from the prefix only in letter case: a dotted
    // container gets the letter-case message, and a dotted table part is
    // still refused for its dot.
    const cased = await imported(model('ossie', `'"P.1".i.db.orders'`), {sourcePrefix: SPANNER_DB.replace('/p/', '/p.1/')});
    expect(cased.warnings).toEqual([
      `dataset 'orders': source '"P.1".i.db.orders' differs from '--source-prefix' only in letter case, so ` +
          `import cannot complete it; correct the letter case of the source or of '--source-prefix'.`,
    ]);
    const dottedTable = await imported(model('ossie', `'P.i.db."my.orders"'`), {sourcePrefix: SPANNER_DB});
    expect(dottedTable.warnings).toEqual([spannerDot("dataset 'orders'", 'P.i.db."my.orders"')]);
    // Read as written, a part that matches a container only in letter case
    // is a schema, so its dot is refused.
    const schema = await imported(model('ossie', `'"d.b".orders'`), {sourcePrefix: SPANNER_DB.replace(/db$/, 'D.B')});
    expect(schema.warnings).toEqual([spannerDot("dataset 'orders'", '"d.b".orders', 'd.b')]);
  });

  // The advice to run import again passes: a prefix whose container holds the
  // dot completes the name, as on the base.
  test('a prefix whose container holds a dot completes a name with that container', async () => {
    const prefix = 'spanner.googleapis.com/projects/acme.com/instances/inst/databases/db';
    for (const [text, shown] of [
      [tableSource('[acme.com, inst, db, orders]'), "table source identifier ['acme.com', 'inst', 'db', 'orders']"],
      [`'"acme.com".inst.db.orders'`, `bare source '"acme.com".inst.db.orders'`],
    ]) {
      const res = await imported(model('ossie', text), {sourcePrefix: prefix});
      expect([res.errors, res.warnings[0]]).toEqual([[], `dataset 'orders': rewrote ${shown} to '${prefix}/tables/orders'.`]);
      expect(source(res.files[0].content)).toBe(`${prefix}/tables/orders`);
    }
  });

  // Nor does a rerun with a Spanner prefix count as advice that completes it.
  // Without a prefix, a 4-part dotted table name stays service-neutral instead
  // of blaming BigLake. With a BigLake prefix, BigLake's dotted-name diagnostic
  // still fires.
  const FIVE = '"p"."i"."db"."ops"."my.orders"';
  for (const [form, text] of [['table source', tableSource('[p, i, db, ops, my.orders]')], ['string', `'${FIVE}'`]]) {
    test(`a five-part name with a dot gets no advice to run import again (${form})`, async () => {
      const res = await imported(model('ossie', text));
      expect(res.warnings.at(-1)).toBe(
          `dataset 'orders': source '${FIVE}' is not a valid GCP resource name; 'kcmd push' rejects the ` +
          `file until it is repointed. ${THIRD_PARTY}`);
    });
  }

  const FOUR = '"acme"."retail"."public"."my.orders"';
  const BIGLAKE_NS = 'biglake.googleapis.com/projects/acme/catalogs/retail/namespaces/public';
  for (const [form, text] of [
    ['table source', tableSource('[acme, retail, public, my.orders]')],
    ['string', `'${FOUR}'`],
  ]) {
    test(`a four-part name with a dot without a prefix stays service-neutral (${form})`, async () => {
      const res = await imported(model('ossie', text));
      expect(res.errors).toEqual([]);
      expect(res.warnings.at(-1)).toBe(
          `dataset 'orders': source '${FOUR}' is not a valid GCP resource name; 'kcmd push' rejects the ` +
          `file until it is repointed. ${THIRD_PARTY}`);
      const biglake = await imported(model('ossie', text), {sourcePrefix: BIGLAKE_NS});
      expect(biglake.errors).toEqual([]);
      expect(biglake.warnings.at(-1)).toBe(
          `dataset 'orders': source '${FOUR}' is not a valid GCP resource name; the quoted name 'my.orders' ` +
          'is one table name, and a BigLake table name cannot hold a dot. Write the table\'s GCP resource ' +
          "name instead, such as 'biglake.googleapis.com/projects/<project>/catalogs/<catalog>/namespaces/<namespace>/tables/<table>'. " +
          `'kcmd push' rejects the file until it is repointed. ${THIRD_PARTY}`);
    });
  }

  test('flag off: a quoted name with a dot keeps main\'s Spanner completion', async () => {
    const doc = 'version: "0.2.0.dev0/google"\nsemantic_model:\n  - name: retail\n    entities:\n' +
        `      - name: orders\n        source: '"my.orders"'\n        fields: [{name: order_id, expression: o_id}]\n`;
    const res = await withOssie03('0', () => imported(doc, {sourcePrefix: SPANNER_DB}));
    expect(res.warnings[0]).toBe(
        `entity 'orders': rewrote bare source '"my.orders"' to '${SPANNER_DB}/tables/my.orders'.`);
  });

  // An identifier whose bare name sourceParts does not read as a bare table
  // name lists no entries, matching the string bare-name path.
  test('a table source outside the bare-name path lists no entries', async () => {
    let listed = 0;
    const failing = async function*() {
      listed++;
      yield* [] as typeof ENTRIES;
      throw new Error('PERMISSION_DENIED: listing');
    };
    const res = await imported(model('ossie', tableSource('["a:b"]')), {sourcePrefix: GROUP, listEntries: failing});
    expect(listed).toBe(0);
    expect([res.ok, res.errors]).toEqual([true, []]);
    expect(res.warnings).toEqual([
      `dataset 'orders': wrote table source identifier ['a:b'] as bare source '"a:b"'.`,
      `dataset 'orders': source '"a:b"' is not a valid GCP resource name; 'kcmd push' rejects the file ` +
          `until it is repointed. ${THIRD_PARTY}`,
    ]);
  });

  // A part a resource name cannot hold gets the message a bare name with that
  // part gets. A space in the table's own name is one it can hold.
  for (const [part, bare, message] of [
    [`'or"ders'`, '"d"."or""ders"',
     `source '"d"."or""ders"' is not a valid GCP resource name, and kcmd cannot name a table whose ` +
         `name holds a quote. 'kcmd push' rejects the file until it is repointed. ${THIRD_PARTY}`],
    ["'a/b'", '"d"."a/b"',
     `source '"d"."a/b"' is not a valid GCP resource name; 'kcmd push' rejects the file until it ` +
         `is repointed. ${THIRD_PARTY}`],
  ] as const) {
    test(`a part a resource name cannot hold: ${part}`, async () => {
      const res = await imported(model('ossie', tableSource(`[d, ${part}]`)), {sourcePrefix: BQ_PROJECT});
      const shown = part.replace(/^'|'$/g, '');
      expect(res.errors).toEqual([]);
      expect(res.warnings).toEqual([
        `dataset 'orders': wrote table source identifier ['d', '${shown}'] as bare source '${bare}'.`,
        `dataset 'orders': ${message}`,
      ]);
      expect(source(res.files[0].content.replace(`'${bare}'`, BQ_TABLE))).toBe(BQ_TABLE);
    });
  }

  test('a space or single quote in the table\'s own name', async () => {
    const res = await imported(model('ossie', tableSource("[d, 'my orders']")), {sourcePrefix: BQ_PROJECT});
    const table = `${BQ_DATASET}/tables/my orders`;
    expect(res.warnings).toEqual([`dataset 'orders': rewrote table source identifier ['d', 'my orders'] to '${table}'.`]);
    expect(source(res.files[0].content)).toBe(table);

    const sq = await imported(model('ossie', tableSource(`[d, "o'rders"]`)), {sourcePrefix: BQ_PROJECT});
    expect(sq.warnings[0]).toBe(
        `dataset 'orders': rewrote table source identifier ['d', 'o''rders'] to '${BQ_DATASET}/tables/o'rders'.`);
  });

  test('refuses another kind', async () => {
    for (const flavor of ['ossie', 'google'] as const) {
      const res = await imported(model('ossie', '{kind: view, identifier: [p, d, orders]}'), {flavor});
      expect([res.ok, res.errors]).toEqual([false, [
        `${owner(flavor)}: 'source' has kind 'view', which kcmd does not support; write ${NAMES}`,
      ]]);
      for (const name of [BQ_TABLE, ENTRY]) {
        const fixed = await imported(model('ossie', name), {flavor});
        expect([fixed.ok, fixed.errors]).toEqual([true, []]);
      }
    }
  });

  const LIST_PARTS = `list the table's name parts in 'identifier', outermost first, as strings, or write ${NAMES}`;
  for (const [what, written, reason, fix] of [
    ['no kind', '{identifier: [p, d, orders]}', `is a mapping with no 'kind'; write ${NAMES}`,
     tableSource('[p, d, orders]')],
    ['no identifier', '{kind: table}', `is a table source whose 'identifier' is missing; ${LIST_PARTS}`,
     tableSource('[d, orders]')],
    ['null identifier', '{kind: table, identifier: null}', `is a table source whose 'identifier' is missing; ${LIST_PARTS}`,
     tableSource('[d, orders]')],
    ['an identifier that is not a list', '{kind: table, identifier: p.d.orders}',
     `is a table source whose 'identifier' is not a list; ${LIST_PARTS}`, tableSource('[d, orders]')],
    ['an empty identifier', '{kind: table, identifier: []}',
     `is a table source whose 'identifier' is an empty list; ${LIST_PARTS}`, tableSource('[d, orders]')],
    ['an empty part', "{kind: table, identifier: [d, '']}",
     `is a table source whose 'identifier' entry 2 is empty; ${LIST_PARTS}`, tableSource('[d, orders]')],
    ['a part that is not a string', '{kind: table, identifier: [d, 7]}',
     `is a table source whose 'identifier' entry 2 is not a string; ${LIST_PARTS}`, tableSource('[d, orders]')],
    ['an unknown key', '{kind: table, identifier: [d, orders], catalog: c}',
     "is a table source with unknown key 'catalog'; a table source takes only 'kind' and 'identifier', " +
         `so remove it, or write ${NAMES}`,
     tableSource('[d, orders]')],
    ['a multiline unknown key', '{kind: table, identifier: [d, orders], "a\\nb": 1}',
     'is a table source with unknown key "a\\nb"; a table source takes only \'kind\' and \'identifier\', ' +
         `so remove it, or write ${NAMES}`,
     tableSource('[d, orders]')],
    ['multiple unknown keys', '{kind: table, identifier: [d, orders], catalog: c, extra: 1}',
     "is a table source with unknown keys 'catalog' and 'extra'; a table source takes only 'kind' and 'identifier', " +
         `so remove them, or write ${NAMES}`,
     tableSource('[d, orders]')],
  ] as const) {
    test(`refuses a malformed table source: ${what}`, async () => {
      const res = await imported(model('ossie', written), {sourcePrefix: BQ_PROJECT});
      expect([res.ok, res.errors]).toEqual([false, [`dataset 'orders': 'source' ${reason}`]]);
      for (const repaired of [fix, BQ_TABLE]) {
        const again = await imported(model('ossie', repaired), {sourcePrefix: BQ_PROJECT});
        expect([again.ok, again.errors]).toEqual([true, []]);
        expect(source(again.files[0].content)).toBe(BQ_TABLE);
      }
    });
  }

  test('reports both unknown key and missing or invalid identifier in one pass', async () => {
    for (const [written, idWhy] of [
      ['{kind: table, table: orders}', 'is missing'],
      ['{kind: table, identifier: [], table: orders}', 'is an empty list'],
    ] as const) {
      const res = await imported(model('ossie', written), {sourcePrefix: BQ_PROJECT});
      expect([res.ok, res.errors]).toEqual([false, [
        `dataset 'orders': 'source' is a table source with unknown key 'table'; a table source takes only 'kind' and 'identifier', so remove it, or write ${NAMES}`,
        `dataset 'orders': 'source' is a table source whose 'identifier' ${idWhy}; ${LIST_PARTS}`,
      ]]);
    }
    const fixed = await imported(model('ossie', tableSource('[d, orders]')), {sourcePrefix: BQ_PROJECT});
    expect([fixed.ok, fixed.errors]).toEqual([true, []]);
  });

  // Third-party import refuses a Google-flavor file before it reads the
  // source or lists an entry group. Following the refusal, first-party import
  // gives the load's message, whose advice passes.
  test('a Google-flavor file with a table source gets the refusal that names --input first-party', async () => {
    let listed = 0;
    const counted = async function*() {
      listed++;
      yield* ENTRIES;
    };
    for (const [written, reason] of [
      [tableSource('[d, orders]'), IS_TABLE],
      ['{kind: view, identifier: [d, orders]}', `'source' has kind 'view', which kcmd does not support; write ${NAMES}`],
      ['{kind: table}', IS_TABLE],
    ] as const) {
      for (const flavor of ['google', 'ossie'] as const) {
        for (const opts of [{sourcePrefix: BQ_PROJECT}, {sourcePrefix: GROUP, listEntries: counted}]) {
          const res = await imported(model('google', written), {...opts, flavor});
          expect([res.ok, res.errors, res.warnings]).toEqual([false, [
            "Document is a '0.3.0.dev0/google' model (written for kcmd); use '--input first-party' to import a first-party model.",
          ], []]);
        }
        const strict = await imported(model('google', written), {strict: true, flavor, sourcePrefix: BQ_PROJECT});
        expect(strict.errors).toEqual([`Semantic model load error: entity 'orders': ${reason}`]);
        const fixed = await imported(model('google', BQ_TABLE), {strict: true, flavor, sourcePrefix: BQ_PROJECT});
        expect([fixed.ok, fixed.errors]).toEqual([true, []]);
      }
    }
    expect(listed).toBe(0);
  });

  // First-party import reads a file written for kcmd, which takes a source
  // only as a string, so it refuses a table source as the load does, with
  // --source-prefix or without.
  for (const sourcePrefix of [undefined, BQ_DATASET]) {
    test(`first-party import refuses a table source${sourcePrefix ? ' with --source-prefix' : ''}`, async () => {
      for (const flavor of ['ossie', 'google'] as const) {
        const opts = {strict: true, flavor, sourcePrefix};
        const res = await imported(model(flavor, tableSource('[orders]')), opts);
        expect([res.ok, res.errors]).toEqual([false, [
          `Semantic model load error: ${owner(flavor)}: ${IS_TABLE}`,
        ]]);
        for (const name of [BQ_TABLE, ENTRY]) {
          const fixed = await imported(model(flavor, name), opts);
          expect([fixed.ok, fixed.errors]).toEqual([true, []]);
        }
      }
    });
  }

  test('first-party import refuses another kind', async () => {
    const res = await imported(model('google', '{kind: view, identifier: [orders]}'), {strict: true, flavor: 'google'});
    expect(res.errors).toEqual([
      `Semantic model load error: entity 'orders': 'source' has kind 'view', which kcmd does not support; write ${NAMES}`,
    ]);
  });

  // With the flag off, a '0.3.0.dev0' file goes through main's conversion to
  // '0.2.0.dev0', whose load refuses a mapping source as main's does.
  test('flag off: import keeps main\'s conversion and message', async () => {
    const res = await withOssie03('0', () => imported(model('ossie', tableSource('[d, orders]')), {sourcePrefix: BQ_PROJECT}));
    expect(res.ok).toBe(false);
    expect(res.errors[0].split('\n')[0])
        .toBe("Semantic model load error: dataset 'orders': 'source' is a mapping; it takes a string");
    expect(res.warnings.join('\n')).not.toContain('table source');
  });
});
