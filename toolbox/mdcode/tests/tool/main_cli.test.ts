// Tests for the top-level argument handling in src/tool/main.ts: what `--help`
// and `--version` exit with, and that neither flag swallows a command that cac
// actually matched. main.ts runs on import, so unlike the other tests in this
// directory these spawn it as a child process and read its exit code.
//
// Each case runs in an empty temp directory with no catalog.yaml, so a command
// that really is reached fails fast on the missing manifest and makes no
// network call. That failure is the signal the command ran at all.

import {afterAll, beforeAll, describe, expect, test} from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import pkg from '../../package.json';
import {msg} from './two_phase/harness';

// bun test runs from the package root; fail loudly rather than silently
// spawning nothing if that ever stops being true.
const MAIN = path.join(process.cwd(), 'src', 'tool', 'main.ts');

let cwd: string;

beforeAll(() => {
  if (!fs.existsSync(MAIN))
    throw new Error(`cannot find CLI entrypoint ${MAIN}`);
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-cli-'));
});

afterAll(() => {
  fs.rmSync(cwd, {recursive: true, force: true});
});

function run(...args: string[]): {code: number; out: string} {
  return runWithEnv({}, ...args);
}

function runWithEnv(
    extraEnv: Record<string, string>, ...args: string[]): {code: number; out: string} {
  const p = Bun.spawnSync({
    cmd: ['bun', MAIN, ...args],
    cwd,
    env: {...process.env, CLOUDSDK_CONFIG: cwd, ...extraEnv},
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    code: p.exitCode ?? -1,
    out: p.stdout.toString() + p.stderr.toString(),
  };
}

// cac prints the usage block itself; counting it catches the double-print that
// came from falling through to the `!cli.matchedCommand` branch after cac had
// already answered.
function usageBlocks(out: string): number {
  return out.split('\n').filter((l) => l.startsWith('Usage:')).length;
}

describe('kcmd: --help and --version', () => {
  test('`--help` succeeds and prints the usage block once', () => {
    const {code, out} = run('--help');
    expect(code).toBe(0);
    expect(usageBlocks(out)).toBe(1);
    expect(out).toContain('an Ossie model');
    expect(out).not.toMatch(/\bOSI\b/);
  });

  test('`--version` succeeds and prints only the version', () => {
    const {code, out} = run('--version');
    expect(code).toBe(0);
    expect(usageBlocks(out)).toBe(0);
    expect(out).toContain(`kcmd/${pkg.version}`);
  });

  test('`--help` on a command succeeds and prints that command', () => {
    const {code, out} = run('push', '--help');
    expect(code).toBe(0);
    expect(usageBlocks(out)).toBe(1);
    expect(out).toContain('kcmd push');
    // A negated flag shows no default, and --dry-run says what it reads.
    expect(out).not.toContain('(default: true)');
    expect(out).toContain(
        'Run every check and apply nothing; reads the Knowledge Catalog ' +
        "entry group, and with --print lists the model's entries and links " +
        'and what push would remove');
  });

  // cac serves `--version` only when nothing matched. With a command matched it
  // runs the action, and because every action returns a promise `cli.parse()`
  // returns while the action is still pending -- so exiting on the flag alone
  // would kill the command here and report success.
  for (const flag of ['--version', '-v']) {
    // Spawns `bun src/tool/main.ts`, which loads the whole CLI before it can
    // fail on the missing manifest. That is well past bun's 5s default.
    test(`\`push ${flag}\` still runs the command`, () => {
      const {code, out} = run('push', flag);
      expect(code).not.toBe(0);
      expect(out).toContain('catalog.yaml');
    }, 30000);
  }

  test('an unknown command is still an error', () => {
    const {code, out} = run('bogusverb');
    expect(code).toBe(1);
    expect(out).toContain(`Unknown command 'bogusverb'`);
  });

  // cac serves `--help` for a command it never matched and clears the match to
  // say so, which is the same state a command that answered its own `--help`
  // leaves behind. Taking that as handled would report a misspelled verb as a
  // success, so the verb the caller typed is what decides.
  for (const flag of ['--help', '--version']) {
    test(`an unknown command with ${flag} is still an error`, () => {
      const {code, out} = run('bogusverb', flag);
      expect(code).toBe(1);
      expect(out).toContain(`Unknown command 'bogusverb'`);
    });
  }

  test('an unknown command with --help prints one usage block', () => {
    // cac has already printed usage by the time the error is reported.
    expect(usageBlocks(run('bogusverb', '--help').out)).toBe(1);
  });

  test('`--help` past a command that takes arguments still succeeds', () => {
    // The command has to be one that takes a positional, or the case this
    // covers does not arise: cac strips a matched command's own name from
    // `cli.args` and clears the match together, so what is left here is
    // `['import']` -- a word that names no command, which is exactly what
    // reading `cli.args` instead of `process.argv` would misread as a
    // misspelled verb. `skills-generate` takes no positional and leaves
    // `cli.args` empty, so it cannot stand in for this.
    const {code, out} = run('owl', 'import', '--help');
    expect(code).toBe(0);
    expect(out).toContain('kcmd owl');
    expect(out).toContain('generated Ossie document');
    expect(out).not.toMatch(/\bOSI\b/);
  });

  test('`--help` before an unknown verb is still an error', () => {
    // The verb is the first token that is not a flag, not the first token.
    // Reading `process.argv[2]` saw `--help` here, took the absence of a verb
    // for a bare help request, and exited 0 on a misspelled subcommand.
    const {code, out} = run('--help', 'bogusverb');
    expect(code).toBe(1);
    expect(out).toContain(`Unknown command 'bogusverb'`);
  });

  test('`--help` before a known verb still succeeds', () => {
    const {code, out} = run('--help', 'skills-generate');
    expect(code).toBe(0);
    expect(out).not.toContain('Unknown command');
  });

  test('`--transpile` help text on push and import mentions Spanner GoogleSQL', () => {
    for (const verb of ['push', 'import']) {
      const {code, out} = run(verb, '--help');
      expect(code).toBe(0);
      expect(out).toContain('Spanner GoogleSQL');
    }
  });
});

describe('kcmd import', () => {
  test('is registered with its flags, and reaches the command', () => {
    const help = run('import', '--help');
    expect(help.code).toBe(0);
    for (const flag of ['--input', '--flavor', '--source-prefix', '--transpile', '--out']) {
      expect(help.out).toContain(flag);
    }
    // The command itself refuses a missing --flavor, so cac passed it the file.
    const {code, out} = run('import', 'model.yaml');
    expect(code).toBe(1);
    expect(out).toContain('--flavor is required');
  }, 30000);  // Spawning a command takes longer than the default timeout.

  test('exits 0 when the command succeeds', () => {
    const fixture = path.join(
        process.cwd(), 'tests', 'libts', 'semantic', 'fixtures', 'ossie03',
        'measure_lowering.yaml');
    const {code, out} =
        run('import', fixture, '--flavor', 'ossie', '--out', 'out.yaml');
    expect(code).toBe(0);
    expect(out).toContain('wrote out.yaml');
  }, 30000);
});

// Each flag push no longer takes is still an option, so push can say what
// replaces it rather than cac refusing it as unknown.
describe('kcmd push refuses a retired flag', () => {
  for (const [args, message] of [
    [['--transpile'],
     "'--transpile' is no longer supported on 'kcmd push'; use 'kcmd import " +
         "<file> --input first-party --flavor <ossie|google> --transpile' to " +
         'translate SQL dialects when importing a model, in the model and each ' +
         'profile whose tables are all in BigQuery or BigLake.'],
    [['--profile', 'ops'], msg.retiredProfile('ops')],
    [['--profile'], msg.retiredProfile('<profile>')],
    [['--profile='], msg.retiredProfile('<profile>')],
    [['--all-profiles'], msg.retired['--all-profiles']],
    [['--no-profile'], msg.retired['--no-profile']],
    [['--emit-expressions'], msg.retired['--emit-expressions']],
    [['--no-kc'], msg.retired['--no-kc']],
  ] as const) {
    test(args.join(' '), () => {
      const {code, out} = run('push', ...args);
      expect(code).toBe(1);
      expect(out).not.toContain('Unknown option');
      expect(out).toContain(`Error: ${message}`);
    }, 30000);  // Spawning a command takes longer than the default timeout.
  }
});

describe('kcmd preserves numeric string CLI flags and positionals', () => {
  const IMPORT_FIXTURE = path.join(
      process.cwd(), 'tests', 'libts', 'semantic', 'fixtures', 'ossie03',
      'sales_bq_graph_target.yaml');
  const OWL_FIXTURE = path.join(
      process.cwd(), 'tests', 'libts', 'semantic', 'fixtures', 'owl',
      'sales.owl.ttl');
  const WORKSPACE_SENTINEL = '# workspace sentinel: must stay untouched\n' +
      fs.readFileSync(IMPORT_FIXTURE, 'utf8');

  function makeWorkspace(): {
    dir: string;
    modelPath: string;
    env: Record<string, string>;
  } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcmd-num-cli-'));
    fs.writeFileSync(
        path.join(dir, 'catalog.yaml'),
        'scope: semantic-model.test-project.us.eg\n', 'utf8');
    const egDir = path.join(dir, 'catalog', 'EntryGroups', 'eg');
    fs.mkdirSync(egDir, {recursive: true});
    const modelPath = path.join(egDir, 'sales.yaml');
    fs.writeFileSync(modelPath, WORKSPACE_SENTINEL, 'utf8');

    // Hermetic gcloud stub so offline commands calling ApiContext.default()
    // (such as skills-generate on a BigQuery model) need no real credentials.
    const binDir = path.join(dir, 'fake-bin');
    fs.mkdirSync(binDir, {recursive: true});
    const gcloud = path.join(binDir, 'gcloud');
    fs.writeFileSync(
        gcloud,
        '#!/bin/sh\n' +
            'case "$*" in\n' +
            '  *project*) echo test-project ;;\n' +
            '  *region*) echo us ;;\n' +
            '  *) echo test-token ;;\n' +
            'esac\n',
        {mode: 0o755});
    return {
      dir,
      modelPath,
      env: {
        CLOUDSDK_CONFIG: dir,
        PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      },
    };
  }

  function runIn(
      dir: string, env: Record<string, string>,
      ...args: string[]): {code: number; out: string} {
    const p = Bun.spawnSync({
      cmd: ['bun', MAIN, ...args],
      cwd: dir,
      env: {...process.env, ...env},
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return {
      code: p.exitCode ?? -1,
      out: p.stdout.toString() + p.stderr.toString(),
    };
  }

  test('import --out 0, 007, 123 and boolean-adjacent positional 008 write ' +
           'to exact paths without touching the workspace model',
       () => {
         const {dir, modelPath, env} = makeWorkspace();
         try {
           const inFile = path.join(dir, 'in.yaml');
           fs.copyFileSync(IMPORT_FIXTURE, inFile);

           for (const outDir of ['0', '007', '123']) {
             const res = runIn(
                 dir, env, 'import', inFile, '--input', 'first-party',
                 '--flavor', 'google', '--out', outDir);
             expect(res.code).toBe(0);
             expect(fs.existsSync(path.join(dir, outDir, 'sales.yaml')))
                 .toBe(true);
             expect(fs.readFileSync(modelPath, 'utf8'))
                 .toBe(WORKSPACE_SENTINEL);
           }
           // Leading zeros must not collapse 007 into 7.
           expect(fs.existsSync(path.join(dir, '7'))).toBe(false);

           // Positional immediately following boolean --transpile stays '008'.
           fs.copyFileSync(IMPORT_FIXTURE, path.join(dir, '008'));
           const afterBool = runIn(
               dir, env, 'import', '--transpile', '008', '--input',
               'first-party', '--flavor', 'google', '--out', '009');
           expect(afterBool.code).toBe(0);
           expect(fs.existsSync(path.join(dir, '009', 'sales.yaml')))
               .toBe(true);
           expect(fs.readFileSync(modelPath, 'utf8')).toBe(WORKSPACE_SENTINEL);
         } finally {
           fs.rmSync(dir, {recursive: true, force: true});
         }
       }, 60000);

  test('owl import --out 0 and --out 007 write exact files without touching ' +
           'the workspace model',
       () => {
         const {dir, modelPath, env} = makeWorkspace();
         try {
           const ttl = path.join(dir, 'sales.ttl');
           fs.copyFileSync(OWL_FIXTURE, ttl);

           const r0 = runIn(dir, env, 'owl', 'import', ttl, '--out', '0');
           expect(r0.code).toBe(0);
           expect(fs.existsSync(path.join(dir, '0'))).toBe(true);
           expect(fs.readFileSync(modelPath, 'utf8')).toBe(WORKSPACE_SENTINEL);

           const r007 = runIn(
               dir, env, 'owl', 'import', '--compact', ttl, '--out', '007');
           expect(r007.code).toBe(0);
           expect(fs.existsSync(path.join(dir, '007'))).toBe(true);
           expect(fs.existsSync(path.join(dir, '7'))).toBe(false);

           // Boolean-adjacent numeric positional file and action arguments.
           // `008` is opened by its exact filename (not coerced to `8` and not
           // swallowed by `--compact`), then rejected only because `008` is not
           // a valid model identifier.
           fs.copyFileSync(OWL_FIXTURE, path.join(dir, '008'));
           const rNumFile = runIn(
               dir, env, 'owl', 'import', '--compact', '008', '--out', '009');
           expect(rNumFile.code).toBe(1);
           expect(rNumFile.out).toContain("Model name '008'");
           const rNumAct = runIn(dir, env, 'owl', '--compact', '007', '008');
           expect(rNumAct.code).toBe(1);
           expect(rNumAct.out).toContain("unknown owl action '007'");
         } finally {
           fs.rmSync(dir, {recursive: true, force: true});
         }
       }, 60000);

  test('skills-generate accepts numeric --name and --out without TypeError',
       () => {
         const {dir, env} = makeWorkspace();
         try {
           const r1 = runIn(
               dir, env, 'skills-generate', '--name', '123', '--out', '0');
           expect(r1.code).toBe(0);
           expect(fs.existsSync(path.join(dir, '0', '123', 'SKILL.md')))
               .toBe(true);

           const r2 = runIn(dir, env, 'skills-generate', '--name', '0');
           expect(r2.code).toBe(0);
           expect(fs.existsSync(path.join(dir, 'skills', '0', 'SKILL.md')))
               .toBe(true);

           const r3 = runIn(dir, env, 'skills-generate', '--name', '007');
           expect(r3.code).toBe(0);
           expect(fs.existsSync(path.join(dir, 'skills', '007', 'SKILL.md')))
               .toBe(true);
           expect(fs.existsSync(path.join(dir, 'skills', '7'))).toBe(false);
         } finally {
           fs.rmSync(dir, {recursive: true, force: true});
         }
       }, 60000);

  test('push --profile 007, init --format 007, and mcp --path 007 preserve ' +
           'raw strings',
       () => {
         const {dir, env} = makeWorkspace();
         try {
           const p = runIn(dir, env, 'push', '--profile', '007');
           expect(p.code).toBe(1);
           expect(p.out).toContain(msg.retiredProfile('007'));

           const i = runIn(
               dir, env, 'init', '--entry-group', '007', '--format', '007');
           expect(i.code).toBe(1);
           expect(i.out).toContain("unknown --format '007'");

           const m = runIn(dir, env, 'mcp', '--path', '007');
           expect(m.code).toBe(1);
           expect(m.out).not.toContain('TypeError');
           expect(m.out).toContain('007');

           const pr = runIn(dir, env, 'profiles', '--profile', '007');
           expect(pr.code).toBe(1);
           expect(pr.out).toContain("no profile '007'");
         } finally {
           fs.rmSync(dir, {recursive: true, force: true});
         }
       }, 60000);

  test('empty string flags (--profile "", --out "", --path "") fail cleanly ' +
           'without overwriting workspace models or duplicating errors',
       () => {
         const {dir, modelPath, env} = makeWorkspace();
         try {
           const inFile = path.join(dir, 'in.yaml');
           fs.copyFileSync(IMPORT_FIXTURE, inFile);
           const ttl = path.join(dir, 'sales.ttl');
           fs.copyFileSync(OWL_FIXTURE, ttl);

           const impEmpty = runIn(
               dir, env, 'import', inFile, '--input', 'first-party',
               '--flavor', 'google', '--out', '');
           expect(impEmpty.code).toBe(1);
           expect(impEmpty.out).toContain('--out requires a non-empty path');
           expect(fs.readFileSync(modelPath, 'utf8')).toBe(WORKSPACE_SENTINEL);

           const owlEmpty = runIn(dir, env, 'owl', 'import', ttl, '--out', '');
           expect(owlEmpty.code).toBe(1);
           expect(owlEmpty.out).toContain('--out requires a non-empty path');
           expect(fs.readFileSync(modelPath, 'utf8')).toBe(WORKSPACE_SENTINEL);

           const skEmpty = runIn(dir, env, 'skills-generate', '--out', '');
           expect(skEmpty.code).toBe(1);
           expect(skEmpty.out).toContain('--out requires a non-empty');
           expect(fs.existsSync(path.join(dir, 'sales', 'SKILL.md')))
               .toBe(false);

           const mcpEmpty = runIn(dir, env, 'mcp', '--path', '');
           expect(mcpEmpty.code).toBe(1);
           expect(mcpEmpty.out).toContain('--path requires a non-empty path');

           const timeoutEmpty =
               runIn(dir, env, 'push', '--propagation-timeout', '');
           expect(timeoutEmpty.code).toBe(1);
           expect(timeoutEmpty.out).toContain(
               "'--propagation-timeout' must be a non-negative number of seconds.");

           // profiles --profile "" rejects empty profile name cleanly even on a
           // valid workspace or one with a broken profile (no duplicate rejects).
           const prValid = runIn(dir, env, 'profiles', '--profile', '');
           expect(prValid.code).toBe(1);
           expect(prValid.out).toContain("no profile ''");

           fs.writeFileSync(
               path.join(path.dirname(modelPath), 'sales.profile.broken.yaml'),
               'name: broken\nentities:\n  - name: missing_entity\n    source: bigquery.googleapis.com/projects/p/datasets/d/tables/t\n',
               'utf8');
           const prBroken = runIn(dir, env, 'profiles', '--profile', '');
           expect(prBroken.code).toBe(1);
           expect(prBroken.out).toContain("no profile ''");
           expect(prBroken.out.match(/push rejects:/g)?.length ?? 0).toBe(1);
         } finally {
           fs.rmSync(dir, {recursive: true, force: true});
         }
       }, 60000);

  test('repeated required flags missing a value and unknown commands after ' +
           'global flags fail without TypeError or number coercion',
       () => {
         const {dir, env} = makeWorkspace();
         try {
           const inFile = path.join(dir, 'in.yaml');
           fs.copyFileSync(IMPORT_FIXTURE, inFile);

           for (const argv of [
             ['skills-generate', '--name', '007', '--name'],
             [
               'import', inFile, '--input', 'first-party', '--flavor', 'google',
               '--out', '007', '--out',
             ],
             [
               'import', inFile, '--input', 'first-party', '--flavor', 'google',
               '--out', '007', '--out=',
             ],
             [
               'import', inFile, '--input', 'first-party', '--flavor', 'google',
               '--out', '--out', '007',
             ],
             ['mcp', '--path', '007', '--path'],
           ]) {
             const res = runIn(dir, env, ...argv);
             expect(res.code).toBe(1);
             expect(res.out).not.toContain('TypeError');
             expect(res.out).toContain('value is missing');
           }

           for (const [argv, expected] of [
             [['--help', '007'], "Unknown command '007'"],
             [['-h', '007'], "Unknown command '007'"],
             [['-v', '007'], "Unknown command '007'"],
             [['--help', ''], "Unknown command ''"],
           ] as const) {
             const res = runIn(dir, env, ...argv);
             expect(res.code).toBe(1);
             expect(res.out).toContain(expected);
           }
         } finally {
           fs.rmSync(dir, {recursive: true, force: true});
         }
       }, 60000);

  test('boolean flags normalize =false, repeated flags, --no-*, and reject invalid values across commands',
       async () => {
         const {dir, env} = makeWorkspace();
         try {
           // skills-generate: --force=false and repeated --force=false stay false.
           const first = runIn(dir, env, 'skills-generate', '--out', 'sk');
           expect(first.code).toBe(0);
           for (const flags of [
             ['--force=false'],
             ['--force=false', '--force=false'],
             ['--force', '--no-force'],
           ]) {
             const r = runIn(dir, env, 'skills-generate', '--out', 'sk', ...flags);
             expect(r.code).toBe(1);
             expect(r.out).toContain('already exists');
           }
           const forceTrue = runIn(
               dir, env, 'skills-generate', '--out', 'sk', '--force=false', '--force=true');
           expect(forceTrue.code).toBe(0);

           // push: kebab-case and repeated booleans merge raw.options cleanly and override cac strings/arrays.
           const kcFalse = runIn(dir, env, 'push', '--no-kc', '--kc=false');
           expect(kcFalse.code).toBe(1);
           expect(kcFalse.out).toContain(msg.retired['--no-kc']);
           const pushCleared = runIn(
               dir, env, 'push', '--no-kc', '--kc=true', '--all-profiles=false',
               '--emit-expressions=false', '--transpile=false',
               '--force=false', '--force=false', '--skip-source-check=false', '--profile=ops');
           expect(pushCleared.code).toBe(1);
           expect(pushCleared.out).toContain(msg.retiredProfile('ops'));
           expect(pushCleared.out).not.toContain('--no-kc');
           expect(pushCleared.out).not.toContain('--all-profiles');
           expect(pushCleared.out).not.toContain('--emit-expressions');
           expect(pushCleared.out).not.toContain('--transpile');
           // Without a retired flag, --force=false --force=false skips the --force no-op warning (contrast --force=true).
           const forceOff = runIn(dir, env, 'push', '--force=false', '--force=false', '--deployment', 'missing');
           expect(forceOff.code).toBe(1);
           expect(forceOff.out).not.toContain('--force has no effect');
           const forceOn = runIn(dir, env, 'push', '--force=true', '--deployment', 'missing');
           expect(forceOn.code).toBe(1);
           expect(forceOn.out).toContain('--force has no effect');

           // owl: --compact=false emits block YAML, while --compact=true emits flow YAML.
           const ttl = path.join(dir, 'sales.ttl');
           fs.copyFileSync(OWL_FIXTURE, ttl);
           expect(runIn(dir, env, 'owl', 'import', ttl, '--compact=false', '--out', 'block.yaml').code).toBe(0);
           expect(runIn(dir, env, 'owl', 'import', ttl, '--compact=true', '--out', 'flow.yaml').code).toBe(0);
           expect(fs.readFileSync(path.join(dir, 'block.yaml'), 'utf8')).not.toEqual(
               fs.readFileSync(path.join(dir, 'flow.yaml'), 'utf8'));

           // Invalid boolean values, space-separated junk after kebab-case booleans, and --no-*=<val> fail before running any command.
           for (const [argv, expected] of [
             [['pull', '--force-remove=bogus'], "option '--force-remove' expects 'true' or 'false', got 'bogus'"],
             [['pull', '--force-remove', '0'], 'Unused args: 0'],
             [['pull', '--no-force-remove=true'], 'Unknown option'],
             [['push', '--skip-source-check=0'], "option '--skip-source-check' expects 'true' or 'false', got '0'"],
             [['push', '--all-profiles', 'FALSE'], 'Unused args: FALSE'],
             [['push', '--no-kc=false'], 'Unknown option'],
             [['init', '--pull='], "option '--pull' expects 'true' or 'false', got ''"],
             [['init', '--pull=yes'], 'Unused args'],
             [['profiles', '--print-store='], "option '--print-store' expects 'true' or 'false', got ''"],
             [['profiles', '--print-store', 'FALSE'], 'Unused args: FALSE'],
             [['owl', 'import', ttl, '--compact='], "option '--compact' expects 'true' or 'false', got ''"],
             [['owl', 'import', ttl, '--compact=FALSE'], 'Unused args'],
             [['import', '--transpile=no', '--flavor', 'google'],
              "option '--transpile' expects 'true' or 'false', got 'no'"],
             [['skills-generate', '--force='], "option '--force' expects 'true' or 'false', got ''"],
             [['skills-generate', '--force=1'], 'Unused args'],
           ] as const) {
             const res = runIn(dir, env, ...argv);
             expect(res.code).toBe(1);
             expect(res.out).toContain(expected);
           }

           // Unknown commands with malformed global boolean flags report Unknown command cleanly without a stack trace.
           for (const [argv, cmd] of [
             [['bogus', '--version=bogus'], 'bogus'],
             [['bogus', '--help=bogus'], 'bogus'],
             [['--version=bogus', 'bogus'], 'bogus'],
             [['--help=bogus', 'bogus'], 'bogus'],
             [['bogus', '-v=bogus'], 'bogus'],
             [['bogus', '-h=bogus'], 'bogus'],
             [['bogus', '--version='], 'bogus'],
             [['007', '--version=bogus'], '007'],
           ] as const) {
             const res = runIn(dir, env, ...argv);
             expect(res.code).toBe(1);
             expect(res.out).toContain(`Error: Unknown command '${cmd}'`);
             expect(res.out).not.toContain('cli_args.ts');
           }

           // Valid pull --dry-run=false merges normalized raw options into commands.pull
           // (writing entrygroup.yaml), whereas --dry-run=true writes nothing.
           const server = Bun.serve({
             hostname: '127.0.0.1',
             port: 0,
             fetch(req) {
               const url = new URL(req.url);
               if (url.pathname.endsWith('/entries')) {
                 return Response.json({entries: []});
               }
               return Response.json({
                 name: 'projects/test-project/locations/us/entryGroups/eg',
                 displayName: 'Pull Boolean Check',
               });
             },
           });
           try {
             const pullEnv = {...env, DATAPLEX_ENDPOINT: server.url.origin};
             const runPull = async (...args: string[]) => {
               const p = Bun.spawn({
                 cmd: ['bun', MAIN, ...args],
                 cwd: dir,
                 env: {...process.env, ...pullEnv},
                 stdout: 'pipe',
                 stderr: 'pipe',
               });
               const [code, stdout, stderr] = await Promise.all([
                 p.exited,
                 new Response(p.stdout).text(),
                 new Response(p.stderr).text(),
               ]);
               return {code, out: stdout + stderr};
             };
             const egYaml = path.join(dir, 'entrygroup.yaml');
             const pullDry = await runPull(
                 'pull', '--force-remove=false', '--dry-run=true');
             expect(pullDry.code).toBe(0);
             expect(fs.existsSync(egYaml)).toBe(false);

             const pullFalse = await runPull(
                 'pull', '--force-remove=false', '--dry-run=false');
             expect(pullFalse.code).toBe(0);
             expect(fs.existsSync(egYaml)).toBe(true);
             expect(fs.readFileSync(egYaml, 'utf8')).toContain('Pull Boolean Check');
           } finally {
             server.stop(true);
           }
         } finally {
           fs.rmSync(dir, {recursive: true, force: true});
         }
       }, 60000);
});
