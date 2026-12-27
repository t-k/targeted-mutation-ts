import assert from 'node:assert/strict';
import test from 'node:test';
import { batchControlPolicy, capturePolicy, controlMatches, createHitLedger, runHits, groupPlansBySelection, resolveControlBatchLimit, selectionKeyOf } from '../src/trial-control.mjs';
import { addWorkerDuration, unanswered } from '../src/standard-plan.mjs';

// Coverage ledger: policy boundaries, exact selection, independent capture scopes and rollback.
// Vitest fixtures exercise worker decisions. BatchedControls.tla checks deferred commits and retries.
test('batch limits accept positive decimal integers only', () => {
  for (const value of [undefined, '', '0', '000', '-1', '1.2', ' 4', '+4', '3e1', '0x10', '4x']) {
    assert.equal(resolveControlBatchLimit({ TMT_CONTROL_BATCH: value }), 8);
  }
  for (const n of [1, 4, 8, 16, 63, 64, 65, 999]) assert.equal(resolveControlBatchLimit({ TMT_CONTROL_BATCH: String(n) }), Math.min(n, 64));
});

test('PICT static / coverage / returns, including seeds 022 and 010', () => {
  const scope = (n: number) => ['none', { only: 'x' }, { ids: { x: true, constructor: true } }][n];
  for (const row of ['022','010','100','121','020','111','102','112','001']) {
    const [every, c, r] = [...row].map(Number);
    const ids = ['x', 'constructor'];
    const plans = ids.slice(0, c).map(active => ({ active, id: 'other' }));
    const returns = ids.slice(0, r);
    assert.deepEqual(batchControlPolicy([...plans, ...plans, {}], returns.concat(returns)), { coverage: scope(c), returns: scope(r) });
    assert.equal(selectionKeyOf({ static: !!every, tests: ['b','a'] }), every ? 'static' : '["a","b"]');
  }
  assert.deepEqual(batchControlPolicy([{ id: '__proto__' }], []), { coverage: { only: '__proto__' }, returns: 'none' });
});

test('seeded stable partition preserves every plan and selection', () => {
  let seed = 412;
  const draw = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n;
  for (let i = 0; i < 150; i++) {
    const plans = Array.from({ length: draw(40) }, (_, id) => ({ id: String(id), static: draw(6) === 0, tests: [['a','b'], ['b','a'], ['a,b'], ['a'], ['b'], []][draw(6)].slice() }));
    const limit = draw(150);
    assert.equal(resolveControlBatchLimit({ TMT_CONTROL_BATCH: String(limit) }), limit === 0 ? 8 : limit > 64 ? 64 : limit);
    const switches = plans.map(p => ({ id: p.id, active: draw(2) ? p.tests[0] : undefined }));
    const scope = (values: string[]) => {
      const keys = [...new Set(values)];
      if (!keys.length) return 'none';
      if (keys.length === 1) return { only: keys[0] };
      return { ids: Object.fromEntries(keys.map(key => [key, true])) };
    };
    const returns = plans.flatMap(p => p.tests);
    assert.deepEqual(batchControlPolicy(switches, returns), {
      coverage: scope(switches.map(p => p.active ?? p.id)), returns: scope(returns),
    });
    const before = structuredClone(plans);
    const keys = plans.map(p => p.static ? 'static' : JSON.stringify([...p.tests].sort()));
    const grouped = groupPlansBySelection(plans);
    assert.deepEqual(plans.map(selectionKeyOf), keys);
    assert.deepEqual(grouped, [...new Set(keys)].flatMap(key => plans.filter((_, j) => keys[j] === key)));
    assert.deepEqual(groupPlansBySelection(grouped), grouped);
    assert.deepEqual(groupPlansBySelection(plans), grouped);
    assert.deepEqual(plans, before);
    assert.deepEqual(unanswered({ m: plans }, [{ module: 'm', batchStop: plans.map(p => p.id) }]), plans.length ? { m: plans } : {});
  }
});

