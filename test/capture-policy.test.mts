import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { renderBuiltinSwitches } from '../src/builtin-switches.mjs';
import { returnHelper } from '../src/return-effects.mjs';
import { capturePolicy, controlMatches, learnCleanRun, runHits } from '../src/trial-control.mjs';

const runs = ['baseline', 'trial', 'control', 'probe', 'dependents'] as const;
const flags = [false, true];
test('capture scopes for every run and comparison mode', () => {
  for (const effects of flags) for (const returns of [undefined, 'r']) for (const compared of flags) {
    const plan = { id: 'm', active: 'a', effects, returns };
    const key = returns ? { only: returns } : 'none';
    assert.deepEqual(runs.map(run => capturePolicy(run, plan, compared)), [
      { coverage: 'all', returns: 'all' },
      { coverage: effects ? 'all' : 'none', returns: effects ? key : 'none' },
      { coverage: { only: 'a' }, returns: compared ? key : 'none' },
      { coverage: 'all', returns: 'none' },
      { coverage: 'none', returns: 'none' },
    ]);
  }
  assert.deepEqual(capturePolicy('control', { id: 'm', returns: 'r' }), { coverage: { only: 'm' }, returns: 'none' });
  assert.deepEqual(capturePolicy('control', undefined, true), { coverage: 'none', returns: 'none' });
  assert.deepEqual(capturePolicy('control', { id: 'm', active: '' }), { coverage: { only: '' }, returns: 'none' });
  for (const run of ['control', 'trial'] as const) assert.deepEqual(capturePolicy(run), { coverage: 'none', returns: 'none' });
});

test('every captured key is in the baseline and probes always cover all switches', () => {
  let seed = 7331;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  const key = () => random() % 3 ? String(random()) : undefined;
  const baseline = capturePolicy('baseline');
  for (let i = 0; i < 150; i++) {
    const plan = { id: key(), active: key(), effects: random() > 2 ** 31, returns: key() };
    for (const run of runs) {
      const policy = capturePolicy(run, plan, random() > 2 ** 31);
      if (run === 'probe') assert.deepEqual(policy, { coverage: 'all', returns: 'none' });
      for (const field of ['coverage', 'returns'] as const) {
        const scope = policy[field];
        assert.ok(scope === 'none' || (baseline[field] === 'all' && (scope === 'all' || typeof scope.only === 'string')));
      }
    }
  }
});

const { output } = renderBuiltinSwitches('function f(x) { return x || 1; }', 'a.js', () => true, { targeted: true, trackWorkerSnapshots: true });
const namespace = /ns = scope\.(\w+)/.exec(output)![1];
function cover(ns: object, ...ids: string[]) {
  vm.runInNewContext(output + '\n__tmtCover(...ids)', { [namespace]: ns, ids });
}

test('coverage preserves marks, later matches and repeated IDs', () => {
  let marks = 0;
  const ns = { captureCoverage: 'none', tmtBeforeObservation() { marks++; } };
  cover(ns, 'a');
  assert.equal(marks, 1);
  assert.ok(!('mutantCoverage' in ns));
  const selected = { captureCoverage: { only: 'b' }, mutantCoverage: { static: {}, perTest: {} } };
  cover(selected, 'a', 'b', 'c', 'b');
  assert.deepEqual(selected.mutantCoverage.static, { b: 2 });
});

test('a clean probe retains unrelated switch counts to detect a contaminated worker', () => {
  const ns = { captureCoverage: capturePolicy('probe').coverage, currentTestId: 't', mutantCoverage: { static: {}, perTest: {} } };
  cover(ns, 'a', 'b', 'b');
  const hits = runHits(ns.mutantCoverage);
  assert.equal(hits.t.b, 2);
  const learned = learnCleanRun({ reference: { t: { a: 1, b: 2 }, '': {} }, varying: {} }, hits, ['t'], false);
  assert.equal(controlMatches({ id: 'b', static: false, tests: ['t'] }, learned, { t: 1 }), false);
});

test('excluded returns skip dictionaries, argument evaluation and serialization', () => {
  const helper = returnHelper('__tmtReturned', 'globalThis', { params: names => names, annotation: '' });
  for (const captureReturns of ['none', { only: 'other' }, { only: 'key' }, undefined, 'all']) {
    let args = 0, serialized = 0;
    const ns = { captureReturns, currentTestId: 't', returned: {}, returnedRows: true };
    const value = { x: 'text' };
    const record = vm.runInNewContext(helper + '\n__tmtReturned', { [namespace]: ns, process, Object,
      JSON: { stringify(v: unknown) { serialized++; return JSON.stringify(v); } } });
    assert.equal(record('key', value, () => { args++; return []; }), value);
    const included = captureReturns === undefined || captureReturns === 'all' || (typeof captureReturns === 'object' && captureReturns.only === 'key');
    assert.equal(args, Number(included));
    assert.equal(serialized > 0, included);
    assert.equal('t' in ns.returned, included);
  }
});
