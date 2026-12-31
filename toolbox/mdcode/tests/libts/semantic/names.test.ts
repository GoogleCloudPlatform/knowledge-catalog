// Tests for the name patterns and limits in src/libts/semantic/names.ts.

import {describe, expect, test} from 'bun:test';

import {declaredName, MAX_ENTRY_DESCRIPTION, MAX_FILENAME_BYTES, NameKind, NameLookup, nameProblem, overlongFileNameError, overlongPathComponent, qualifierCaseError} from '../../../src/libts/semantic/names';

const KINDS: NameKind[] =
    ['model', 'profile', 'deployment', 'entity', 'dataset', 'metric', 'relationship', 'field'];
const WITH_HYPHEN: NameKind[] = ['model', 'profile', 'deployment'];
const IN_SQL: NameKind[] = ['entity', 'dataset', 'metric', 'relationship'];

describe('nameProblem', () => {
  test('each kind accepts a plain name and rejects a slash, a leading digit or a space', () => {
    for (const kind of KINDS) {
      expect(nameProblem(kind, 'orders_2024')).toBeUndefined();
      for (const bad of ['sales/orders', '2024_orders', 'order date', '*', 'prod,us', '']) {
        expect(nameProblem(kind, bad)).toContain(`name '${bad}' is not valid`);
      }
    }
  });

  test('a hyphen is accepted in a model, profile or deployment name only', () => {
    for (const kind of WITH_HYPHEN) {
      expect(nameProblem(kind, 'sales-analytics')).toBeUndefined();
    }
    for (const kind of [...IN_SQL, 'field'] as NameKind[]) {
      expect(nameProblem(kind, 'my-entity')).toContain(`name 'my-entity' is not valid`);
    }
  });

  test('a leading underscore is accepted in a field name only', () => {
    expect(nameProblem('field', '_partition')).toBeUndefined();
    for (const kind of KINDS.filter(k => k !== 'field')) {
      expect(nameProblem(kind, '_orders')).toContain(`name '_orders' is not valid`);
    }
  });

  test('a model, profile or deployment name may have 500 characters; SQL identifier names 128', () => {
    for (const kind of KINDS) {
      const max = WITH_HYPHEN.includes(kind) ? 500 : 128;
      expect(nameProblem(kind, 'a'.repeat(max))).toBeUndefined();
      expect(nameProblem(kind, 'a'.repeat(max + 1)))
          .toContain(`is ${max + 1} characters long; names may be at most ${max} characters.`);
    }
  });

  test('a long name is cut by whole characters in the message', () => {
    // Each emoji is two UTF-16 code units. After the leading 'a', a cut at 40
    // code units would end inside the 20th emoji; a cut at 40 characters keeps
    // 'a' and 39 whole emoji.
    const name = 'a' + '\u{1F600}'.repeat(260);
    expect(nameProblem('entity', name))
        .toStartWith(`Entity name 'a${'\u{1F600}'.repeat(39)}...' is 521 characters long`);
  });

  test('the message names the kind, the pattern and what it allows', () => {
    expect(nameProblem('entity', 'sales/orders')).toBe(
        "Entity name 'sales/orders' is not valid; names must match " +
        '^[A-Za-z][A-Za-z0-9_]*$: a letter, then letters, digits or underscores.');
    expect(nameProblem('model', 'sales/orders')).toBe(
        "Model name 'sales/orders' is not valid; names must match " +
        '^[A-Za-z][A-Za-z0-9_-]*$: a letter, then letters, digits, underscores or hyphens.');
    expect(nameProblem('field', 'order date')).toBe(
        "Field name 'order date' is not valid; names must match " +
        '^[A-Za-z_][A-Za-z0-9_]{0,127}$: a letter or underscore, then letters, digits or ' +
        'underscores.');
  });

  test('a catalog entry description holds 2,000 characters', () => {
    expect(MAX_ENTRY_DESCRIPTION).toBe(2000);
  });
});

describe('declaredName', () => {
  // A list is searched name by name, and a lookup holds a copy of its names.
  test.each([['a list', ['key']], ['a lookup', new NameLookup(['a', 'key'])]])(
      'in %s, a bare name matches in any ASCII case and a quoted one exactly', (_, names) => {
        expect(['key', 'KEY', '\u212Aey'].map(w => declaredName(w, false, names)))
            .toEqual(['key', 'key', undefined]);
        expect(['key', 'KEY'].map(w => declaredName(w, true, names)))
            .toEqual(['key', undefined]);
      });

  test('a list renamed in place is read as it is now, and of two names equal ignoring case the first matches', () => {
    const names = ['a', 'b', 'c', 'd', 'e'];
    expect(declaredName('E', false, names)).toBe('e');
    names[4] = 'f';
    expect(declaredName('E', false, names)).toBeUndefined();
    expect(declaredName('F', false, names)).toBe('f');
    for (const declared of [['Key', 'key'], new NameLookup(['Key', 'key'])]) {
      expect(declaredName('KEY', false, declared)).toBe('Key');
    }
  });
});

describe('qualifierCaseError', () => {
  test('shows the reference without quotes when its column has no written form', () => {
    expect(qualifierCaseError(
               'w', {qualifier: 'Orders', name: 'a', quotedQualifier: true}, ['orders']))
        .toBe("w: 'Orders.a' uses qualifier 'Orders', which differs in case from " +
              "entity 'orders'.");
  });
});

describe('overlongFileNameError', () => {
  test.each([
    ['255 ASCII bytes fits', 'a'.repeat(250) + '.yaml', undefined],
    ['256 ASCII bytes fails', 'a'.repeat(251) + '.yaml', 256],
    ['255 UTF-8 bytes fits', '€'.repeat(85), undefined],
    ['258 UTF-8 bytes fails', '€'.repeat(86), 258],
    ['multi-segment overlong directory fails', `${'m'.repeat(256)}/entities/Item.overview.md`, 256],
  ])('%s', (_, filePath, expectedBytes) => {
    expect(MAX_FILENAME_BYTES).toBe(255);
    expect(overlongPathComponent(filePath)?.bytes).toBe(expectedBytes);
    const err = overlongFileNameError('m', filePath, 'short');
    if (expectedBytes === undefined) {
      expect(err).toBeUndefined();
    } else {
      expect(err).toContain(`${expectedBytes} UTF-8 bytes long`);
      expect(err).toContain('at most 255 bytes');
      if (filePath.includes('/')) expect(err).toContain('filename component');
    }
  });

  test('shortens long document names and distinguishes explicit output paths', () => {
    const longDoc = `M${'x'.repeat(250)}`;
    const err = overlongFileNameError(longDoc, `${longDoc}.yaml`, longDoc);
    expect(err).toContain(`(${'M' + 'x'.repeat(39)}...)`);
    expect(err).not.toContain(longDoc);

    const outErr = overlongFileNameError('m', `/tmp/${longDoc}.yaml`, undefined, 'output');
    expect(outErr).toContain('of output path');
    expect(outErr).not.toContain('reconstructed');
  });
});