test('singleton batches preserve legacy capture, including empty switch names', () => {
  const all = 'all', none = 'none';
  const plan = { id: 'a', active: '', returns: 'f', effects: true };
  assert.deepEqual(capturePolicy('baseline'), { coverage: all, returns: all });
  assert.deepEqual(capturePolicy('probe'), { coverage: all, returns: none });
  assert.deepEqual(capturePolicy('dependents', plan), { coverage: none, returns: none });
  assert.deepEqual(capturePolicy('control', undefined, true), { coverage: none, returns: none });
  assert.deepEqual(capturePolicy('control', { id: 'a', returns: 'f' }, false), { coverage: { only: 'a' }, returns: none });
  assert.deepEqual(capturePolicy('control', plan, true), batchControlPolicy([plan], ['f']));
  assert.deepEqual(capturePolicy('control', plan, true), { coverage: { only: '' }, returns: { only: 'f' } });
  assert.deepEqual(capturePolicy('trial', plan), { coverage: all, returns: { only: 'f' } });
  assert.deepEqual(capturePolicy('trial', { effects: true }), { coverage: all, returns: none });
  assert.deepEqual(capturePolicy('trial', { effects: false, returns: 'f' }), { coverage: none, returns: none });
});

test('a changed batch schedules one clean probe without requeuing stops', () => {
  const module = JSON.stringify(['p', '/w/f']);
  const coverage = { perTest: { t: { '': 3, x: 2 } }, static: { y: 1 } };
  const reference = runHits(coverage);
  assert.deepEqual(reference, { t: { '': 3, x: 2 }, '': { y: 1 } });
  assert.deepEqual(runHits(undefined), { '': {} });
  const plan = { id: 'x', tests: ['t'], static: false, hits: 2, hitLimit: 10, cost: 1 };
  assert.ok(controlMatches(plan, { reference, varying: {} }, { t: 2 }));
  assert.ok(controlMatches({ ...plan, active: '' }, { reference, varying: {} }, { t: 3 }));
  const ledger = createHitLedger({ workspace: '/w', sharedProjects: new Set(), tests: new Map([['t', { project: 'p', file: 'f' }]]),
    records: [{ modules: [['p', '/w/f']], coverage }] });
  const plans = { [module]: [plan] };
  ledger.note([{ module, batchStop: ['x', 'y'], hitsChanged: true }], plans);
  assert.deepEqual(ledger.brief([plans]).known[0][module].probe, { rebase: false, stops: [] });
  assert.equal(ledger.brief([plans]).probes, 0);
});

test('durationMs includes rollback and solo retry without changing streamed results', () => {
  const durations = new Map([['done', 4]]);
  const streamed = new Set(['done']);
  addWorkerDuration(durations, streamed, { module: 'm', batchStop: ['a', 'done'], batchElapsed: { a: 12, done: 9 } });
  addWorkerDuration(durations, streamed, { module: 'm', id: 'a', elapsed: 7 });
  assert.deepEqual(Object.fromEntries(durations), { done: 4, a: 19 });
});

test('a rejection from the first edit during the next trial invalidates both trials', async t => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'tmt-delayed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'subject.js'), `export function a(n) { return Math.max(n, 3); }
export function b(n) { return Math.max(n, 4); }`);
  writeFileSync(join(root, 'subject.test.js'), `
    import { it } from 'vitest';
    import { a, b } from './subject.js';
    it('delayed rejection', async () => {
      const changed = a(1) !== 3;
      b(1);
      if (changed) setTimeout(() => { void Promise.reject(new Error('late failure')); }, 15);
      // A fresh fallback must also observe the rejection before exiting.
      if (!changed || !globalThis[Symbol.for('targeted-mutation-ts/trial')])
        await new Promise(resolve => setTimeout(resolve, 45));
    });`);
  const run = (batch: string) => {
    const result = spawnSync(process.execPath, ['bin/tmt.mjs', 'analyze', root, 'subject.js', '--mutators', 'targeted', '--format', 'json'],
      { encoding: 'utf8', timeout: 60000, env: { ...process.env, TMT_CONTROL_BATCH: batch } });
    const report = JSON.parse(result.stdout);
    assert.equal(report.evaluation, 'evaluated', result.stderr);
    return report.mutants.map((m: { status: string }) => m.status);
  };
  const solo = run('1');
  assert.deepEqual(solo, ['killed', 'survived']);
  assert.deepEqual(run('8'), solo);
});
