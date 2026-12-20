import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// --- A10 follow-up: what writing before every message a Worker sends may cost -----------------------------------

// A fake clock: each full write takes `cost` units, and the test moves time between messages.
function flusherHarness(cost, { markFails = false } = {}) {
  const log = [];
  let clock = 0;
  let deferred = null;
  return {
    log,
    tick: units => { clock += units; },
    runDeferred: () => { const fn = deferred; deferred = null; fn?.(); },
    options: {
      now: () => clock,
      write: () => { clock += cost; log.push('write'); },
      markPending: () => { log.push('mark'); return !markFails; },
      clearPending: () => { log.push('clear'); },
      defer: fn => { assert.equal(deferred, null, 'one deferred write at a time'); deferred = fn; log.push('defer'); },
    },
  };
}

test('node preload: a Worker writes before each message while that is cheap', async () => {
  const { createObservationFlusher } = await import('../src/node-observation-flush.mjs');
  const h = flusherHarness(1);
  const flusher = createObservationFlusher(h.options);
  for (let i = 0; i < 5; i++) { h.tick(100); flusher.beforeSend(); }
  assert.deepEqual(h.log, ['write', 'write', 'write', 'write', 'write']);
});

test('node preload: a Worker that sends faster than it can write marks its record and writes once after the burst', async () => {
  const { createObservationFlusher } = await import('../src/node-observation-flush.mjs');
  const h = flusherHarness(10);
  const flusher = createObservationFlusher(h.options);
  flusher.beforeSend();
  for (let i = 0; i < 1000; i++) { h.tick(1); flusher.beforeSend(); }
  const writes = h.log.filter(entry => entry === 'write').length;
  // At most one full write per ten units of the cost of a write, and the marker is written before the first
  // message that leaves without one.
  assert.ok(writes <= 1 + 1000 / (10 * 10) + 1, `${writes} writes`);
  assert.equal(h.log[1], 'mark');
  assert.ok(h.log.filter(entry => entry === 'mark').length <= writes);
  // Once the burst is over, the pending write runs and the marker goes.
  h.runDeferred();
  assert.deepEqual(h.log.slice(-2), ['write', 'clear']);
  // A forced write (exit, signal) always writes.
  const before = h.log.length;
  flusher.flush();
  assert.deepEqual(h.log.slice(before), ['write']);
});

test('node preload: a Worker that cannot write the marker writes the record before the message instead', async () => {
  const { createObservationFlusher } = await import('../src/node-observation-flush.mjs');
  const h = flusherHarness(10, { markFails: true });
  const flusher = createObservationFlusher(h.options);
  flusher.beforeSend();
  h.tick(1);
  flusher.beforeSend();
  assert.deepEqual(h.log, ['write', 'mark', 'write']);
});

const rows = readFileSync(new URL('../verification/pict/worker-dirty-snapshot.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
for (const row of rows) {
  const [Before, Hits, Publish, Finish] = row.split('\t');
  test(`Worker dirty snapshot: ${Before} ${Hits} ${Publish} ${Finish}`, async () => {
    const { createObservationFlusher } = await import('../src/node-observation-flush.mjs');
    const h = flusherHarness(1);
    let success = true;
    const flusher = createObservationFlusher({ ...h.options, write() { h.options.write(); return success; } });
    if (Before === 'Saved') flusher.flush();
    h.log.length = 0;
    for (let i = 0; i < (Hits === 'Many' ? 1000 : 1); i++) flusher.markDirty();
    assert.deepEqual(h.log, ['mark']);
    success = Publish === 'Success';
    h.tick(100);
    if (Finish === 'Message') flusher.beforeSend();
    else flusher.flush();
    if (!success) {
      flusher.markDirty();
      assert.deepEqual(h.log, ['mark', 'write']);
      success = true;
      flusher.flush();
    }
    assert.equal(h.log.at(-1), 'clear');
    flusher.markDirty();
    assert.equal(h.log.at(-1), 'mark');
  });
}

test('Worker dirty snapshot: a failed initial publication marks the record until a successful retry', async () => {
  const { createObservationFlusher } = await import('../src/node-observation-flush.mjs');
  const h = flusherHarness(1);
  let saved = false;
  const flusher = createObservationFlusher({ ...h.options, write() { h.options.write(); return saved; } });
  flusher.beforeSend();
  assert.deepEqual(h.log, ['write', 'mark']);
  saved = true;
  flusher.flush();
  assert.deepEqual(h.log, ['write', 'mark', 'write', 'clear']);
});

test('Worker dirty snapshot: the exact cost boundary is eligible, and each deferred turn re-arms', async () => {
  const { createObservationFlusher } = await import('../src/node-observation-flush.mjs');
  const h = flusherHarness(10);
  const flusher = createObservationFlusher(h.options);
  flusher.beforeSend();
  h.tick(90);
  flusher.beforeSend();
  assert.deepEqual(h.log, ['write', 'write']);
  h.log.length = 0;
  flusher.beforeSend();
  flusher.flush();
  h.runDeferred();
  assert.deepEqual(h.log, ['mark', 'defer', 'write', 'clear']);
  h.log.length = 0;
  flusher.beforeSend();
  h.runDeferred();
  assert.deepEqual(h.log, ['mark', 'defer', 'write', 'clear']);
});
