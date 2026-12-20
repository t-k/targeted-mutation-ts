import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBindingRouter, createEmptyBucket, readProcessStartSignature } from '../src/playwright-bridge.mjs';
import { checkPlaywrightTestSelection, isolatedTrialSelection } from '../src/playwright-plan.mjs';
import { terminateRecordedPids } from '../src/playwright.mjs';
import {
  armExtendableDeadline,
  createDeadlineGrant,
  freshRunGrantMs,
  inWorkerWatchdogLimit,
  readDeadlineExtension,
} from '../src/session-deadline.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

// A8: coverage flushed while no test slot is active (pages opened in `beforeAll`) must not be dropped. Playwright
// runs `beforeAll` hooks under the test they precede and `afterAll` hooks under the test they follow, so the
// router credits such a payload to that test.
test('A8: binding router credits payloads with no active test to the test whose hooks are running, once', () => {
  const router = createBindingRouter();
  router.route({ hitCount: 2, mutantCoverage: { static: { 7: 2 }, perTest: {} }, loadedFiles: ['src/a.ts'],
    observed: { 7: { tests: { '': [1, 0, 0] } } } }, { hookTestId: 't1' });
  const first = createEmptyBucket();
  assert.equal(router.drainPendingInto(first, 't1'), true);
  assert.equal(first.hitCount, 2);
  assert.deepEqual(first.mutantCoverage.static, {}, 'beforeAll coverage must be per-test, not static');
  assert.deepEqual(first.mutantCoverage.perTest, { t1: { 7: 2 } });
  assert.deepEqual(first.observed[7].tests, { t1: [1, 0, 0] });
  assert.deepEqual(first.loadedFiles, ['src/a.ts']);
  const second = createEmptyBucket();
  assert.equal(router.drainPendingInto(second, 't1'), false);
  assert.equal(second.hitCount, 0, 'pending coverage must be merged only once');
});

test('A8: coverage reported during an earlier test\'s afterAll is not credited to the next test in the worker', () => {
  const router = createBindingRouter();
  // a.spec.ts afterAll runs under its last test `a-last`, whose record is already written.
  router.route({ hitCount: 1, mutantCoverage: { static: { 9: 1 }, perTest: {} } }, { hookTestId: 'a-last' });
  // b.spec.ts beforeAll runs under its first test `b-first`.
  router.route({ hitCount: 1, mutantCoverage: { static: { 4: 1 }, perTest: {} } }, { hookTestId: 'b-first' });
  const next = createEmptyBucket();
  router.drainPendingInto(next, 'b-first');
  assert.deepEqual(next.mutantCoverage.perTest, { 'b-first': { 4: 1 } });
  assert.deepEqual(next.mutantCoverage.static, {});
  assert.equal(next.hitCount, 1);
  const later = createEmptyBucket();
  assert.equal(router.drainPendingInto(later, 'a-last'), false, 'stale entries are discarded at the next drain');
});

test('A8: a payload with no active test and no running test is dropped', () => {
  const router = createBindingRouter();
  router.route({ hitCount: 1, mutantCoverage: { static: { 5: 1 }, perTest: {} } }, {});
  const next = createEmptyBucket();
  assert.equal(router.drainPendingInto(next, 't1'), false);
  assert.equal(next.hitCount, 0);
});

test('A8: binding router keeps per-test attribution for an active slot and for a context fixture bucket', () => {
  const router = createBindingRouter();
  const slotBucket = createEmptyBucket();
  router.route({ hitCount: 1, mutantCoverage: { static: { 3: 1 }, perTest: {} } }, { slot: { bucket: slotBucket, testId: 't1' } });
  assert.deepEqual(slotBucket.mutantCoverage.perTest, { t1: { 3: 1 } });
  const fixtureBucket = createEmptyBucket();
  router.route({ hitCount: 1, mutantCoverage: { static: { 4: 1 }, perTest: {} } }, { fallbackBucket: fixtureBucket, initialTestId: 't2' });
  assert.deepEqual(fixtureBucket.mutantCoverage.perTest, { t2: { 4: 1 } });
  const next = createEmptyBucket();
  router.drainPendingInto(next, 't3');
  assert.equal(next.hitCount, 0, 'attributed payloads must not be buffered');
  router.route(null, { hookTestId: 't3' });
  router.drainPendingInto(next, 't3');
  assert.equal(next.hitCount, 0);
});

