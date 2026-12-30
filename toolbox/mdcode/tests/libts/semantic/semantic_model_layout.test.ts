// Tests for the SemanticModel layout's pull write-path
// (src/libts/layouts/semantic-model.ts): modelPath / writeModelDocument. These
// are the sink `pull` writes reconstructed models to; the push-side discovery
// (modelDocuments) is exercised via the deploy tests.

import {afterEach, beforeEach, describe, expect, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {filesAfter, formatOverviewSidecar, LayoutFiles, legacyProfileDirError, legacyProfileDirsIn, orphanProfilePathsIn, parseOverviewSidecar, SemanticModelLayout} from '../../../src/libts/layouts/semantic-model';

let root: string;
let catalogPath: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-layout-'));
  catalogPath = path.join(root, 'catalog');
});

afterEach(() => {
  fs.rmSync(root, {recursive: true, force: true});
});

async function layout(entryGroup?: string): Promise<SemanticModelLayout> {
  const l = new SemanticModelLayout(catalogPath, entryGroup);
  await l.init();
  return l;
}

// Writes `file` into entry group `eg` under the test catalog.
function writeToGroup(file: string, text: string): void {
  const dir = path.join(catalogPath, 'EntryGroups', 'eg');
  fs.mkdirSync(path.dirname(path.join(dir, file)), {recursive: true});
  fs.writeFileSync(path.join(dir, file), text);
}

describe('SemanticModelLayout write path', () => {
  test('modelPath maps to EntryGroups/<entryGroup>/<name>.yaml', async () => {
    const l = await layout('eg');
    expect(l.modelPath('sales'))
        .toBe(path.join(catalogPath, 'EntryGroups', 'eg', 'sales.yaml'));
  });

  test('modelPath sanitizes path separators in the model name', async () => {
    const l = await layout('eg');
    expect(l.modelPath('a/b'))
        .toBe(path.join(catalogPath, 'EntryGroups', 'eg', 'a_b.yaml'));
  });

  test('modelPath throws without an entry group', async () => {
    const l = await layout(undefined);
    expect(() => l.modelPath('sales')).toThrow(/entry group/i);
  });

  test(
      'writeModelDocument creates the file, dirs, and indexes it', async () => {
        const l = await layout('eg');
        expect(fs.existsSync(l.modelPath('sales'))).toBe(false);

        l.writeModelDocument('sales', 'version: x\n');

        const p = l.modelPath('sales');
        expect(fs.existsSync(p)).toBe(true);
        expect(fs.readFileSync(p, 'utf8')).toBe('version: x\n');
        // Indexed, so a subsequent read surfaces it as a model document.
        expect(l.modelDocuments()).toEqual([
          {name: 'sales', text: 'version: x\n', path: p}
        ]);
      });

  test(
      'writeModelDocument overwrites an existing document (last-write-wins)',
      async () => {
        const l = await layout('eg');
        l.writeModelDocument('sales', 'first\n');
        l.writeModelDocument('sales', 'second\n');
        expect(fs.readFileSync(l.modelPath('sales'), 'utf8')).toBe('second\n');
      });

  test('removeModelDocument deletes the file and de-indexes it', async () => {
    const l = await layout('eg');
    l.writeModelDocument('sales', 'version: x\n');
    const p = l.modelPath('sales');
    expect(fs.existsSync(p)).toBe(true);

    l.removeModelDocument('sales');

    expect(fs.existsSync(p)).toBe(false);
    // De-indexed, so it no longer surfaces as a model document.
    expect(l.modelDocuments()).toEqual([]);
  });

  test('removeModelDocument is a no-op for an unknown model', async () => {
    const l = await layout('eg');
    // `pull --force-remove` may name a model that was never written; removing
    // it must not throw.
    expect(() => l.removeModelDocument('ghost')).not.toThrow();
  });
});

describe('SemanticModelLayout profile discovery', () => {
  function writeModel(eg: string, name: string, text: string): void {
    const dir = path.join(catalogPath, 'EntryGroups', eg);
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, `${name}.yaml`), text);
  }
  function writeProfile(eg: string, model: string, name: string): void {
    const dir = path.join(catalogPath, 'EntryGroups', eg, `${model}.profiles`);
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, `${name}.yaml`), `# ${name}\n`);
  }

  test('a model with no profiles directory yields none', async () => {
    writeModel('eg', 'commerce', 'version: x\n');
    const l = await layout('eg');
    expect(l.profileDocuments('commerce')).toEqual([]);
  });

  test('a .profiles directory is not discovered as a model document', async () => {
    writeModel('eg', 'commerce', 'version: x\n');
    writeProfile('eg', 'commerce', 'analytical');
    const l = await layout('eg');
    // Only the logical model, never the profile files, surfaces as a model.
    expect(l.modelDocuments().map(d => d.name)).toEqual(['commerce']);
  });
});

