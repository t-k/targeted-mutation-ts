import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { sourceTrialsAsync } from '../src/analysis.mjs';
import { analyzeUndoneChangesAsync, withUndoneChanges } from '../src/change-undone.mjs';
import { runAfterFailedTrialHook } from '../src/standard-plan.mjs';
import { analyzeWitnesses, isExpectedFailure, runAttempt } from '../src/witness-analysis.mjs';
import { evaluateContracts, prepareContracts } from '../src/witness-contracts.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// B1: plain-source trials take the shutdown signal.
test('a plain-source trial asked for after an abort neither copies the project nor runs the suite', async () => {
  const controller = new AbortController();
  controller.abort('SIGTERM');
  const missing = join(tmpdir(), 'tmt-signals-missing-project');
  const attempt = sourceTrialsAsync(missing, [], { signal: controller.signal });
  const result = await attempt({});
  assert.equal(result.status, 'error');
  assert.equal(result.output, 'aborted');
});

test('an abort stops a running Vitest plain-source trial', async () => {
  const controller = new AbortController();
  const attempt = sourceTrialsAsync('fixtures/witnesses', [], { test: ['test/queries.test.ts'], signal: controller.signal });
  const running = attempt({});
  setTimeout(() => controller.abort('SIGTERM'), 0);
  const result = await running;
  // The runner is stopped, not left to finish the suite.
  assert.notEqual(result.status, 'passed');
  assert.notEqual(result.status, 'failed');
});

// B1: the witness analysis starts no candidate or plan once the signal is aborted.
test('witness candidates and plans not started before an abort are reported as unevaluated', async () => {
  const controller = new AbortController();
  const options = {
    test: ['test/queries.test.ts', 'test/contracts.test.ts'],
    spec: 'witness-spec.json',
    signal: controller.signal,
  };
  // The analysis reads its concurrency right after the baseline run: abort at that moment.
  Object.defineProperty(options, 'concurrency', { get() { controller.abort('SIGTERM'); return 2; } });
  const report = await analyzeWitnesses('fixtures/witnesses', ['src/queries.ts', 'src/contracts.ts'], options);
  assert.equal(report.baseline?.status, 'passed');
  assert.ok(report.mutants.length > 2);
  for (const mutant of report.mutants) {
    assert.equal(mutant.status, 'unevaluated', JSON.stringify(mutant));
    assert.match(mutant.statusReason, /^Interrupted by signal \(SIGTERM\)$/);
  }
  assert.ok(report.mutants.some(mutant => mutant.rule === 'paired-source/v1'));
  assert.deepEqual(report.diagnostics, []);
  assert.equal(report.evaluation, 'incomplete');
});

function contractFixture(file = 'src/a.ts', testFile = 'test/a.test.ts') {
  const snapshots = new Map([[file, 'export const a = 1;\nexport const b = 2;\n'], [testFile, 'test("seed", () => {});\n']]);
  const selection = new Map([[file, () => true]]);
  const seed = { project: '', file: testFile, id: '1', name: 'seed', status: 'passed' };
  return { snapshots, selection, seed, baseline: { status: 'passed', tests: [seed] } };
}

const pairPlan = (file = 'src/a.ts', testFile = 'test/a.test.ts') => ({
  name: 'pair', requirement: 'r', testFile, seedTest: 'seed', observe: 'a', expected: 'x', alternate: 'y',
  edits: [
    { file, line: 1, original: 'a = 1', replacement: 'a = 2' },
    { file, line: 2, original: 'b = 2', replacement: 'b = 3' },
  ],
});

// C8: the two single-edit trials of a pair share the plan's parallel slot.
for (const concurrency of [1, 2]) {
  test(`a two-edit plan runs at most ${concurrency} trial(s) at once with concurrency ${concurrency}`, async () => {
    const { snapshots, selection, seed, baseline } = contractFixture();
    const plans = prepareContracts({ witnessPlans: [pairPlan()] }, selection, snapshots);
    let running = 0;
    let peak = 0;
    const attempt = async edits => {
      peak = Math.max(peak, ++running);
      await pause(10);
      running--;
      return edits.length === 2 ? { status: 'passed', tests: [seed] } : { status: 'failed', tests: [{ ...seed, status: 'failed' }] };
    };
    const report = { mutants: [], diagnostics: [] };
    await evaluateContracts(plans, attempt, baseline, snapshots, async () => false, report, concurrency);
    assert.equal(peak, 1);
    assert.deepEqual(report.mutants[0].singletons, [{ status: 'killed', seedFailed: true }, { status: 'killed', seedFailed: true }]);
  });
}

