import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { cheapestFirst, fastestFirst, laneCount, laneLimits, openReasons, sampleSettled, indexCoverage, assessTrial, planInThread, settleInThread, sharePlans, staffLanes, timedRound, unanswered, withoutMutations, workerStarts } from '../src/standard-plan.mjs';

type Entry = { id: string; cost: number };

const rows = readFileSync(new URL('../verification/pict/session-plan.tsv', import.meta.url), 'utf8')
  .trim().split('\n').slice(1).map(line => line.trim().split('\t'));

for (const [activation, coverage, result] of rows) {
  test(`session plan: ${activation} ${coverage} ${result}`, () => {
    const tests = new Map<string, any>([['baseline', { id: 'baseline' }]]);
    const id = 'mutant';
    const testId = coverage === 'Unknown' ? 'unmapped' : 'baseline';
    const records = [{ coverage: {
      static: activation === 'Static' ? { [id]: 2 } : {},
      perTest: activation === 'Runtime' ? { [testId]: { [id]: 3 } } : {},
    } }];
    const plan = indexCoverage(records, tests)(id);
    assert.equal(plan.staticActivation, activation === 'Static' || activation === 'Runtime' && coverage === 'Unknown');
    assert.equal(plan.hits, { Static: 2, Runtime: 3, Missing: 0 }[activation]);
    if (activation === 'Missing') return;
    const trial: any = { records: [{ hits: result === 'Timeout' ? 301 : result === 'Error' ? 0 : 1 }], snapshot: {
      reason: result === 'Passed' ? 'passed' : 'failed',
      errors: result === 'Error' ? ['bad environment'] : [],
      tests: [{ id: 'baseline', status: result === 'Failed' ? 'failed' : 'passed' }],
    } };
    const assessed = assessTrial(trial, tests, plan.hits * 100);
    assert.equal(assessed.status, { Passed: 'survived', Failed: 'killed', Timeout: 'timeout', Error: 'error' }[result]);
  });
}

test('a replay with missing expected tests or missing activation is unstable', () => {
  const snapshot: any = { reason: 'passed', errors: [], tests: [{ id: 'test', status: 'passed' }] };
  assert.equal(assessTrial({ snapshot, records: [{ hits: 1 }] }, new Map<string, any>([['another', {}]]), 100).status, 'unstable');
  assert.equal(assessTrial({ snapshot, records: [] }, new Map<string, any>([['test', {}]]), 100).status, 'unstable');
});

const inWorkerRows = readFileSync(new URL('../verification/pict/in-worker-trials.tsv', import.meta.url), 'utf8')
  .trim().split('\n').slice(1).map(line => line.trim().split('\t'));
const names = new Map([['t1', { id: 't1', name: 'first', file: 'a.test.ts', project: '' }], ['t2', { id: 't2', name: 'second', file: 'b.test.ts', project: '' }]]);
const answer = (module, kind, test) => ({
  Killed: [{ module, id: 'm', expected: 1, passed: 0, failed: [test], errors: [], timeout: false, unhandled: 0, hits: 1 }],
  Survived: [{ module, id: 'm', expected: 1, passed: 1, failed: [], errors: [], timeout: false, unhandled: 0, hits: 1 }],
  Timeout: [{ module, id: 'm', expected: 1, passed: 0, failed: [test], errors: [], timeout: false, unhandled: 0, hits: 101 }],
  Stuck: [{ module, id: 'm', stuck: true }],
  Open: [{ module, id: 'm', expected: 1, passed: 1, failed: [], errors: [], timeout: false, unhandled: 1, hits: 1 }],
  Missing: [{ module, stop: 'm', reason: 'control' }],
  None: [],
}[kind]);

for (const [files, first, second] of inWorkerRows) {
  test(`in-worker verdict: ${files} ${first} ${second}`, () => {
    const entry = { id: 'm', hits: 1, hitLimit: 100, static: false, total: 1, tests: ['t'] };
    const plans = { a: [entry], ...(files === 'Two' ? { b: [entry] } : {}) };
    const settled = settleInThread(plans, [...answer('a', first, 't1'), ...answer('b', second, 't2')], names);
    const parts = [first, second].filter(part => part !== 'None');
    const expected = parts.includes('Killed') ? 'killed'
      : parts.some(part => part === 'Timeout' || part === 'Stuck') ? 'timeout'
        : parts.some(part => part === 'Open' || part === 'Missing') ? undefined : 'survived';
    assert.equal(settled.get('m')?.status, expected);
    if (expected === 'killed') {
      assert.deepEqual(settled.get('m').tests.map(killer => killer.name),
        [first === 'Killed' ? 'first' : null, second === 'Killed' ? 'second' : null].filter(Boolean));
    }
    if (parts.includes('Stuck') && expected === 'timeout') assert.equal(settled.get('m').statusReason, 'The worker stopped answering');
  });
}