describe('SemanticModelLayout sibling profile files', () => {
  const GOOGLE = 'version: 0.3.0.dev0/google\n';
  function groupDir(): string {
    const dir = path.join(catalogPath, 'EntryGroups', 'eg');
    fs.mkdirSync(dir, {recursive: true});
    return dir;
  }
  function write(file: string, text: string): void {
    fs.writeFileSync(path.join(groupDir(), file), text);
  }

  test('modelDocuments returns each model, sorted, and not its profile files', async () => {
    // glob lists files in directory order, not by name; with several models
    // that order is rarely sorted by chance.
    const models = ['shop', 'retail', 'commerce', 'zeta', 'alpha', 'orders'];
    for (const m of models) write(`${m}.yaml`, GOOGLE);
    write('retail.profile.prod.yaml', 'name: prod\n');
    write('retail.profile.yaml', 'name: x\n');
    const l = await layout('eg');
    expect(l.modelDocuments().map(d => d.name)).toEqual(
        ['alpha', 'commerce', 'orders', 'retail', 'shop', 'zeta']);
  });

  test('profileDocuments finds sibling files by name, sorted', async () => {
    write('retail.yaml', GOOGLE);
    write('retail.profile.staging.yaml', 'name: staging\n');
    write('retail.profile.prod.yaml', 'name: prod\n');
    write('other.profile.prod.yaml', 'name: prod\n');
    const l = await layout('eg');
    const docs = l.profileDocuments('retail');
    expect(docs.map(d => d.name)).toEqual(['prod', 'staging']);
    expect(docs[0].text).toBe('name: prod\n');
  });

  // Push, `kcmd profiles` and `kcmd skills-generate` reject the directory
  // before they read a profile (see legacyProfileDirs).
  test('profileDocuments never reads the legacy directory', async () => {
    write('retail.yaml', GOOGLE);
    fs.mkdirSync(path.join(groupDir(), 'retail.profiles'));
    fs.writeFileSync(path.join(groupDir(), 'retail.profiles', 'old.yaml'), '# old\n');
    let l = await layout('eg');
    expect(l.profileDocuments('retail')).toEqual([]);

    write('retail.profile.prod.yaml', 'name: prod\n');
    l = await layout('eg');
    expect(l.profileDocuments('retail').map(d => d.name)).toEqual(['prod']);
  });

  test('a name that does not match the filename suffix is an error', async () => {
    write('retail.yaml', GOOGLE);
    write('retail.profile.prod.yaml', 'name: staging\n');
    const l = await layout('eg');
    expect(() => l.profileDocuments('retail')).toThrow(
        "Profile file 'retail.profile.prod.yaml' declares name 'staging', " +
        "which does not match filename suffix 'prod'.");
  });

  test('default is reserved, in the filename or in name:', async () => {
    write('retail.yaml', GOOGLE);
    write('retail.profile.default.yaml', 'name: default\n');
    let l = await layout('eg');
    expect(() => l.profileDocuments('retail')).toThrow(
        "Profile file 'retail.profile.default.yaml' has profile name " +
        "'default', which is reserved for the inline bindings in " +
        "'retail.yaml'; remove it.");

    fs.rmSync(path.join(groupDir(), 'retail.profile.default.yaml'));
    write('retail.profile.prod.yaml', 'name: default\n');
    l = await layout('eg');
    expect(() => l.profileDocuments('retail')).toThrow(/reserved/);
  });

  test('a missing name, an unparseable file and DEFAULT in any case are errors', async () => {
    write('retail.yaml', GOOGLE);
    write('retail.profile.prod.yaml', 'entities: []\n');
    let l = await layout('eg');
    expect(() => l.profileDocuments('retail'))
        .toThrow("Profile file 'retail.profile.prod.yaml' declares no name");

    write('retail.profile.prod.yaml', 'name: prod\nentities: [\n');
    l = await layout('eg');
    expect(() => l.profileDocuments('retail')).toThrow(/does not parse/);

    // YAML reads an unquoted `*` as an alias, so the error shows it quoted.
    write('retail.profile.prod.yaml', 'name: prod\nmetrics_exclude: *\n');
    l = await layout('eg');
    expect(() => l.profileDocuments('retail')).toThrow(new Error(
        "Profile file 'retail.profile.prod.yaml' does not parse: Alias " +
        'cannot be an empty string at line 2, column 18:\n\n' +
        'metrics_exclude: *\n                 ^\n' +
        "YAML reads an unquoted '*' as an alias; write it in quotes, as in " +
        'metrics_exclude: "*".'));
    // A `*` that starts a longer text gets no advice, since quoting the `*`
    // alone does not parse either.
    write('retail.profile.prod.yaml', 'name: prod\ndescription: * all\n');
    l = await layout('eg');
    expect(() => l.profileDocuments('retail')).toThrow(new Error(
        "Profile file 'retail.profile.prod.yaml' does not parse: Alias " +
        'cannot be an empty string at line 2, column 14:\n\n' +
        'description: * all\n             ^\n'));

    fs.rmSync(path.join(groupDir(), 'retail.profile.prod.yaml'));
    write('retail.profile.DEFAULT.yaml', 'name: DEFAULT\n');
    l = await layout('eg');
    expect(() => l.profileDocuments('retail')).toThrow(/reserved/);
  });

  // A vanilla model keeps its profiles in its GOOGLE blocks.
  test('a sibling profile beside a vanilla model is an error', async () => {
    write('retail.yaml', 'version: 0.3.0.dev0\n');
    write('retail.profile.prod.yaml', 'name: prod\n');
    const l = await layout('eg');
    expect(() => l.profileDocuments('retail'))
        .toThrow(/which is a 0.3.0.dev0 document; sibling profile files are Google-flavor only/);
  });

  // The load reports a version it refuses, so the layout reads the file.
  test('a sibling profile beside a model of version 0.4.0 is read', async () => {
    write('retail.yaml', 'version: 0.4.0\n');
    write('retail.profile.prod.yaml', 'name: prod\n');
    const l = await layout('eg');
    expect(l.profileDocuments('retail').map(d => d.name)).toEqual(['prod']);
  });

  test('profileDocuments gives each file\'s path', async () => {
    write('retail.yaml', GOOGLE);
    write('retail.profile.prod.yaml', 'name: prod\n');
    expect((await layout('eg')).profileDocuments('retail')[0].path)
        .toBe(path.join(groupDir(), 'retail.profile.prod.yaml'));
  });

  // Pull lists the local profile files without the checks push applies, so a
  // stale one is found whatever the model file now holds.
  test('localProfileFiles lists sibling and legacy files with no flavor check',
       async () => {
         write('retail.yaml', 'version: 0.3.0.dev0\n');
         write('retail.profile.prod.yaml', 'name: prod\n');
         write('retail.profile.1bad.yaml', 'name: 1bad\n');
         fs.mkdirSync(path.join(groupDir(), 'retail.profiles'));
         write('retail.profiles/old.yaml', '# old\n');
         const l = await layout('eg');
         expect(l.localProfileFiles('retail')).toEqual([
           {
             path: path.join(groupDir(), 'retail.profile.prod.yaml'),
             profileName: 'prod',
           },
           {
             path: path.join(groupDir(), 'retail.profiles', 'old.yaml'),
             profileName: 'old',
           },
         ]);
       });

  // Pull deletes a linked older profile directory as the link, so a dry run
  // reads nothing below it.
  test('filesAfter hides each path below a deleted link', () => {
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'qa.yaml'), 'name: qa\n');
    const link = path.join(groupDir(), 'retail.profiles');
    fs.symlinkSync(outside, link);
    const files = filesAfter(new Map(), [link]);
    expect(files.list(groupDir())).toEqual([]);
    expect(files.exists(path.join(link, 'qa.yaml'))).toBe(false);
    expect(() => files.list(link)).toThrow('ENOENT');
    expect(() => files.read(path.join(link, 'qa.yaml'))).toThrow('ENOENT');
  });

  // An editor lock file (Emacs `.#<file>`, macOS `._<file>`) is no orphan.
  test('orphanProfilePaths lists profile files with no model', async () => {
    write('retail.yaml', GOOGLE);
    write('retail.profile.prod.yaml', 'name: prod\n');
    write('gone.profile.prod.yaml', 'name: prod\n');
    write('.#retail.profile.prod.yaml', '');
    const l = await layout('eg');
    expect(l.orphanProfilePaths()).toEqual(
        [path.join(groupDir(), 'gone.profile.prod.yaml')]);
  });

  // `mv` and `pull --force-remove` leave an emptied directory behind.
  test('legacyProfileDirs lists <model>.profiles directories with a profile file',
       async () => {
         write('retail.yaml', GOOGLE);
         fs.mkdirSync(path.join(groupDir(), 'retail.profiles'));
         write('retail.profiles/old.yaml', '# old\n');
         fs.mkdirSync(path.join(groupDir(), 'shop.profiles'));
         const l = await layout('eg');
         expect(l.legacyProfileDirs()).toEqual(
             [path.join(groupDir(), 'retail.profiles')]);
       });

  test('profilePath and writeProfileDocument', async () => {
    write('retail.yaml', GOOGLE);
    const l = await layout('eg');
    const p = l.profilePath('retail', 'prod');
    expect(p).toBe(path.join(groupDir(), 'retail.profile.prod.yaml'));

    l.writeProfileDocument('retail', 'prod', 'name: prod\n');
    expect(fs.readFileSync(p, 'utf8')).toBe('name: prod\n');
    expect(l.profileDocuments('retail').map(d => d.name)).toEqual(['prod']);

    expect(() => l.profilePath('retail', 'x/../../y')).toThrow(
        "Profile name 'x/../../y' is not valid");
    expect(() => l.profilePath('../x', 'prod')).toThrow(
        "Model name '../x' is not valid in a file name.");
  });
});

