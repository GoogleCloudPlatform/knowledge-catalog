// Unit tests for raw CLI argument extraction (src/tool/cli_args.ts).

import {describe, expect, test} from 'bun:test';
import * as cac from 'cac';

import {parseRawCliArgs, withRawStringOptions} from '../../src/tool/cli_args';

describe('parseRawCliArgs: string flag values', () => {
  const NUMERIC_LIKE_VALUES: string[] = [
    '0',
    '007',
    '123',
    '-1',
    '+1',
    '1.5',
    '.5',
    '1e5',
    '0x10',
    '9007199254740993',
    '  ',
    ' 42 ',
  ];

  test.each(NUMERIC_LIKE_VALUES)(
      'preserves %j verbatim for --out=value', (val) => {
        const res = parseRawCliArgs(
            ['import', 'in.yaml', `--out=${val}`], {strings: ['out']});
        expect(res.options.out).toBe(val);
        expect(typeof res.options.out).toBe('string');
      });

  test.each(NUMERIC_LIKE_VALUES.filter(v => !v.startsWith('-')))(
      'preserves %j verbatim for --out value', (val) => {
        const res = parseRawCliArgs(
            ['import', 'in.yaml', '--out', val], {strings: ['out']});
        expect(res.options.out).toBe(val);
        expect(typeof res.options.out).toBe('string');
      });

  test('preserves empty string for --out "" and rejects bare --out= on ' +
           'required string flags',
       () => {
         expect(parseRawCliArgs(['import', 'in.yaml', '--out', ''],
                                {strings: ['out']}).options.out)
             .toBe('');
         expect(() => parseRawCliArgs(
                    ['import', 'in.yaml', '--out='], {strings: ['out']}))
             .toThrow("option '--out' value is missing");
       });

  test('rejects missing values on repeated or negated required flags', () => {
    const single = {strings: ['out', 'name']};
    for (const argv of [
      ['skills-generate', '--name', '007', '--name'],
      ['skills-generate', '--name', '007', '--name='],
      ['import', 'in.yaml', '--out', '--out', '007'],
      ['import', 'in.yaml', '--out', '007', '--out'],
      ['import', 'in.yaml', '--out', '007', '--out='],
      ['import', 'in.yaml', '--no-out', '--out', '007'],
    ]) {
      expect(() => parseRawCliArgs(argv, single)).toThrow('value is missing');
    }
    const rep = {repeated: ['bigquery-dataset']};
    expect(() => parseRawCliArgs(
               ['init', '--bigquery-dataset', '007', '--bigquery-dataset'],
               rep))
        .toThrow("option '--bigquery-dataset' value is missing");
    expect(() => parseRawCliArgs(
               ['init', '--no-bigquery-dataset', '--bigquery-dataset', '007'],
               rep))
        .toThrow("option '--bigquery-dataset' value is missing");
  });

  test.each([
    ['init', '--entry-group', 'entryGroup'],
    ['init', '--kb', 'kb'],
    ['init', '--semantic-model', 'semanticModel'],
    ['init', '--context-set', 'contextSet'],
    ['init', '--format', 'format'],
    ['push', '--profile', 'profile'],
    ['push', '--propagation-timeout', 'propagationTimeout'],
    ['profiles', '--profile', 'profile'],
    ['owl', '--out', 'out'],
    ['import', '--input', 'input'],
    ['import', '--flavor', 'flavor'],
    ['import', '--source-prefix', 'sourcePrefix'],
    ['import', '--out', 'out'],
    ['skills-generate', '--out', 'out'],
    ['skills-generate', '--name', 'name'],
    ['skills-generate', '--profile', 'profile'],
    ['mcp', '--path', 'path'],
  ] as const)('recovers %s %s as camelCase key %s', (cmd, flag, key) => {
    const bare = flag.slice(2);
    const space = parseRawCliArgs([cmd, flag, '007'], {strings: [bare]});
    const eq = parseRawCliArgs([cmd, `${flag}=0`], {strings: [bare]});
    expect(space.options[key]).toBe('007');
    expect(eq.options[key]).toBe('0');
  });

  test('accepts camelCase flag spelling and --flag=--other-value', () => {
    const res = parseRawCliArgs(
        ['import', 'in.yaml', '--sourcePrefix', '007', '--out=--name'],
        {strings: ['source-prefix', 'out']});
    expect(res.options).toEqual({sourcePrefix: '007', out: '--name'});
  });

  test('omits absent flags and keeps last value for repeated single flags',
       () => {
         const absent = parseRawCliArgs(['import', 'in.yaml'], {
           strings: ['out', 'flavor'],
         });
         expect(absent.options).toEqual({});

         const repeated = parseRawCliArgs(
             ['import', 'in.yaml', '--out', '0', '--out=007'],
             {strings: ['out']});
         expect(repeated.options.out).toBe('007');
       });
});

