import assert from 'node:assert/strict';
import test from 'node:test';
import { controlMatches, createHitLedger, learnCleanRun, runHits, withoutExplainedStops } from '../src/trial-control.mjs';

const plan = (id: string, tests: string[], extra = {}) => ({ id, hits: 1, hitLimit: 100, static: false, cost: 1, tests, ...extra });
const steady = { reference: { '': {}, steady: { m: 2 }, random: { m: 7, n: 3 } }, varying: {} };

test('a control run has to repeat the count of every steady test, also when the total is the same', () => {
  const both = plan('m', ['steady', 'random']);
  assert.equal(controlMatches(both, steady, { steady: 2, random: 7 }), true);
  assert.equal(controlMatches(both, steady, { steady: 3, random: 6 }), false);
  assert.equal(controlMatches(both, steady, { steady: 2, random: 8 }), false);
  assert.equal(controlMatches(both, steady, { '': 1, steady: 2, random: 7 }), false, 'a hit outside the tests is new');
});

test('a varying test may change its count but still has to reach the switch', () => {
  const learned = learnCleanRun(steady, { '': {}, steady: { m: 2 }, random: { m: 9 } }, ['steady', 'random'], false);
  assert.deepEqual(learned.varying, { random: { m: false, n: true } });
  const both = plan('m', ['steady', 'random']);
  assert.equal(controlMatches(both, learned, { steady: 2, random: 40 }), true);
  assert.equal(controlMatches(both, learned, { steady: 2 }), false, 'every clean run reached it');
  assert.equal(controlMatches(both, learned, { steady: 2, random: 1 }), true);
  assert.equal(controlMatches(plan('m', ['steady', 'unrecorded']), learned, { steady: 2 }), true, 'a test without any hit has no record');
  assert.equal(controlMatches(both, learned, { steady: 1, random: 7 }), false, 'the steady test still counts');
  assert.equal(controlMatches(plan('n', ['random']), learned, {}), true, 'a clean run did not reach this one either');
  assert.equal(controlMatches(plan('extra:0', ['random'], { active: 'n' }), learned, {}), true, 'a derived edit is judged by its switch');
  assert.equal(controlMatches(plan('extra:0', ['steady'], { active: 'm' }), learned, { steady: 2 }), true);
  assert.equal(controlMatches(plan('extra:0', ['steady'], { active: 'm' }), learned, { steady: 1 }), false);
  assert.equal(controlMatches(plan('other', ['random'], { static: true }), learned, {}), true, 'a varying test that never reached the switch need not');
  assert.equal(controlMatches(plan('m', ['random']), learnCleanRun({ reference: { '': {}, random: { m: 1 } }, varying: {} }, { '': {}, random: { m: 2 } }, ['random'], false), {}), false, 'a single expected hit counts');
  const again = learnCleanRun(learned, { '': {}, steady: { m: 2 }, random: { n: 3 } }, ['steady', 'random'], false);
  assert.deepEqual(again.varying, { random: { m: true, n: true } });
  assert.deepEqual(steady.varying, {}, 'the earlier expectation is left alone');
});

test('a switch that varies in a test does not loosen the check of a steady switch in the same test', () => {
  const before = { reference: { '': {}, t: { A: 7, B: 2 } }, varying: {} };
  const learned = learnCleanRun(before, { '': {}, t: { A: 9, B: 2 } }, ['t'], false);
  assert.equal(controlMatches(plan('A', ['t']), learned, { t: 4 }), true);
  assert.equal(controlMatches(plan('B', ['t']), learned, { t: 2 }), true);
  assert.equal(controlMatches(plan('B', ['t']), learned, { t: 3 }), false, 'an earlier trial changed the worker');
  assert.equal(controlMatches(plan('extra:0', ['t'], { active: 'B' }), learned, { t: 1 }), false);
  assert.equal(controlMatches(plan('C', ['t']), learned, { t: 1 }), false, 'no clean run reached this one');
  // A later clean run can still show that B varies too.
  const later = learnCleanRun(learned, { '': {}, t: { A: 7, B: 5 } }, ['t'], false);
  assert.equal(controlMatches(plan('B', ['t']), later, { t: 3 }), true);
  assert.equal(controlMatches(plan('B', ['t']), later, {}), false);
});

test('a clean run that did not reach a switch is remembered, whichever run it was', () => {
  const learn = (...counts: number[]) => {
    const [first, ...later] = counts.map(m => ({ '': {}, t: (m ? { m } : {}) as Record<string, number> }));
    return later.reduce((expectation, hits) => learnCleanRun(expectation, hits, ['t'], false), { reference: first, varying: {} });
  };
  for (const [counts, missed] of [[[0, 3], true], [[7, 0], true], [[7, 0, 9], true], [[7, 9, 0], true], [[7, 0, 7], true], [[7, 9, 8], false]] as const) {
    const learned = learn(...counts);
    assert.deepEqual(learned.varying, { t: { m: missed } }, counts.join());
    assert.equal(controlMatches(plan('m', ['t']), learned, {}), missed, counts.join());
  }
});