describe('SemanticModelLayout profile file rules', () => {
  const MODEL = (name: string) =>
      `version: 0.3.0.dev0/google\nname: ${name}\n`;

  test('a <model>.profile.yaml with no profile name is an error', async () => {
    writeToGroup('retail.yaml', MODEL('retail'));
    writeToGroup('retail.profile.yaml', 'name: prod\n');
    const l = await layout('eg');
    expect(() => l.profileDocuments('retail'))
        .toThrow("Profile file 'retail.profile.yaml' names no profile");
  });

  test('profile files must be named after the model the file declares', async () => {
    writeToGroup('retail.yaml', MODEL('sales'));
    writeToGroup('retail.profile.prod.yaml', 'name: prod\n');
    const l = await layout('eg');
    expect(() => l.profileDocuments('retail'))
        .toThrow("'retail.yaml', which declares model 'sales'");
    // A model with no sibling profile files is not checked.
    writeToGroup('other.yaml', MODEL('different'));
    expect(l.profileDocuments('other')).toEqual([]);
  });

  test('a model name the loader rejects is reported before the file names', async () => {
    // Naming the files after 'Sales Orders' could not work, so the name is the
    // first thing to fix.
    writeToGroup('sales.yaml', MODEL("'Sales Orders'"));
    writeToGroup('sales.profile.prod.yaml', 'name: prod\n');
    const l = await layout('eg');
    expect(() => l.profileDocuments('sales'))
        .toThrow("Model file 'sales.yaml': Model name 'Sales Orders' is not valid");
  });

  // A YAML error can change the name the text seems to declare. The load
  // reports the error.
  test('the model name is not checked in a model file that is not valid YAML', async () => {
    writeToGroup('retail.profile.prod.yaml', 'name: prod\n');
    for (const model of ['name: retail\nname: sales\n',
                         'name: "retail\ndescription: x\n']) {
      writeToGroup('retail.yaml', `version: 0.3.0.dev0/google\n${model}`);
      expect((await layout('eg')).profileDocuments('retail').map(d => d.name))
          .toEqual(['prod']);
    }
    // The version is still read past a key set twice.
    writeToGroup('retail.yaml', 'version: 0.3.0.dev0\nname: retail\nname: sales\n');
    const l = await layout('eg');
    expect(() => l.profileDocuments('retail'))
        .toThrow("sits beside 'retail.yaml', which is a 0.3.0.dev0 document");
  });

  // The layout reads the version as the lookup of block profiles reads it. A
  // version set twice, or one past a YAML syntax error, is not read, so the
  // file is not taken as vanilla, and the lookup reports the error. A version
  // set once is read past more aliases than a load expands.
  test('the version of a model file that is not valid YAML is read as the block profile lookup reads it', async () => {
    writeToGroup('retail.profile.prod.yaml', 'name: prod\n');
    const rest = 'name: retail\ndatasets:\n  - name: orders\n';
    for (const text of [
      'version: 0.3.0.dev0/google\nversion: 0.3.0.dev0\n' + rest,
      'version: 0.3.0.dev0\n  bad: 1\n' + rest,
      // A later version hidden by a bad indent.
      'meta:\nversion: 0.3.0.dev0\n' + rest + '   version: 0.3.0.dev0/google\n',
      // A version split on its line, and a first version taken into a quote
      // left open ahead of it.
      '{version: "0.3.0.dev0", /google, label: "\nname: retail}\n',
      'label: "\n  version: \'0.3.0.dev0/google\'\n  note: "\nversion: "0.3.0.dev0"\nx: "\n' + rest,
      // A quote closed too early on the version, with the rest of the version
      // on a line after it, after a `#` with no space before it, or after a
      // lone carriage return.
      'version: "0.3.0.dev0"\n  /google"\n' + rest,
      'version: "0.3.0.dev0"\n\n/google"\n' + rest,
      'version: "0.3.0.dev0"#/google"\n' + rest,
      'version: "0.3.0.dev0"\r/google"\n' + rest,
    ]) {
      writeToGroup('retail.yaml', text);
      expect((await layout('eg')).profileDocuments('retail').map(d => d.name))
          .toEqual(['prod']);
    }
    writeToGroup('retail.yaml',
                 `version: 0.3.0.dev0\nx: &a 1\nys:\n${'  - *a\n'.repeat(101)}${rest}`);
    const l = await layout('eg');
    expect(() => l.profileDocuments('retail'))
        .toThrow("sits beside 'retail.yaml', which is a 0.3.0.dev0 document");
  });

  test('profileDocument reads one profile by name, under the same rules', async () => {
    writeToGroup('retail.yaml', MODEL('retail'));
    writeToGroup('retail.profile.prod.yaml', 'name: prod\n');
    writeToGroup('retail.profile.staging.yaml', 'name: staging\n');
    const l = await layout('eg');
    expect(l.profileDocument('retail', 'staging')).toBe('name: staging\n');
    expect(l.profileDocument('retail', 'missing')).toBeUndefined();
    writeToGroup('retail.profile.bad.yaml', 'name: other\n');
    expect(() => l.profileDocument('retail', 'prod')).toThrow(/does not match/);
  });
});