// A9: the Playwright source-rewrite path (--audit and session fallback) must reset external state after failed trials.
function fakePlaywrightProject() {
  const root = mkdtempSync(join(tmpdir(), 'tmt-pw-a9-'));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'e2e'));
  mkdirSync(join(root, 'node_modules/@playwright/test'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'pw-a9', type: 'module' }));
  writeFileSync(join(root, 'playwright.config.mjs'), 'export default {};\n');
  writeFileSync(join(root, 'e2e/age.spec.ts'), '// executed by the fake CLI\n');
  writeFileSync(join(root, 'src/age.js'), 'export function isAdult(age) {\n  return age >= 18;\n}\n');
  writeFileSync(join(root, 'node_modules/@playwright/test/package.json'), JSON.stringify({ name: '@playwright/test', version: '1.65.0' }));
  // Passes only when 17 and 18 are classified like the original, so the boundary edits are killed.
  writeFileSync(join(root, 'node_modules/@playwright/test/cli.js'), `
const { writeFileSync } = require('node:fs');
const { pathToFileURL } = require('node:url');
const { join } = require('node:path');
import(pathToFileURL(join(process.cwd(), 'src/age.js')).href).then(({ isAdult }) => {
  const pass = isAdult(18) === true && isAdult(17) === false;
  const report = {
    config: { rootDir: process.cwd(), projects: [{ name: 'chromium' }] },
    suites: [{ title: 'e2e/age.spec.ts', file: 'e2e/age.spec.ts', specs: [{ id: 'spec-age', title: 'age boundary', file: 'e2e/age.spec.ts',
      tests: [{ projectName: 'chromium', status: pass ? 'expected' : 'unexpected',
        results: [{ status: pass ? 'passed' : 'failed', workerIndex: 0, retry: 0, errors: pass ? [] : [{ message: 'boundary' }] }] }] }] }],
    errors: [],
  };
  writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, JSON.stringify(report));
  process.exitCode = pass ? 0 : 1;
});
`);
  return root;
}