test('an in-worker answer without activation, with a suite error or with a missing test is left for a fresh run', () => {
  const plans = { a: [{ id: 'm', hits: 2, hitLimit: 200, static: false, total: 2, tests: ['t1', 't2'] }] };
  const event = { module: 'a', id: 'm', expected: 2, passed: 2, failed: [], errors: [], timeout: false, unhandled: 0, hits: 2 };
  assert.equal(settleInThread(plans, [event], names).get('m').status, 'survived');
  // `foreign` counts tests the baseline did not run for this entry, and `missing` the ones no longer registered.
  for (const change of [{ hits: 0 }, { errors: ['afterAll failed'] }, { passed: 1 }, { hits: 0, failed: ['t1'], passed: 0 },
    { foreign: 1 }, { foreign: 1, failed: ['t1'], passed: 1 }, { missing: 1, failed: ['t1'], passed: 0 }]) {
    assert.equal(settleInThread(plans, [{ ...event, ...change }], names).has('m'), false, JSON.stringify(change));
  }
  assert.deepEqual(settleInThread(plans, [{ ...event, passed: 0, failed: ['t1'], timeout: true }], names).get('m'),
    { status: 'timeout', statusReason: 'Vitest test timeout' });
  assert.deepEqual(settleInThread(plans, [{ ...event, passed: 0, failed: ['t1'], hits: 201 }], names).get('m'),
    { status: 'timeout', statusReason: 'Mutation hit limit reached' });
});

test('the in-worker plan gives each test file its own hits, tests and activation', () => {
  const tests = new Map([
    ['a1', { id: 'a1', project: '', file: 'a.test.ts' }], ['a2', { id: 'a2', project: '', file: 'a.test.ts' }],
    ['b1', { id: 'b1', project: '', file: 'b.test.ts' }],
  ]);
  const records = [
    { modules: [['', '/w/a.test.ts']], coverage: { static: { s: 1 }, perTest: { a1: { m: 2, s: 1 }, a2: { m: 1 } } } },
    { modules: [['', '/w/b.test.ts']], coverage: { static: {}, perTest: { b1: { m: 4, s: 2 } } } },
  ];
  const pending = ['m', 's', 'n'].map(id => ({ mutant: { id }, plan: indexCoverage(records, tests)(id) }));
  const timing = { tests: { a1: 5, a2: 7, b1: 40 }, collection: { '["","/w/a.test.ts"]': 100, '["","/w/b.test.ts"]': 10 } };
  const plans = planInThread(records, tests, pending, '/w', timing);
  // Without timing every entry costs nothing and keeps its place.
  assert.ok((Object.values(planInThread(records, tests, pending, '/w')) as any[]).flat().every((plan: any) => plan.cost === 0));
  assert.deepEqual(plans, {
    '["","/w/a.test.ts"]': [
      { id: 'm', hits: 3, hitLimit: 700, static: false, cost: 112, tests: ['a1', 'a2'] },
      // Active while the file loads, so all its tests run.
      { id: 's', hits: 2, hitLimit: 400, static: true, cost: 112, tests: ['a1', 'a2'] },
    ],
    '["","/w/b.test.ts"]': [
      { id: 'm', hits: 4, hitLimit: 700, static: false, cost: 50, tests: ['b1'] },
      // Reached only inside a test here, although another test file reaches it while loading.
      { id: 's', hits: 2, hitLimit: 400, static: false, cost: 50, tests: ['b1'] },
    ],
  });
  // Coverage that does not come as one record per test file cannot be split.
  assert.equal(planInThread([{ modules: [['', '/w/a.test.ts'], ['', '/w/b.test.ts']], coverage: {} }], tests, pending, '/w'), null);
  assert.equal(planInThread([records[0], records[0]], tests, pending, '/w'), null);
});

