import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { inParallel } from '../src/in-parallel.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('results keep the order of the items whatever order the tasks finish in', async () => {
  const results = await inParallel([30, 5, 20, 1], 4, async (ms, index) => { await pause(ms); return `${index}:${ms}`; });
  assert.deepEqual(results, ['0:30', '1:5', '2:20', '3:1']);
  assert.deepEqual(await inParallel([], 3, async () => 1), []);
});

for (const limit of [1, 2, 3, 10]) {
  test(`at most ${limit} tasks run at once and every item runs once`, async () => {
    let running = 0;
    let most = 0;
    const seen = [];
    await inParallel([1, 2, 3, 4, 5, 6, 7], limit, async item => {
      most = Math.max(most, ++running);
      await pause(3);
      seen.push(item);
      running--;
    });
    assert.equal(most, Math.min(limit, 7));
    assert.deepEqual(seen.sort(), [1, 2, 3, 4, 5, 6, 7]);
  });
}

test('a limit below one still runs the tasks one by one', async () => {
  assert.deepEqual(await inParallel([1, 2], 0, async item => item * 2), [2, 4]);
});

test('the first failure is rethrown, started tasks settle and no further task starts', async () => {
  const started = [];
  const finished = [];
  await assert.rejects(inParallel([1, 2, 3, 4, 5], 2, async item => {
    started.push(item);
    await pause(item === 1 ? 1 : 10);
    if (item === 1) throw new Error('first');
    if (item === 2) throw new Error('second');
    finished.push(item);
  }), /first/);
  assert.deepEqual(started, [1, 2]);
  assert.deepEqual(finished, []);
});

// Abort propagation (verification/tla/ParallelAbort.tla): once the signal is aborted no new task starts, the tasks
// already started settle, and every item still has a result (the task's or the skip callback's).
const abortCases = readFileSync(new URL('../verification/pict/in-parallel-abort.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1).map(row => row.split('\t'));
for (const [abort, limitText, itemsText, skipMode] of abortCases) {
  test(`abort matrix: ${abort} limit ${limitText} items ${itemsText} skip ${skipMode}`, async () => {
    const limit = Number(limitText);
    const items = Array.from({ length: Number(itemsText) }, (_, index) => index);
    const controller = new AbortController();
    const started = [];
    const finished = [];
    if (abort === 'BeforeStart') controller.abort('SIGTERM');
    const skip = skipMode === 'Provided' ? (item, index) => ({ skipped: index }) : undefined;
    const results = await inParallel(items, limit, async (item): Promise<any> => {
      assert.equal(controller.signal.aborted, false, `item ${item} started after the abort`);
      started.push(item);
      await pause(item === 0 ? 1 : 20);
      if (abort === 'WhileRunning' && item === 0) controller.abort('SIGTERM');
      finished.push(item);
      return { ran: item };
    }, { signal: controller.signal, ...(skip ? { skip } : {}) });
    if (abort === 'AfterAll') controller.abort('SIGTERM');
    const ran = abort === 'BeforeStart' ? 0 : abort === 'WhileRunning' ? Math.min(limit, items.length) : items.length;
    assert.deepEqual(started.toSorted((a, b) => a - b), items.slice(0, ran));
    assert.deepEqual(finished.toSorted((a, b) => a - b), started.toSorted((a, b) => a - b));
    assert.equal(results.length, items.length);
    assert.deepEqual(results, items.map(index => index < ran ? { ran: index } : skip ? { skipped: index } : undefined));
  });
}
