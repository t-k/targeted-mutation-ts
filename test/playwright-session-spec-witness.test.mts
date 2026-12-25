import assert from 'node:assert/strict';
import test from 'node:test';
import { attachPlaywrightSpecWitnesses } from '../src/operator-analysis.mjs';

// The warm Playwright session reports a dropped left operand of `||` as `ignored-operand/v1`. The targeted gap
// carries the operator as `logicalOperator` together with `leftSpan`, and the session mutant has no `operator`
// field. A `specification.playwright` entry written for the source-rewrite rule `jsx-disabled-drop-left/v1`
// must still attach its witness to that gap.
function leftDropFixture(): any {
  const location = { file: 'src/save.tsx', line: 2, column: 53, start: 115, end: 131 };
  const allMutants = [
    { id: 'left', site: 'left', rule: 'ignored-operand/v1', location, edit: [115, 131], original: 'saving || !valid',
      replacement: '(saving, !valid)', status: 'survived', evidence: 'reexecuted' },
    { id: 'right', site: 'right', rule: 'ignored-operand/v1', location: { ...location, column: 63 }, edit: [115, 131],
      original: 'saving || !valid', replacement: '(saving || (!valid, false))', status: 'killed', evidence: 'reexecuted' },
  ];
  const diagnostics = [{
    kind: 'INPUT GAP', site: 'left', location, rule: 'ignored-operand/v1', expression: 'saving || !valid',
    leftSpan: [115, 121], logicalOperator: '||',
    mutations: [{ rule: 'ignored-operand/v1', edit: [115, 131], replacement: '(saving, !valid)', evidence: 'reexecuted' }],
    reachedBy: 1, missing: 'a test in which `saving` is truthy',
  }];
  const trials = [];
  const baseTest = { id: 't1', project: 'chromium', file: 'e2e/app.spec.ts', name: 'base', status: 'passed' };
  const witnessTest = status => ({ id: 'w1', project: 'chromium', file: 'e2e/w.spec.ts', name: 'w', status });
  const prepared: any = {
    specification: { playwright: [{
      file: 'src/save.tsx', rule: 'jsx-disabled-drop-left/v1', operator: '||',
      requirement: 'A valid form cannot be submitted again while its first request is pending.',
      witness: 'variants/pending.ts',
    }] },
    attempt: ({ isBaseline, trial }) => {
      if (isBaseline) return { status: 'passed', tests: [baseTest] };
      if (!trial) return { status: 'passed', witnessFile: 'e2e/w.spec.ts', tests: [baseTest, witnessTest('passed')] };
      trials.push(trial);
      return { status: 'failed', witnessFile: 'e2e/w.spec.ts', tests: [baseTest, witnessTest('failed')] };
    },
  };
  return { allMutants, diagnostics, prepared, trials };
}

test('session spec witness: jsx-disabled-drop-left/v1 matches an ignored-operand/v1 left drop that only names logicalOperator', async () => {
  const { allMutants, diagnostics, prepared, trials } = leftDropFixture();
  const { diagnostics: out } = await attachPlaywrightSpecWitnesses(prepared, diagnostics, allMutants);
  assert.equal(out.length, 1);
  assert.equal(out[0].requirement, 'A valid form cannot be submitted again while its first request is pending.');
  assert.equal(out[0].suggestedTestFile, 'variants/pending.ts');
  assert.deepEqual(out[0].verification, { baselineWithWitness: 'passed', rewriteWithWitness: 'failed' });
  assert.equal(trials.length, 1);
  assert.equal(trials[0].replacement, '(saving, !valid)');
});

test('session spec witness: the right-operand drop of the same || is not matched to jsx-disabled-drop-left/v1', async () => {
  const { allMutants, diagnostics, prepared, trials } = leftDropFixture();
  const right = { ...diagnostics[0], site: 'right', leftSpan: undefined, logicalOperator: '||',
    mutations: [{ rule: 'ignored-operand/v1', edit: [115, 131], replacement: '(saving || (!valid, false))' }] };
  delete right.leftSpan;
  const { diagnostics: out } = await attachPlaywrightSpecWitnesses(prepared, [right], allMutants);
  assert.equal(out[0].requirement, undefined);
  assert.equal(trials.length, 0);
});