describe('SemanticModelLayout profile names and orphans', () => {

  test('a profile file whose name has a dot is not a model and is an error', async () => {
    writeToGroup('retail.yaml', 'version: 0.3.0.dev0/google\n');
    writeToGroup('retail.profile.prod.v2.yaml', 'name: prod\n');
    const l = await layout('eg');
    expect(l.modelDocuments().map(d => d.name)).toEqual(['retail']);
    expect(() => l.profileDocuments('retail'))
        .toThrow("Profile file 'retail.profile.prod.v2.yaml' has profile name 'prod.v2'");
  });

  test('a nameless profile file with no model is an orphan', async () => {
    writeToGroup('retail.yaml', 'version: 0.3.0.dev0/google\n');
    writeToGroup('sales.profile.yaml', 'name: prod\n');
    writeToGroup('sales.profile.prod.yaml', 'name: prod\n');
    const l = await layout('eg');
    expect(l.orphanProfilePaths().map(p => path.basename(p)))
        .toEqual(['sales.profile.prod.yaml', 'sales.profile.yaml']);
  });

  test('orphanProfilePathsIn flags profiles beside directories or sidecar YAML files', () => {
    const dir = path.join(root, 'models');
    fs.mkdirSync(path.join(dir, 'commerce.yaml'), {recursive: true});
    fs.writeFileSync(path.join(dir, 'commerce.profile.prod.yaml'), 'name: prod\n');
    fs.writeFileSync(path.join(dir, 'sales.aspects.yaml'), 'aspects: {}\n');
    fs.writeFileSync(path.join(dir, 'sales.aspects.profile.prod.yaml'), 'name: prod\n');
    expect(orphanProfilePathsIn(dir)).toEqual([
      path.join(dir, 'commerce.profile.prod.yaml'),
      path.join(dir, 'sales.aspects.profile.prod.yaml'),
    ]);
  });

  test('orphanProfilePathsIn catches case-mismatched profiles on case-insensitive filesystems', () => {
    const dir = '/models';
    const entries = ['commerce.yaml', 'Commerce.profile.prod.yaml'];
    const lower = new Set(entries.map(e => path.join(dir, e).toLowerCase()));
    const caseInsensitive: LayoutFiles = {
      exists: p => p === dir || lower.has(p.toLowerCase()),
      list: () => entries,
      stat: () => ({isFile: () => true, isDirectory: () => false}),
      read: () => Buffer.from(''),
      glob: () => [],
    };
    expect(orphanProfilePathsIn(dir, caseInsensitive))
        .toEqual([path.join(dir, 'Commerce.profile.prod.yaml')]);
  });

  test('legacyProfileDirsIn ignores hidden dot-prefixed .profiles directories', () => {
    const dir = path.join(root, 'models');
    fs.mkdirSync(path.join(dir, '.profiles'), {recursive: true});
    fs.mkdirSync(path.join(dir, '.hidden.profiles'), {recursive: true});
    fs.writeFileSync(path.join(dir, '.profiles', 'default.yaml'), 'name: prod\n');
    fs.writeFileSync(path.join(dir, '.hidden.profiles', 'prod.yaml'), 'name: prod\n');
    expect(legacyProfileDirsIn(dir)).toEqual([]);
  });

  test('legacyProfileDirError tailors advice for vanilla, collisions, 255-byte limit, and invalid names', () => {
    const dir = path.join(root, 'legacy-cases');
    const writeCase = (sub: string, files: Record<string, string>) => {
      const d = path.join(dir, sub);
      for (const [rel, text] of Object.entries(files)) {
        const full = path.join(d, rel);
        fs.mkdirSync(path.dirname(full), {recursive: true});
        fs.writeFileSync(full, text);
      }
      return d;
    };
    const GOOGLE_DOC = 'version: "0.3.0.dev0/google"\nname: retail\n';
    const VANILLA_DOC = 'version: "0.3.0.dev0"\nname: retail\n';

    // Clean Google model with non-colliding sibling keeps the rename advice.
    const cleanDir = writeCase('clean', {
      'retail.yaml': GOOGLE_DOC,
      'retail.profile.dev.yaml': 'name: dev\n',
      'retail.profiles/prod.yaml': 'name: prod\n',
    });
    expect(legacyProfileDirError('retail', {dir: cleanDir})).toBe(
        "Legacy profile directory 'retail.profiles/' is no longer supported; " +
        "rename profile files to 'retail.profile.<name>.yaml' beside 'retail.yaml'.");

    // Vanilla model advises moving into GOOGLE block, never sibling files.
    for (const [sub, ext, allowAltExt] of [
      ['vanilla-yaml', 'yaml', false],
      ['vanilla-yml', 'yml', true],
      ['vanilla-json', 'json', true],
    ] as const) {
      const d = writeCase(sub, {
        [`retail.${ext}`]: ext === 'json' ?
            JSON.stringify({version: '0.3.0.dev0', name: 'retail'}) :
            VANILLA_DOC,
        'retail.profiles/prod.yaml': 'name: prod\n',
      });
      const msg = legacyProfileDirError('retail', {dir: d, allowAltExt});
      expect(msg).toBe(
          "Legacy profile directory 'retail.profiles/' is no longer supported; " +
          "move its profiles into the model's GOOGLE block and remove 'retail.profiles/'.");
      expect(msg).not.toContain('.profile.');
    }

    // Exact and case-insensitive collisions with existing sibling profiles.
    const exactDir = writeCase('exact', {
      'retail.yaml': GOOGLE_DOC,
      'retail.profile.prod.yaml': 'name: prod\n',
      'retail.profiles/prod.yaml': 'name: prod\n',
    });
    const exactMsg = legacyProfileDirError('retail', {dir: exactDir});
    expect(exactMsg).toContain("collide with existing 'retail.profile.prod.yaml'");
    expect(exactMsg).toContain('resolve the conflict rather than overwriting');
    expect(exactMsg).toContain("Remove 'retail.profiles/'.");
    expect(exactMsg).not.toContain('rename profile files to');
    expect(exactMsg).not.toContain('Rename any other profile files');

    // Mixed colliding and clean files advise renaming other files and removing dir.
    const mixedDir = writeCase('mixed', {
      'retail.yaml': GOOGLE_DOC,
      'retail.profile.prod.yaml': 'name: prod\n',
      'retail.profiles/prod.yaml': 'name: prod\n',
      'retail.profiles/staging.yaml': 'name: staging\n',
    });
    const mixedMsg = legacyProfileDirError('retail', {dir: mixedDir});
    expect(mixedMsg).toContain("collide with existing 'retail.profile.prod.yaml'");
    expect(mixedMsg).toContain(
        "Rename any other profile files to 'retail.profile.<name>.yaml' beside 'retail.yaml' " +
        "and remove 'retail.profiles/'.");

    const caseDir = writeCase('case-sibling', {
      'retail.yaml': GOOGLE_DOC,
      'retail.profile.Prod.yaml': 'name: Prod\n',
      'retail.profiles/PROD.yaml': 'name: PROD\n',
    });
    expect(legacyProfileDirError('retail', {dir: caseDir}))
        .toContain("collide with existing 'retail.profile.Prod.yaml'");

    // Case-only collision inside `<model>.profiles/`.
    const dupLegacyDir = writeCase('dup-legacy', {
      'retail.yaml': GOOGLE_DOC,
      'retail.profiles/Prod.yaml': 'name: Prod\n',
      'retail.profiles/prod.yaml': 'name: prod\n',
    });
    const dupMsg = legacyProfileDirError('retail', {dir: dupLegacyDir});
    expect(dupMsg).toContain("'Prod.yaml' and 'prod.yaml' in 'retail.profiles/' differ only in case");
    expect(dupMsg).not.toContain('rename profile files to');
    expect(dupMsg).not.toContain('Rename any other profile files');

    // Exact 255-byte vs 256-byte target filename boundary and multi-byte UTF-8.
    const model237 = 'a'.repeat(237);
    const fitsDir = writeCase('len-255', {
      [`${model237}.yaml`]: `version: "0.3.0.dev0/google"\nname: ${model237}\n`,
      [`${model237}.profiles/prod.yaml`]: 'name: prod\n',
    });
    expect(Buffer.byteLength(`${model237}.profile.prod.yaml`, 'utf8')).toBe(255);
    expect(legacyProfileDirError(model237, {dir: fitsDir}))
        .toContain(`rename profile files to '${model237}.profile.<name>.yaml'`);

    const model238 = 'a'.repeat(238);
    const overDir = writeCase('len-256', {
      [`${model238}.yaml`]: `version: "0.3.0.dev0/google"\nname: ${model238}\n`,
      [`${model238}.profiles/prod.yaml`]: 'name: prod\n',
    });
    expect(Buffer.byteLength(`${model238}.profile.prod.yaml`, 'utf8')).toBe(256);
    const overMsg = legacyProfileDirError(model238, {dir: overDir});
    expect(overMsg).toContain("Renaming 'prod.yaml' to a sibling profile file exceeds the 255-byte filename limit");
    expect(overMsg).not.toContain('rename profile files to');

    const utf8Model = '\u00e9'.repeat(120); // 240 UTF-8 bytes, 120 chars
    const utf8Dir = writeCase('len-utf8', {
      [`${utf8Model}.yaml`]: `version: "0.3.0.dev0/google"\nname: "${utf8Model}"\n`,
      [`${utf8Model}.profiles/prod.yaml`]: 'name: prod\n',
    });
    expect(legacyProfileDirError(utf8Model, {dir: utf8Dir}))
        .toContain('exceeds the 255-byte filename limit');

    // Reserved (`default`, case-insensitively) and invalid (`123`, `a.b`) legacy filenames.
    const badNamesDir = writeCase('bad-names', {
      'retail.yaml': GOOGLE_DOC,
      'retail.profiles/DEFAULT.yaml': 'name: DEFAULT\n',
      'retail.profiles/123.yaml': 'name: 123\n',
      'retail.profiles/a.b.yaml': 'name: a.b\n',
    });
    const badMsg = legacyProfileDirError('retail', {dir: badNamesDir});
    expect(badMsg).toContain("'DEFAULT.yaml' uses the reserved profile name 'default'");
    expect(badMsg).toContain("'123.yaml' and 'a.b.yaml' do not have valid profile names");
    expect(badMsg).not.toContain('rename profile files to');

    // Non-regular directory entry inside `<model>.profiles/` suppresses rename advice.
    const nonFileDir = writeCase('non-file-entry', {
      'retail.yaml': GOOGLE_DOC,
    });
    fs.mkdirSync(path.join(nonFileDir, 'retail.profiles', 'prod.yaml'), {recursive: true});
    const nonFileMsg = legacyProfileDirError('retail', {dir: nonFileDir});
    expect(nonFileMsg).toContain("'prod.yaml' in 'retail.profiles/' is not a regular file.");
    expect(nonFileMsg).not.toContain('rename profile files to');

    // Stem/declared-name mismatch (valid and invalid declared names) suppresses rename advice.
    const mismatchDir = writeCase('name-mismatch', {
      'sales.yaml': GOOGLE_DOC,
      'sales.profiles/prod.yaml': 'name: prod\n',
    });
    const mismatchMsg = legacyProfileDirError('sales', {dir: mismatchDir});
    expect(mismatchMsg).toContain("'sales.yaml' declares model 'retail'");
    expect(mismatchMsg).toContain("align 'sales.yaml' and its 'name:'");
    expect(mismatchMsg).toContain("Remove 'sales.profiles/'.");
    expect(mismatchMsg).not.toContain('rename profile files to');
    expect(mismatchMsg).not.toContain('Rename any other profile files');

    const badDeclaredDir = writeCase('bad-declared-name', {
      'sales.yaml': 'version: "0.3.0.dev0/google"\nname: "Sales Orders"\n',
      'sales.profiles/prod.yaml': 'name: prod\n',
    });
    const badDeclaredMsg = legacyProfileDirError('sales', {dir: badDeclaredDir});
    expect(badDeclaredMsg).toContain("'sales.yaml' declares invalid model name 'Sales Orders'");
    expect(badDeclaredMsg).toContain("Remove 'sales.profiles/'.");
    expect(badDeclaredMsg).not.toContain('rename profile files to');

    // Invalid model name matching its own stem (or with no `name:`) also suppresses rename advice.
    const sameBadDir = writeCase('same-bad-name', {
      'Sales Orders.yaml': 'version: "0.3.0.dev0/google"\nname: "Sales Orders"\n',
      'Sales Orders.profiles/prod.yaml': 'name: prod\n',
    });
    const sameBadMsg = legacyProfileDirError('Sales Orders', {dir: sameBadDir});
    expect(sameBadMsg).toContain("'Sales Orders.yaml' declares invalid model name 'Sales Orders'");
    expect(sameBadMsg).toContain("Remove 'Sales Orders.profiles/'.");
    expect(sameBadMsg).not.toContain('rename profile files to');

    const badStemNoNameDir = writeCase('bad-stem-noname', {
      '123-noname.yaml': 'version: "0.3.0.dev0/google"\n',
      '123-noname.profiles/prod.yaml': 'name: prod\n',
    });
    const badStemMsg = legacyProfileDirError('123-noname', {dir: badStemNoNameDir});
    expect(badStemMsg).toContain("'123-noname.yaml' does not have a valid model name '123-noname'");
    expect(badStemMsg).toContain("Remove '123-noname.profiles/'.");
    expect(badStemMsg).not.toContain('rename profile files to');

    // Alternate-extension model (.yml) names the matched file rather than nonexistent `.yaml`.
    const altYmlDir = writeCase('alt-yml-mismatch', {
      'sales.yml': GOOGLE_DOC,
      'sales.profiles/prod.yaml': 'name: prod\n',
    });
    const altYmlMsg = legacyProfileDirError('sales', {dir: altYmlDir, allowAltExt: true});
    expect(altYmlMsg).toContain("'sales.yml' declares model 'retail'");
    expect(altYmlMsg).toContain("align 'sales.yml' and its 'name:'");
    expect(altYmlMsg).not.toContain('sales.yaml');

    // Orphan `<model>.profiles/` (missing file, directory, or sidecar file,
    // even when `modelText` is passed directly or an uppercase sidecar sits on disk)
    // suppresses rename advice so following it does not hit orphanProfileError.
    const orphanDir = writeCase('orphan', {
      'ghost.profiles/prod.yaml': 'name: prod\n',
    });
    expect(legacyProfileDirError('ghost', {dir: orphanDir})).toBe(
        "Legacy profile directory 'ghost.profiles/' is no longer supported; " +
        "there is no model file 'ghost.yaml' beside it. Remove 'ghost.profiles/'.");

    const dirModelDir = writeCase('dir-model', {
      'dirmodel.profiles/prod.yaml': 'name: prod\n',
    });
    fs.mkdirSync(path.join(dirModelDir, 'dirmodel.yaml'));
    expect(legacyProfileDirError('dirmodel', {dir: dirModelDir})).toBe(
        "Legacy profile directory 'dirmodel.profiles/' is no longer supported; " +
        "there is no model file 'dirmodel.yaml' beside it. Remove 'dirmodel.profiles/'.");

    const sidecarDir = writeCase('sidecar-model', {
      'sales.aspects.yaml': 'aspects: {}\n',
      'sales.aspects.profiles/prod.yaml': 'name: prod\n',
    });
    expect(legacyProfileDirError('sales.aspects', {dir: sidecarDir})).toBe(
        "Legacy profile directory 'sales.aspects.profiles/' is no longer supported; " +
        "there is no model file 'sales.aspects.yaml' beside it. Remove 'sales.aspects.profiles/'.");
    expect(legacyProfileDirError('sales.aspects', {dir: sidecarDir, modelText: GOOGLE_DOC})).toBe(
        "Legacy profile directory 'sales.aspects.profiles/' is no longer supported; " +
        "there is no model file 'sales.aspects.yaml' beside it. Remove 'sales.aspects.profiles/'.");

    const upperSidecarDir = writeCase('upper-sidecar', {
      'sales.ASPECTS.yaml': GOOGLE_DOC,
      'sales.ASPECTS.yml': VANILLA_DOC,
      'sales.ASPECTS.profiles/prod.yaml': 'name: prod\n',
    });
    expect(legacyProfileDirError(
               'sales.ASPECTS',
               {dir: upperSidecarDir, allowAltExt: true, modelText: VANILLA_DOC}))
        .toBe(
            "Legacy profile directory 'sales.ASPECTS.profiles/' is no longer supported; " +
            "there is no model file 'sales.ASPECTS.yaml' beside it. Remove 'sales.ASPECTS.profiles/'.");
    expect(legacyProfileDirError('sales.ASPECTS', {dir: upperSidecarDir, allowAltExt: true})).toBe(
        "Legacy profile directory 'sales.ASPECTS.profiles/' is no longer supported; " +
        "there is no model file 'sales.ASPECTS.yaml' beside it. Remove 'sales.ASPECTS.profiles/'.");
  });
});

