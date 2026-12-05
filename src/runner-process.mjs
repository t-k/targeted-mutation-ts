import { spawn, spawnSync } from 'node:child_process';
import { renameSync, writeFileSync } from 'node:fs';
import { clampTimerMs } from './timer-limit.mjs';

const [pidReport, timeout, command, ...args] = process.argv.slice(2);
const parent = process.ppid;
const child = spawn(process.execPath, [command, ...args], { detached: process.platform !== 'win32', stdio: 'inherit' });
let closed = false;
let status;
let interrupted = false;

function signalChild(signal) {
  if (!child.pid) return false;
  try {
    if (process.platform === 'win32') {
      // Kill the entire process tree on Windows so nested test workers (e.g. `node:test` isolation: 'process')
      // do not outlive a timed-out runner and lock or keep burning CPU in the temporary workspace.
      const killed = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      if (killed.status === 0) return false;
      return child.kill(signal);
    }
    return process.kill(-child.pid, signal);
  } catch (error) {
    // macOS answers EPERM for a group whose only member has exited and is not reaped yet.
    if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
    return false;
  }
}

// The parent stops whatever a `.pid` file names when it cleans up after an interruption. Once this supervisor
// has ended its group the number is free for the system to hand to an unrelated process, so the file is renamed:
// the number stays readable for reports and is no longer a target.
function forgetChild() {
  try {
    renameSync(pidReport, pidReport + '.done');
  } catch {
    // The temporary directory may already be gone.
  }
}

function finish(code) {
  if (closed) return;
  closed = true;
  clearTimeout(deadline);
  clearInterval(parentWatch);
  status = interrupted ? 124 : code;
  if (!signalChild('SIGTERM')) {
    forgetChild();
    process.exitCode = status;
    return;
  }
  setTimeout(() => {
    signalChild('SIGKILL');
    forgetChild();
    process.exitCode = status;
  }, 120);
}

const deadline = setTimeout(() => {
  interrupted = true;
  finish(124);
}, clampTimerMs(timeout));
const parentWatch = process.platform === 'win32' ? null : setInterval(() => {
  if (process.ppid === parent) return;
  interrupted = true;
  finish(124);
}, 200);
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    interrupted = true;
    finish(124);
  });
}
child.once('spawn', () => writeFileSync(pidReport, String(child.pid)));
child.once('exit', code => finish(code ?? 1));
child.once('error', error => {
  console.error(error.message);
  finish(1);
});