test('a varying number of hits while the file loads is learned like that of a test', () => {
  const before = { reference: { '': { s: 4 }, t: {} }, varying: {} };
  const load = plan('s', ['t'], { static: true });
  assert.equal(controlMatches(load, before, { '': 5 }), false);
  assert.equal(controlMatches(load, learnCleanRun(before, { '': { s: 6 } }, ['t'], false), { '': 5 }), true);
  assert.equal(controlMatches(plan('s', ['t']), before, { '': 4 }), false, 'a load that reaches a switch planned for tests only is not judged here');
});

test('the first clean run replaces a baseline from shared workers, and only the next one shows variation', () => {
  const rebased = learnCleanRun(steady, { '': {}, steady: { m: 5 }, random: { m: 1 } }, ['steady', 'random'], true);
  assert.deepEqual(rebased, { reference: { '': {}, steady: { m: 5 }, random: { m: 1 } }, varying: {} });
  assert.equal(controlMatches(plan('m', ['steady']), rebased, { steady: 2 }), false);
  assert.deepEqual(learnCleanRun(rebased, { '': {}, steady: { m: 5 }, random: { m: 2 } }, ['steady', 'random'], false).varying, { random: { m: false } });
});

test('only a stop before the clean run that explains it is dropped', () => {
  const stop = { module: 'a', stop: 'm', reason: 'control', detail: 'control-hits-changed' };
  const clean = { module: 'a', cleanRun: {}, retried: ['m'] };
  const answer = { module: 'a', id: 'm' };
  assert.deepEqual(withoutExplainedStops([stop, clean, answer]), [clean, answer]);
  assert.deepEqual(withoutExplainedStops([stop, clean, stop]), [clean, stop]);
  const events = [stop, clean, answer];
  withoutExplainedStops(events);
  assert.deepEqual(events, [stop, clean, answer], 'the list that was given keeps its order');
  assert.deepEqual(withoutExplainedStops([{ ...stop, module: 'b' }, clean]), [{ ...stop, module: 'b' }, clean]);
  assert.deepEqual(withoutExplainedStops([{ ...stop, stop: 'n' }, clean]), [{ ...stop, stop: 'n' }, clean]);
});

const file = JSON.stringify(['', '/w/t.test.ts']);
const ledger = (sharedProjects: string[] = []) => createHitLedger({
  records: [{ modules: [['', '/w/t.test.ts']], coverage: { static: {}, perTest: { r: { m: 7 }, s: { m: 1 } } } }],
  tests: new Map([['r', { project: '', file: 't.test.ts' }], ['s', { project: '', file: 't.test.ts' }], ['x', { project: '', file: 'other.test.ts' }]]),
  workspace: '/w', sharedProjects: new Set(sharedProjects),
});
const plans = { [file]: [plan('m', ['r', 's'])] };
const stopped = { module: file, stop: 'm', reason: 'control', detail: 'control-hits-changed', seen: { r: 9, s: 1 } };
const cleanRun = (r: number) => ({ module: file, cleanRun: { '': {}, r: { m: r }, s: { m: 1 } }, retried: [] });

test('the ledger asks every lane of a stopped file for a clean run and hands the stopped mutation to one', () => {
  const hits = ledger();
  assert.deepEqual(hits.brief([plans]), { known: [{}], probes: 0 }, 'nothing is known or asked before the first stop');
  hits.note([stopped], plans);
  const { known, probes } = hits.brief([plans, plans]);
  assert.equal(probes, 2);
  assert.deepEqual(known.map(entry => entry[file].probe?.stops.length), [1, 0]);
  assert.deepEqual(known[0][file].tests, ['r', 's']);
  hits.note([cleanRun(8), cleanRun(3)], plans);
  const later = hits.brief([plans]);
  assert.equal(later.probes, 0);
  assert.deepEqual(later.known[0][file].expectation.varying, { r: { m: false } });
});

test('the ledger stops asking after three clean runs that repeat the baseline', () => {
  const hits = ledger();
  for (let round = 0; round < 3; round++) {
    hits.note([stopped], plans);
    assert.equal(hits.brief([plans]).probes, 1);
    hits.note([round === 1 ? { module: file, probeFailed: true } : cleanRun(7)], plans);
  }
  hits.note([stopped], plans);
  assert.equal(hits.brief([plans]).probes, 0);
});