describe('SemanticModelLayout profile name rules', () => {
  const MODEL = 'version: 0.3.0.dev0/google\n';

  test('two profile files whose names differ only in case are an error', async () => {
    writeToGroup('retail.yaml', MODEL);
    writeToGroup('retail.profile.prod.yaml', 'name: prod\n');
    writeToGroup('retail.profile.PROD.yaml', 'name: PROD\n');
    const l = await layout('eg');
    expect(() => l.profileDocuments('retail')).toThrow(/name the same profile/);
  });

  // A profile name may contain hyphens, and still starts with a letter.
  test('a profile name may contain a hyphen but not start with one', async () => {
    writeToGroup('retail.yaml', MODEL);
    writeToGroup('retail.profile.prod-us.yaml', 'name: prod-us\n');
    expect((await layout('eg')).profileDocuments('retail').map(d => d.name))
        .toEqual(['prod-us']);
    writeToGroup('retail.profile.-us.yaml', 'name: -us\n');
    const l = await layout('eg');
    expect(() => l.profileDocuments('retail'))
        .toThrow("Profile file 'retail.profile.-us.yaml' has profile name '-us'");
  });

  test('an empty profile name is an error', async () => {
    writeToGroup('retail.yaml', MODEL);
    writeToGroup('retail.profile..yaml', 'name: x\n');
    const l = await layout('eg');
    expect(() => l.profileDocuments('retail')).toThrow("Profile file 'retail.profile..yaml'");
  });

  test('a directory named like a profile file is an error naming it', async () => {
    writeToGroup('retail.yaml', MODEL);
    fs.mkdirSync(path.join(catalogPath, 'EntryGroups', 'eg', 'retail.profile.prod.yaml'));
    const l = await layout('eg');
    expect(() => l.profileDocuments('retail'))
        .toThrow("Profile file 'retail.profile.prod.yaml' is not a file.");
  });

  test('a profile file declaring name: default is told to change its name', async () => {
    writeToGroup('retail.yaml', MODEL);
    writeToGroup('retail.profile.prod.yaml', 'name: default\n');
    const l = await layout('eg');
    expect(() => l.profileDocuments('retail'))
        .toThrow(
            "Profile file 'retail.profile.prod.yaml' declares name " +
            "'default', which is reserved for the inline bindings in " +
            "'retail.yaml'; change it to 'prod'.");
  });
});