test('shares cut the long test files across the lanes and keep each planned entry once', () => {
  const plans: any = { a: Array.from({ length: 7 }, (_, id) => ({ id })), b: [{ id: 7 }, { id: 8 }], c: [{ id: 9 }] };
  for (const count of [1, 2, 3, 4, 10, 40]) {
    const shares = sharePlans(plans, count);
    assert.equal(shares.length, Math.min(count, 7));
    const seen = shares.flatMap(share => Object.entries(share).flatMap(([module, list]: [string, any]) => list.map((plan: any) => `${module}:${plan.id}`)));
    assert.deepEqual(seen.sort(), ['a:0', 'a:1', 'a:2', 'a:3', 'a:4', 'a:5', 'a:6', 'b:7', 'b:8', 'c:9']);
    // The longest file is spread evenly; a file with a single entry stays in the first lane.
    const perLane = shares.map(share => share.a?.length ?? 0);
    assert.ok(Math.max(...perLane) - Math.min(...perLane) <= 1, JSON.stringify(perLane));
    assert.deepEqual(shares[0].c, [{ id: 9 }]);
  }
  assert.deepEqual(sharePlans({}, 4), []);
});

test('in-worker settling at its edges: hit limit, unknown killers, mixed timeouts and projects', () => {
  const entry = { id: 'm', hits: 1, hitLimit: 100, static: false, total: 1, tests: ['t1'] };
  const event = { module: 'a', id: 'm', expected: 1, passed: 0, failed: ['t1'], errors: [], timeout: false, unhandled: 0, hits: 100 };
  // Exactly the hit limit is still an ordinary run.
  assert.equal(settleInThread({ a: [entry] }, [event], names).get('m').status, 'killed');
  assert.equal(settleInThread({ a: [entry] }, [{ ...event, hits: 101 }], names).get('m').status, 'timeout');
  // A failing test the baseline did not list is left out of the killers.
  assert.deepEqual(settleInThread({ a: [entry] }, [{ ...event, failed: ['t1', 'unlisted'] }], names).get('m').tests.map(killer => killer.id), ['t1']);
  // One file at the hit limit and another at the test timeout: the test timeout is the reason given.
  const mixed = settleInThread({ a: [entry], b: [entry] },
    [{ ...event, hits: 101 }, { ...event, module: 'b', timeout: true, hits: 1 }], names);
  assert.deepEqual(mixed.get('m'), { status: 'timeout', statusReason: 'Vitest test timeout' });
  // Two projects run the same test file: each keeps its own tests.
  const tests = new Map([['p1', { id: 'p1', project: 'node', file: 'a.test.ts' }], ['p2', { id: 'p2', project: 'edge', file: 'a.test.ts' }]]);
  const records = [
    { modules: [['node', '/w/a.test.ts']], coverage: { static: {}, perTest: { p1: { m: 1 } } } },
    { modules: [['edge', '/w/a.test.ts']], coverage: { static: {}, perTest: { p2: { m: 1 } } } },
  ];
  const plans = planInThread(records, tests, [{ mutant: { id: 'm' }, plan: indexCoverage(records, tests)('m') }], '/w');
  assert.deepEqual(Object.values(plans).map(([plan]) => plan.tests), [['p1'], ['p2']]);
});

test('shares follow the estimated cost, and the cheapest test file takes each mutation first', () => {
  const plans = {
    slow: [{ id: 'x', cost: 90 }, { id: 'y', cost: 90 }, { id: 'only-slow', cost: 90 }],
    fast: [{ id: 'x', cost: 10 }, { id: 'y', cost: 10 }, { id: 'z', cost: 10 }],
    even: [{ id: 'z', cost: 10 }],
  };
  // Within a file the cut follows cost: one expensive entry weighs as much as the cheap ones together.
  const uneven = sharePlans({ a: [{ id: 1, cost: 300 }, { id: 2, cost: 100 }, { id: 3, cost: 100 }, { id: 4, cost: 100 }] } as any, 2);
  assert.deepEqual(uneven.map(share => share.a.map(plan => plan.id)), [[1], [2, 3, 4]]);
  const { first, rest } = cheapestFirst(plans);
  assert.deepEqual(first, { slow: [plans.slow[2]], fast: plans.fast });
  // On equal cost the first test file listed keeps the mutation.
  assert.deepEqual(rest, { slow: [plans.slow[0], plans.slow[1]], even: plans.even });
  assert.deepEqual(withoutMutations(rest, new Set(['x', 'z'])), { slow: [plans.slow[1]] });
  assert.deepEqual(withoutMutations(rest, new Set()), rest);
  assert.deepEqual(cheapestFirst({}), { first: {}, rest: {} });
});

