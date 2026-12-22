// End-to-end golden test for the transpile pass: file -> IR -> transpile ->
// BigQuery DDL, with the REAL @polyglot-sql/sdk WASM mechanism.
//
// This is the transpiled counterpart to bigquery.e2e.test.ts. That golden
// (`vendor_dialects.bigquery.golden.sql`) captures the UN-transpiled output --
// each field or metric with only vendor SQL omitted with a warning, because
// the loader left `expression` unset and BigQuery never emits another engine's
// SQL. This one captures what `kcmd import --transpile` produces instead: the
// same model after the pass adds a target `BIGQUERY` entry to `dialects` from
// each node's `importedExpression` (or double-quoted `ANSI_SQL` entry), so the
// DDL carries GoogleSQL. Every expression in the golden was dry-run-validated
// against real BigQuery (see the fixture header).
//
// The engine is bundled (WASM), so this runs everywhere with no external setup.
//
//   Regenerate after an intentional change:
//     UPDATE_GOLDENS=1 bun test ./tests/libts/semantic/transpile.e2e.test.ts
//   then read the diff before committing.

import {describe, expect, test} from 'bun:test';
import * as fs from 'fs';
import * as path from 'path';

import {generatePropertyGraph} from '../../../src/libts/semantic/bigquery';
import {loadModels} from '../../../src/libts/semantic/loader';
import {transpileModel} from '../../../src/libts/semantic/transpile';
import {pinOssie03} from '../ossie03';

pinOssie03('1');

const FIXTURES = path.join(__dirname, 'fixtures');
const FIXTURE = 'vendor_dialects.yaml';
const GOLDEN =
    path.join(FIXTURES, 'vendor_dialects.bigquery.transpiled.golden.sql');

// The full artifact: DDL generated from the transpiled model, then every
// warning as a SQL comment. Mirrors bigquery.e2e's render but inserts the
// transpile pass and drops the loader's warnings that a BigQuery table cannot
// run a vendor text, which the transpile pass makes stale,
// as `kcmd import --transpile` writes the BigQuery SQL the graph reads.
async function render(): Promise<string> {
  const text = fs.readFileSync(path.join(FIXTURES, 'ossie03', FIXTURE), 'utf8');
  const {models, warnings: loadWarnings} = loadModels(text);
  const {model, warnings: transpileWarnings} = await transpileModel(models[0]);
  const {ddl, warnings: genWarnings} = generatePropertyGraph(
      model, {project: 'sqlgen-testing', dataset: 'demo'});

  const keptLoad = loadWarnings.filter(w => !w.includes('table cannot run its'));
  const warnings = [...keptLoad, ...transpileWarnings, ...genWarnings];
  const warnBlock =
      warnings.length ? warnings.map(w => `-- ${w}`).join('\n') : '-- (none)';
  return `${ddl}\n-- warnings --\n${warnBlock}\n`;
}

describe('golden DDL: vendor_dialects transpiled to GoogleSQL', () => {
  test('matches the committed transpiled golden', async () => {
    const actual = await render();
    if (process.env.UPDATE_GOLDENS) {
      fs.writeFileSync(GOLDEN, actual);
      return;
    }
    const expected = fs.readFileSync(GOLDEN, 'utf8');
    expect(actual).toBe(expected);
  });
});
