import assert from 'node:assert/strict';
import test from 'node:test';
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
