// Tests for the name patterns and limits in src/libts/semantic/names.ts.

import {describe, expect, test} from 'bun:test';

import {declaredName, MAX_ENTRY_DESCRIPTION, NameKind, NameLookup, nameProblem, qualifierCaseError, shownName} from '../../../src/libts/semantic/names';

const KINDS: NameKind[] =
    ['model', 'profile', 'deployment', 'entity', 'metric', 'relationship', 'field'];
const WITH_HYPHEN: NameKind[] = ['model', 'profile', 'deployment'];
const IN_SQL: NameKind[] = ['entity', 'metric', 'relationship'];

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

  test('a name may have 500 characters, a field name 300', () => {
    for (const kind of KINDS) {
      const max = kind === 'field' ? 300 : 500;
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
        '^[A-Za-z_][A-Za-z0-9_]{0,299}$: a letter or underscore, then letters, digits or ' +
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

  // In a 0.3.0 sql ('upper'), a bare name matches by its Unicode upper case, as SQL:2003 (5.2) compares
  // regular identifiers, and a quoted one only the upper case of a declared name. The other modes keep the
  // ASCII fold.
  test.each([['a list', ['sku', 'key', 'ss']], ['a lookup', new NameLookup(['a', 'sku', 'key', 'ss'])]])(
      'in %s, a bare name in a 0.3.0 sql matches by Unicode upper case', (_, names) => {
        expect(['sku', 'SKU', 'ſku', 'ß', '\u212Aey'].map(w => declaredName(w, false, names, 'upper')))
            .toEqual(['sku', 'sku', 'sku', 'ss', undefined]);
        expect(['SKU', 'sku', 'ſku'].map(w => declaredName(w, true, names, 'upper')))
            .toEqual(['sku', undefined, undefined]);
        for (const mode of ['exact', 'anyCase'] as const) {
          expect(['ſku', 'ß'].map(w => declaredName(w, false, names, mode))).toEqual([undefined, undefined]);
        }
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

// A format character (Unicode Cf) or another default ignorable code point shows nothing, so a message about a
// 0.3.0 sql ('upper') shows each by its code point. Messages of 0.2.0 and of dialect entries keep the name as it
// is.
describe('shownName', () => {
  test('writes each format character of a 0.3.0 sql name as its code point, and nothing else', () => {
    expect(['x\u200B', 'a\u00ADb', '\uFEFFy\u202E', 'n\u{E0041}', 'número·total', 'plain'].map(n => shownName(n)))
        .toEqual(['x<U+200B>', 'a<U+00AD>b', '<U+FEFF>y<U+202E>', 'n<U+E0041>', 'número·total', 'plain']);
    for (const mode of ['exact', 'anyCase'] as const) expect(shownName('x\u200B', mode)).toBe('x\u200B');
  });

  test('writes the other default ignorable code points as their code points too', () => {
    expect(['\u3164', 'a\uFE0Fb', 'a\u034Fb', 'x\u061C', 'ß', 'ſku'].map(n => shownName(n)))
        .toEqual(['<U+3164>', 'a<U+FE0F>b', 'a<U+034F>b', 'x<U+061C>', 'ß', 'ſku']);
  });
});
