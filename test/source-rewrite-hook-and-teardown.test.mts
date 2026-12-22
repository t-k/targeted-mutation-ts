import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  analyzeNodeAsync,
  completeAnalysis,
  hookAfterFailedRuns,
  hookAfterFailedRunsAsync,
  makeAttempt,
} from '../src/analysis.mjs';
import { formatSessionFailure } from '../src/cli-output.mjs';
import { analyzeOperators } from '../src/operator-analysis.mjs';
import { applyAfterFailedTrialTotals, ensureAfterFailedTrialTracker } from '../src/standard-plan.mjs';

test('source-rewrite hookAfterFailedRuns counts failures and warns once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-hook-fail-sync-'));
  try {
    const warnings = [];
    const options = {
      'after-failed-trial': 'exit 7',
      timeout: 5,
      onHookWarning: msg => warnings.push(msg),
    };
    ensureAfterFailedTrialTracker(options);
    const wrapped = hookAfterFailedRuns(() => ({ status: 'failed' }), dir, options);
    wrapped({ trial: { site: { id: 'm1' } } });
    wrapped({ trial: { site: { id: 'm2' } } });

    const report: any = { schemaVersion: 1, mutants: [] };
    applyAfterFailedTrialTotals(report, options);
    assert.equal(report.trials?.afterFailedTrialRuns, 2);
    assert.equal(report.trials?.afterFailedTrialFailures, 2);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /--after-failed-trial/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('source-rewrite hookAfterFailedRunsAsync counts failures and warns once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-hook-fail-async-'));
  try {
    const warnings = [];
    const options = {
      'after-failed-trial': 'exit 3',
      timeout: 5,
      onHookWarning: msg => warnings.push(msg),
    };
    ensureAfterFailedTrialTracker(options);
    const wrapped = hookAfterFailedRunsAsync(async () => ({ status: 'failed' }), dir, options);
    await wrapped({ trial: { site: { id: 'm1' } } });
    await wrapped({ trial: { site: { id: 'm2' } } });

    const report: any = { schemaVersion: 1, mutants: [] };
    applyAfterFailedTrialTotals(report, options);
    assert.equal(report.trials?.afterFailedTrialRuns, 2);
    assert.equal(report.trials?.afterFailedTrialFailures, 2);
    assert.equal(warnings.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('analyzeNodeAsync reports afterFailedTrialRuns and afterFailedTrialFailures on failing hook', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-node-hook-fail-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'test'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'hook-fail-fixture', type: 'module' }));
    writeFileSync(join(dir, 'src/math.mjs'), 'export function ok(x) { return x > 10; }\n');
    writeFileSync(join(dir, 'test/math.test.mjs'), [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { ok } from '../src/math.mjs';",
      "test('boundary', () => { assert.equal(ok(10), false); assert.equal(ok(11), true); });",
    ].join('\n') + '\n');

    const warnings = [];
    const report = await analyzeNodeAsync(dir, ['src/math.mjs'], {
      runner: 'node',
      mutators: 'targeted',
      test: ['test/math.test.mjs'],
      timeout: 15,
      'after-failed-trial': 'exit 5',
      onHookWarning: msg => warnings.push(msg),
    });
    assert.equal(report.evaluation, 'evaluated');
    assert.ok((report.trials?.afterFailedTrialRuns ?? 0) >= 1);
    assert.equal(report.trials?.afterFailedTrialFailures, report.trials?.afterFailedTrialRuns);
    assert.equal(warnings.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('formatSessionFailure preserves teardownOverran flag from error event', () => {
  const failure = formatSessionFailure({
    runnerLabel: 'Vitest',
    events: [{ error: 'A Vitest instance did not finish closing within 5 s', teardownOverran: true }],
    run: { status: 1, stderr: '' },
  });
  assert.equal(failure.teardownOverran, true);
  assert.match(failure.reason, /did not finish closing/);
});

test('analyzeOperators leaves unsettled comparison trials unevaluated when session stopped on teardown overrun', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-teardown-overrun-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'teardown-overrun', type: 'module' }));
    const src = 'export function check(x) { return x > 0; }\n';
    writeFileSync(join(dir, 'src/check.mjs'), src);

    let attemptCalls = 0;
    const site = {
      id: 'cmp-1',
      location: { file: 'src/check.mjs', line: 1, column: 35, start: 34, end: 39 },
      rule: 'comparison-boundary/v1',
      operator: '>',
      original: '>',
      edit: [36, 37],
      replacement: '>=',
    };
    const trial = {
      site,
      rule: site.rule,
      edit: site.edit,
      replacement: site.replacement,
      observation: { rows: [], loaded: true, complete: true },
    };
    const prepared = {
      root: dir,
      report: { schemaVersion: 1, runner: 'vitest', extraction: [], mutants: [], diagnostics: [], evaluation: 'evaluated', instrumented: { stable: true }, baseline: { status: 'passed', tests: 1 } },
      options: { runner: 'vitest', mutators: 'targeted' },
      attempt: () => {
        attemptCalls++;
        return { status: 'passed', tests: [{ id: 't1', name: 't1', status: 'passed' }] };
      },
      baseline: { status: 'passed', tests: [{ id: 't1', name: 't1', status: 'passed' }] },
      baselineMs: 10,
      traced: { status: 'passed', trace: [] },
      trace: [],
      trials: [trial],
      skips: new Set(),
      subjects: [{ file: 'src/check.mjs', input: Buffer.from(src), sites: [site] }],
    };

    const report: any = await analyzeOperators(dir, ['src/check.mjs'], { runner: 'vitest', mutators: 'targeted' }, ({
      prepareAnalysis: () => prepared as any,
      completeAnalysis,
      analyzeConventional: async () => ({
        schemaVersion: 1,
        runner: 'vitest',
        extraction: [],
        baseline: { status: 'passed', tests: 1 },
        evaluation: 'incomplete',
        sessionFailure: {
          reason: 'A Vitest instance did not finish closing within 5 s',
          teardownOverran: true,
        },
        mutants: [],
        diagnostics: [],
      }),
    } as any));

    assert.equal(attemptCalls, 0, 'must not launch fresh source-rewrite trials after teardown overrun');
    assert.equal(report.evaluation, 'incomplete');
    assert.equal(report.sessionFailure?.teardownOverran, true);
    assert.equal(report.mutants.length, 1);
    assert.equal(report.mutants[0].status, 'unevaluated');
    assert.match(report.mutants[0].statusReason ?? '', /did not finish closing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('makeAttempt invokes afterRun before retrying an overlapping failed trace run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-make-attempt-retry-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    const src = 'export function ok(x) { return x > 0; }\n';
    writeFileSync(join(dir, 'src/ok.mjs'), src);
    const events = [];
    let call = 0;
    const runner = (_workspace, _temp, settings) => {
      call++;
      events.push(`run:${call}:sync=${Boolean(settings.synchronousTrace)}`);
      if (call === 1) {
        // Trigger inspectTrace overlap: true (a foreign writer appends while another chunk is open).
        writeFileSync(settings.trace, [
          '{"traceWriter":"w1"}',
          '{"traceBuffer":"open"}',
          '{"traceWriter":"w2"}',
        ].join('\n') + '\n');
        return { status: 'failed', tests: [] };
      }
      writeFileSync(settings.trace, '');
      return { status: 'passed', tests: [] };
    };
    const afterRun = (attempt, settings) => {
      events.push(`afterRun:${attempt.status}:sync=${Boolean(settings.synchronousTrace)}`);
    };
    const result: any = makeAttempt(
      dir,
      [],
      runner,
      [],
      new Map(),
      { tracing: true, activate: 'site-1' },
      [],
      afterRun,
    );
    assert.equal(result.status, 'passed');
    assert.equal(call, 2);
    assert.deepEqual(events, [
      'run:1:sync=false',
      'afterRun:failed:sync=false',
      'run:2:sync=true',
      'afterRun:passed:sync=true',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('analyzeOperators merges session and focused source-rewrite hook counts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-merge-hook-trials-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'merge-hook-trials', type: 'module' }));
    const src = 'export function check(x) { return x > 0; }\n';
    writeFileSync(join(dir, 'src/check.mjs'), src);

    const warnings = [];
    const options = {
      runner: 'vitest',
      mutators: 'targeted',
      'after-failed-trial': 'exit 9',
      timeout: 5,
      onHookWarning: msg => warnings.push(msg),
    };
    const site = {
      id: 'cmp-1',
      location: { file: 'src/check.mjs', line: 1, column: 35, start: 34, end: 39 },
      rule: 'comparison-boundary/v1',
      operator: '>',
      original: '>',
      edit: [36, 37],
      replacement: '>=',
    };
    const trial = {
      site,
      rule: site.rule,
      edit: site.edit,
      replacement: site.replacement,
      observation: { rows: [], loaded: true, complete: true },
    };

    const report: any = await analyzeOperators(dir, ['src/check.mjs'], options, ({
      prepareAnalysis: (_p, _f, prepOpts): any => ({
        root: dir,
        report: { schemaVersion: 1, runner: 'vitest', extraction: [], mutants: [], diagnostics: [], evaluation: 'evaluated', instrumented: { stable: true }, baseline: { status: 'passed', tests: 1 } },
        options: prepOpts,
        attempt: hookAfterFailedRuns(() => ({ status: 'failed', tests: [{ id: 't1', name: 't1', status: 'failed' }] }), dir, prepOpts),
        baseline: { status: 'passed', tests: [{ id: 't1', name: 't1', status: 'passed' }] },
        baselineMs: 10,
        traced: { status: 'passed', trace: [] },
        trace: [],
        trials: [trial],
        skips: new Set(),
        subjects: [{ file: 'src/check.mjs', input: Buffer.from(src), sites: [site] }],
      }),
      completeAnalysis,
      analyzeConventional: async () => ({
        schemaVersion: 1,
        runner: 'vitest',
        extraction: [],
        baseline: { status: 'passed', tests: 1 },
        evaluation: 'evaluated',
        trials: { workers: 1, inWorker: 1, isolated: 1, afterFailedTrialRuns: 2, afterFailedTrialFailures: 1 },
        mutants: [],
        diagnostics: [],
      }),
    } as any));

    assert.equal(report.trials?.afterFailedTrialRuns, 3);
    assert.equal(report.trials?.afterFailedTrialFailures, 2);
    assert.equal(warnings.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
