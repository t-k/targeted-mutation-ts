import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));
const posix = process.platform !== 'win32';
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

function project(t) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-interrupt-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(cwd, 'gate.mjs'), 'export const allow = x => x >= 10;\nexport const deny = x => x < 0;\n');
  return cwd;
}

async function interrupt(cwd, args, signal) {
  const marker = join(cwd, 'ready.pid');
  const child = spawn(process.execPath, [cli, 'analyze', cwd, 'gate.mjs', '--format', 'json', ...(args.includes('--audit') ? [] : ['--concurrency', '1']),
    '--baseline-timeout', '60', '--timeout', '15', '--progress', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const closed = new Promise(resolve => child.once('close', resolve));
  const deadline = Date.now() + 60_000;
  let pid;
  try {
    while (child.exitCode === null && Date.now() < deadline) {
      if (existsSync(marker) && Number(readFileSync(marker)) > 1) break;
      await pause(20);
    }
    assert.ok(existsSync(marker), stderr + stdout.slice(-1200));
    pid = Number(readFileSync(marker));
    assert.ok(Number.isInteger(pid) && pid > 1 && alive(pid));
    const start = Date.now();
    assert.ok(child.kill(signal));
    const code = await closed;
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 5_000, 'CLI took ' + elapsed + 'ms after ' + signal + '\n' + stderr);
    assert.equal(code, signal === 'SIGINT' ? 130 : 143, stderr);
    const report = JSON.parse(stdout);
    assert.equal(report.interrupted, true);
    assert.equal(report.evaluation, 'incomplete');
    assert.equal(report.unevaluatedCount, report.mutants.filter(m => m.status === 'unevaluated').length);
    const until = Date.now() + 3_000;
    while (alive(pid) && Date.now() < until) await pause(25);
    assert.equal(alive(pid), false, 'the interrupted child outlived the CLI');
    return report;
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
    if (Number.isInteger(pid) && pid > 1 && alive(pid)) process.kill(pid, 'SIGTERM');
    await closed;
  }
}

test('a PID-only SIGTERM stops the active node:test reset and retains its completed trial', { skip: !posix, timeout: 100_000 }, async t => {
  const cwd = project(t);
  writeFileSync(join(cwd, 'gate.test.mjs'), [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { allow, deny } from './gate.mjs';",
    "test('boundary', () => assert.deepEqual([allow(9), allow(10), deny(-1), deny(0)], [false, true, true, false]));",
  ].join('\n'));
  const report = await interrupt(cwd, ['--runner', 'node', '--test', 'gate.test.mjs', '--after-failed-trial',
    'if [ ! -f ready.pid ]; then echo $$ > ready.pid; exec sleep 9; fi'], 'SIGTERM');
  assert.equal(report.trials.afterFailedTrialRuns, 1);
  assert.equal(report.trials.afterFailedTrialFailures, 1);
  assert.ok(report.mutants.some(m => m.status === 'killed'));
  assert.ok(report.unevaluatedCount > 0);
});

test('a PID-only SIGINT stops a reset in a warm Vitest worker', { skip: !posix, timeout: 100_000 }, async t => {
  const cwd = project(t);
  writeFileSync(join(cwd, 'gate.test.mjs'), [
    "import { test, expect } from 'vitest';",
    "import { allow, deny } from './gate.mjs';",
    "test('boundary', () => expect([allow(9), allow(10), deny(-1), deny(0)]).toEqual([false, true, true, false]));",
  ].join('\n'));
  const report = await interrupt(cwd, ['--test', 'gate.test.mjs', '--after-failed-trial',
    'if [ "$TMT_FAILED_TRIAL_REASON" = failed ]; then echo $$ > ready.pid; exec sleep 9; fi'], 'SIGINT');
  assert.ok(report.unevaluatedCount > 0);
});

for (const [runner, phase, signal] of [['vitest', 'baseline', 'SIGTERM'], ['vitest', 'trial', 'SIGINT'], ['playwright', 'trial', 'SIGTERM']]) {
  test('a PID-only ' + signal + ' stops the ' + runner + ' audit ' + phase, { skip: !posix, timeout: 120_000 }, async t => {
    const cwd = project(t);
    const pw = runner === 'playwright';
    const serverPid = join(cwd, 'managed.pid');
    if (pw) {
      const probe = createServer();
      await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
      const { port } = probe.address() as any;
      await new Promise(resolve => probe.close(resolve));
      const webServer = { command: 'node server.mjs', url: 'http://127.0.0.1:' + port };
      writeFileSync(join(cwd, 'playwright.config.mjs'), 'export default ' + JSON.stringify({ timeout: 30000, webServer }) + ';\n');
      writeFileSync(join(cwd, 'server.mjs'), [
        "import { createServer } from 'node:http';",
        "import { writeFileSync } from 'node:fs';",
        'writeFileSync(' + JSON.stringify(serverPid) + ', String(process.pid));',
        "createServer((req, res) => res.end('ok')).listen(" + port + ", '127.0.0.1');",
      ].join('\n'));
    } else writeFileSync(join(cwd, 'vitest.config.mjs'), 'export default { test: { testTimeout: 30000 } };\n');
    const spec = 'gate.spec.mjs';
    const checkpoint = join(cwd, 'progress.jsonl');
    const starts = join(cwd, 'attempts.log');
    writeFileSync(join(cwd, spec), [
      'import { test, expect } from ' + JSON.stringify(pw ? '@playwright/test' : 'vitest') + ';',
      "import { appendFileSync, existsSync, writeFileSync } from 'node:fs';",
      "import { allow, deny } from './gate.mjs';",
      'const marker = ' + JSON.stringify(join(cwd, 'ready.pid')) + ';',
      "test('gate', async () => {",
      '  const first = allow(10), second = deny(0);',
      '  if (existsSync(marker)) appendFileSync(' + JSON.stringify(starts) + ', "ran again\\n");',
      '  if (!existsSync(marker) && ' + (phase === 'baseline' ? 'true' : 'second') + ') {',
      '    writeFileSync(marker, String(process.pid));',
      '    await new Promise(resolve => setTimeout(resolve, 9000));',
      '  }',
      '  expect([first, second]).toEqual([true, false]);',
      '});',
    ].join('\n'));
    const report = await interrupt(cwd, ['--audit', '--runner', runner, '--test', spec, '--checkpoint', checkpoint,
      '--after-failed-trial', 'if [ -f ready.pid ]; then echo reset >> attempts.log; fi'], signal);
    assert.equal(existsSync(starts), false, 'an attempt or cleanup started after interruption');
    if (pw) {
      const pid = Number(readFileSync(serverPid));
      const until = Date.now() + 3_000;
      while (alive(pid) && Date.now() < until) await pause(25);
      assert.equal(alive(pid), false, 'a managed server outlived the CLI');
    }
    const saved = readFileSync(checkpoint, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line)).filter(row => row.event === 'outcome');
    assert.ok(saved.every(row => row.outcome.status === 'killed' || row.outcome.status === 'survived'));
    if (phase === 'trial') {
      assert.ok(report.mutants.some(m => m.location.line === 1 && m.status === 'killed'));
      assert.ok(report.mutants.some(m => m.location.line === 2 && m.status === 'unevaluated' && m.statusReason.includes(signal)));
      assert.ok(saved.some(row => row.outcome.status === 'killed'));
    } else {
      assert.equal(saved.length, 0);
    }
  });
}