describe('parseRawCliArgs: optional, negated, repeated, and -- stop', () => {
  test('preserves bare optional --profile and --no-profile semantics', () => {
    const spec = {optionalStrings: ['profile'], booleans: ['force']};
    expect(parseRawCliArgs(['skills-generate', '--profile'], spec).options)
        .toEqual({profile: true});
    expect(parseRawCliArgs(['skills-generate', '--profile='], spec).options)
        .toEqual({profile: true});
    expect(
        parseRawCliArgs(['skills-generate', '--profile', '--force'], spec)
            .options)
        .toEqual({profile: true, force: true});
    expect(parseRawCliArgs(['push', '--no-profile'], spec).options)
        .toEqual({profile: false});
    expect(parseRawCliArgs(['push', '-no-profile'], spec).options)
        .toEqual({profile: false});
    expect(
        parseRawCliArgs(['push', '--profile', '007', '--no-profile'], spec)
            .options)
        .toEqual({profile: false});
    expect(
        parseRawCliArgs(['push', '--no-profile', '--profile', '007'], spec)
            .options)
        .toEqual({profile: '007'});
  });

  test('collects --bigquery-dataset as string once and string[] when repeated',
       () => {
         const spec = {repeated: ['bigquery-dataset']};
         expect(
             parseRawCliArgs(['init', '--bigquery-dataset', '007'], spec)
                 .options.bigqueryDataset)
             .toBe('007');
         expect(
             parseRawCliArgs(
                 [
                   'init', '--bigquery-dataset', '0',
                   '--bigquery-dataset=007', '--bigquery-dataset', '1e5',
                 ],
                 spec)
                 .options.bigqueryDataset)
             .toEqual(['0', '007', '1e5']);
       });

  test('stops parsing flags and positionals at --', () => {
    const res = parseRawCliArgs(
        [
          'import', '0', '--out', '007', '--', '--out', '999', '--flavor',
          'google', 'extra',
        ],
        {strings: ['out', 'flavor']});
    expect(res.args).toEqual(['import', '0']);
    expect(res.options).toEqual({out: '007'});
  });

  test('withRawStringOptions overrides coerced cac values and keeps defaults',
       () => {
         const merged = withRawStringOptions(
             {out: 7, transpile: true, extra: 'kept'},
             ['import', 'in.yaml', '--transpile', '--out', '007'],
             {strings: ['out', 'flavor'], booleans: ['transpile']});
         expect(merged).toEqual({out: '007', transpile: true, extra: 'kept'});
       });
});

describe('parseRawCliArgs: positional arguments and cac/mri coercion', () => {
  test('keeps numeric positionals as strings standalone and after booleans',
       () => {
         expect(parseRawCliArgs(
                    ['import', '0', '--flavor', 'google', '--out', '007'],
                    {strings: ['flavor', 'out'], booleans: ['transpile']}))
             .toEqual({
               args: ['import', '0'],
               options: {flavor: 'google', out: '007'},
             });

         // mri coerces a positional token immediately following a boolean flag.
         expect(parseRawCliArgs(
                    ['import', '--transpile', '007', '--flavor', 'google'],
                    {strings: ['flavor'], booleans: ['transpile']}))
             .toEqual({
               args: ['import', '007'],
               options: {transpile: true, flavor: 'google'},
             });

         expect(parseRawCliArgs(
                    ['owl', 'import', '--compact', '0', '--out', '0'],
                    {strings: ['out'], booleans: ['compact']}))
             .toEqual({
               args: ['owl', 'import', '0'],
               options: {compact: true, out: '0'},
             });

         // Global short boolean flag (-v) before a numeric positional.
         expect(parseRawCliArgs(
                    ['import', '-v', '007', '--flavor', 'google'],
                    {strings: ['flavor']}))
             .toEqual({
               args: ['import', '007'],
               options: {flavor: 'google'},
             });

         // Explicit true/false after a boolean flag is consumed, not positional.
         expect(parseRawCliArgs(
                    ['import', '--transpile', 'false', '007'],
                    {booleans: ['transpile']}).args)
             .toEqual(['import', '007']);
       });

  test('proves cac/mri coerces --out 0 and boolean-adjacent 007 while ' +
           'parseRawCliArgs keeps exact strings',
       () => {
         const cli = cac.cac('kcmd');
         let cacFile: unknown;
         let cacOut: unknown;
         cli.command('import <file>')
             .option('--transpile', 'transpile')
             .option('--out <path>', 'out')
             .action((file, options) => {
               cacFile = file;
               cacOut = options.out;
             });
         const argv = ['import', '--transpile', '007', '--out', '0'];
         cli.parse(['node', 'kcmd', ...argv]);

         // cac/mri turned both into numbers.
         expect(cacFile).toBe(7);
         expect(cacOut).toBe(0);

         // parseRawCliArgs recovers exact strings and strict booleans.
         const raw = parseRawCliArgs(
             argv, {strings: ['out'], booleans: ['transpile']});
         expect(raw.args[1]).toBe('007');
         expect(raw.options.out).toBe('0');
         expect(raw.options.transpile).toBe(true);
       });
});

