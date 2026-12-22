export interface AnalyzeGateInput {
  list: boolean;
  interruptedSignal: 'SIGINT' | 'SIGTERM' | null;
  hasAnalysisError: boolean;
  evaluation?: string;
  failOnGaps: boolean;
  requireExercised: boolean;
  ignoreLikelyEquivalent: boolean;
  gateGapCount: number;
  mutantCount: number;
  exercisedCount: number;
  hasReachability: boolean;
  runner?: string;
  statusBreakdown: string;
}

export interface AnalyzeGateSummary {
  failOnGaps: boolean;
  requireExercised: boolean;
  ignoreLikelyEquivalent: boolean;
  gapCount: number;
  exitCode: number;
  reason?: string;
}

export interface AnalyzeGateDecision {
  gateActive: boolean;
  exitCode: number;
  gateReason: string | null;
  requireExercisedError: string | null;
  gate: AnalyzeGateSummary | null;
}

export function evaluateAnalyzeGate(input: AnalyzeGateInput): AnalyzeGateDecision {
  const gateActive = !input.list && (input.failOnGaps || input.requireExercised || input.ignoreLikelyEquivalent);
  let exitCode = 0;
  let gateReason: string | null = null;
  let requireExercisedError: string | null = null;

  if (input.interruptedSignal) {
    exitCode = input.interruptedSignal === 'SIGINT' ? 130 : 143;
    gateReason = `interrupted:${input.interruptedSignal}`;
  } else if (input.hasAnalysisError) {
    exitCode = 1;
    gateReason = input.evaluation ?? 'error';
  } else if (!input.list && input.requireExercised) {
    if (input.evaluation === 'no_sites' || input.mutantCount === 0) {
      gateReason = 'require-exercised:no-sites';
      requireExercisedError = 'Error: --require-exercised failed: no edit sites in the selected scope.\n';
      exitCode = 1;
    } else if (input.exercisedCount === 0) {
      const detail = !input.hasReachability
        ? `this ${input.runner === 'node' ? '--runner node ' : ''}run did not record reachability and 0 of ${input.mutantCount} selected edit(s) were killed (${input.statusBreakdown})`
        : `0 of ${input.mutantCount} selected edit(s) were exercised by tests (${input.statusBreakdown})`;
      gateReason = 'require-exercised:none-exercised';
      requireExercisedError = `Error: --require-exercised failed: ${detail}.\n`;
      exitCode = 1;
    } else if (input.failOnGaps && input.gateGapCount > 0) {
      gateReason = 'fail-on-gaps';
      exitCode = 2;
    } else {
      gateReason = 'passed';
    }
  } else if (input.failOnGaps) {
    if (input.gateGapCount > 0) {
      gateReason = 'fail-on-gaps';
      exitCode = 2;
    } else {
      gateReason = 'passed';
    }
  }

  const gate: AnalyzeGateSummary | null = gateActive
    ? {
        failOnGaps: input.failOnGaps,
        requireExercised: input.requireExercised,
        ignoreLikelyEquivalent: input.ignoreLikelyEquivalent,
        gapCount: input.gateGapCount,
        exitCode,
        ...(gateReason ? { reason: gateReason } : {}),
      }
    : null;

  return { gateActive, exitCode, gateReason, requireExercisedError, gate };
}