test('a run hands back what it did not answer, except in test files that stopped', () => {
  const plans: any = { a: [{ id: 1 }, { id: 2 }, { id: 3 }], b: [{ id: 1 }, { id: 4 }], c: [{ id: 5 }] };
  const events: any[] = [
    { module: 'a', start: 1 }, { module: 'a', id: 1, failed: [], hits: 1 }, { module: 'a', start: 2 }, { module: 'a', yielded: true },
    { module: 'b', id: 1, stuckControl: true }, { module: 'c', stop: 5, reason: 'control' },
  ];
  assert.deepEqual(unanswered(plans, events), { a: [{ id: 2 }, { id: 3 }], b: [{ id: 4 }] });
  // With restarts allowed a stopped test file comes back without the mutation it stopped at, a limited number of times.
  const twice: any = { c: [{ id: 5 }, { id: 6 }, { id: 7 }] };
  assert.deepEqual(unanswered(twice, [{ module: 'c', stop: 5 }] as any, 1), { c: [{ id: 6 }, { id: 7 }] });
  assert.deepEqual(unanswered(twice, [{ module: 'c', stop: 5 }, { module: 'c', stop: 6 }] as any, 1), {});
  assert.deepEqual(unanswered(twice, [{ module: 'c', stop: 5 }, { module: 'c', stop: 6 }] as any, 2), { c: [{ id: 7 }] });
  assert.deepEqual(unanswered(plans, []), plans);
  assert.deepEqual(unanswered({ a: [{ id: 1 }] } as any, [{ module: 'a', id: 1, stuck: true }] as any), {});
  // A control run that hung leaves its mutation for a fresh run, and no other answer replaces it.
  const entry = { id: 'm', hits: 1, hitLimit: 100, static: false, tests: ['t1'] };
  assert.equal(settleInThread({ a: [entry] }, [{ module: 'a', id: 'm', stuckControl: true }], names).has('m'), false);
});

test('each mutation left for a fresh run carries the reason, and a sample of settled ones is evenly spaced', () => {
  const entry = id => ({ id, hits: 1, hitLimit: 100, static: false, tests: ['t1'] });
  const ok = { expected: 1, passed: 1, failed: [], errors: [], timeout: false, unhandled: 0, hits: 1 };
  const plans = { a: ['ok', 'late', 'outside', 'changed', 'silent', 'hung', 'stuck', 'differs', 'after'].map(entry), b: [entry('lost')] };
  const events = [
    { module: 'a', id: 'ok', ...ok }, { module: 'a', id: 'late', ...ok, unhandled: 1 }, { module: 'a', id: 'outside', ...ok, errors: ['afterAll'] },
    { module: 'a', id: 'changed', ...ok, missing: 1 }, { module: 'a', id: 'silent', ...ok, hits: 0 }, { module: 'a', id: 'hung', stuckControl: true },
    { module: 'a', id: 'stuck', stuck: true }, { module: 'a', stop: 'differs', reason: 'control' },
  ];
  assert.deepEqual(Object.fromEntries(openReasons(plans, events)), { late: 'unhandled-error', outside: 'error-outside-tests', changed: 'tests-changed',
    silent: 'inconclusive', hung: 'control-hung', differs: 'control-differs', after: 'worker-stopped', lost: 'not-answered' });
  assert.deepEqual(sampleSettled(['a', 'b', 'c', 'd', 'e', 'f', 'g'], 3), ['a', 'c', 'e']);
  assert.deepEqual(sampleSettled(['a', 'b'], 5), ['a', 'b']);
  assert.deepEqual(sampleSettled(['a', 'b'], 0), []);
  assert.deepEqual(sampleSettled([], 3), []);
});

