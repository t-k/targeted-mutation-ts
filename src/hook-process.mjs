// Supervises one after-failed-trial hook on POSIX. This process stays in tmt's process group, so the signals aimed
// at that group (a terminal Ctrl-C, `timeout`) reach it; the hook's shell runs in a group of its own, so the whole
// hook can be stopped without stopping tmt. The hook's group is killed when
// - the hook runs past its time limit,
// - this process receives SIGINT, SIGTERM or SIGHUP, or
// - tmt goes away (this process is handed to another parent).
// A hook that finishes in time keeps the background processes it started.
// The outcome is written as JSON to file descriptor 3.
import { spawn } from 'node:child_process';
import { writeSync } from 'node:fs';
import { clampTimerMs } from './timer-limit.mjs';

const [timeout, command] = process.argv.slice(2);
const parent = process.ppid;
let outcome;
let hook;

function stopHookGroup() {
  if (!hook?.pid) return;
  try {
    process.kill(-hook.pid, 'SIGKILL');
  } catch (error) {
    // macOS answers EPERM for a group whose only member has exited and is not reaped yet.
    if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
  }
}

function settle(result, code) {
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

function interrupt(result, code) {
  if (outcome) return;
  stopHookGroup();
  settle(result, code);
}

const deadline = setTimeout(() => interrupt({ timedOut: true }, 124), clampTimerMs(timeout));
const parentWatch = setInterval(() => {
  if (process.ppid !== parent) interrupt({ interrupted: 'parent-exit' }, 129);
}, 200);
// The handlers are in place before the hook starts: a signal that came between would otherwise end this
// process and leave the hook holding tmt's output pipes.
for (const [signal, number] of [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1]]) {
  process.once(signal, () => interrupt({ interrupted: signal }, 128 + number));
}
hook = spawn(command, { shell: true, detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
hook.once('exit', (status, signal) => settle({ status, signal }, status ?? 1));
hook.once('error', error => settle({ error: error.message }, 1));