// C11: explicit plans name files with `/`; selection, snapshots and test results use the native separator.
test('explicit witness plans written with / match native \\ paths', () => {
  const { snapshots, selection } = contractFixture('src\\a.ts', 'test\\a.test.ts');
  const [plan, extra] = prepareContracts({ witnessPlans: [pairPlan()] }, selection, snapshots, { separator: '\\' });
  assert.equal(extra, undefined);
  assert.ok(plan, 'the plan was silently dropped');
  assert.deepEqual(plan.edits.map(edit => edit.file), ['src\\a.ts', 'src\\a.ts']);
  assert.equal(plan.testFile, 'test\\a.test.ts');
});

test('explicit witness plan paths are kept as written on POSIX', () => {
  const { snapshots, selection } = contractFixture();
  const [plan] = prepareContracts({ witnessPlans: [pairPlan()] }, selection, snapshots, { separator: '/' });
  assert.deepEqual(plan.edits.map(edit => edit.file), ['src/a.ts', 'src/a.ts']);
  assert.equal(plan.testFile, 'test/a.test.ts');
});

// C9: Vitest prints -0 as "-0", so a witness that tells -0 from 0 is kept and 0 is not taken for -0.
test('the witness verdict tells -0 from 0 the way Vitest prints them', () => {
  const target = { project: '', file: 'test.ts', id: '1', name: 'seed', status: 'passed' };
  const baseline: any = { status: 'passed', tests: [target] };
  const fail = (actual, expected): any => ({ status: 'failed', tests: [{ ...target, status: 'failed',
    assertions: [{ actual, expected, message: `marker: expected ${actual} to be ${expected}` }], failures: ['x'] }] });
  assert.equal(isExpectedFailure(fail('0', '-0'), baseline, target as any, -0, 0, 'marker'), true);
  assert.equal(isExpectedFailure(fail('-0', '0'), baseline, target as any, 0, -0, 'marker'), true);
  assert.equal(isExpectedFailure(fail('0', '0'), baseline, target as any, 0, -0, 'marker'), false);
  assert.equal(isExpectedFailure(fail(0, -0), baseline, target as any, -0, 0, 'marker'), true);
  assert.equal(isExpectedFailure(fail('1', '0'), baseline, target as any, 0, 1, 'marker'), true);
  assert.equal(isExpectedFailure(fail('true', 'false'), baseline, target as any, false, true, 'marker'), true);
});