describe('SemanticModelLayout overview sidecars', () => {
  test('parseOverviewSidecar reads the frontmatter and trimmed body, and ' +
           'rejects a frontmatter it cannot hold, naming the file; ' +
           'formatOverviewSidecar writes them back',
       () => {
         const file = 'm/metrics/x.overview.md';
         const read = (text: string) => parseOverviewSidecar(text, file);
         const text = '---\ncontentType: HTML\nlinks:\n' +
             '  - url: https://x.test\n    title: Guide\n' +
             '  - url: https://y.test\n---\n<p>Hi</p>\n';
         expect(formatOverviewSidecar(read(text))).toBe(text);
         // A byte order mark before the frontmatter is skipped.
         expect(read(`\uFEFF${text}`)).toEqual(read(text));
         // Content that opens with a `---` line gets an empty frontmatter.
         const ruled = {content: '---\ntitle: Orders\n---\nOne row.'};
         expect(read(formatOverviewSidecar(ruled))).toEqual(ruled);
         expect(read(text.replace('\n<p>', '\n\n<p>')))
             .toEqual({
               content: '<p>Hi</p>',
               contentType: 'HTML',
               links: [
                 {url: 'https://x.test', title: 'Guide'},
                 {url: 'https://y.test'},
               ],
             });
         expect(read('---\ncontentType: HTML\n---\n\n'))
             .toEqual({contentType: 'HTML'});
         for (const [text, problem] of [
                ['---\ntitle: x\n---\n',
                 "its frontmatter holds only contentType and links, not 'title'."],
                ['---\ncontentType: TEXT\n---\n',
                 "contentType is MARKDOWN or HTML, not 'TEXT'."],
                ['---\nlinks:\n  - title: Guide\n---\n',
                 'links is a list of entries, each a url and an optional title.'],
                ['---\ncontentType: MARKDOWN\nlinks:\n' +
                     '  - url: "https://example.com\n---\nOverview text.\n',
                 'its frontmatter does not parse: Missing closing "quote at ' +
                     'line 4, column 10:\n\n  - url: "https://example.com\n' +
                     '         ^\n'],
                // Each line is the file's, whatever YAML's error.
                ['---\n%YAML 1.2\n---\nOverview.\n',
                 'its frontmatter does not parse: Missing directives-end ' +
                     'indicator line at line 2, column 10:\n\n%YAML 1.2\n' +
                     '         ^\n'],
                ['---\n%YAML 1.2\n--- # directives end\nlinks: [a\n---\n',
                 'its frontmatter does not parse: Flow sequence in block ' +
                     'collection must be sufficiently indented and end with ' +
                     'a ] at line 4, column 8:\n\nlinks: [a\n       ^\n'],
                ['---\nlinks: !!omap [a, a]\n---\n',
                 'its frontmatter does not parse: Ordered maps must not ' +
                     'include duplicate keys: a at line 2, column 8:\n\n' +
                     'links: !!omap [a, a]\n       ^^^^^^\n'],
                ['---\ncontentType: *\n---\n',
                 'its frontmatter does not parse: Alias cannot be an empty ' +
                     'string at line 2, column 14:\n\ncontentType: *\n' +
                     "             ^\nYAML reads an unquoted '*' as an alias; " +
                     'write it in quotes, as in contentType: "*".'],
              ]) {
           expect(() => read(text))
               .toThrow(new Error(`Overview sidecar '${file}': ${problem}`));
         }
       });

  test('overviewSidecarPaths finds the sidecars of model, entity, metric, ' +
           'entity-scoped metric and relationship entries, by entry id',
       async () => {
         const dir = path.join(catalogPath, 'EntryGroups', 'eg');
         for (const id of ['retail', 'retail/metrics/m',
                           'retail/relationships/r', 'retail/entities/x',
                           'retail/entities/x/metrics/rev', 'other']) {
           writeToGroup(`${id}.overview.md`, 'X.\n');
         }
         const l = await layout('eg');
         const expected = (ids: string[]) => ids.map(
             entryId => ({entryId, path: path.join(dir, `${entryId}.overview.md`)}));
         expect(l.overviewSidecarPaths()).toEqual(expected([
           'other', 'retail', 'retail/entities/x',
           'retail/entities/x/metrics/rev', 'retail/metrics/m',
           'retail/relationships/r',
         ]));
       });
});
