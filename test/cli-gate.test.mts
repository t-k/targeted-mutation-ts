import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { evaluateAnalyzeGate } from '../src/cli-gate.mjs';

const PICT_ROWS = readFileSync(new URL('../verification/pict/cli-gate.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1).map(line => line.split('\t'));
const PICT_SEEDS = readFileSync(new URL('../verification/pict/cli-gate.seed.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1);

test('cli-gate PICT table retains every required seed row', () => {
  const rows = new Set(PICT_ROWS.map(row => row.join('\t')));
  for (const seed of PICT_SEEDS) assert.ok(rows.has(seed), seed);
});

// The table keeps the cases that must not be lost. The function is cheap, so every other combination runs as well.
const FACTORS = [
  ['normal', 'list'], ['none', 'SIGINT', 'SIGTERM'], ['false', 'true'], ['evaluated', 'no_sites', 'incomplete', 'baseline_error'],
  ['false', 'true'], ['false', 'true'], ['false', 'true'], ['none', 'some'], ['zero', 'positive'], ['true', 'false'],
];
const ALL_ROWS = FACTORS.reduce<string[][]>((rows, values) => rows.flatMap(row => values.map(value => [...row, value])), [[]])
  .filter(([, , analysisError, evaluation, , , , exercised, gaps]) =>
    (!['no_sites', 'baseline_error'].includes(evaluation) || (exercised === 'none' && gaps === 'zero')) &&
    (evaluation !== 'baseline_error' || analysisError === 'true'));

test('every PICT row is one of the combinations', () => {
  const all = new Set(ALL_ROWS.map(row => row.join('\t')));
  assert.ok(PICT_ROWS.every(row => all.has(row.join('\t'))));
});

test('evaluateAnalyzeGate matches the specification across all combinations', () => {
  for (const [
    mode,
    signal,
    analysisError,
    evaluation,
    requireExercisedRaw,
    failOnGapsRaw,
    ignoreLikelyEqRaw,
    exercisedRaw,
    gateGapsRaw,
    hasReachabilityRaw,
  ] of ALL_ROWS) {
    const list = mode === 'list';
    const interruptedSignal = signal === 'none' ? null : (signal as 'SIGINT' | 'SIGTERM');
    const hasAnalysisError = analysisError === 'true';
    const requireExercised = requireExercisedRaw === 'true';
    const failOnGaps = failOnGapsRaw === 'true';
    const ignoreLikelyEquivalent = ignoreLikelyEqRaw === 'true';
    const mutantCount = ['no_sites', 'baseline_error'].includes(evaluation) ? 0 : 4;
    const exercisedCount = exercisedRaw === 'some' ? 2 : 0;
    const gateGapCount = gateGapsRaw === 'positive' ? 1 : 0;
    const hasReachability = hasReachabilityRaw === 'true';

    const decision = evaluateAnalyzeGate({
      list,
      interruptedSignal,
      hasAnalysisError,
      evaluation,
      failOnGaps,
      requireExercised,
      ignoreLikelyEquivalent,
      gateGapCount,
      mutantCount,
      exercisedCount,
      hasReachability,
      runner: hasReachability ? 'vitest' : 'node',
      statusBreakdown: '4 unreached',
    });

    const expectedGateActive = !list && (failOnGaps || requireExercised || ignoreLikelyEquivalent);
    assert.equal(decision.gateActive, expectedGateActive);
    assert.equal(Boolean(decision.gate), !list);

    if (interruptedSignal) {
      assert.equal(decision.exitCode, interruptedSignal === 'SIGINT' ? 130 : 143);
      assert.equal(decision.gateReason, `interrupted:${interruptedSignal}`);
      assert.equal(decision.requireExercisedError, null);
    } else if (hasAnalysisError) {
      assert.equal(decision.exitCode, 1);
      // `evaluated` or `incomplete` would name another exit code.
      assert.equal(decision.gateReason, evaluation === 'baseline_error' ? 'baseline_error' : 'analysis_error');
      assert.equal(decision.requireExercisedError, null);
    } else if (!list && requireExercised && mutantCount === 0) {
      assert.equal(decision.exitCode, 1);
      assert.equal(decision.gateReason, 'require-exercised:no-sites');
      assert.match(decision.requireExercisedError ?? '', /no edit sites/);
    } else if (!list && requireExercised && exercisedCount === 0) {
      assert.equal(decision.exitCode, 1);
      assert.equal(decision.gateReason, 'require-exercised:none-exercised');
      assert.match(decision.requireExercisedError ?? '', hasReachability
        ? /0 of 4 selected edit\(s\) were exercised/ : /did not record reachability/);
    } else if (evaluation === 'incomplete') {
      // Whether gaps fail the run makes no difference: the run cannot say that there are none.
      assert.equal(decision.exitCode, 3);
      assert.equal(decision.gateReason, 'incomplete');
      assert.equal(decision.requireExercisedError, null);
    } else if (!list && failOnGaps && gateGapCount > 0) {
      assert.equal(decision.exitCode, 2);
      assert.equal(decision.gateReason, 'fail-on-gaps');
      assert.equal(decision.requireExercisedError, null);
    } else {
      assert.equal(decision.exitCode, 0);
      assert.equal(decision.gateReason, list ? null : expectedGateActive ? 'passed' : 'fail-on-gaps-disabled');
      assert.equal(decision.requireExercisedError, null);
    }

    if (decision.gate) {
      assert.equal(decision.gate.passed, decision.exitCode === 0);
      assert.equal(decision.gate.exitCode, decision.exitCode);
      assert.ok(decision.gate.reason);
      assert.equal(decision.gate.reason, decision.gateReason);
      assert.equal(decision.gate.gapCount, gateGapCount);
      assert.equal(decision.gate.failOnGaps, failOnGaps);
      assert.equal(decision.gate.requireExercised, requireExercised);
      assert.equal(decision.gate.ignoreLikelyEquivalent, ignoreLikelyEquivalent);
    }
  }
});

const base = {
  list: false, interruptedSignal: null, hasAnalysisError: false, evaluation: 'evaluated', failOnGaps: true, requireExercised: true,
  ignoreLikelyEquivalent: false, gateGapCount: 0, mutantCount: 4, exercisedCount: 0, hasReachability: false, statusBreakdown: '4 survived',
};

test('--require-exercised names the runner only where it is the reason, and what the edits came to', () => {
  const message = (runner: string) => evaluateAnalyzeGate({ ...base, runner }).requireExercisedError;
  assert.equal(message('node'), 'Error: --require-exercised failed: this --runner node run did not record reachability and 0 of 4 selected edit(s) were killed (4 survived).\n');
  assert.equal(message('vitest'), 'Error: --require-exercised failed: this run did not record reachability and 0 of 4 selected edit(s) were killed (4 survived).\n');
});

test('--require-exercised takes a scope without edits for empty, whatever the evaluation says', () => {
  assert.equal(evaluateAnalyzeGate({ ...base, mutantCount: 0 }).gateReason, 'require-exercised:no-sites');
  assert.equal(evaluateAnalyzeGate({ ...base, evaluation: 'no_sites' }).gateReason, 'require-exercised:no-sites');
});

test('an error without an evaluation still has a reason', () => {
  assert.equal(evaluateAnalyzeGate({ ...base, hasAnalysisError: true, evaluation: undefined }).gateReason, 'analysis_error');
});
