// Raw CLI argument extraction without cac/mri numeric coercion.
//
// cac delegates option parsing to mri, which converts numeric-looking tokens
// (such as "0", "007", "123", "1e5", "0x10", "9007199254740993", "", and "  ")
// into JavaScript numbers before invoking command actions. mri also coerces a
// positional argument when it immediately follows a boolean flag. This module
// mirrors cac/mri tokenization up to `--` and keeps every string verbatim.

export type RawOptionValue = string|boolean|string[];

export interface RawCliArgSpec {
  /** Required single-value string flags (`<value>`, kebab-case or camelCase). */
  readonly strings?: readonly string[];
  /** Optional-value string flags (`[value]`, such as `--profile`). */
  readonly optionalStrings?: readonly string[];
  /** Required repeatable string flags (`<value...>`), as `string` or `string[]`. */
  readonly repeated?: readonly string[];
  /** Boolean flags whose following non-`true`/`false` token is a positional. */
  readonly booleans?: readonly string[];
}

export interface ParsedRawCliArgs {
  /** Positional tokens before `--` in order, including the subcommand name. */
  args: string[];
  /** Raw values for matched `strings`, `optionalStrings`, and `repeated` flags, keyed in camelCase. */
  options: Record<string, RawOptionValue>;
}

const GLOBAL_BOOLEANS = ['h', 'help', 'v', 'version'] as const;

// Matches cac's `camelcaseOptionName` for option names without dots.
function toCamelCase(name: string): string {
  return name.replace(
      /([a-z])-([a-z])/g, (_, a: string, b: string) => a + b.toUpperCase());
}

/**
 * Parses `argv` (typically `process.argv.slice(2)`) up to `--`, mirroring
 * cac/mri tokenization while keeping string flag values and positional tokens
 * as exact strings without numeric coercion.
 */
export function parseRawCliArgs(
    argv: readonly string[], spec: RawCliArgSpec): ParsedRawCliArgs {
  const singles = new Set((spec.strings ?? []).map(toCamelCase));
  const optionalSingles =
      new Set((spec.optionalStrings ?? []).map(toCamelCase));
  const repeated = new Set((spec.repeated ?? []).map(toCamelCase));
  const booleans = new Set([
    ...GLOBAL_BOOLEANS,
    ...(spec.booleans ?? []).map(toCamelCase),
  ]);

  const args: string[] = [];
  const options: Record<string, RawOptionValue> = {};

  const stop = argv.indexOf('--');
  const end = stop < 0 ? argv.length : stop;

  for (let i = 0; i < end; i++) {
    const token = argv[i];
    let dashes = 0;
    while (dashes < token.length && token.charCodeAt(dashes) === 45) dashes++;

    if (dashes === 0) {
      args.push(token);
      continue;
    }

    if (token.substring(dashes, dashes + 3) === 'no-') {
      const flag = token.substring(dashes + 3);
      const key = toCamelCase(flag);
      if (optionalSingles.has(key)) {
        options[key] = false;
      } else if (singles.has(key) || repeated.has(key)) {
        throw new Error(`option '--${flag}' value is missing`);
      }
      continue;
    }

    let eq = dashes + 1;
    while (eq < token.length && token.charCodeAt(eq) !== 61) eq++;
    const rawName = token.substring(dashes, eq);
    const eqVal = eq < token.length ? token.substring(eq + 1) : '';

    let val: string|boolean;
    if (eqVal.length > 0) {
      val = eqVal;
    } else if (i + 1 === end || argv[i + 1].startsWith('-')) {
      val = true;
    } else {
      val = argv[++i];
    }

    const names = dashes === 2 ? [rawName] : [...rawName];
    for (let k = 0; k < names.length; k++) {
      const key = toCamelCase(names[k]);
      const itemVal: string|boolean = k + 1 < names.length ? true : val;
      if (booleans.has(key)) {
        if (typeof itemVal === 'string' && itemVal !== 'true' &&
            itemVal !== 'false') {
          args.push(itemVal);
        }
        continue;
      }
      if (singles.has(key)) {
        if (itemVal === true) {
          throw new Error(
              `option '${dashes === 2 ? '--' : '-'}${names[k]}' value is missing`);
        }
        // Single-value flags use last-value-wins rather than mri's array
        // accumulation, matching standard CLI overrides and avoiding TypeError
        // crashes on repeated flags such as `--out a --out b`.
        options[key] = itemVal;
      } else if (optionalSingles.has(key)) {
        options[key] = itemVal;
      } else if (repeated.has(key)) {
        if (typeof itemVal !== 'string') {
          throw new Error(
              `option '${dashes === 2 ? '--' : '-'}${names[k]}' value is missing`);
        }
        const prev = options[key];
        options[key] = typeof prev === 'string' ?
            [prev, itemVal] :
            Array.isArray(prev) ? [...prev, itemVal] : itemVal;
      }
    }
  }

  return {args, options};
}

/**
 * Merges raw string options recovered from `argv` onto cac's parsed `options`.
 */
export function withRawStringOptions(
    options: Record<string, any>, argv: readonly string[],
    spec: RawCliArgSpec): Record<string, any> {
  const {options: raw} = parseRawCliArgs(argv, spec);
  return {...options, ...raw};
}
