import assert from 'node:assert/strict';
import test from 'node:test';
import { chunkRetries, withWorkerGrant, laneCount, takeLaneChunk, takeNextChunk } from '../src/standard-plan.mjs';
import type { WorkerPlans } from '../ts/src/standard-plan.mts';

const entry = (id: string, cost = 9) => ({ id, cost, tests: ['t'], hits: 1, hitLimit: 1, static: false });
const options = { rate: 1, startMs: () => 30, targetChunkMs: 50, minBatchSize: 8, maxFiles: 1 };

test('startup cost applies once and ties favor fewer lanes', () => {
  const files = [{ work: 400, entries: 20, startMs: 30 }];
  const limits = { workers: 4, maxLanes: 4 };
  assert.equal(laneCount(files, limits), 1);
  assert.equal(laneCount(files, { ...limits, openLanes: 3 }), 3);
  assert.equal(laneCount(files, { ...limits, openLaneMs: 300 }), 1);
  assert.equal(laneCount(files, { ...limits, openLaneMs: 299 }), 4);
});

test('take the heaviest prefix, amortize startup and round to full batches', () => {
  const remaining = { small: [entry('s')], heavy: Array.from({ length: 20 }, (_, i) => entry(String(i))) };
  const { chunk } = takeNextChunk(remaining, new Set(), options);
  assert.deepEqual(Object.keys(chunk), ['heavy']);
  assert.equal(chunk.heavy.length, 16);
  assert.equal(remaining.heavy[0].id, '16');
});

test('seeded dispatch preserves live entries and respects lane and file bounds', () => {
  let seed = 327;
  const random = (n: number) => (seed = seed * 48271 % 2147483647) % n;
  for (let i = 0; i < 150; i++) {
    const remaining: WorkerPlans = {};
    const killed = new Set<string>();
    const loads = Array.from({ length: 1 + random(9) }, (_, m) => {
      const list = remaining[String(m)] = Array.from({ length: 1 + random(60) }, (_, j) => {
        const id = m + '/' + j;
        if (!random(4)) killed.add(id);
        return entry(id, random(100));
      });
      return { entries: list.length, work: list.reduce((s, e) => s + e.cost + 1, 0), startMs: random(300) };
    });
    const limits = { workers: 1 + random(12), maxLanes: 1 + random(12), openLanes: 1 + random(4) };
    let last = Math.min(limits.workers, limits.maxLanes);
    for (const openLaneMs of [0, 100, 500, 2000, 10000]) {
      const count = laneCount(loads, { ...limits, openLaneMs });
      assert.ok(count >= 1 && count <= last);
      last = count;
    }
    const ids = (plans: WorkerPlans) => Object.values(plans).flat().map(e => e.id);
    const expected = ids(remaining).filter(id => !killed.has(id));
    const actual: string[] = [];
    while (Object.keys(remaining).length) {
      const maxFiles = 1 + random(4);
      const { chunk, files } = takeNextChunk(remaining, killed, { ...options, maxFiles });
      assert.equal(files, Object.keys(chunk).length);
      assert.ok(files <= maxFiles && (files || !Object.keys(remaining).length));
      actual.push(...ids(chunk));
      assert.ok(actual.length <= expected.length);
    }
    assert.deepEqual(actual.sort(), expected.sort());
  }
});

// Coverage ledger: standard-session and standard-plan. Existing tests cover splitting.
// PICT: two inputs per case (module events and plans, or grant and abort).
// TLA+: SessionLanesDynamicShared and SessionLanesDynamicUnstaffedBefore cover worker bounds.
test('a discarded module leaves the retry queue immediately while its sibling yields', () => {
  const chunk = { a: [entry('a')], b: [entry('b')] };
  assert.deepEqual(chunkRetries(chunk, [{ module: 'a', trialEnd: 'a' }, { module: 'b', yielded: true }], chunk), { b: chunk.b });
});

test('a probe interrupted by rollback restores only unanswered edits', () => {
  const plans = { a: [entry('old'), entry('done'), entry('new')] };
  assert.deepEqual(chunkRetries({ a: [entry('new')] }, [
    { module: 'a', cleanRun: {}, retried: ['old', 'done'] }, { module: 'a', id: 'done' },
    { module: 'a', batchStop: ['old', 'new'] },
  ], plans), { a: [entry('old'), entry('new')] });
});

test('abort while waiting returns the grant without launching a chunk', async () => {
  let aborted = false;
  const released: number[] = [];
  const waiting = Promise.withResolvers<number>();
  const work = withWorkerGrant(waiting.promise, () => aborted, count => released.push(count), async () => { assert.fail('launched'); });
  aborted = true;
  waiting.resolve(2);
  await work;
  assert.deepEqual(released, [2]);
});

test('a short chunk returns excess slots before work and releases the rest on error', async () => {
  const released: number[] = [];
  await assert.rejects(withWorkerGrant(Promise.resolve(3), () => false, count => released.push(count), async (granted, retain) => {
    assert.equal(granted, 3);
    retain(1);
    assert.deepEqual(released, [2]);
    throw new Error('chunk failed');
  }), /chunk failed/);
  assert.deepEqual(released, [2, 1]);
});

test('a throwing lane aborts before its release can start a waiting chunk', async () => {
  const waiting = Promise.withResolvers<number>();
  let aborted = false;
  let launches = 0;
  const sibling = withWorkerGrant(waiting.promise, () => aborted, () => {}, async () => { launches++; });
  await assert.rejects(withWorkerGrant(Promise.resolve(1), () => aborted, waiting.resolve,
    async () => { throw new Error('lane failed'); }, () => { aborted = true; }), /lane failed/);
  await sibling;
  assert.equal(launches, 0);
});

test('one lane takes every file in one pass within its worker grant', () => {
  const remaining = Object.fromEntries(['a', 'b', 'c'].map(id => [id, Array.from({ length: 20 }, () => entry(id, 500))]));
  const { chunk, workers } = takeLaneChunk(remaining, new Set(), options, 1, 2);
  assert.deepEqual(Object.values<WorkerPlans[string]>(chunk).map(list => list.length), [20, 20, 20]);
  assert.deepEqual(remaining, {});
  assert.equal(workers, 2);
});

test('a checkpoint round bounds both files and edits without losing the rest of the queue', () => {
  const remaining = Object.fromEntries(['a', 'b', 'c'].map(id => [id, Array.from({ length: 20 }, (_, i) => entry(id + i, 500))]));
  const { chunk, workers } = takeLaneChunk(remaining, new Set(), { ...options, maxEntries: 4 }, 1, 2);
  assert.deepEqual(Object.values<WorkerPlans[string]>(chunk).map(list => list.length), [4, 4]);
  assert.deepEqual(Object.values(remaining).map(list => list.length), [16, 16, 20]);
  assert.equal(workers, 2);
});
