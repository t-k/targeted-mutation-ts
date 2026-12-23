import type { TestIdentity } from './playwright-bridge.mjs';
import {
  classifyPlaywrightWarmTrial,
  hasHitLimitFailure,
  verifyPlaywrightControl,
  type PlaywrightPass,
  type TrialPlan,
  type WarmTrialDecision,
} from './playwright-plan.mjs';

// The order of trial, reset and control runs that decides one edit. `--after-failed-trial` resets state outside the
// web server (a database), which a server restart keeps. A trial that passes can pollute that state without a reset,
// so a later failure may be the pollution's doing. verification/tla/PlaywrightTargetedSession.tla models both orders.

export interface ResetOutcome {
  ran: boolean;
  ok: boolean;
}

type Reset = (reason: string) => Promise<ResetOutcome>;

const resetFailed = (reset: ResetOutcome): boolean => reset.ran && !reset.ok;
const wasReset = (reset: ResetOutcome): boolean => reset.ran && reset.ok;

export async function decideWarmTrial<Pass extends PlaywrightPass>({ activeId, plan, passedTests, runTrial, runControl, reset }: {
  activeId: string | number;
  plan: TrialPlan;
  passedTests: Map<string, TestIdentity>;
  runTrial: () => Promise<Pass>;
  runControl: (testIds: string[]) => Promise<PlaywrightPass>;
  reset: Reset;
}): Promise<{ decision: WarmTrialDecision; trialPass: Pass; executedTestIds: string[] }> {
  let trialPass = await runTrial();
  const executed = (): string[] => {
    const ran = (trialPass.tests ?? []).map(t => t.id!).filter(id => passedTests.has(id));
    return ran.length ? ran : plan.orderedTestIds ?? [];
  };
  const unusableReset = () => ({
    decision: { verdict: 'fallback' as const, reason: 'after-failed-trial-error', needsServerRestart: true },
    trialPass,
    executedTestIds: executed(),
  });

  if (trialPass.status !== 'passed') {
    const first = await reset(trialPass.status ?? 'failed');
    if (resetFailed(first)) return unusableReset();
    // The failure may come from what an earlier trial left behind, which the hook has just removed. The run from the
    // reset state replaces it.
    if (wasReset(first) && trialPass.status === 'failed' && !hasHitLimitFailure(trialPass)) {
      trialPass = await runTrial();
      if (trialPass.status !== 'passed' && resetFailed(await reset(trialPass.status ?? 'failed'))) return unusableReset();
    }
  }

  const executedTestIds = executed();
  let controlPass = await runControl(executedTestIds);
  if (!verifyPlaywrightControl(controlPass, executedTestIds, activeId, plan.perTestHits) && wasReset(await reset('control-failed'))) {
    controlPass = await runControl(executedTestIds);
  }
  return {
    decision: classifyPlaywrightWarmTrial({ activeId, plan, trialPass, controlPass, executedTestIds, passedTests }),
    trialPass,
    executedTestIds,
  };
}

export interface IsolatedOutcome {
  status: string;
  statusReason?: string;
  [key: string]: unknown;
}

// `runTrial` starts a fresh server with the edit active and resets state after a failure; `runControl` starts one
// without the edit and runs the given tests.
export async function decideIsolatedTrial<Outcome extends IsolatedOutcome>({ runTrial, runControl, reset }: {
  runTrial: () => Promise<{ outcome: Outcome; ranTestIds: string[]; reset: ResetOutcome }>;
  runControl: (testIds: string[]) => Promise<{ ok: boolean; reason?: string }>;
  reset: Reset;
}): Promise<Outcome | IsolatedOutcome> {
  let trial = await runTrial();
  if (trial.outcome.status === 'killed' && wasReset(trial.reset)) trial = await runTrial();
  if (trial.outcome.status !== 'killed') return trial.outcome;

  let control = await runControl(trial.ranTestIds);
  if (!control.ok && wasReset(await reset('control-failed'))) control = await runControl(trial.ranTestIds);
  if (control.ok) return trial.outcome;
  return {
    status: 'unstable',
    statusReason: `The failure could not be attributed to this edit: ${control.reason ?? 'the same tests also fail without the edit (state left outside the webServer, or a flaky test)'}`,
    ...(trial.outcome.fallback === undefined ? {} : { fallback: trial.outcome.fallback }),
  };
}
