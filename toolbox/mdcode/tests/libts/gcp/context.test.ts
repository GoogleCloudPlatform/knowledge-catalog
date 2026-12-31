// What ApiContext reads from gcloud, and when. A stub stands in for the gcloud
// commands, so no test needs gcloud or credentials.

import {afterEach, beforeEach, describe, expect, spyOn, test} from 'bun:test';
import * as cp from 'child_process';

import {ApiContext} from '../../../src/libts/gcp/context';

const PROJECT = 'config get-value project';
const REGION = 'config get-value compute/region';
const TOKEN = 'print-access-token';

describe('ApiContext.default', () => {
  let values: Record<string, string>;
  let ran: string[];
  let exec: ReturnType<typeof spyOn>;

  beforeEach(() => {
    values = {[PROJECT]: 'my-project', [REGION]: 'us-west1', [TOKEN]: 'token-1'};
    ran = [];
    exec = spyOn(cp, 'execSync').mockImplementation(((command: string) => {
      const key = Object.keys(values).find(k => command.endsWith(k))!;
      ran.push(key);
      return Buffer.from(`${values[key]}\n`);
    }) as any);
  });

  afterEach(() => exec.mockRestore());

  test('needs only a token when no project or region is set', () => {
    values[PROJECT] = values[REGION] = '';
    expect(ApiContext.default().token).toBe('token-1');
    expect(ran).toEqual([TOKEN]);
  });

  test('reads the project and region once, when first used', () => {
    const ctx = ApiContext.default();
    expect([ctx.project, ctx.project]).toEqual(['my-project', 'my-project']);
    expect([ctx.location, ctx.location]).toEqual(['us-west1', 'us-west1']);
    expect(ran).toEqual([TOKEN, PROJECT, REGION]);
  });

  test('names the missing value and the command that sets it', () => {
    values[PROJECT] = values[REGION] = '';
    const ctx = ApiContext.default();
    expect(() => ctx.project).toThrow('gcloud config set project <project-id>');
    expect(() => ctx.location)
        .toThrow('gcloud config set compute/region <region>');
    values[TOKEN] = '';
    expect(() => ApiContext.default())
        .toThrow('gcloud auth application-default login');
  });

  test('refresh keeps the old token when gcloud returns none', () => {
    const ctx = ApiContext.default();
    values[TOKEN] = '';
    expect(() => ctx.refresh()).toThrow('no access token');
    expect(ctx.token).toBe('token-1');
    values[TOKEN] = 'token-2';
    ctx.refresh();
    expect(ctx.token).toBe('token-2');
  });

  test('given values are used without gcloud', () => {
    const ctx = new ApiContext('p', 'us', 't');
    expect([ctx.project, ctx.location, ctx.token]).toEqual(['p', 'us', 't']);
    expect(ran).toEqual([]);
  });
});
