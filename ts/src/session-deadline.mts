import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { clampTimerMs, HOOK_ESCALATION_MS, HOOK_SUPERVISOR_GRACE_MS, hookTimeoutMs } from './timer-limit.mjs';

// A session's overall time limit is estimated before the session starts. Work that only the session can measure
// (managed server restarts, `--after-failed-trial` hooks) and trials it adds later (derived edits, verification
// re-runs, isolated fallbacks after a warm attempt) are granted to that limit as they happen. The session writes
// the cumulative grant to a file; the supervisor and the parent read it when their timer fires. A session that
// hangs grants nothing more, so it still stops at the estimate plus what it had granted before.
export const DEADLINE_EXTENSION_ENV = 'TMT_DEADLINE_EXTENSION_FILE';

export function combinedTrialMs(warmMs: number | undefined, isolatedMs: number): number {
  return (warmMs ?? 0) + Math.max(0, Math.round(isolatedMs));
}

export function readDeadlineExtension(file?: string | null): number {
  if (!file) return 0;
  try {
    const value = Number(JSON.parse(readFileSync(file, 'utf8')));
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  } catch {
    return 0;
  }
}

// Returns a function that adds `ms` to the cumulative grant. Grants only grow.
export function createDeadlineGrant(file?: string | null): (ms: number) => number {
  let total = 0;
  return (ms: number) => {
    const value = Math.ceil(Number(ms));
    if (!file || !Number.isFinite(value) || value <= 0) return total;
    total += value;
    try {
      const part = `${file}.${process.pid}.part`;
      writeFileSync(part, String(total));
      renameSync(part, file);
    } catch {
      // A grant that cannot be written leaves the earlier limit in force.
    }
    return total;
  };
}

// Arms a timer for `limitMs` that, when it fires, waits on for any part of the cumulative grant not yet applied.
export interface ExtendableDeadlineOptions<T = ReturnType<typeof setTimeout>> {
  limitMs: number;
  extensionFile?: string | null;
  onExpire: () => void;
  setTimer?: (fn: () => void, ms: number) => T;
  clearTimer?: (timer: T) => void;
}

export function armExtendableDeadline<T = ReturnType<typeof setTimeout>>({ limitMs, extensionFile, onExpire, setTimer = setTimeout as unknown as (fn: () => void, ms: number) => T, clearTimer = clearTimeout as unknown as (timer: T) => void }: ExtendableDeadlineOptions<T>): { cancel(): void } {
  let applied = 0;
  let owed = Math.max(1, Number(limitMs) || 0);
  let timer: T | null = null;
  let cancelled = false;
  const arm = () => {
    const delay = clampTimerMs(owed);
    owed -= delay;
    timer = setTimer(fire, delay);
  };
  function fire() {
    timer = null;
    if (cancelled) return;
    if (owed > 0) {
      arm();
      return;
    }
    const granted = readDeadlineExtension(extensionFile);
    if (granted > applied) {
      owed = granted - applied;
      applied = granted;
      arm();
      return;
    }
    onExpire();
  }
  arm();
  return {
    cancel() {
      cancelled = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
  };
}

// The in-worker Vitest watchdog for one trial or control run: three baselines and 15 seconds, but never longer than
// the per-trial `--timeout`, which bounds the fresh run that replaces a stuck worker anyway.
export function inWorkerWatchdogLimit(baselineMs: number, runTimeoutMs: number): number {
  return Math.min(15_000 + 3 * Math.max(0, Number(baselineMs) || 0), runTimeoutMs);
}

// A silent reset gets the time needed for its own timeout and bounded teardown. A new control
// gets the regular trial limit, measured from the start of that control.
export function workerWatchdogExpired({ at, hook }: { at: number; hook?: boolean }, now: number, trialLimit: number, runTimeoutMs: number): boolean {
  const limit = hook ? hookTimeoutMs(runTimeoutMs) + HOOK_SUPERVISOR_GRACE_MS + HOOK_ESCALATION_MS : trialLimit;
  return now - at > limit;
}

// The share of the overall Vitest session limit for one edit: its trial and the control run that follows it inside a
// worker, each of which may take up to the per-run limit, and 10 seconds around them.
export function plannedEditShareMs(runTimeoutMs: number): number {
  return 2 * Math.max(0, Number(runTimeoutMs) || 0) + 10_000;
}

// The share counts one test module per edit. Inside a worker an edit gets a trial and a control run in every test
// module that reaches it, so each further module is two more passes of up to the in-worker limit.
export function furtherModulesGrantMs(moduleCount: number, perPassLimitMs: number): number {
  return Math.max(0, (Number(moduleCount) || 0) - 1) * 2 * Math.max(0, Number(perPassLimitMs) || 0);
}

// The estimate gives each edit its trial and control (`plannedEditShareMs`). An edit whose in-worker attempt went unanswered,
// stopped with its worker, or otherwise needs a fresh run, costs that fresh run on top of the attempt. A sampled
// `--verify-trials` re-run is granted when it is sampled, and an edit that only ever runs fresh is the run the
// estimate counted.
export function freshRunGrantMs({ runTimeoutMs, inWorkerAttempted, sampled }: { runTimeoutMs: number; inWorkerAttempted?: boolean; sampled?: boolean }): number {
  return inWorkerAttempted && !sampled ? Math.max(0, Number(runTimeoutMs) || 0) + 10_000 : 0;
}

export function planningWaitBudgetMs(_outcome: 'recorded' | 'fallback', baselineTimeoutMs: number): number {
  // Even a published recording can fail validation in the parent and require a full independent pass.
  return Math.max(600_000, (Number(baselineTimeoutMs) || 0) * 4 + 75_000);
}

// Create one grant per planning wait and call it before blocking on the reply.
export function createPlanningWaitGrant(grant: (ms: number) => void, baselineTimeoutMs: number): (outcome: 'recorded' | 'fallback') => void {
  let granted = false;
  return outcome => {
    if (granted) return;
    granted = true;
    grant(planningWaitBudgetMs(outcome, baselineTimeoutMs));
  };
}
