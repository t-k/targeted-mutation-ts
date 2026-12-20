import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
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

function run(t, { delay, hook }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-worker-reset-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(root, 'gate.ts'), 'export const allow = (x: number) => x >= 10;\n');
  writeFileSync(join(root, 'gate.test.ts'), [
    "import { expect, test } from 'vitest';",
    "import { allow } from './gate';",
    "test('boundary', async () => {",
    '  const result = [allow(9), allow(10)];',
    '  if (result[0] || !result[1]) await new Promise(resolve => setTimeout(resolve, ' + delay + '));',
    '  expect(result).toEqual([false, true]);',
    '});',
  ].join('\n'));
  const { stdout, stderr, status } = spawnSync(process.execPath, ['bin/tmt.mjs', 'analyze', root, 'gate.ts',
    '--test', 'gate.test.ts', '--timeout', '3', '--baseline-timeout', '60', '--format', 'json', '--concurrency', '1',
    '--after-failed-trial', 'echo "$TMT_MUTANT_ID $TMT_FAILED_TRIAL_REASON" >> resets.log; ' + hook],
  { encoding: 'utf8', timeout: 120_000 });
  assert.equal(status, 0, stderr + stdout.slice(-1000));
  const report = JSON.parse(stdout);
  const resets = readFileSync(join(root, 'resets.log'), 'utf8').trim().split(/\r?\n/);
  assert.equal(report.evaluation, 'evaluated', JSON.stringify(report.trials));
  return { report, resets, stderr };
}

const skip = process.platform === 'win32';
test('a warm trial and its reset each get their own time budget before control', { skip }, t => {
  const { report, resets } = run(t, { delay: 1800, hook: 'sleep 2' });
  const boundary = report.mutants.find(m => m.rule === 'comparison-boundary/v1');
  assert.equal(boundary.status, 'killed', JSON.stringify(report.trials));
  assert.equal(boundary.fallback, undefined);
  assert.equal(resets.length, 1);
  assert.match(resets[0], /^\S+ failed$/);
  assert.equal(report.trials.afterFailedTrialRuns, resets.length);
  assert.equal(report.trials.afterFailedTrialFailures, undefined);
});

test('a failed warm reset is counted once before a successful fresh reset', { skip }, t => {
  const { report, resets, stderr } = run(t, { delay: 0, hook: 'if [ "$TMT_FAILED_TRIAL_REASON" = failed ]; then exit 4; fi' });
  const boundary = report.mutants.find(m => m.rule === 'comparison-boundary/v1');
  assert.equal(boundary.status, 'killed');
  // One switch can settle multiple report entries. Both resets name the same switch.
  const switchId = report.trials.workerStops.find(stop => stop.detail === 'after-failed-trial-error').mutants[0];
  assert.ok(switchId);
  assert.deepEqual(resets, [switchId + ' failed', switchId + ' killed']);
  assert.equal(report.trials.afterFailedTrialRuns, resets.length);
  assert.equal(report.trials.afterFailedTrialFailures, resets.filter(line => line.endsWith(' failed')).length);
  assert.equal(stderr.match(/--after-failed-trial hook failed/g)?.length, 1);
});
