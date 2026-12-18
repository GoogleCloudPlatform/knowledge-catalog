// Apache Ossie's conformance fixtures for the OSSIE_SQL_2026 expression
// language, run against kcmd's Ossie parser and the check of a 0.3.0 `sql`.
// Source: apache/ossie commit b8040d4, compliance/expressions/ (valid.txt and
// invalid.txt, copied unchanged into fixtures/ossie/compliance/).

import {describe, expect, test} from 'bun:test';
import {readFileSync} from 'node:fs';
import * as path from 'node:path';

import {parseOssie} from '../../../src/libts/semantic/ossie_parser';
import {validateOssieSql} from '../../../src/libts/semantic/sql_parser';
import {pinOssie03, withOssie03} from '../ossie03';

pinOssie03('1');

const FIXTURES = path.join(__dirname, 'fixtures', 'ossie', 'compliance');

// The expressions of fixture `name`, as Ossie's grammar tests read them: one
// per line, skipping blank lines and lines that start with '#'.
function expressions(name: string): string[] {
  return readFileSync(path.join(FIXTURES, name), 'utf8')
      .split(/\r?\n/)
      .filter(line => line.trim() && !line.startsWith('#'));
}

const VALID = expressions('valid.txt');
const INVALID = expressions('invalid.txt');

// The lines of valid.txt that the spec's semantic rules refuse as a metric's
// `sql`, each with its refusal: METRIC(...), which the spec reserves, a
// window function without OVER, and a function, CAST type or date part the
// spec does not list. The fixtures hold no such line, as each exercises the
// grammar only, with functions the spec lists.
const SEMANTIC_EXCEPTIONS: ReadonlyMap<string, string> = new Map();

describe("Ossie's compliance/expressions fixtures", () => {
  test('hold the 66 valid and 25 invalid expressions of b8040d4', () => {
    expect(VALID).toHaveLength(66);
    expect(INVALID).toHaveLength(25);
  });

  test.each(VALID)('reads and takes valid %p as a metric sql', sql => {
    for (const flag of ['1', '0']) {
      expect(withOssie03(flag, () => parseOssie(sql))).toHaveProperty('tree');
    }
    const refusal = SEMANTIC_EXCEPTIONS.get(sql);
    expect(validateOssieSql(sql, {isField: false}))
        .toMatchObject(refusal === undefined ? {ok: true} : {error: refusal});
  });

  test.each(INVALID)('refuses invalid %p', sql => {
    for (const flag of ['1', '0']) {
      expect(withOssie03(flag, () => parseOssie(sql))).toHaveProperty('error');
    }
    for (const isField of [true, false]) {
      const checked = validateOssieSql(sql, {isField});
      expect('error' in checked && checked.error)
          .toStartWith(`'sql' is not OSSIE_SQL_2026 (line 1, column `);
    }
  });
});

// Apache Ossie's expression language allows Unicode regular identifiers
// (OssieExpression.g4:253 at apache/ossie#1085) under KCMD_OSSIE_0_3=1, and
// caps every identifier at 128 characters (expression_language.md:88). With
// the flag off, regular identifiers stay ASCII for flag-off parity with main.
describe('spec exceptions and Unicode identifiers (expression_language.md:88, OssieExpression.g4:253)', () => {
  test('takes Unicode regular identifiers under KCMD_OSSIE_0_3=1 and keeps ASCII under KCMD_OSSIE_0_3=0', () => {
    for (const sql of ['café', 'größe', 'número + 1', 'café_total', 'SUM(precio_unitário)']) {
      expect(validateOssieSql(sql, {isField: false})).toMatchObject({ok: true});
      expect(withOssie03('0', () => parseOssie(sql))).toHaveProperty('error');
    }
    for (const sql of ['"café"', '"número" + 1', '"café_total"', 'SUM("precio_unitário")']) {
      expect(validateOssieSql(sql, {isField: false})).toMatchObject({ok: true});
    }
  });

  test('refuses a name of more than 128 characters, which the grammar reads', () => {
    for (const sql of ['n'.repeat(129), `"${'n'.repeat(129)}"`]) {
      expect(parseOssie(sql)).toHaveProperty('tree');
      expect(validateOssieSql(sql, {isField: false})).toEqual({
        error: `'sql' names '${'n'.repeat(20)}...', which is longer than 128 characters; ` +
            `OSSIE_SQL_2026 names take at most 128`,
      });
    }
    expect(validateOssieSql('n'.repeat(128), {isField: false})).toMatchObject({ok: true});
  });
});