// C23: a timed-out hook takes its descendants with it.
const posix = process.platform !== 'win32';
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a timed-out after-failed-trial hook stops the processes it started', { skip: !posix }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-hook-'));
  const pidFile = join(dir, 'child.pid');
  try {
    const result = runAfterFailedTrialHook(`sleep 30 & echo $! > "${pidFile}"; sleep 30`, { cwd: dir, timeoutMs: 1_000 });
    assert.equal(result.ran, true);
    const child = Number(readFileSync(pidFile, 'utf8'));
    await pause(100);
    const survived = alive(child);
    if (survived) process.kill(child, 'SIGKILL');
    assert.equal(survived, false, 'the hook left its child running');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a hook that finishes in time keeps the background processes it started', { skip: !posix }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-hook-'));
  const pidFile = join(dir, 'child.pid');
  try {
    const result = runAfterFailedTrialHook(`sleep 5 >/dev/null 2>&1 & echo $! > "${pidFile}"`, { cwd: dir, timeoutMs: 5_000 });
    assert.equal(result.status, 0);
    const child = Number(readFileSync(pidFile, 'utf8'));
    await pause(100);
    const survived = alive(child);
    if (survived) process.kill(child, 'SIGKILL');
    assert.equal(survived, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// B1: plans that need no trial keep their outcomes after an abort; only the trials are skipped.
test('after an abort, ignored and seedless plans keep their outcomes and no plan starts a trial', async () => {
  const { selection, seed, baseline } = contractFixture();
  const snapshots = new Map([
    ['src/a.ts', '// tmt:ignore[paired-source] covered elsewhere\nexport const a = 1;\nexport const b = 2;\nexport const c = 3;\n'],
    ['test/a.test.ts', 'test("seed", () => {});\n'],
  ]);
  const plan = (name, first, second, seedTest = 'seed') => ({ ...pairPlan(), name, seedTest, edits: [
    { file: 'src/a.ts', line: first[0], original: first[1], replacement: first[1] + '0' },
    { file: 'src/a.ts', line: second[0], original: second[1], replacement: second[1] + '0' },
  ] });
  const plans = prepareContracts({ witnessPlans: [
    plan('ignored', [2, 'a = 1'], [3, 'b = 2']),
    plan('seedless', [3, 'b = 2'], [4, 'c = 3'], 'missing'),
    plan('runnable', [3, 'b = 2'], [4, 'c = 3']),
  ] }, selection, snapshots);
  const controller = new AbortController();
  controller.abort('SIGINT');
  let trials = 0;
  const report = { mutants: [], diagnostics: [] };
  await evaluateContracts(plans, async () => { trials++; return { status: 'passed', tests: [seed] }; }, baseline, snapshots,
    async () => false, report, 2, { signal: controller.signal });
  assert.equal(trials, 0);
  assert.deepEqual(report.mutants.map(mutant => [mutant.name, mutant.status, mutant.statusReason]), [
    ['ignored', 'ignored', 'covered elsewhere'],
    ['seedless', 'unevaluated', 'Expected one passing, unmodified seed test'],
    ['runnable', 'unevaluated', 'Interrupted by signal (SIGINT)'],
  ]);
});

// B1 follow-up: a baseline stopped by the signal is an interruption, not a broken baseline.
test('a witness run whose baseline is interrupted is incomplete, not a baseline error', async () => {
  const controller = new AbortController();
  controller.abort('SIGINT');
  const report = await analyzeWitnesses('fixtures/witnesses', ['src/queries.ts', 'src/contracts.ts'], {
    test: ['test/queries.test.ts', 'test/contracts.test.ts'], spec: 'witness-spec.json', signal: controller.signal });
  assert.equal(report.evaluation, 'incomplete');
  assert.equal(report.baseline, undefined);
  assert.ok(report.mutants.length > 2);
  for (const mutant of report.mutants) {
    assert.equal(mutant.status, 'unevaluated', JSON.stringify(mutant));
    assert.equal(mutant.statusReason, 'Interrupted by signal (SIGINT)');
  }
  assert.ok(report.mutants.some(mutant => mutant.rule === 'paired-source/v1'));
  assert.deepEqual(report.diagnostics, []);
});

function undoRepository() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-undo-abort-')));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { encoding: 'latin1', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  writeFileSync(join(root, 'subject.js'), 'export const a = 1;\nexport const keep = 0;\nexport const b = 2;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  writeFileSync(join(root, 'subject.js'), 'export const a = 10;\nexport const keep = 0;\nexport const b = 20;\n');
  return root;
}

test('an undo-changes run whose baseline is interrupted is incomplete, not a baseline error', async () => {
  const root = undoRepository();
  const controller = new AbortController();
  try {
    const run = { sourceTrialsAsync: () => async () => {
      controller.abort('SIGTERM');
      return { status: 'timeout', tests: [], output: 'Vitest did not finish in time' };
    } };
    const report = await analyzeUndoneChangesAsync(root, ['subject.js'], { since: 'HEAD', signal: controller.signal }, run);
    assert.equal(report.evaluation, 'incomplete');
    assert.equal(report.baseline, undefined);
    assert.deepEqual(report.mutants.map(mutant => [mutant.location.line, mutant.status, mutant.statusReason]), [
      [1, 'unevaluated', 'Interrupted by signal (SIGTERM)'],
      [3, 'unevaluated', 'Interrupted by signal (SIGTERM)'],
    ]);
    const merged = withUndoneChanges({ mutants: [], diagnostics: [], evaluation: 'evaluated' }, report);
    assert.equal(merged.evaluation, 'incomplete');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('undo-changes trials stopped by the signal are unevaluated, not errors', async () => {
  const root = undoRepository();
  const controller = new AbortController();
  const loaded = [{ file: 'subject.test.js', name: 'runs', status: 'passed' }];
  try {
    const run = { sourceTrialsAsync: () => async settings => {
      if (settings.trial.replacement.includes('a = 1')) return { status: 'failed', tests: [{ ...loaded[0], status: 'failed' }] };
      controller.abort('SIGTERM');
      return { status: 'error', tests: [], output: 'aborted' };
    } };
    const report = await analyzeUndoneChangesAsync(root, ['subject.js'], { since: 'HEAD', concurrency: 1, signal: controller.signal,
      existingBaseline: { status: 'passed', tests: loaded, plain: true } }, run);
    assert.equal(report.evaluation, 'incomplete');
    assert.deepEqual(report.mutants.map(mutant => [mutant.location.line, mutant.status, mutant.statusReason]), [
      [1, 'killed', undefined],
      [3, 'unevaluated', 'Interrupted by signal (SIGTERM)'],
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// B1 follow-up: an abort that cuts a plan's later trials leaves the plan unevaluated instead of reporting a
// half-checked survivor. Cases from verification/pict/witness-follow-up-abort.tsv.
const followUpRows = readFileSync(new URL('../verification/pict/witness-follow-up-abort.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1).map(line => line.split('\t'));
for (const [kind, first, abortAt] of followUpRows) {
  test(`witness plan follow-ups after an abort: ${kind} / ${first} / ${abortAt}`, async () => {
    const { snapshots, selection, seed, baseline } = contractFixture();
    const written = kind === 'Paired' ? pairPlan() : { ...pairPlan(), edits: pairPlan().edits.slice(0, 1) };
    const plans = prepareContracts({ witnessPlans: [written] }, selection, snapshots);
    const controller = new AbortController();
    // The order of the trials a plan asks for.
    const phases = ['First', ...(kind === 'Paired' ? ['Singleton1', 'Singleton2'] : []), 'VerifyOriginal', 'VerifyChanged'];
    const outcomes = {
      First: first === 'Survived' ? { status: 'passed', tests: [seed] } : { status: 'failed', tests: [{ ...seed, status: 'failed' }] },
      Singleton1: { status: 'failed', tests: [{ ...seed, status: 'failed' }] },
      Singleton2: { status: 'failed', tests: [{ ...seed, status: 'failed' }] },
      VerifyOriginal: { status: 'passed', tests: [seed] },
      VerifyChanged: { status: 'failed', tests: [] },
    };
    let calls = 0;
    const attempt = async () => {
      const phase = phases[calls++];
      // A trial asked for after the abort ends at once, like runAttempt.
      if (controller.signal.aborted) return { status: 'error', tests: [], output: 'aborted' };
      if (abortAt === 'During' + phase) {
        controller.abort('SIGTERM');
        return { status: 'timeout', tests: [], output: 'Vitest did not finish in time' };
      }
      if (abortAt === 'BetweenTrials' && phase === 'First') controller.abort('SIGTERM');
      return outcomes[phase];
    };
    const verifyAppend = async (run, _baseline, edits, append) =>
      (await run([], append)).status === 'passed' && (await run(edits, append)).status === 'failed';
    const report = { mutants: [], diagnostics: [] };
    await evaluateContracts(plans, attempt, baseline, snapshots, verifyAppend, report, 1, { signal: controller.signal });
    const [result] = report.mutants;
    if (abortAt === 'Never') {
      assert.equal(result.status, first === 'Survived' ? 'survived' : 'killed');
      assert.equal(report.diagnostics.length, first === 'Survived' ? 1 : 0);
      return;
    }
    if (first === 'Killed' && abortAt !== 'DuringFirst') throw new Error('unexpected case');
    assert.equal(result.status, 'unevaluated', JSON.stringify(result));
    assert.equal(result.statusReason, 'Interrupted by signal (SIGTERM)');
    assert.equal(result.singletons, undefined);
    assert.equal(result.evidence, undefined);
    assert.deepEqual(report.diagnostics, []);
  });
}

// B1 follow-up: a candidate that survived its first trial but whose witness trials the signal cut is unevaluated.
test('a surviving witness candidate whose witness trials were cut by an abort is unevaluated', async () => {
  const controller = new AbortController();
  let cutCandidate;
  let followUps = 0;
  const runTrial = async (root, options, snapshots, edits = [], append, capture = false) => {
    const isFirstTrial = !capture && !append && edits.length === 1;
    if (cutCandidate && !isFirstTrial) followUps++;
    const result = await runAttempt(root, options, snapshots, edits, append, capture);
    // Abort right after the first candidate trial that survives, before its witness trials start.
    if (isFirstTrial && !cutCandidate && result.status === 'passed') {
      cutCandidate = edits[0];
      controller.abort('SIGTERM');
    }
    return result;
  };
  const report = await analyzeWitnesses('fixtures/witnesses', ['src/queries.ts', 'src/contracts.ts'], {
    test: ['test/queries.test.ts', 'test/contracts.test.ts'], spec: 'witness-spec.json', signal: controller.signal, concurrency: 1 }, runTrial);
  assert.ok(cutCandidate, 'no candidate survived its first trial');
  assert.ok(followUps > 0, 'the cut candidate asked for no witness trial');
  assert.equal(report.mutants.some(mutant => mutant.status === 'survived'), false, JSON.stringify(report.mutants));
  const cut = report.mutants.find(mutant => mutant.original === cutCandidate.original && mutant.replacement === cutCandidate.replacement &&
    mutant.location?.file === cutCandidate.file);
  assert.equal(cut?.status, 'unevaluated', JSON.stringify(cut));
  assert.equal(cut.statusReason, 'Interrupted by signal (SIGTERM)');
  assert.deepEqual(report.diagnostics, []);
  assert.equal(report.evaluation, 'incomplete');
});
