import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { clampTimerMs } from './timer-limit.mjs';

// A session's overall time limit is estimated before the session starts. Work that only the session can measure
// (managed server restarts, `--after-failed-trial` hooks) and trials it adds later (derived edits, verification
// re-runs, isolated fallbacks after a warm attempt) are granted to that limit as they happen. The session writes
// the cumulative grant to a file; the supervisor and the parent read it when their timer fires. A session that
// hangs grants nothing more, so it still stops at the estimate plus what it had granted before.
export const DEADLINE_EXTENSION_ENV = 'TMT_DEADLINE_EXTENSION_FILE';

export function readDeadlineExtension(file) {
  if (!file) return 0;
  try {
    const value = Number(JSON.parse(readFileSync(file, 'utf8')));
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  } catch {
    return 0;
  }
}

// Returns a function that adds `ms` to the cumulative grant. Grants only grow.
export function createDeadlineGrant(file) {
  let total = 0;
  return ms => {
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
export function armExtendableDeadline({ limitMs, extensionFile, onExpire, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let applied = 0;
  let owed = Math.max(1, Number(limitMs) || 0);
  let timer = null;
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
export function inWorkerWatchdogLimit(baselineMs, runTimeoutMs) {
  return Math.min(15_000 + 3 * Math.max(0, Number(baselineMs) || 0), runTimeoutMs);
}
