import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runAfterFailedTrialHook } from '../src/standard-plan.mjs';

// The after-failed-trial hook must not outlive tmt: signals that stop tmt stop the hook too, and tmt does not
// start a hook once the run is aborted.
const posix = process.platform !== 'win32';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const standardPlan = fileURLToPath(new URL('../src/standard-plan.mjs', import.meta.url));

async function waitFor(check, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await pause(25);
  }
  return check();
}

// Starts a stand-in for tmt in a process group of its own (as a shell job is), which runs one hook that starts a
// background `sleep` and then hangs. Resolves once the hook has written the background process's PID.
async function startTmtWithHangingHook(dir, { handleSignals }) {
  const pidFile = join(dir, 'child.pid');
  const doneFile = join(dir, 'done.json');
  const script = `
    import { writeFileSync } from 'node:fs';
    import { runAfterFailedTrialHook } from ${JSON.stringify(standardPlan)};
    ${handleSignals ? "for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {});" : ''}
    const started = Date.now();
    const result = runAfterFailedTrialHook(${JSON.stringify(`sleep 30 & echo $! > "${pidFile}"; sleep 30`)}, { cwd: ${JSON.stringify(dir)}, timeoutMs: 30000 });
    writeFileSync(${JSON.stringify(doneFile)}, JSON.stringify({ elapsed: Date.now() - started, result }));
  `;
  const tmt = spawn(process.execPath, ['--input-type=module', '-e', script], { detached: true, stdio: 'ignore' });
  const exited = new Promise(resolve => tmt.once('exit', resolve));
  assert.ok(await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim(), 10_000), 'the hook did not start');
  return { tmt, exited, child: Number(readFileSync(pidFile, 'utf8')), doneFile };
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  test(`${signal} sent to tmt's process group stops a running hook and everything it started`, { skip: !posix }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tmt-hook-signal-'));
    let child;
    try {
      const started = await startTmtWithHangingHook(dir, { handleSignals: false });
      child = started.child;
      process.kill(-started.tmt.pid, signal);
      await started.exited;
      assert.equal(await waitFor(() => !alive(child), 3_000), true, 'the hook outlived tmt');
    } finally {
      if (child && alive(child)) process.kill(child, 'SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('a tmt that handles the signal gets control back promptly instead of waiting for the hook', { skip: !posix }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-hook-signal-'));
  let child;
  try {
    const started = await startTmtWithHangingHook(dir, { handleSignals: true });
    child = started.child;
    process.kill(-started.tmt.pid, 'SIGINT');
    await started.exited;
    const { elapsed, result } = JSON.parse(readFileSync(started.doneFile, 'utf8'));
    // The outcome tells a signal that never arrived (timedOut) from a kill that reached nobody (killRefused).
    assert.ok(elapsed < 10_000, `the hook held tmt for ${elapsed} ms: ${JSON.stringify(result)}`);
    assert.equal(result.interrupted, 'SIGINT');
    assert.equal(result.ran, true);
    assert.notEqual(result.status, 0);
    assert.ok(result.error, 'an interrupted hook is reported as failed');
    assert.equal(await waitFor(() => !alive(child), 3_000), true, 'the hook outlived the signal');
  } finally {
    if (child && alive(child)) process.kill(child, 'SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a hook does not outlive a tmt that is killed on its own', { skip: !posix }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-hook-signal-'));
  let child;
  try {
    const started = await startTmtWithHangingHook(dir, { handleSignals: false });
    child = started.child;
    process.kill(started.tmt.pid, 'SIGKILL');
    await started.exited;
    assert.equal(await waitFor(() => !alive(child), 3_000), true, 'the hook outlived tmt');
  } finally {
    if (child && alive(child)) process.kill(child, 'SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a timed-out hook is reported as timed out', { skip: !posix }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-hook-signal-'));
  try {
    const result = runAfterFailedTrialHook('sleep 30', { cwd: dir, timeoutMs: 1_000 });
    assert.equal(result.ran, true);
    assert.equal(result.status, null);
    assert.match(result.error, /ETIMEDOUT|did not finish/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a hook reports its exit status, its stderr and the environment it was given', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-hook-signal-'));
  try {
    const result = runAfterFailedTrialHook('echo "$TMT_FAILED_TRIAL_REASON:$TMT_MUTANT_ID" 1>&2; exit 3', { cwd: dir, reason: 'timeout', mutantId: 'm-9' });
    assert.equal(result.ran, true);
    assert.equal(result.status, 3);
    assert.equal(result.error, undefined);
    assert.equal(result.stderr.trim(), 'timeout:m-9');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('no hook starts once the run is aborted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-hook-signal-'));
  const controller = new AbortController();
  controller.abort('SIGINT');
  try {
    const marker = join(dir, 'ran');
    const result = runAfterFailedTrialHook(`echo > "${marker}"`, { cwd: dir, signal: controller.signal });
    assert.equal(result.ran, false);
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The node runner's trials stopped by an abort end as errors; tmt must not run a hook for each of them.
test('trials stopped by SIGTERM do not each run the after-failed-trial hook', { skip: !posix, timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-hook-abort-'));
  const cliPath = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));
  try {
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, 'test'));
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(dir, 'src/gate.mjs'), 'export const allow = (x) => x >= 10;\nexport const deny = (x) => x < 0;\n');
    // Every mutant makes the test hang, so the trials are still running when the signal arrives.
    writeFileSync(join(dir, 'test/gate.test.mjs'), "import test from 'node:test';\nimport { allow, deny } from '../src/gate.mjs';\n" +
      "test('gate', async () => { if (!(allow(10) && !allow(9) && deny(-1) && !deny(0))) await new Promise(resolve => setTimeout(resolve, 60000)); });\n");
    const hookLog = join(dir, 'hook.log');
    const tmt = spawn(process.execPath, [cliPath, 'analyze', dir, 'src/gate.mjs', '--runner', 'node', '--test', 'test/gate.test.mjs',
      '--concurrency', '2', '--timeout', '50', '--progress', '--after-failed-trial', `echo "$TMT_FAILED_TRIAL_REASON" >> "${hookLog}"`, '--format', 'json'],
    { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    tmt.stderr.on('data', chunk => { stderr += chunk; });
    tmt.stdout.resume();
    const exited = new Promise(resolve => tmt.once('exit', resolve));
    assert.ok(await waitFor(() => /Baseline passed/.test(stderr), 60_000), stderr);
    await pause(1_500);
    tmt.kill('SIGTERM');
    await exited;
    assert.equal(existsSync(hookLog) ? readFileSync(hookLog, 'utf8') : '', '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
