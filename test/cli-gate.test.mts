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

test('evaluateAnalyzeGate matches the specification across all PICT rows', () => {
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
  ] of PICT_ROWS) {
    const list = mode === 'list';
    const interruptedSignal = signal === 'none' ? null : (signal as 'SIGINT' | 'SIGTERM');
    const hasAnalysisError = analysisError === 'true';
    const requireExercised = requireExercisedRaw === 'true';
    const failOnGaps = failOnGapsRaw === 'true';
    const ignoreLikelyEquivalent = ignoreLikelyEqRaw === 'true';
    const mutantCount = evaluation === 'no_sites' ? 0 : 4;
    const exercisedCount = exercisedRaw === 'some' ? 2 : 0;
    const gateGapCount = gateGapsRaw === 'positive' ? 3 : 0;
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
    assert.equal(Boolean(decision.gate), expectedGateActive);

    if (interruptedSignal) {
      assert.equal(decision.exitCode, interruptedSignal === 'SIGINT' ? 130 : 143);
      assert.equal(decision.gateReason, `interrupted:${interruptedSignal}`);
      assert.equal(decision.requireExercisedError, null);
    } else if (hasAnalysisError) {
      assert.equal(decision.exitCode, 1);
      assert.equal(decision.gateReason, evaluation);
      assert.equal(decision.requireExercisedError, null);
    } else if (!list && requireExercised) {
      if (evaluation === 'no_sites' || mutantCount === 0) {
        assert.equal(decision.exitCode, 1);
        assert.equal(decision.gateReason, 'require-exercised:no-sites');
        assert.match(decision.requireExercisedError ?? '', /no edit sites/);
      } else if (exercisedCount === 0) {
        assert.equal(decision.exitCode, 1);
        assert.equal(decision.gateReason, 'require-exercised:none-exercised');
        if (!hasReachability) {
          assert.match(decision.requireExercisedError ?? '', /did not record reachability/);
        } else {
          assert.match(decision.requireExercisedError ?? '', /0 of 4 selected edit\(s\) were exercised/);
        }
      } else if (failOnGaps && gateGapCount > 0) {
        assert.equal(decision.exitCode, 2);
        assert.equal(decision.gateReason, 'fail-on-gaps');
        assert.equal(decision.requireExercisedError, null);
      } else {
        assert.equal(decision.exitCode, 0);
        assert.equal(decision.gateReason, 'passed');
        assert.equal(decision.requireExercisedError, null);
      }
    } else if (failOnGaps) {
      assert.equal(decision.exitCode, gateGapCount > 0 ? 2 : 0);
      assert.equal(decision.gateReason, gateGapCount > 0 ? 'fail-on-gaps' : 'passed');
      assert.equal(decision.requireExercisedError, null);
    } else {
      assert.equal(decision.exitCode, 0);
      assert.equal(decision.gateReason, null);
      assert.equal(decision.requireExercisedError, null);
    }

    if (decision.gate) {
      assert.equal(decision.gate.exitCode, decision.exitCode);
      assert.equal(decision.gate.gapCount, gateGapCount);
      assert.equal(decision.gate.failOnGaps, failOnGaps);
      assert.equal(decision.gate.requireExercised, requireExercised);
      assert.equal(decision.gate.ignoreLikelyEquivalent, ignoreLikelyEquivalent);
    }
  }
});
