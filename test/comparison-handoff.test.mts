import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseExtrasReply, readExtrasReplyFile, readRecordingOutcomeFile, writeAtomicJson } from '../src/comparison-handoff.mjs';
import { planningWaitBudgetMs } from '../src/session-deadline.mjs';

const malformed = { version: 1, status: 'failed', reason: 'malformed-extras-reply' };
const ready = { version: 1, status: 'ready', extras: [] };
const recorded = { version: 1, status: 'recorded', tests: [], files: [] };

test('fixed seed: malformed inputs, atomic round trips and monotone budgets', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-handoff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'reply');
  assert.equal(readExtrasReplyFile(file), null);
  assert.equal(readRecordingOutcomeFile(file), null);
  let seed = 0x512ace;
  const next = () => seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  for (let i = 0; i < 150; i++) {
    const n = next();
    const value = [null, n, String(n), [n], { n }, false][next() % 6];
    assert.deepEqual(parseExtrasReply(value), malformed);
    const reply = { ...ready, extras: i ? [{ file: String(n), at: i, shift: 1 }] : [] };
    const json = JSON.stringify(reply);
    const broken = json.slice(0, i ? next() % json.length : 0);
    writeFileSync(file, broken);
    assert.deepEqual(parseExtrasReply(broken), malformed);
    assert.deepEqual(readExtrasReplyFile(file), malformed);
    assert.equal(readRecordingOutcomeFile(file), null);
    writeAtomicJson(file, reply);
    assert.deepEqual(readExtrasReplyFile(file), reply);
    const outcome = { ...recorded, tests: [{ id: String(n), file: 'a', name: 'test', status: 'passed' }], files: ['a'], runtimeComparisonKeys: ['k'], runtimeSwitchFiles: [], sampledPriorCount: i, sampledPriorKeys: [String(n)] };
    writeAtomicJson(file, outcome);
    assert.deepEqual(readRecordingOutcomeFile(file), outcome);
    assert.deepEqual(readExtrasReplyFile(file), malformed);
    for (const route of ['recorded', 'fallback'] as const) {
      const budget = planningWaitBudgetMs(route, n);
      assert.ok(budget >= 0 && planningWaitBudgetMs(route, n + 1) >= budget);
      assert.equal(budget, Math.max(600_000, n * 4 + 75_000));
    }
  }
  assert.deepEqual(readdirSync(dir), ['reply']);
});

test('failed replacement removes the temporary file', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-replace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'existing');
  mkdirSync(target);
  assert.throws(() => writeAtomicJson(target, ready));
  assert.deepEqual(readdirSync(dir), ['existing']);
});
