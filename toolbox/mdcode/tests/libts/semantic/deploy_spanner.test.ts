// Tests for the semantic-model Spanner deploy leg
// (src/libts/semantic/deploy_spanner.ts).
//
// `spannerGraphTargets` is exercised as a pure function; `deploySpanner` is
// exercised end to end over a fixture (loader -> IR -> generator -> target),
// with the Spanner client stubbed so no network call is made.

import {describe, expect, spyOn, test} from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {ApiContext} from '../../../src/libts/gcp/context';
import * as spannerClient from '../../../src/libts/gcp/spanner';
import {deploySpanner} from '../../../src/libts/semantic/deploy_spanner';
import {spannerGraphTargets} from '../../../src/libts/semantic/deployment_target';
import {SemanticModel} from '../../../src/libts/semantic/ir';
import {loadSemanticModels} from '../../../src/libts/semantic/loader';
import {pinOssie03} from '../ossie03';

pinOssie03('1');

const CTX = new ApiContext('test-project', 'us', 'test-token');

function models(docs: {name: string; text: string}[]) {
  const r = loadSemanticModels(docs);
  if (r.error) throw new Error(r.error);
  return r.models;
}

const FIXTURES = path.join(__dirname, 'fixtures');

const SPANNER_URI =
    'spanner.googleapis.com/projects/demo/instances/prod/databases/commerce/graphs/sales_graph';
const BQ_URI =
    'bigquery.googleapis.com/projects/demo/datasets/sales/propertyGraphs/sales_graph';

const OSSIE = fs.readFileSync(
    path.join(FIXTURES, 'ossie03', 'sales_spanner_graph_target.yaml'), 'utf8');

function modelWithDeployments(...targets: string[]): SemanticModel {
  return {
    version: '0.3.0.dev0/google',
    name: 'm',
    entities: [],
    relationships: [],
    metrics: [],
    deployments: targets.map((target, i) => ({name: `d_${i}`, target})),
  };
}


describe('spannerGraphTargets', () => {
  test('parses a Spanner Graph deployment target', () => {
    const {targets, malformed} =
        spannerGraphTargets(modelWithDeployments(SPANNER_URI));
    expect(targets).toEqual([
      {
        project: 'demo',
        instance: 'prod',
        database: 'commerce',
        graphName: 'sales_graph',
        uri: SPANNER_URI,
      },
    ]);
    expect(malformed).toEqual([]);
  });

  test('a BigQuery target is not a Spanner target, and not malformed', () => {
    // A BigQuery URI is a recognized destination, just not a Spanner one, so it
    // is neither returned as a Spanner target nor flagged as a typo.
    const {targets, malformed} =
        spannerGraphTargets(modelWithDeployments(BQ_URI));
    expect(targets).toEqual([]);
    expect(malformed).toEqual([]);
  });

  // Same for the other recognized destination. An AlloyDB target is a store to
  // run against rather than a graph to deploy, so the Spanner leg passes over
  // it -- and it is not a typo, so it must not be reported as one either.
  test('an AlloyDB target is not a Spanner target, and not malformed', () => {
    const pg =
        'alloydb.googleapis.com/projects/p/locations/us-central1/clusters/c/databases/d';
    const {targets, malformed} = spannerGraphTargets(modelWithDeployments(pg));
    expect(targets).toEqual([]);
    expect(malformed).toEqual([]);
  });

  test('an unsupported target is collected as malformed', () => {
    const bad = 'cloudsql.googleapis.com/projects/p/whatever';
    const {targets, malformed} = spannerGraphTargets(modelWithDeployments(bad));
    expect(targets).toEqual([]);
    expect(malformed).toEqual([bad]);
  });

  test('rejects a graph name with an injection character', () => {
    const evil =
        'spanner.googleapis.com/projects/demo/instances/prod/databases/commerce/graphs/g`;DROP';
    const {targets, malformed} =
        spannerGraphTargets(modelWithDeployments(evil));
    expect(targets).toEqual([]);
    expect(malformed).toEqual([evil]);
  });
});