// Every Vitest instance in a session runs the project's globalSetup and numbers its workers from VITEST_POOL_ID=1,
// and all of them share the copy's TMT_WORKER_INDEX and --worker-env values.
for (const concurrency of [1, 2, 4]) {
  for (const isolatedTrials of [false, true]) {
    for (const sharedResources of [false, true]) {
      test(`lane limits: concurrency ${concurrency}, isolated trials ${isolatedTrials}, shared resources ${sharedResources}`, () => {
        const limits = laneLimits({ concurrency, isolatedTrials, sharedResources });
        assert.equal(limits.trialLanes, sharedResources ? 1 : concurrency);
        assert.equal(limits.freshLanes, !sharedResources && !isolatedTrials && concurrency > 1 ? concurrency : 1);
        assert.equal(limits.oneInstanceAtATime, sharedResources);
      });
    }
  }
}

test('lane limits: concurrency defaults to one', () => {
  assert.deepEqual(laneLimits({}), { trialLanes: 1, freshLanes: 1, oneInstanceAtATime: false });
});

const load = (work: number, startMs = 0, entries = 100) => ({ work, startMs, entries });
const wide = (count: number, work: number, startMs: number) => Array.from({ length: count }, () => load(work, startMs));

test('a further lane opens only where it finishes the test files sooner', () => {
  const lanes = (files: ReturnType<typeof load>[], maxLanes = 8, workers = 8) => laneCount(files, { maxLanes, workers });
  // One long file: a lane for every six seconds, up to the limit and to the number of its entries.
  assert.equal(lanes([]), 1);
  assert.equal(lanes([load(0)]), 1);
  assert.equal(lanes([load(6_000)]), 1);
  assert.equal(lanes([load(6_001)]), 2);
  assert.equal(lanes([load(18_000)]), 3);
  assert.equal(lanes([load(90_000)]), 8);
  assert.equal(lanes([load(90_000)], 1), 1);
  assert.equal(lanes([load(90_000, 0, 3)]), 3);
  assert.equal(lanes([load(90_000, 0, 1)]), 1);
  // valibot: 210 test files with a jsdom each fill the workers whatever the longest one takes.
  assert.equal(lanes([load(15_000, 800), ...wide(209, 300, 800)], 4, 4), 1);
  // Files without a costly start fill them too when there is enough to run in them.
  assert.equal(lanes([load(15_000), ...wide(209, 1_000, 0)], 4, 4), 1);
  // Each part of a cut file starts a worker of its own: with two long files, four starts instead of two.
  assert.equal(lanes([load(12_000, 13_000), load(12_000, 13_000)], 2, 3), 1);
  assert.equal(lanes([load(12_000, 11_000), load(12_000, 11_000)], 2, 4), 2);
  // Four parts on three workers: one of them would run two parts after each other.
  assert.equal(lanes([load(12_000, 11_000), load(12_000, 11_000)], 2, 3), 1);
  // A few short files beside the long one do not.
  assert.equal(lanes([load(15_000, 800), ...wide(3, 300, 800)], 4, 4), 3);
  assert.equal(lanes([load(15_000, 100), ...wide(20, 100, 100)], 4, 4), 3);
});

test('property: more lanes than one never leave the workers with more than they can run beside the longest file', () => {
  let seed = 7;
  const random = (limit: number) => (seed = (seed * 48_271) % 2_147_483_647) % limit;
  let several = 0;
  for (let round = 0; round < 2_000; round++) {
    const workers = 1 + random(8);
    const files = Array.from({ length: 1 + random(60) }, () => load(random(10) ? random(2_000) : random(60_000), random(1_500), 1 + random(50)));
    const lanes = laneCount(files, { maxLanes: workers, workers });
    assert.ok(lanes >= 1 && lanes <= workers);
    if (lanes === 1) continue;
    several++;
    const slowest = Math.max(...files.map(({ work, startMs }) => work + startMs));
    const busy = files.reduce((sum, { work, startMs }) => sum + work + startMs, 0) / workers;
    assert.ok(slowest > busy, JSON.stringify({ files, workers, lanes }));
  }
  assert.ok(several > 100, String(several));
});

