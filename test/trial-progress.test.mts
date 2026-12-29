import assert from 'node:assert/strict';
import test from 'node:test';
import fs, { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { followJsonl, SessionProgress } from '../src/progress-log.mjs';
import { formatTrialDetail } from '../src/cli-output.mjs';
import { combinedTrialMs } from '../src/session-deadline.mjs';

test('trial progress escapes control characters and accepts older results without timings', () => {
  const location = { file: 'a\r\n\x1b[2J\x9b.ts', line: 3 };
  assert.equal(formatTrialDetail(location, 'timeout', 0), ' (a???[2J?.ts:3 timeout 0ms)');
  assert.equal(formatTrialDetail(location, 'killed', undefined), '');
});

test('isolated duration includes warm work and rounds fractional milliseconds', () => {
  for (const [warm, fresh, fraction] of [[0, 0, 0], [35, 20, 0.6], [0, 20, 0.6], [35, 0, 0.6], [35, 20, 0]]) {
    assert.equal(combinedTrialMs(warm, fresh + fraction), warm + fresh + Number(fraction > 0));
  }
  assert.equal(combinedTrialMs(35, 20.4), 55);
  assert.equal(combinedTrialMs(undefined, -1), 0);
});

test('measured ETA follows wall time per completed trial', async () => {
  const { formatRemainingEta } = await import('../src/cli-output.mjs');
  assert.equal(formatRemainingEta(1000, 0, 5), '');
  assert.equal(formatRemainingEta(2000, 1, 5), ', ~8s remaining');
  assert.equal(formatRemainingEta(2600, 2, 5), ', ~4s remaining');
  assert.equal(formatRemainingEta(6000, 5, 5), '');
});

test('rewrite ETA uses only executed trials among previously settled results', async t => {
  const { completeAnalysis } = await import('../src/analysis.mjs');
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const messages = [];
  const trials = ['ignored', 'warm', 'prior', 'first', 'second', 'lastWarm'].map((id, i) => {
    const site = { id, rule: 'comparison-boundary/v1', location: { file: 'gate.ts', line: i + 1 }, operator: '>', unobserved: true };
    return { site, rule: site.rule, edit: [i, i + 1], replacement: '>=', ignored: i === 0 ? 'skip' : undefined,
      observation: { complete: false, rows: [], observed: new Map() } };
  });
  const failed = { status: 'failed', tests: [{ name: 'gate', status: 'failed' }] };
  await completeAnalysis({ trials, skips: new Set(), options: { onProgress: line => messages.push(line) },
    report: { runner: 'vitest', mutants: [], diagnostics: [] }, baseline: { tests: [] },
    attempt: async () => { now += 4000; return failed; } },
  (trial: typeof trials[number]) => trial.site.id === 'prior' ? { evidence: 'prior-report' } : /warm/i.test(trial.site.id) ? { status: 'killed' } : undefined);
  assert.match(messages.filter(line => line.includes('remaining')).join('\n'), /^Source-rewrite: 4\/6 completed.*~4s remaining\)$/);
});

test('a scheduler smooths successive rates without counting idle polls or sharing phases', async () => {
  const { createRemainingEta } = await import('../src/cli-output.mjs');
  const eta = createRemainingEta();
  assert.equal(eta(1000, 0, 20), '');
  assert.equal(eta(10000, 10, 20), ', ~10s remaining');
  assert.equal(eta(11000, 10, 20), ', ~10s remaining');
  assert.equal(eta(20000, 11, 20), ', ~12s remaining');
  assert.equal(eta(30000, 12, 20), ', ~15s remaining');
  assert.equal(eta(30000, 20, 20), '');
  assert.equal(createRemainingEta()(30000, 12, 20), ', ~20s remaining');
});

test('incremental JSONL matches complete records at every byte split, including inside UTF-8', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-follow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'progress.jsonl');
  assert.deepEqual(followJsonl(file)(), []);
  const bytes = Buffer.from('{"baseline":"✅"}\n\n{"id":"試行"}\r\n{"complete":true}\n{"partial":');
  for (let split = 0; split <= bytes.length; split++) {
    const read = followJsonl(file);
    writeFileSync(file, bytes.subarray(0, split));
    const first = read();
    assert.deepEqual(first, bytes.subarray(0, split).toString().split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line)));
    assert.deepEqual(read(), []);
    appendFileSync(file, bytes.subarray(split));
    assert.deepEqual([...first, ...read()], [{ baseline: '✅' }, { id: '試行' }, { complete: true }]);
    assert.deepEqual(read(), []);
  }
});

