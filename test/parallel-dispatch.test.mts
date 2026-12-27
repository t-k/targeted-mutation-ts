import assert from 'node:assert/strict';
import test from 'node:test';
import { laneCount, takeNextChunk, type WorkerPlans } from '../src/standard-plan.mjs';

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