test('A9: Playwright source-rewrite runs --after-failed-trial after killed trials and audit replays, never after survivors', () => {
  const root = fakePlaywrightProject();
  const log = join(root, 'hook.log');
  try {
    const hook = `node -e "require('fs').appendFileSync(process.argv[1], process.env.TMT_FAILED_TRIAL_REASON + ' ' + process.env.TMT_MUTANT_ID + ' ' + (process.cwd() === process.env.TMT_ORIGINAL) + '\\n')" ${JSON.stringify(log)}`;
    const run = spawnSync(process.execPath, [
      join(repoRoot, 'bin/tmt.mjs'), 'analyze', root, 'src/age.js', '--runner', 'playwright', '--audit',
      '--after-failed-trial', hook,
    ], { encoding: 'utf8', timeout: 120_000 });
    const report = JSON.parse(run.stdout);
    assert.equal(report.operatorExecution, 'source-rewrite', run.stderr);
    const killed = report.mutants.filter(mutant => mutant.status === 'killed');
    const survived = report.mutants.filter(mutant => mutant.status === 'survived');
    assert.ok(killed.length >= 1, JSON.stringify(report.mutants.map(m => [m.id, m.status])));
    assert.ok(existsSync(log), 'the hook must run after a killed trial');
    const lines = readFileSync(log, 'utf8').trim().split('\n');
    // One run for the trial and one for its audit replay of every killed edit.
    assert.equal(lines.length, killed.length * 2, lines.join('\n'));
    for (const line of lines) {
      const [reason, id, inOriginal] = line.split(' ');
      assert.equal(reason, 'killed');
      assert.ok(killed.some(mutant => mutant.id === id), line);
      assert.ok(!survived.some(mutant => mutant.id === id), line);
      assert.equal(inOriginal, 'true', 'the hook runs in the original project like on node:test');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// B5: a session time limit that grows with measured extra work and extra trials.
test('B5: deadline extension file reads cumulative grants and treats malformed contents as no extension', () => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-deadline-'));
  try {
    const file = join(root, 'extension.json');
    assert.equal(readDeadlineExtension(file), 0);
    assert.equal(readDeadlineExtension(undefined), 0);
    const grant = createDeadlineGrant(file);
    grant(1_500);
    grant(-20);
    grant(Number.NaN);
    grant(2_000.6);
    assert.equal(readDeadlineExtension(file), 3_501);
    writeFileSync(file, '{"broken"');
    assert.equal(readDeadlineExtension(file), 0);
    writeFileSync(file, '-5');
    assert.equal(readDeadlineExtension(file), 0);
    // Without a file a grant is a no-op.
    createDeadlineGrant(undefined)(10);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function fakeTimers() {
  let now = 0;
  const pending = new Set<any>();
  return {
    setTimer(fn, ms) { const timer = { at: now + ms, fn }; pending.add(timer); return timer; },
    clearTimer(timer) { pending.delete(timer); },
    advance(ms) {
      const until = now + ms;
      for (;;) {
        const next = [...pending].filter(timer => timer.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        pending.delete(next);
        now = next.at;
        next.fn();
      }
      now = until;
    },
    get now() { return now; },
  };
}

test('B5: extendable deadline expires at the base limit without grants and honours each cumulative grant once', () => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-deadline-arm-'));
  try {
    const file = join(root, 'extension.json');
    const timers = fakeTimers();
    let expiredAt = null;
    armExtendableDeadline({ limitMs: 1_000, extensionFile: file, onExpire: () => { expiredAt = timers.now; }, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    timers.advance(999);
    assert.equal(expiredAt, null);
    timers.advance(1);
    assert.equal(expiredAt, 1_000, 'no grant: expires at the base limit');

    const timers2 = fakeTimers();
    let expired2 = null;
    const grant = createDeadlineGrant(join(root, 'second.json'));
    armExtendableDeadline({ limitMs: 1_000, extensionFile: join(root, 'second.json'), onExpire: () => { expired2 = timers2.now; }, setTimer: timers2.setTimer, clearTimer: timers2.clearTimer });
    grant(500);
    timers2.advance(1_000);
    assert.equal(expired2, null, 'a grant before the deadline postpones it');
    grant(300);
    timers2.advance(500);
    assert.equal(expired2, null, 'a later grant is applied as the difference');
    timers2.advance(300);
    assert.equal(expired2, 1_800, 'the deadline is the base limit plus every grant');

    const timers3 = fakeTimers();
    let expired3 = false;
    const handle = armExtendableDeadline({ limitMs: 100, extensionFile: file, onExpire: () => { expired3 = true; }, setTimer: timers3.setTimer, clearTimer: timers3.clearTimer });
    handle.cancel();
    timers3.advance(1_000);
    assert.equal(expired3, false, 'a cancelled deadline never fires');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('B5: runner-process extends its deadline from the grant file and does not pass the file to the runner', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-deadline-supervisor-'));
  try {
    const extension = join(root, 'extension.json');
    const script = join(root, 'child.mjs');
    const seen = join(root, 'seen.txt');
    // The child grants itself 1.5s right away, then works for 1.2s: longer than the 0.8s base limit.
    writeFileSync(script, `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(seen)}, String(process.env.TMT_DEADLINE_EXTENSION_FILE ?? ''));
writeFileSync(${JSON.stringify(extension)}, '1500');
setTimeout(() => process.exit(0), 1200);
`);
    const supervisor = join(repoRoot, 'src/runner-process.mjs');
    const result = await new Promise(resolveRun => {
      const child = spawn(process.execPath, [supervisor, join(root, 'child.pid'), '800', script], {
        env: { ...process.env, TMT_DEADLINE_EXTENSION_FILE: extension },
        stdio: 'ignore',
      });
      child.once('close', status => resolveRun(status));
    });
    assert.equal(result, 0, 'the granted extension keeps the supervisor from stopping the child');
    assert.equal(readFileSync(seen, 'utf8'), '', 'the runner must not inherit the session grant file');

    // Without a grant the same work is stopped at the base limit.
    writeFileSync(script, 'setTimeout(() => process.exit(0), 1200);\n');
    rmSync(extension, { force: true });
    const stopped = await new Promise(resolveRun => {
      const child = spawn(process.execPath, [supervisor, join(root, 'child2.pid'), '300', script], {
        env: { ...process.env, TMT_DEADLINE_EXTENSION_FILE: extension },
        stdio: 'ignore',
      });
      child.once('close', status => resolveRun(status));
    });
    assert.equal(stopped, 124);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('B5: in-worker watchdog limit never exceeds the run timeout', () => {
  assert.equal(inWorkerWatchdogLimit(1_000, 60_000), 18_000);
  assert.equal(inWorkerWatchdogLimit(60_000, 60_000), 60_000, 'a slow baseline no longer stretches a trial past --timeout');
  assert.equal(inWorkerWatchdogLimit(10_000, 20_000), 20_000);
  assert.equal(inWorkerWatchdogLimit(0, 5_000), 5_000);
});

// B5: the estimate gives each edit one run. A Vitest edit whose in-worker attempt went unanswered, stopped with its
// worker or needs a fresh run for another reason costs a fresh run on top of that attempt.
test('B5: a fresh Vitest run after an in-worker attempt is granted one more run, a planned fresh run is not', () => {
  assert.equal(freshRunGrantMs({ runTimeoutMs: 60_000, inWorkerAttempted: true, sampled: false }), 70_000);
  assert.equal(freshRunGrantMs({ runTimeoutMs: 60_000, inWorkerAttempted: false, sampled: false }), 0,
    'an edit that only ever runs fresh (--isolated-trials, unplanned) is the run the estimate counted');
  assert.equal(freshRunGrantMs({ runTimeoutMs: 60_000, inWorkerAttempted: true, sampled: true }), 0,
    'a --verify-trials re-run is granted when it is sampled, not again here');
  assert.equal(freshRunGrantMs({ runTimeoutMs: 5_000, inWorkerAttempted: true, sampled: false }), 15_000);
});

test('B5: the Vitest session grants a fresh run after an in-worker attempt', () => {
  const source = readFileSync(join(repoRoot, 'src/standard-session.mjs'), 'utf8');
  assert.match(source, /grantDeadline\(freshRunGrantMs\(\{ runTimeoutMs: runTimeout, inWorkerAttempted: inWorkerPlanned\.has\(id\), sampled: sampled\.has\(id\) \}\)\)/);
  assert.match(source, /inWorkerPlanned\.add\(plan\.id\)/);
});

// B6: Windows reuses PIDs; a recorded PID is only stopped when its creation time still matches.
test('B6: terminateRecordedPids verifies process identity on win32 too', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-b6-'));
  const pidsFile = join(root, 'pids.jsonl');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const isAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    const readStartSignature = pid => (pid === child.pid ? '2026-12-06T00:00:00.0000000Z' : null);
    writeFileSync(pidsFile, JSON.stringify({ kind: 'webServer', pid: child.pid }) + '\n');
    terminateRecordedPids(pidsFile, { readStartSignature, platform: 'win32' });
    assert.equal(isAlive(child.pid), true, 'a PID recorded without a creation time must not be stopped on win32');
    writeFileSync(pidsFile, JSON.stringify({ kind: 'webServer', pid: child.pid, lstart: '2026-01-01T00:00:00.0000000Z' }) + '\n');
    terminateRecordedPids(pidsFile, { readStartSignature, platform: 'win32' });
    assert.equal(isAlive(child.pid), true, 'a reused PID (different creation time) must not be stopped on win32');
    writeFileSync(pidsFile, JSON.stringify({ kind: 'webServer', pid: child.pid, lstart: '2026-12-06T00:00:00.0000000Z' }) + '\n');
    terminateRecordedPids(pidsFile, { readStartSignature, platform: 'win32' });
    await new Promise(resolveWait => setTimeout(resolveWait, 150));
    assert.equal(isAlive(child.pid), false, 'a matching creation time is stopped');
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});

test('B6: readProcessStartSignature asks PowerShell for the creation time on win32 and ps elsewhere', () => {
  const calls = [];
  const spawn: any = (command, args) => {
    calls.push([command, args]);
    return { status: 0, stdout: ' 2026-12-06T01:02:03.4567890Z\r\n' };
  };
  assert.equal(readProcessStartSignature(4242, { platform: 'win32', spawn }), '2026-12-06T01:02:03.4567890Z');
  assert.match(calls[0][0], /powershell/i);
  assert.ok(calls[0][1].join(' ').includes('4242'));
  assert.equal(readProcessStartSignature(4242, { platform: 'darwin', spawn }), '2026-12-06T01:02:03.4567890Z');
  assert.equal(calls[1][0], '/bin/ps');
  assert.equal(readProcessStartSignature(4242, { platform: 'win32', spawn: (() => ({ status: 1, stdout: '' })) as any }), null);
  assert.equal(readProcessStartSignature(4242, { platform: 'win32', spawn: () => { throw new Error('missing'); } }), null);
  assert.equal(readProcessStartSignature(1, { platform: 'win32', spawn }), null);
});

// C1: a setup project that the selected tests depend on adds its own files to the run.
const selectionRows = readFileSync(new URL('../verification/pict/playwright-selection.tsv', import.meta.url), 'utf8')
  .trim().split('\n').slice(1).map(line => line.split('\t'));
test('C1: the selection table has every required case', () => {
  const table = new Set(selectionRows.map(row => row.join('\t')));
  for (const seed of readFileSync(new URL('../verification/pict/playwright-selection.seed.tsv', import.meta.url), 'utf8').trim().split('\n').slice(1)) {
    assert.ok(table.has(seed), seed);
  }
});
for (const [extra, missing, depth, projectFilter] of selectionRows) {
  test(`C1: PICT selection extra=${extra} missing=${missing} depth=${depth} filter=${projectFilter}`, () => {
    const projects = [{ name: 'chromium', dependencies: depth === 'None' ? [] : ['auth'] }];
    if (depth !== 'None') projects.push({ name: 'auth', dependencies: depth === 'Transitive' ? ['db'] : [] });
    if (depth === 'Transitive') projects.push({ name: 'db', dependencies: [] });
    projects.push({ name: 'firefox', dependencies: [] });
    const setupProject = depth === 'Transitive' ? 'db' : depth === 'Direct' ? 'auth' : 'firefox';
    const expectedFiles = ['e2e/a.spec.ts', 'e2e/b.spec.ts'];
    const tests = [{ file: 'e2e/a.spec.ts', project: 'chromium' }];
    if (missing === 'No') tests.push({ file: 'e2e/b.spec.ts', project: 'chromium' });
    if (projectFilter === 'IncludesSetup') tests.push({ file: 'e2e/a.spec.ts', project: setupProject });
    if (extra === 'SetupOnly') tests.push({ file: 'e2e/setup.ts', project: setupProject });
    if (extra === 'NonDependency') tests.push({ file: 'e2e/other.spec.ts', project: 'chromium' });
    if (extra === 'Mixed') tests.push({ file: 'e2e/setup.ts', project: setupProject }, { file: 'e2e/setup.ts', project: 'chromium' });
    const result = checkPlaywrightTestSelection({ expectedFiles, tests, projects });
    const setupIsDependency = depth !== 'None';
    const extraAllowed = extra === 'None' || (extra === 'SetupOnly' && setupIsDependency);
    const ok = missing === 'No' && extraAllowed;
    assert.equal(result.ok, ok, JSON.stringify(result));
    if (!ok) {
      assert.match(result.message, /^Playwright test selection mismatch \(missing: .*; unexpected: .*\)/);
      if (missing === 'Yes') assert.deepEqual(result.missing, ['e2e/b.spec.ts']);
      if (!extraAllowed) assert.ok(result.unexpected.length >= 1);
      if (!extraAllowed && extra !== 'None' && !setupIsDependency) assert.match(result.message, /dependencies/);
    } else {
      assert.deepEqual(result.missing, []);
      assert.deepEqual(result.unexpected, []);
    }
  });
}

// C2: an isolated trial must not drop tests that a reaching test depends on in the same file.
test('C2: isolated trial selection runs the whole files of the reaching tests, not a test id subset', () => {
  const passedTests = new Map([
    ['a1', { id: 'a1', file: 'e2e/a.spec.ts' }],
    ['a2', { id: 'a2', file: 'e2e/a.spec.ts' }],
    ['b1', { id: 'b1', file: 'e2e/b+c.spec.ts' }],
  ]);
  const exact = files => files.map(file => `^/ws/${file}$`);
  const selection = isolatedTrialSelection({ serverStatic: false, orderedTestIds: ['a2', 'b1'] }, passedTests, ['^all$'], exact);
  assert.equal(selection.testIds, undefined, 'test ids would drop a prerequisite test in the same file');
  assert.deepEqual(selection.expectedTestIds, ['a2', 'b1']);
  assert.deepEqual(selection.locations, ['^/ws/e2e/a.spec.ts$', '^/ws/e2e/b+c.spec.ts$']);
  const serverStatic = isolatedTrialSelection({ serverStatic: true, orderedTestIds: ['a2'] }, passedTests, ['^all$'], exact);
  assert.deepEqual(serverStatic.expectedTestIds, ['a1', 'a2', 'b1']);
  assert.deepEqual(serverStatic.locations, ['^all$']);
  assert.equal(serverStatic.testIds, undefined);
});

// C4: a managed webServer with a self-signed loopback certificate must still be harvested.
test('C4: harvestOrigins accepts a self-signed loopback HTTPS origin and keeps verification elsewhere', async t => {
  const { harvestOrigins, allowsUnverifiedHarvest } = await import('../src/playwright-worker-preload.mjs');
  assert.equal(allowsUnverifiedHarvest('https://127.0.0.1:4000', Object.assign(new Error('x'), { cause: { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' } })), true);
  assert.equal(allowsUnverifiedHarvest('https://localhost:4000', Object.assign(new Error('x'), { cause: { code: 'SELF_SIGNED_CERT_IN_CHAIN' } })), true);
  assert.equal(allowsUnverifiedHarvest('https://[::1]:4000', Object.assign(new Error('x'), { cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' } })), true);
  assert.equal(allowsUnverifiedHarvest('https://example.com', Object.assign(new Error('x'), { cause: { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' } })), false);
  assert.equal(allowsUnverifiedHarvest('http://127.0.0.1:4000', Object.assign(new Error('x'), { cause: { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' } })), false);
  assert.equal(allowsUnverifiedHarvest('https://127.0.0.1:4000', Object.assign(new Error('x'), { cause: { code: 'ECONNREFUSED' } })), false);

  const root = mkdtempSync(join(tmpdir(), 'tmt-c4-'));
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(root, 'key.pem'),
    '-out', join(root, 'cert.pem'), '-days', '1', '-subj', '/CN=localhost'], { encoding: 'utf8' });
  if (made.status !== 0) {
    rmSync(root, { recursive: true, force: true });
    t.skip('openssl is unavailable');
    return;
  }
  let seenToken;
  const server = createServer({ key: readFileSync(join(root, 'key.pem')), cert: readFileSync(join(root, 'cert.pem')) }, (req, res) => {
    seenToken = req.headers['x-tmt-token'];
    res.writeHead(200, { 'content-type': 'application/json', 'x-tmt-harvested': '1' })
      .end(JSON.stringify({ ok: true, snapshot: { hitCount: 3 } }));
  });
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  try {
    const origin = `https://127.0.0.1:${(server.address() as any).port}`;
    const harvested = await harvestOrigins([origin], 'secret-token');
    assert.equal(harvested.serverCooperating, true);
    assert.deepEqual(harvested.snapshots, [{ hitCount: 3 }]);
    assert.equal(seenToken, 'secret-token');
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
    rmSync(root, { recursive: true, force: true });
  }
});