test('session spec witness: a left drop of && is not matched to the || spec entry', async () => {
  const { allMutants, diagnostics, prepared, trials } = leftDropFixture();
  const andGap = { ...diagnostics[0], logicalOperator: '&&', expression: 'saving && !valid' };
  const { diagnostics: out } = await attachPlaywrightSpecWitnesses(prepared, [andGap], allMutants);
  assert.equal(out[0].requirement, undefined);
  assert.equal(trials.length, 0);
});

// A witness run that does not pass is reported to the caller, which runs `--after-failed-trial` before the next run.
test('session spec witness: every witness run that did not pass is reported, in order, with the edit it belongs to', async () => {
  const { allMutants, diagnostics, prepared } = leftDropFixture();
  const failed = [];
  await attachPlaywrightSpecWitnesses(prepared, diagnostics, allMutants, (status, mutantId) => failed.push([status, mutantId]));
  // The witness passes on the original source and fails with the edit.
  assert.equal(failed.length, 1);
  assert.equal(failed[0][0], 'failed');
  assert.equal(typeof failed[0][1], 'string');
  assert.ok(failed[0][1].length > 0);

  const order = [];
  const failingOnOriginal = {
    ...prepared,
    attempt: settings => {
      const run = prepared.attempt(settings);
      if (settings.isBaseline) return run;
      order.push(settings.trial ? 'edited' : 'original');
      return settings.trial ? run : { ...run, status: 'timeout' };
    },
  };
  const both = [];
  await attachPlaywrightSpecWitnesses(failingOnOriginal, diagnostics, allMutants, status => { both.push(status); order.push('hook'); });
  assert.deepEqual(both, ['timeout', 'failed']);
  assert.deepEqual(order, ['original', 'hook', 'edited', 'hook']);
});

test('an interrupted witness leaves the surviving verdict unconfirmed and starts no rewrite or reset', async () => {
  const { allMutants, diagnostics, prepared } = leftDropFixture();
  const controller = new AbortController();
  const calls = [];
  const run = prepared.attempt;
  prepared.options = { signal: controller.signal };
  prepared.attempt = async args => {
    if (args.isBaseline) return run(args);
    calls.push(args.trial ? 'rewrite' : 'original');
    controller.abort('SIGINT');
    return { status: 'error', tests: [] };
  };
  const out = await attachPlaywrightSpecWitnesses(prepared, diagnostics, allMutants, () => calls.push('reset'));
  assert.deepEqual(calls, ['original']);
  assert.equal(out.diagnostics[0].verification.rewriteWithWitness, 'unconfirmed');
});

test('warm Playwright reports session phases and adds focused trial time', async () => {
  const { analyzeOperators } = await import('../src/operator-analysis.mjs');
  const report = { runner: 'playwright', evaluation: 'evaluated', mutants: [], diagnostics: [], extraction: [], baseline: { status: 'passed', tests: 1 } };
  const timings = { extractMs: 2, copyMs: 3, baselineMs: 5, recordingMs: 5, trialsMs: 7 };
  const result = await analyzeOperators('.', [], { runner: 'playwright', mutators: 'targeted' } as any, {
    analyzePlaywrightSession: async () => ({ ...report, timings }),
    prepareAnalysisFromTrace: () => ({ subjects: [], options: {}, report: { ...report, timings: { copyMs: 4, trialsMs: 11 } } }),
  } as any);
  const { totalMs, ...phases } = JSON.parse(JSON.stringify(result)).timings;
  assert.ok(Number.isFinite(totalMs) && totalMs >= 0);
  assert.deepEqual(phases, { ...timings, copyMs: 7, trialsMs: 18 });
});
