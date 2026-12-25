export type InterruptSignal = 'SIGINT' | 'SIGTERM';

export const signalExitCode = (signal: InterruptSignal): number => signal === 'SIGINT' ? 130 : 143;

export interface AnalyzeGateInput {
  list: boolean;
  interruptedSignal: InterruptSignal | null;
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
  passed: boolean;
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

// Exit codes shared by the tools of the TMT family: 128+n for a signal, then 1 for an error, 3 for an incomplete run,
// 2 for gaps and 0. The first that applies wins.
export function evaluateAnalyzeGate(input: AnalyzeGateInput): AnalyzeGateDecision {
  const gateActive = !input.list && (input.failOnGaps || input.requireExercised || input.ignoreLikelyEquivalent);
  const checksExercised = !input.list && input.requireExercised;
  let exitCode = 0;
  let gateReason: string | null = null;
  let requireExercisedError: string | null = null;

  if (input.interruptedSignal) {
    exitCode = signalExitCode(input.interruptedSignal);
    gateReason = `interrupted:${input.interruptedSignal}`;
  } else if (input.hasAnalysisError) {
    exitCode = 1;
    // Not the evaluation: with a source that does not parse it can be `evaluated`, or `incomplete`, which is the reason for 3.
    gateReason = input.evaluation === 'baseline_error' ? 'baseline_error' : 'analysis_error';
  } else if (checksExercised && (input.evaluation === 'no_sites' || input.mutantCount === 0)) {
    gateReason = 'require-exercised:no-sites';
    requireExercisedError = 'Error: --require-exercised failed: no edit sites in the selected scope.\n';
    exitCode = 1;
  } else if (checksExercised && input.exercisedCount === 0) {
    const detail = !input.hasReachability
      ? `this ${input.runner === 'node' ? '--runner node ' : ''}run did not record reachability and 0 of ${input.mutantCount} selected edit(s) were killed (${input.statusBreakdown})`
      : `0 of ${input.mutantCount} selected edit(s) were exercised by tests (${input.statusBreakdown})`;
    gateReason = 'require-exercised:none-exercised';
    requireExercisedError = `Error: --require-exercised failed: ${detail}.\n`;
    exitCode = 1;
  } else if (input.evaluation === 'incomplete') {
    exitCode = 3;
    gateReason = 'incomplete';
  } else if (!input.list && input.failOnGaps && input.gateGapCount > 0) {
    exitCode = 2;
    gateReason = 'fail-on-gaps';
  } else if (!input.list) {
    gateReason = gateActive ? 'passed' : 'fail-on-gaps-disabled';
  }

  const gate: AnalyzeGateSummary | null = !input.list
    ? {
        passed: exitCode === 0,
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

export function onlyUnstableVerdicts(mutants: readonly { status?: string; evidence?: string }[]): boolean {
  const current = mutants.filter(m => m.evidence !== 'prior-report');
  return current.some(m => m.status === 'unstable') &&
    !current.some(m => m.status === 'error' || m.status === 'killed' || m.status === 'survived' || m.status === 'timeout');
}

export const unloadedReason = 'Source file was not loaded by the baseline tests';
export const survivorReason = 'An edit survived source-rewrite testing but remains unevaluated.';

export function hasUnevaluatedSurvivor(mutants: readonly { status?: string; sourceVerdict?: unknown; baselineUnloaded?: unknown }[]): boolean {
  return mutants.some(m => m.status === 'unevaluated' && m.sourceVerdict === 'survived' && m.baselineUnloaded !== true);
}
