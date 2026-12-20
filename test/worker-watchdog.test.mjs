import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { hookTimeoutMs } from '../src/timer-limit.mjs';
import * as budgets from '../src/session-deadline.mjs';

const rows = readFileSync(new URL('../verification/pict/worker-reset.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
for (const row of rows) {
  const [stage, timeout, elapsed, baseline] = row.split('\t');
  test('worker watchdog ' + row.replaceAll('\t', ' '), () => {
    const baselineMs = baseline === 'Hot' ? 20 : 30_000;
    const timeoutMs = { Small: 500, Default: 60_000, Long: 90_000 }[timeout];
    const trialLimit = budgets.inWorkerWatchdogLimit(baselineMs, timeoutMs);
    // A reset has its own timeout plus the two finite waits for supervisor shutdown.
    const limit = stage === 'Hook' ? (timeout === 'Small' ? 1_000 : 60_000) + 16_000
      : Math.min(15_000 + 3 * baselineMs, timeoutMs);
    const duration = limit + { Short: -1, Exact: 0, Over: 1 }[elapsed];
    const state = { at: 123, control: stage !== 'Trial', hook: stage === 'Hook' };
    assert.equal(budgets.workerWatchdogExpired(state, 123 + duration, trialLimit, timeoutMs), elapsed === 'Over');
  });
}

test('invalid timeouts use the default and the finite budget stays between one and sixty seconds', () => {
  for (const ms of [0, undefined, 'invalid', NaN, null, 60_001, Infinity]) assert.equal(hookTimeoutMs(ms), 60_000);
  for (const ms of [-Infinity, -1, 1, 999, 1000]) assert.equal(hookTimeoutMs(ms), 1000);
  for (const ms of [1001, 3000, 17_860, 59_999, 60_000]) assert.equal(hookTimeoutMs(ms), ms);
});
