// `kcmd bind --from-catalog` binds the model Knowledge Catalog holds. After a
// govern-style push (the logical model, `--no-deployment`) to Knowledge
// Catalog using V2 aspects, the pulled model must match the local one --
// abstract relationships, `extends`, verbatim names, join direction and metric
// expressions included -- so binding it writes the same flat profile.

import {beforeAll, describe, expect, test} from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'yaml';

import {formatIssues, loadModels} from '../../../src/libts/semantic/loader';
import {loadSqlEngine} from '../../../src/libts/semantic/sql_parser';
import {upsertModelDeployment} from '../../../src/tool/bind';

beforeAll(loadSqlEngine);

const FIXTURES = path.join(__dirname, 'fixtures', 'bind');
const modelText =
    fs.readFileSync(path.join(FIXTURES, 'ps_commercial.yaml'), 'utf8');

describe('upsertModelDeployment', () => {
  test('strips leading // and updates deployments in place', () => {
    const updated = upsertModelDeployment(
        modelText, 'bigquery',
        '//bigquery.googleapis.com/projects/kc-demo-349204/datasets/ps_semantic/propertyGraphs/commercial_graph');
    const parsed = loadModels(updated, {bindingOptional: true}).models[0];
    expect(parsed.deployments).toEqual([{
      name: 'bigquery',
      target:
          'bigquery.googleapis.com/projects/kc-demo-349204/datasets/ps_semantic/propertyGraphs/commercial_graph',
      profile: 'bigquery',
    }]);
  });

  test('vanilla Ossie (0.2.0.dev0): JSON-stringifies custom_extensions[].data and reloads cleanly', () => {
    const vanilla = [
      'version: "0.2.0.dev0"',
      'semantic_model:',
      '  - name: sales',
      '    datasets:',
      '      - name: Order',
      '        source: bigquery.googleapis.com/projects/p/datasets/d/tables/order',
      '        primary_key: [id]',
      '        fields:',
      '          - name: id',
      '            expression: {dialects: [{dialect: ANSI_SQL, expression: id}]}',
      '    custom_extensions:',
      '      - vendor_name: GOOGLE',
      `        data: '{"deployments":[]}'`,
      '',
    ].join('\n');
    const updated = upsertModelDeployment(
        vanilla, 'bigquery',
        'bigquery.googleapis.com/projects/p/datasets/sem/propertyGraphs/g');
    const raw = yaml.parse(updated);
    const data = raw.semantic_model[0].custom_extensions[0].data;
    expect(typeof data).toBe('string');
    const loaded = loadModels(updated, {bindingOptional: true}).models[0];
    expect(loaded.deployments).toEqual([{
      name: 'bigquery',
      target: 'bigquery.googleapis.com/projects/p/datasets/sem/propertyGraphs/g',
      profile: 'bigquery',
    }]);
  });

  test('vanilla Ossie: throws on malformed GOOGLE custom_extensions[].data instead of wiping it', () => {
    const broken = [
      'version: "0.2.0.dev0"',
      'semantic_model:',
      '  - name: sales',
      '    datasets: []',
      '    custom_extensions:',
      '      - vendor_name: GOOGLE',
      `        data: '{not valid json'`,
      '',
    ].join('\n');
    expect(() => upsertModelDeployment(
               broken, 'bigquery',
               'bigquery.googleapis.com/projects/p/datasets/sem/propertyGraphs/g'))
        .toThrow(/GOOGLE custom_extensions\.data is not valid JSON/);
  });
});

describe('load errors name each problem', () => {
  test('one line per issue, naming model and metric', () => {
    let message = '';
    try {
      loadModels(
          'version: 0.2.0.dev0/google\nsemantic_model:\n  - name: m\n    entities: []\n' +
              '    metrics:\n      - name: x\n',
          {bindingOptional: true});
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("model 'm': 'entities' is an empty list");
    expect(message).toContain("metric 'x': 'expression' is missing");
    expect(formatIssues([])).toBe('');
  });
});