describe('parseRawCliArgs: boolean flag normalization (b/601806322)', () => {
  const spec = {booleans: ['force', 'force-remove', 'kc', 'transpile']};

  test.each([
    [['push', '--force'], {force: true}, ['push']],
    [['push', '--force=true'], {force: true}, ['push']],
    [['push', '--force=false'], {force: false}, ['push']],
    [['push', '--force', 'true'], {force: true}, ['push']],
    [['push', '--force', 'false'], {force: false}, ['push']],
    [['push', '--no-force'], {force: false}, ['push']],
    [['push', '-no-force'], {force: false}, ['push']],
    [['pull', '--force-remove=false'], {forceRemove: false}, ['pull']],
    [['pull', '--forceRemove=false'], {forceRemove: false}, ['pull']],
    [['pull', '--no-force-remove'], {forceRemove: false}, ['pull']],
    [['pull', '--no-forceRemove'], {forceRemove: false}, ['pull']],
    [['push', '--force=false', '--force=false'], {force: false}, ['push']],
    [['push', '--force', '--no-force'], {force: false}, ['push']],
    [['push', '--no-force', '--force'], {force: true}, ['push']],
    [['push', '--force-remove=true', '--forceRemove=false'], {forceRemove: false}, ['push']],
    [['push', '--no-kc'], {kc: false}, ['push']],
    [['push', '--kc=false'], {kc: false}, ['push']],
    [['push', '--no-kc', '--kc=true'], {kc: true}, ['push']],
    [['import', '--transpile=false', '007'], {transpile: false}, ['import', '007']],
    [['import', '--no-transpile', '007'], {transpile: false}, ['import', '007']],
    [['import', '--transpile', 'false', '007'], {transpile: false}, ['import', '007']],
    [['import', '--transpile', 'TRUE'], {transpile: true}, ['import', 'TRUE']],
    [['push', '--force', '--', '--no-force'], {force: true}, ['push']],
    [['push', '--no-force', '--', '--force'], {force: false}, ['push']],
  ] as const)('normalizes %j', (argv, expectedOptions, expectedArgs) => {
    const res = parseRawCliArgs(argv, spec);
    expect(res.options).toEqual(expectedOptions);
    expect(res.args).toEqual([...expectedArgs]);
    for (const v of Object.values(res.options)) {
      expect(typeof v).toBe('boolean');
    }
  });

  test.each([
    [['push', '--force='], "option '--force' expects 'true' or 'false', got ''"],
    [['push', '--force=0'], "option '--force' expects 'true' or 'false', got '0'"],
    [['push', '--force=1'], "option '--force' expects 'true' or 'false', got '1'"],
    [['push', '--force=yes'], "option '--force' expects 'true' or 'false', got 'yes'"],
    [['push', '--force=FALSE'], "option '--force' expects 'true' or 'false', got 'FALSE'"],
    [['pull', '--force-remove=bogus'], "option '--force-remove' expects 'true' or 'false', got 'bogus'"],
    [['push', '--version=bogus'], "option '--version' expects 'true' or 'false', got 'bogus'"],
    [['push', '--no-force=true'], "option '--no-force' does not take a value"],
    [['push', '--no-force=false'], "option '--no-force' does not take a value"],
    [['push', '--no-force='], "option '--no-force' does not take a value"],
    [['pull', '--no-force-remove=1'], "option '--no-force-remove' does not take a value"],
  ] as const)('rejects %j', (argv, expectedError) => {
    expect(() => parseRawCliArgs(argv, spec)).toThrow(expectedError);
  });

  test('enforces maxArgs and rejects values on --no-<optionalString>', () => {
    expect(() => parseRawCliArgs(
               ['pull', '--force-remove', '0'],
               {booleans: ['force-remove'], maxArgs: 1}))
        .toThrow('Unused args: 0');
    expect(() => parseRawCliArgs(
               ['push', '--no-profile=ops'],
               {optionalStrings: ['profile'], maxArgs: 1}))
        .toThrow("option '--no-profile' does not take a value");
    expect(parseRawCliArgs(
               ['push', '--deployment', 'g1', '--force-remove=false'],
               {optionalStrings: ['deployment'], booleans: ['force-remove'], maxArgs: 1})
               .options)
        .toEqual({deployment: 'g1', forceRemove: false});
  });

  test('withRawStringOptions preserves omitted defaults and overrides cac arrays/strings', () => {
    expect(withRawStringOptions({kc: true, force: ['false', 'false']}, ['push', '--force=false', '--force=false'], spec))
        .toEqual({kc: true, force: false});
    expect(withRawStringOptions({kc: true}, ['push', '--no-kc'], spec))
        .toEqual({kc: false});
    expect(withRawStringOptions({forceRemove: 'false'}, ['pull', '--force-remove=false'], spec))
        .toEqual({forceRemove: false});
  });
});
