// Tests of the push flags push refuses, what a model with no deployments
// publishes, the deployments `--deployment` selects and checks, and the
// Spanner metrics rule (src/tool/commands.ts,
// src/libts/semantic/deployment_target.ts).

import {expect, test} from 'bun:test';

import {typedDeployment} from '../../../src/tool/commands';

import {pinOssie03} from '../../libts/ossie03';
import {ansi, boundAt, boundTo, CUSTOMER, err, EXPRESSION_KEY, has, msg, PushRun, refused, scenarios, SPANNER_CUSTOMER, spannerGraph} from './harness';

pinOssie03('1');

// A push that publishes the model file as written, with the profile files
// `profiles` lists, and deploys nothing.
const published = (profiles: string[]|undefined) => ({
  code: 0,
  events: ['preflight', 'apply'],
  check: (r: PushRun) => {
    expect(r.published.entities[0].dataSource).toBe('test-project.d.customer');
    expect(r.published.profiles?.map(p => p.name)).toEqual(profiles);
  },
});

scenarios('the two-phase push path', [
  {
    name: '--no-kc, --profile, --all-profiles, --no-profile and --emit-expressions each fail before any network call, all of them at once each with its own error, as do --no-deployment with --deployment in either order, a bare or empty --deployment and a deployment name the model lacks',
    deployments: ['g1', 'g2'],
    profiles: {x: boundTo('x')},
    ...refused({kc: false}, err(msg.retired['--no-kc'])),
    then: [
      // cac gives a numeric profile name as a number.
      refused({profile: 'x'}, err(msg.retiredProfile('x'))),
      refused({profile: 7 as any}, err(msg.retiredProfile('7'))),
      refused({allProfiles: true}, err(msg.retired['--all-profiles'])),
      refused({profile: false}, err(msg.retired['--no-profile'])),
      refused({emitExpressions: true}, err(msg.retired['--emit-expressions'])),
      {
        flags: {
          profile: false,
          allProfiles: true,
          emitExpressions: true,
          kc: false,
        },
        code: 1,
        errors: [
          msg.retired['--all-profiles'],
          msg.retired['--no-profile'],
          msg.retired['--emit-expressions'],
          msg.retired['--no-kc'],
        ].map(err),
        noNetwork: true,
      },
      refused({deployment: [false, 'g1']}, err(msg.flag.both)),
      refused({deployment: ['g1', false]}, err(msg.flag.both)),
      refused({deployment: [true]}, err(msg.flag.bare)),
      refused({deployment: ['']}, err(msg.flag.bare)),
      refused({deployment: ['nope']}, err(
          "Model 'commerce' has no deployment named 'nope' (available: " +
          'g1, g2).')),
    ],
  },
  {
    name: '--deployment g1 fails before any network call when the unselected ' +
        'g2 has a target in no accepted form, names a profile the model does ' +
        'not declare, or names a profile whose key field is an expression, ' +
        "and with g2 selected that error prints beside another profile's error",
    deployments: ['g1', {name: 'g2', target: 'not-a-target'}],
    profiles: {prod: boundTo('prod')},
    ...refused({deployment: ['g1']}, has(
        "Error: Model 'commerce': deployment 'g2' targets 'not-a-target'")),
    then: [{
      deployments: ['g1', {name: 'g2', profile: 'nope'}],
      ...refused({deployment: ['g1']},
                 err(msg.unknownProfile('g2', 'nope', ['prod']))),
    }, {
      deployments: ['g1', {name: 'g2', profile: 'prod'}],
      profiles: {prod: {entities: {Customer: EXPRESSION_KEY}}},
      ...refused({deployment: ['g1']}, has(
          "key field 'Customer.key' reads 'UPPER(c_key)', which is not one column")),
    }, {
      deployments: [{name: 'g1', profile: 'p1'}, {name: 'g2', profile: 'prod'}],
      profiles: {
        p1: {entities: {Customer: {...CUSTOMER, source: undefined}}},
        prod: {entities: {Customer: EXPRESSION_KEY}},
      },
      flags: {deployment: ['g1', 'g2']},
      code: 1,
      errors: [
        has("profile 'p1': entity 'Customer' has no source"),
        has("uses profile 'prod', under which key field 'Customer.key' reads 'UPPER(c_key)'"),
      ],
      noNetwork: true,
    }],
  },
  {
    name: '--deployment in a scope with no model is refused',
    noModel: true,
    ...refused({deployment: ['nope']},
               err("--deployment names 'nope', but the scope has no model.")),
  },
  {
    // cac gives `true` for an absent flag that has a negated form, and for a
    // bare `--profile`.
    name: 'a model with no deployments list publishes the model file as written, with its profile files, and deploys nothing, with no flags, profile: true or deployment: true, beside a sibling profile file or none, and --force only adds a warning that it has no effect',
    profiles: {prod: boundTo('prod')},
    ...published(['prod']),
    then: [
      {flags: {profile: true, deployment: true}, ...published(['prod'])},
      {profiles: {}, ...published(undefined)},
      {
        flags: {force: true},
        ...published(['prod']),
        warnings: ['Warning: --force has no effect.'],
      },
    ],
  },
  {
    name: 'a Spanner deployment that names no profile is refused when the model has metrics, after the table check, also when the push leaves it out, and deploys when it has none, and one under a profile whose metrics_exclude is "*" deploys',
    deployments: [{name: 'sp', target: spannerGraph('g')}],
    entities: [{...CUSTOMER, source: SPANNER_CUSTOMER}],
    metrics: [{
      name: 'customers',
      entity: 'Customer',
      expression: ansi('COUNT(Customer.key)'),
    }],
    code: 1,
    errors: [err(msg.spannerMetrics('sp'))],
    called: {preflight: 0},
    nothingWritten: true,
    then: [{
      flags: {deployment: false},
      code: 1, errors: [err(msg.spannerMetrics('sp'))], nothingWritten: true,
    }, {
      deployments: [
        {name: 'sp', target: spannerGraph('g')},
        {name: 'sp2', target: spannerGraph('g2'), profile: 'ops'},
      ],
      profiles: {ops: {...boundAt(SPANNER_CUSTOMER), metrics_exclude: '*'}},
      flags: {deployment: ['sp2']},
      code: 1, errors: [err(msg.spannerMetrics('sp'))], nothingWritten: true,
    }, {
      entities: [CUSTOMER, {...CUSTOMER, name: 'Orders'}],
      code: 1,
      errors: [
        has("but the model file binds entities 'Customer' and 'Orders'"),
      ],
    }, {
      metrics: undefined,
      code: 0,
      events: ['preflight', 'apply', 'deploy sp'],
    }, {
      deployments: [{name: 'sp', target: spannerGraph('g'), profile: 'ops'}],
      entities: [CUSTOMER],
      profiles: {ops: {...boundAt(SPANNER_CUSTOMER), metrics_exclude: '*'}},
      code: 0,
      events: ['preflight', 'apply', 'deploy sp'],
    }],
  },
], {code: 0});

// Each row gives the command line and the option push gets.
test.each([
  [['--deployment'], [true]],
  [['--deployment', '--validate-only'], [true]],
  [['--deployment', ''], ['']],
  [['--deployment=a,b'], ['a,b']],
  [['--deployment', 'a', '--deployment', 'b'], ['a', 'b']],
  [['--', '--deployment', 'a'], true],
  [['--deployment', 'g1', '--no-deployment'], ['g1', false]],
  [['-no-deployment'], false],
])('typedDeployment(%p)', (args, expected) =>
    expect(typedDeployment(args)).toEqual(expected));