test('lanes divide the workers by what is left to run in them', () => {
  const staff = (lanes: Array<[load: number, files: number]>, workers: number) => staffLanes(lanes.map(([work, files]) => ({ load: work, files })), workers);
  assert.deepEqual(staff([], 4), []);
  assert.deepEqual(staff([[10, 3]], 1), [1]);
  // A lane gets no more workers than it has test files, however many are free.
  assert.deepEqual(staff([[10, 3]], 8), [3]);
  assert.deepEqual(staff([[100, 1], [10, 2]], 8), [1, 2]);
  // What is free goes to the lane whose workers have the most to run; on a tie to the first.
  assert.deepEqual(staff([[90, 9], [30, 9]], 4), [3, 1]);
  assert.deepEqual(staff([[30, 9], [90, 9]], 4), [1, 3]);
  assert.deepEqual(staff([[30, 9], [30, 9]], 3), [2, 1]);
  // Workers that a lane already has share its load.
  assert.deepEqual(staff([[40, 9], [90, 9]], 5), [2, 3]);
  assert.deepEqual(staff([[90, 9], [40, 9]], 5), [3, 2]);
  // Each lane needs a worker, so more lanes than workers cannot be staffed.
  assert.throws(() => staff([[1, 1], [1, 1]], 1), /2 lanes cannot share 1 worker$/);
  assert.throws(() => staff([[1, 1], [1, 1], [1, 1]], 2), /3 lanes cannot share 2 workers$/);
});

test('property: the lanes of a round never start more workers together than --concurrency allows', () => {
  let seed = 11;
  const random = (limit: number) => (seed = (seed * 48_271) % 2_147_483_647) % limit;
  // How the estimated cost spreads over the entries: even, one long file, a long tail, or nothing measured.
  const costs: Record<string, (file: number) => number> = {
    even: () => 500, oneLong: file => (file === 0 ? 4_000 : 20), longTail: file => Math.round(6_000 / (file + 1)), mixed: () => random(3_000), unmeasured: () => 0,
  };
  let severalLanes = 0;
  let overOnesOwn = 0;
  for (let concurrency = 1; concurrency <= 32; concurrency++) {
    for (const [shape, costOf] of Object.entries(costs)) {
      for (const files of [1, 2, 3, 5, 8, 13, 40, 200]) {
        const plans = Object.fromEntries(Array.from({ length: files }, (_, file) => [`f${file}`,
          Array.from({ length: 1 + random(30) }, (_, entry) => ({ id: `${file}:${entry}`, cost: costOf(file) }))]));
        const starts = random(1_500);
        const loads = Object.values(plans).map(list => ({ work: list.reduce((sum, { cost }) => sum + 2 * (cost + 1), 0), entries: list.length, startMs: starts }));
        const shares = sharePlans(plans, laneCount(loads, { maxLanes: concurrency, workers: concurrency }));
        const workers = staffLanes(shares.map(share => ({ files: Object.keys(share).length,
          load: Object.values<Entry[]>(share).reduce((sum, list) => sum + starts + list.reduce((part, { cost }) => part + 2 * (cost + 1), 0), 0) })), concurrency);
        const context = JSON.stringify({ concurrency, shape, files, workers });
        assert.equal(workers.length, shares.length, context);
        assert.ok(workers.reduce((sum, count) => sum + count, 0) <= concurrency, context);
        assert.ok(workers.every((count, lane) => count >= 1 && count <= Object.keys(shares[lane]).length), context);
        // No worker is left idle while a lane has a test file waiting for one.
        const waiting = shares.some((share, lane) => Object.keys(share).length > workers[lane]);
        assert.ok(!waiting || workers.reduce((sum, count) => sum + count, 0) === concurrency, context);
        if (shares.length > 1) severalLanes++;
        // What every lane having --concurrency workers of its own would have started.
        if (shares.reduce((sum, share) => sum + Math.min(concurrency, Object.keys(share).length), 0) > concurrency) overOnesOwn++;
      }
    }
  }
  assert.ok(severalLanes > 100 && overOnesOwn > 50, JSON.stringify({ severalLanes, overOnesOwn }));
});

test('short test files are not cut: each cut would start another worker for them', () => {
  const entries = (count: number, cost: number) => Array.from({ length: count }, (_, id) => ({ id: `${cost}:${id}`, cost }));
  const shares = sharePlans({ short: entries(4, 9), long: entries(30, 99), half: entries(15, 99) }, 3);
  assert.deepEqual(shares.map(share => Object.fromEntries(Object.entries<Entry[]>(share).map(([module, list]) => [module, list.length]))),
    [{ short: 4, long: 10, half: 7 }, { long: 10, half: 8 }, { long: 10 }]);
  // A file just longer than one part of the longest is cut too, or its lane would be the last to finish.
  assert.deepEqual(sharePlans({ long: entries(30, 99), some: entries(11, 99) }, 3).map(share => share.some?.length ?? 0), [5, 6, 0]);
});