describe('deploySpanner', () => {
  test('validateOnly returns the DDL without calling Spanner', async () => {
    const ddlSpy =
        spyOn(spannerClient.SpannerClient.prototype, 'updateDatabaseDdl');
    try {
      const res = await deploySpanner(
          models([{name: 'sales', text: OSSIE}]), CTX, {validateOnly: true});
      expect(res.success).toBe(true);
      expect(res.deployed).toBe(0);
      expect(ddlSpy).not.toHaveBeenCalled();

      const ddl = res.ddl.join('\n');
      expect(ddl).toContain('CREATE OR REPLACE PROPERTY GRAPH sales_graph');
      // The node table is the last segment of the source.
      expect(ddl).toContain('Orders AS orders');
      // The metric is dropped (Spanner has no MEASURE).
      expect(res.warnings.some(w => w.includes('total_revenue'))).toBe(true);
    } finally {
      ddlSpy.mockRestore();
    }
  });

  test(
      'applies the DDL to the target database and polls to completion',
      async () => {
        const ddlSpy =
            spyOn(spannerClient.SpannerClient.prototype, 'updateDatabaseDdl')
                .mockImplementation(async () => ({
                                      status: 200,
                                      result: {name: 'op-1', done: false},
                                    }));
        const opSpy =
            spyOn(spannerClient.SpannerClient.prototype, 'getOperation')
                .mockImplementation(
                    async () => ({status: 200, result: {done: true}}));
        try {
          const res = await deploySpanner(
              models([{name: 'sales', text: OSSIE}]), CTX, {pollBackoffMs: 0});
          expect(res.success).toBe(true);
          expect(res.deployed).toBe(1);
          expect(ddlSpy).toHaveBeenCalledTimes(1);

          // updateDatabaseDdl(project, instance, database, statements) -- the
          // coords come from the deployment-target URI.
          const [project, instance, database, statements] =
              ddlSpy.mock.calls[0];
          expect(project).toBe('demo');
          expect(instance).toBe('prod');
          expect(database).toBe('commerce');
          expect(statements[0])
              .toContain('CREATE OR REPLACE PROPERTY GRAPH sales_graph');
          // Spanner's updateDatabaseDdl rejects a statement ending in ';'
          // (verified live); the leg strips the generator's trailing semicolon
          // for the wire, but the returned/printed DDL keeps it for
          // readability.
          expect(statements[0].trimEnd().endsWith(';')).toBe(false);
          expect(res.ddl[0].trimEnd().endsWith(';')).toBe(true);

          // The returned operation was polled by name until done.
          expect(opSpy).toHaveBeenCalledTimes(1);
          expect(opSpy.mock.calls[0][0]).toBe('op-1');
        } finally {
          ddlSpy.mockRestore();
          opSpy.mockRestore();
        }
      });

  // Spanner escapes the quotes and line breaks of `message`, and gives the
  // text as written in a LocalizedMessage detail.
  test.each([
    [{code: 3, message: 'bad DDL'}, 'bad DDL'],
    [{
      code: 3,
      message: "The declaration of \\'code\\' conflicts\\n  ^",
      details: [{
        '@type': 'type.googleapis.com/google.rpc.LocalizedMessage',
        locale: 'en-US',
        message: "The declaration of 'code' conflicts\n  ^",
      }],
    }, "The declaration of 'code' conflicts\n  ^"],
  ])('a completed operation carrying an error fails the deploy',
     async (error, text) => {
    const ddlSpy =
        spyOn(spannerClient.SpannerClient.prototype, 'updateDatabaseDdl')
            .mockImplementation(async () => ({
                                  status: 200,
                                  result: {name: 'op-1', done: true, error},
                                }));
    try {
      const res = await deploySpanner(
          models([{name: 'sales', text: OSSIE}]), CTX, {pollBackoffMs: 0});
      expect(res.success).toBe(false);
      expect(res.details).toBe(`Failed to deploy 'sales_graph': ${text}`);
      expect(res.deployed).toBe(0);
    } finally {
      ddlSpy.mockRestore();
    }
  });

  test(
      'an operation that never completes fails after exhausting polls',
      async () => {
        const ddlSpy =
            spyOn(spannerClient.SpannerClient.prototype, 'updateDatabaseDdl')
                .mockImplementation(async () => ({
                                      status: 200,
                                      result: {name: 'op-1', done: false},
                                    }));
        const opSpy =
            spyOn(spannerClient.SpannerClient.prototype, 'getOperation')
                .mockImplementation(
                    async () => ({status: 200, result: {done: false}}));
        try {
          const res = await deploySpanner(
              models([{name: 'sales', text: OSSIE}]), CTX,
              {pollBackoffMs: 0, maxOperationPolls: 3});
          expect(res.success).toBe(false);
          expect(res.details).toContain('did not complete after 3 polls');
        } finally {
          ddlSpy.mockRestore();
          opSpy.mockRestore();
        }
      });

  // A BigQuery-only model handed to the Spanner leg has nothing to deploy, and
  // a target that does not parse is named with the form to write; commands.ts
  // routes such models away, so this is the direct-call guard.
  test('a model with no Spanner target, or one that does not parse, fails clearly', async () => {
    const bqDoc = fs.readFileSync(
        path.join(FIXTURES, 'ossie03', 'sales_bq_graph_target.yaml'), 'utf8');
    const typo = 'spanner.googleapis.com/projects/demo/instance/i/databases/d/graphs/g';
    for (const [text, details] of [
      [bqDoc, 'no Spanner Graph deployment target'],
      [bqDoc.replace(/target: \S+/, `target: ${typo}`),
       `could not be parsed: ${typo}. Expected spanner.googleapis.com/` +
           `projects/<p>/instances/<i>/databases/<db>/graphs/<g>.`],
    ]) {
      const res = await deploySpanner(
          models([{name: 'sales', text}]), CTX, {validateOnly: true});
      expect(res.success).toBe(false);
      expect(res.details).toContain(details);
    }
  });
});