test('session summaries retain observations, plans and trial details across empty polls', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-session-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'log');
  const progress = new SessionProgress(file);
  const events = [{ baseline: { status: 'passed' } }, { observed: { a: 42 } }, { plan: { pendingTrials: 2 } },
    { trialsStartedAt: 123 }, { progress: { completed: 2, stage: 'isolated', reason: 'server' } },
    { id: 'a', durationMs: 10, status: 'killed' }, { extra: 0 }, { progress: { completed: 1 } }, { complete: true }];
  for (const event of events) {
    appendFileSync(file, JSON.stringify(event) + '\n');
    assert.deepEqual(progress.poll(), [event]);
    assert.deepEqual(progress.poll(), []);
  }
  assert.deepEqual(progress.events, events);
  assert.deepEqual(progress.baselineEvent, events[0]);
  assert.deepEqual(progress.observed, { a: 42 });
  assert.deepEqual(progress.planEvent, events[2]);
  assert.equal(progress.startedAt, 123);
  assert.equal(progress.recorded, 2);
  assert.equal(progress.completed, 2);
  assert.deepEqual(progress.lastTrial, events[5]);
  assert.equal(progress.stage?.reason, 'server');
  assert.equal(progress.complete, true);
});

test('polling reads appended bytes once, propagates errors and closes the file even on bad JSON', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-log-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'progress.jsonl');
  const record = { id: 'a'.repeat(65528) + '✅' };
  writeFileSync(file, JSON.stringify(record) + '\n');
  const read = followJsonl(file);
  assert.throws(followJsonl(file + '\0'), { code: 'ERR_INVALID_ARG_VALUE' });
  const reads = t.mock.method(fs, 'readSync');
  const closes = t.mock.method(fs, 'closeSync');
  syncBuiltinESMExports();
  try {
    assert.deepEqual(read(), [record]);
    assert.deepEqual(read(), []);
    appendFileSync(file, 'bad\n');
    assert.throws(read, SyntaxError);
    assert.throws(read, SyntaxError);
    assert.equal(reads.mock.calls.reduce((sum, call) => sum + call.result, 0), fs.statSync(file).size);
    const opened = reads.mock.calls.filter(call => call.result > 0).map(call => call.arguments[0]);
    assert.ok(opened.length >= 2);
    for (const fd of opened) assert.throws(() => fs.fstatSync(fd), { code: 'EBADF' });
    assert.ok(closes.mock.callCount() >= 2);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('a poll ending on a line boundary leaves no tail to concatenate', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-aligned-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'progress.jsonl');
  const read = followJsonl(file);
  const concat = t.mock.method(Buffer, 'concat');
  for (const id of [1, 2, 3]) {
    appendFileSync(file, JSON.stringify({ id }) + '\n');
    assert.deepEqual(read(), [{ id }]);
  }
  assert.equal(concat.mock.callCount(), 0);
});

test('a malformed record preserves the valid prefix and stays fatal after abort', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-corrupt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'log');
  const prefix = [{ baseline: { status: 'passed' } }, { id: '試行', status: 'killed' }];
  const bytes = Buffer.from(prefix.map(event => JSON.stringify(event) + '\n').join('') + 'bad\n{"complete":true}\n');
  for (const split of [0, 4, bytes.indexOf('試') + 1]) {
    const progress = new SessionProgress(file);
    writeFileSync(file, bytes.subarray(0, split));
    progress.poll();
    appendFileSync(file, bytes.subarray(split));
    const read = followJsonl(file);
    assert.deepEqual(read(), prefix);
    assert.throws(read.throwIfFailed, SyntaxError);
    assert.throws(read, SyntaxError);
    assert.throws(read, SyntaxError);
    progress.poll();
    assert.deepEqual(progress.events, prefix);
    assert.equal(progress.recorded, 1);
    assert.throws(() => progress.throwIfFailed(), SyntaxError);
    assert.throws(() => progress.poll(), SyntaxError);
    // The final poll must retain the failure even if cleanup has removed the log.
    rmSync(file);
    assert.throws(() => progress.poll(), SyntaxError);
    assert.equal(progress.complete, false);
    assert.deepEqual(progress.events, prefix);
  }
});

test('a malformed line spanning chunks prevents later records from being emitted', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-chunks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'log');
  const read = followJsonl(file);
  writeFileSync(file, '{"id":"ok"}\n' + ' '.repeat(65536) + 'bad\n{"complete":true}\n');
  assert.deepEqual(read(), [{ id: 'ok' }]);
  assert.throws(read.throwIfFailed, SyntaxError);
  assert.throws(read, SyntaxError);
});

for (const operation of ['read', 'close']) {
  test(`a ${operation} failure after a complete record is retained on the final poll`, t => {
    const dir = mkdtempSync(join(tmpdir(), 'tmt-log-error-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'log');
    writeFileSync(file, '{"id":"ok"}\n');
    const read = followJsonl(file);
    // Only ENOENT from open means that the producer has not created the log yet.
    const error = Object.assign(new Error(`${operation} failed`), { code: 'ENOENT' });
    if (operation === 'read') {
      t.mock.method(fs, 'readSync').mock.mockImplementationOnce(() => { throw error; }, 1);
    } else {
      const close = fs.closeSync;
      t.mock.method(fs, 'closeSync', (fd: number) => { close(fd); throw error; });
    }
    syncBuiltinESMExports();
    try {
      assert.deepEqual(read(), [{ id: 'ok' }]);
      assert.throws(read.throwIfFailed, error);
      assert.throws(read, error);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
}