test('stops for another reason ask nothing, and settled stops are not taken back later', () => {
  const hits = ledger();
  hits.note([{ ...stopped, detail: 'control-failed' }, { ...stopped, module: 'unknown' }], plans);
  assert.equal(hits.brief([plans]).probes, 0);
  hits.note([stopped], plans);
  hits.settleStops();
  assert.deepEqual(hits.brief([plans]).known[0][file].probe, { rebase: false, stops: [] });
});

test('a file from a shared baseline is rebased once', () => {
  const hits = ledger(['']);
  hits.note([stopped], plans);
  assert.equal(hits.brief([plans]).known[0][file].probe?.rebase, true);
  hits.note([cleanRun(9), cleanRun(9)], plans);
  hits.note([stopped], plans);
  const { probe, expectation } = hits.brief([plans]).known[0][file];
  assert.equal(probe?.rebase, false);
  assert.deepEqual([expectation.reference.r, expectation.varying], [{ m: 9 }, {}]);
});

test('runHits keeps the hits outside the tests under the empty name', () => {
  assert.deepEqual(runHits({ static: { a: 1 }, perTest: { t: { b: 2 } } }), { '': { a: 1 }, t: { b: 2 } });
  assert.deepEqual(runHits(null), { '': {} });
});

test('property: counts of clean runs always match, and a changed steady count never does', () => {
  let seed = 7;
  const next = (limit: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed % limit; };
  for (let round = 0; round < 500; round++) {
    const draw = () => ({ '': {}, steady: { m: 3 }, random: { b: 2, ...(next(4) ? { m: next(3) } : {}) } as Record<string, number> });
    const reference = draw();
    if (!reference.random.m) continue;
    let expectation: ReturnType<typeof learnCleanRun> = { reference, varying: {} };
    const observed = Array.from({ length: 4 }, draw);
    for (const hits of observed) expectation = learnCleanRun(expectation, hits, ['steady', 'random'], false);
    for (const hits of observed) {
      const seen = { steady: 3, ...(hits.random.m ? { random: hits.random.m } : {}) };
      assert.equal(controlMatches(plan('m', ['steady', 'random']), expectation, seen), true);
      assert.equal(controlMatches(plan('m', ['steady', 'random']), expectation, { ...seen, steady: 3 + 1 + next(5) }), false);
      assert.equal(controlMatches(plan('b', ['random']), expectation, { random: 2 }), true);
      assert.equal(controlMatches(plan('b', ['random']), expectation, { random: 3 + next(5) }), false);
    }
  }
});

test('each test file of each project has its own reference and tests', () => {
  const key = (project: string, name: string) => JSON.stringify([project, `/w/${name}`]);
  const hits = createHitLedger({
    records: [
      { modules: [['one', '/w/a.ts'], ['one', '/w/b.ts']], coverage: null },
      { modules: [['one', '/w/a.ts']], coverage: { perTest: { a1: { m: 1 } } } },
      { modules: [['two', '/w/a.ts']], coverage: { perTest: { a2: { m: 2 } } } },
      { modules: [['one', '/w/b.ts']], coverage: { perTest: { b1: { m: 3 } } } },
    ],
    tests: new Map([['a1', { project: 'one', file: 'a.ts' }], ['a2', { project: 'two', file: 'a.ts' }], ['b1', { project: 'one', file: 'b.ts' }]]),
    workspace: '/w', sharedProjects: new Set(['two']),
  });
  const target = key('two', 'a.ts');
  const own = { [target]: [plan('n', ['a2']), plan('m', ['a2'])] };
  const seen = { a2: 5 };
  hits.note([{ module: target, stop: 'm', reason: 'control', detail: 'control-hits-changed', seen }], own);
  assert.deepEqual(hits.brief([own]).known[0], { [target]: { expectation: { reference: { a2: { m: 2 }, '': {} }, varying: {} }, tests: ['a2'],
    probe: { rebase: true, stops: [{ plan: own[target][1], seen }] } } });
});

test('a clean run that shows something new starts the count of fruitless ones again', () => {
  for (const [shared, fresh] of [[[], cleanRun(8)], [[''], cleanRun(7)]] as const) {
    const hits = ledger([...shared]);
    // Two fruitless runs, one that teaches, and room for three more. Of a shared baseline the first run teaches.
    const rounds = shared.length ? [fresh, cleanRun(7), cleanRun(7), cleanRun(7)] : [cleanRun(7), cleanRun(7), fresh, cleanRun(8), cleanRun(8), cleanRun(8)];
    for (const event of rounds) {
      hits.note([stopped], plans);
      assert.equal(hits.brief([plans]).probes, 1);
      hits.note([event], plans);
    }
    hits.note([stopped], plans);
    assert.equal(hits.brief([plans]).probes, 0);
  }
});
