// Supervises one after-failed-trial hook on POSIX. This process stays in tmt's process group, so the signals aimed
// at that group (a terminal Ctrl-C, `timeout`) reach it; the hook's shell runs in a group of its own, so the whole
// hook can be stopped without stopping tmt. The hook's group is killed when
// - the hook runs past its time limit,
// - this process receives SIGINT, SIGTERM or SIGHUP, or
// - tmt goes away (this process is handed to another parent).
// A hook that finishes in time keeps the background processes it started.
// The outcome is written as JSON to file descriptor 3.
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { writeSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { clampTimerMs } from './timer-limit.mjs';

interface HookOutcome {
  status?: number | null;
  signal?: NodeJS.Signals | null;
  error?: string;
  timedOut?: boolean;
  interrupted?: string;
  killRefused?: string;
}

const [timeout, command] = process.argv.slice(2);
const parent = process.ppid;
let outcome: HookOutcome | undefined;
let hook: ChildProcessByStdio<null, null, Readable> | undefined;

let hookExited = false;
let stopping: ReturnType<typeof setInterval> | undefined;

// Returns the error code of a kill that reached nobody, for the outcome.
function killOnce(target: number): string | undefined {
  try {
    process.kill(target, 'SIGKILL');
    return undefined;
  } catch (error) {
    // macOS answers EPERM for a group whose only member has exited and is not reaped yet.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ESRCH' && code !== 'EPERM') throw error;
    return code;
  }
}

// Kills the hook's process group, and keeps at it until the hook's shell is gone: a group kill that reached nobody
// (EPERM, or a member that joined the group a moment later) must not leave the hook to run out its time while tmt
// waits for it.
function stopHookGroup(): string | undefined {
  if (!hook?.pid || hookExited) return undefined;
  const pid = hook.pid;
  const refused = killOnce(-pid);
  if (refused) killOnce(pid);
  if (!stopping) {
    // The shell's exit does not end this: a process that joined the group late outlives it. It ends when a kill
    // has gone through after the shell is gone, when the group is gone (ESRCH), or after five seconds.
    let left = 50;
    stopping = setInterval(() => {
      const answer = killOnce(-pid);
      if (answer === 'EPERM' && !hookExited) killOnce(pid);
      if (answer === 'ESRCH' || (answer === undefined && hookExited) || --left <= 0) clearInterval(stopping);
    }, 100);
  }
  return refused;
}

function settle(result: HookOutcome, code: number): void {
  if (outcome) return;
  outcome = result;
  clearTimeout(deadline);
  clearInterval(parentWatch);
  try {
    writeSync(3, JSON.stringify(result));
  } catch {
    // Nobody is reading the outcome any more.
  }
  process.exitCode = code;
}

function interrupt(result: HookOutcome, code: number): void {
  if (outcome) return;
  const refused = stopHookGroup();
  settle(refused ? { ...result, killRefused: refused } : result, code);
}

const deadline = setTimeout(() => interrupt({ timedOut: true }, 124), clampTimerMs(timeout));
const parentWatch = setInterval(() => {
  if (process.ppid !== parent) interrupt({ interrupted: 'parent-exit' }, 129);
}, 200);
// The handlers are in place before the hook starts: a signal that came between would otherwise end this
// process and leave the hook holding tmt's output pipes.
for (const [signal, number] of [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1]] as const) {
  process.on(signal, () => interrupt({ interrupted: signal }, 128 + number));
}
// Only this supervisor inherits the caller's pipes. Drain stderr while the shell runs and limit how
// much is forwarded. A successful background job can keep its copy open after the shell exits.
hook = spawn(command, { shell: true, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
let remaining = 65_536;
hook.stderr.on('data', chunk => {
  if (!remaining) return;
  const prefix = chunk.subarray(0, remaining);
  remaining -= prefix.length;
  process.stderr.write(prefix);
});
hook.once('exit', (status, signal) => {
  hookExited = true;
  // Let already available diagnostics drain without waiting for handles inherited by background jobs.
  setImmediate(() => (hook!.stderr as Readable & { unref(): void }).unref());
  settle({ status, signal }, status ?? 1);
});
hook.once('error', error => settle({ error: error.message }, 1));