test('slow test files wait for the faster ones, and files of similar cost run beside each other', () => {
  const entry = (id: string, cost: number) => ({ id, cost });
  const plans = {
    properties: [entry('a', 1_900), entry('b', 1_900)], unit: [entry('a', 5), entry('b', 7)], other: [entry('a', 180)],
    middle: [entry('b', 700)], late: [entry('a', 900)],
  };
  assert.deepEqual(fastestFirst(plans).map(step => Object.keys(step)), [['unit', 'other'], ['middle', 'late', 'properties']]);
  assert.equal(fastestFirst(plans)[1].properties, plans.properties);
  // The limits: up to four times the fastest of a step, which counts as 50 ms at least.
  assert.equal(fastestFirst({ a: [entry('x', 0)], b: [entry('x', 200)] }).length, 1);
  assert.equal(fastestFirst({ a: [entry('x', 0)], b: [entry('x', 201)] }).length, 2);
  assert.equal(fastestFirst({ a: [entry('x', 100)], b: [entry('x', 400)] }).length, 1);
  assert.equal(fastestFirst({ a: [entry('x', 100)], b: [entry('x', 401)] }).length, 2);
  // What one run costs counts, not how many there are.
  assert.equal(fastestFirst({ a: Array.from({ length: 90 }, (_, id) => entry(String(id), 40)), b: [entry('x', 40)] }).length, 1);
  assert.deepEqual(fastestFirst({ none: [{ id: 'x' }] }), [{ none: [{ id: 'x' }] }]);
  assert.deepEqual(fastestFirst({ empty: [] }), []);
  assert.deepEqual(fastestFirst({}), []);
});

test('a timed round takes only the test files whose workers start before it ends, the longest first', () => {
  const files = (count: number, cost: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`f${index}`, [{ id: 'm', cost }]]));
  const names = (plans: Record<string, unknown>) => Object.keys(plans);
  const round = (plans: Parameters<typeof timedRound>[0], workers: number, start = 0) => timedRound(plans, { sliceMs: 2_000, workers, startMs: () => start });
  // Files that are quick to start and run all fit.
  assert.equal(names(round(files(100, 4), 2).plans).length, 100);
  // Three workers for 3 s: each start of 1 s with 200 ms of trials leaves room for eight files.
  const slowStart = round(files(210, 99), 3, 1_000);
  assert.equal(slowStart.durationMs, 3_000);
  assert.equal(names(slowStart.plans).length, 8);
  // A file that fills the round fills its worker, however long it is.
  assert.equal(names(round(files(10, 60_000), 4).plans).length, 4);
  const mixed = { short: [{ id: 'a', cost: 1 }], long: [{ id: 'a', cost: 5_000 }], longer: [{ id: 'a', cost: 5_000 }, { id: 'b', cost: 1 }] };
  assert.deepEqual(names(round(mixed, 1).plans), ['longer']);
  assert.deepEqual(names(round(mixed, 2).plans), ['longer', 'long']);
  assert.equal(round(mixed, 2).plans.longer, mixed.longer);
  assert.deepEqual(round({}, 4), { plans: {}, durationMs: 2_000 });
});

test('the start of a worker counts its environment, and once shared workers are gone every file has one', () => {
  const started = (project: string, moduleId: string, diagnostic?: object) => ({ project: { name: project }, moduleId, diagnostic: () => diagnostic });
  const modules = [
    started('own', '/w/a.test.ts', { environmentSetupDuration: 400, prepareDuration: 20, setupDuration: 30 }), started('own', '/w/b.test.ts', {}),
    started('shared', '/w/a.test.ts', { environmentSetupDuration: 700 }), started('shared', '/w/b.test.ts', { setupDuration: 5 }), started('shared', '/w/c.test.ts'),
  ];
  assert.deepEqual(Object.fromEntries(workerStarts(modules, new Set(['shared']))), {
    '["own","/w/a.test.ts"]': 500, '["own","/w/b.test.ts"]': 50,
    '["shared","/w/a.test.ts"]': 750, '["shared","/w/b.test.ts"]': 750, '["shared","/w/c.test.ts"]': 750,
  });
  assert.deepEqual([...workerStarts([{ project: { name: '' }, moduleId: '/w/a' }], new Set())], [['["","/w/a"]', 50]]);
});
