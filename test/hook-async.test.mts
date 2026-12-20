import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import * as hooks from '../src/standard-plan.mjs';

const posix = process.platform !== 'win32';
const rows = readFileSync(new URL('../verification/pict/hook-outcome.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
for (const row of rows) {
  const [api, command, aborted, copy, reason] = row.split('\t');
  test('hook contract ' + row.replaceAll('\t', ' '), { skip: !posix }, async () => {
    const run = api === 'async' ? hooks.runAfterFailedTrialHookAsync : hooks.runAfterFailedTrialHook;
    const controller = new AbortController();
    if (aborted === 'yes') controller.abort('SIGTERM');
    const script = command === 'none' ? ' ' :
      'echo "$TMT_MUTANT_ID,$TMT_ORIGINAL,$TMT_WORKSPACE,$TMT_FAILED_TRIAL_REASON,$TMT_RESET_SLOT" >&2; exit ' + (command === 'success' ? '0' : '9');
    const slot = copy === 'override' ? 'copy-2' : process.env.TMT_RESET_SLOT ?? '';
    const result = await run(script, { cwd: process.cwd(), originalRoot: 'root', workspace: 'workspace', reason, mutantId: 'm0',
      env: copy === 'override' ? { TMT_RESET_SLOT: slot } : {}, signal: controller.signal });
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    if (command === 'none') return assert.deepEqual(result, { ran: false });
    if (aborted === 'yes') return assert.deepEqual(result, { ran: false, skipped: 'aborted' });
    assert.equal(result.ran, true);
    assert.equal(result.status, command === 'success' ? 0 : 9);
    assert.equal(result.error, undefined);
    assert.equal(result.stderr.trim(), ['m0', 'root', 'workspace', reason, slot].join(','));
  });
}

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-hook-async-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(signal + ' reaches an active supervisor once and releases its listener', { skip: !posix }, async t => {
    const cwd = temporary(t);
    const controller = new AbortController();
    const promise = hooks.runAfterFailedTrialHookAsync('echo ready > ready; sleep 15', { cwd, signal: controller.signal, timeoutMs: 10_000 });
    try {
      const limit = Date.now() + 5_000;
      while (!existsSync(join(cwd, 'ready')) && Date.now() < limit) await pause(10);
      assert.ok(existsSync(join(cwd, 'ready')));
      controller.abort(signal);
      controller.abort('SIGINT');
      const result = await promise;
      assert.equal(result.interrupted, signal);
      assert.equal(result.status, null);
      assert.match(result.error, /stopped/);
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    } finally {
      controller.abort();
      await promise;
    }
  });
}

test('an asynchronous timeout is distinct from a failed shell or a failed spawn', { skip: !posix }, async t => {
  const cwd = temporary(t);
  const timeout = await hooks.runAfterFailedTrialHookAsync('sleep 15', { cwd, timeoutMs: 1 });
  assert.equal(timeout.status, null);
  assert.equal(timeout.timedOut, true);
  assert.match(timeout.error, /1000 ms/);
  const missing = await hooks.runAfterFailedTrialHookAsync('exit 0', { cwd: join(cwd, 'absent') });
  assert.equal(missing.ran, true);
  assert.equal(missing.status, null);
  assert.match(missing.error, /ENOENT/);
});

test('concurrent resets keep their own environments and bound diagnostic output', { skip: !posix }, async t => {
  const cwd = temporary(t);
  const slots = ['a', 'b'];
  const results = await Promise.all(slots.map(slot => hooks.runAfterFailedTrialHookAsync(
    'echo "$TMT_RESET_SLOT" >&2; head -c 2000000 /dev/zero >&2; exit 3', { cwd, env: { TMT_RESET_SLOT: slot } })));
  for (const [i, result] of results.entries()) {
    assert.equal(result.status, 3);
    assert.ok(result.stderr.startsWith(slots[i] + '\n'));
    assert.ok(Buffer.byteLength(result.stderr) <= 65536);
  }
});

for (const api of ['runAfterFailedTrialHook', 'runAfterFailedTrialHookAsync']) {
  test(api + ' releases inherited streams without terminating a successful background job', { skip: !posix }, async t => {
    const cwd = temporary(t);
    const pidFile = join(cwd, 'job.pid');
    const started = Date.now();
    try {
      const result = await hooks[api]('sleep 8 & echo $! > job.pid', { cwd });
      const elapsed = Date.now() - started;
      assert.equal(result.status, 0);
      assert.ok(elapsed < 5_000, 'inherited output kept the hook open for ' + elapsed + 'ms');
      process.kill(Number(readFileSync(pidFile)), 0);
    } finally {
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile));
        if (Number.isInteger(pid) && pid > 1) {
          try { process.kill(pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
      }
    }
  });
}

test('a shell that ends on a signal is different from an interrupted supervisor', { skip: !posix }, async t => {
  const result = await hooks.runAfterFailedTrialHookAsync('kill -TERM $$', { cwd: temporary(t) });
  assert.equal(result.status, null);
  assert.equal(result.interrupted, undefined);
  assert.equal(result.timedOut, undefined);
  assert.match(result.error, /killed by SIGTERM/);
});

test('an empty reset is skipped even with a pending interruption', async () => {
  const signal = AbortSignal.abort('SIGTERM');
  for (const command of [undefined, null, ' ', '', false, 0]) {
    assert.deepEqual(await hooks.runAfterFailedTrialHookAsync(command, { signal }), { ran: false });
  }
});
