// Node timers hold a signed 32-bit delay. A longer delay is replaced by 1 ms, which would end a long campaign
// as it starts, so every watchdog delay is capped at the longest one a timer can hold (about 24.8 days).
export const MAX_TIMER_MS = 2 ** 31 - 1;

// Allow the POSIX supervisor time to stop the hook group, then bound a final escalation.
export const HOOK_SUPERVISOR_GRACE_MS = 10_000;
export const HOOK_ESCALATION_MS = 6_000;

export function hookTimeoutMs(ms: unknown): number {
  return Math.max(1_000, Math.min(Number(ms) || 60_000, 60_000));
}

export function clampTimerMs(ms: unknown, headroom = 0): number {
  const value = Number(ms);
  const longest = MAX_TIMER_MS - headroom;
  if (!Number.isFinite(value)) return value > 0 ? longest : 1;
  return Math.max(1, Math.min(Math.floor(value), longest));
}
