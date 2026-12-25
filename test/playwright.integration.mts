import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

function exec(command, args, env = process.env, timeout = 300_000) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout, env });
  const detail = [
    result.error ? `error=${result.error.message}` : null,
    `status=${result.status}`,
    result.signal ? `signal=${result.signal}` : null,
    result.stderr ? `stderr:\n${result.stderr}` : null,
    result.stdout ? `stdout:\n${result.stdout.slice(0, 2000)}` : null,
  ].filter(Boolean).join('\n');
  assert.equal(result.status, 0, detail);
  return result.stdout;
}

function analyzeAudit(root, ...scope) {
  return JSON.parse(exec(process.execPath, ['bin/tmt.mjs', 'analyze', '--no-fail-on-gaps', root, 'src/eligibility.tsx', 'src/save.tsx',
    '--runner', 'playwright', '--spec', 'spec.json', '--audit', ...scope]));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('isolated Playwright rewrites reveal an age boundary and a pending submission gap', () => {
  assert.ok(process.env.PORT, 'Run this fixture with an assigned PORT');
  const root = mkdtempSync(join(tmpdir(), 'tmt-playwright-test-'));
  try {
    cpSync('fixtures/playwright', root, { recursive: true });
    exec('git', ['-C', root, 'init', '-q']);
    exec('git', ['-C', root, 'add', '.']);
    exec('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture']);
    const file = join(root, 'src/eligibility.tsx');
    const changed = readFileSync(file, 'utf8').trimEnd() + ' // changed\n';
    writeFileSync(file, changed);

    const full = analyzeAudit(root);
    assert.equal(full.runner, 'playwright');
    const boundary = full.mutants.find(trial => trial.rule === 'comparison-boundary/v1');
    const dropped = full.mutants.find(trial => trial.rule === 'jsx-disabled-drop-left/v1');
    assert.deepEqual([[boundary.operator, boundary.status, boundary.audit.status], [dropped.operator, dropped.status, dropped.audit.status]], [
      ['<', 'survived', 'reexecuted'], ['||', 'survived', 'reexecuted'],
    ]);
    assert.deepEqual(full.diagnostics.map(gap => gap.verification), [
      { baselineWithWitness: 'passed', rewriteWithWitness: 'failed' },
      { baselineWithWitness: 'passed', rewriteWithWitness: 'failed' },
    ]);
    assert.ok(full.mutants.every(trial => trial.run.tests[0].browser === 'chromium'));
    assert.notEqual(boundary.run.attempt, dropped.run.attempt);

    // Also verify `--spec spec.json` WITHOUT `--audit` (warm session path) confirms both witnesses cleanly.
    const sessionSpec = JSON.parse(exec(process.execPath, [
      'bin/tmt.mjs', 'analyze', '--no-fail-on-gaps', root, 'src/eligibility.tsx', 'src/save.tsx', '--runner', 'playwright', '--spec', 'spec.json',
    ]));
    assert.equal(sessionSpec.operatorExecution, 'session');
    for (const phase of ['extractMs', 'copyMs', 'baselineMs', 'recordingMs', 'trialsMs', 'totalMs']) {
      assert.ok(Number.isFinite(sessionSpec.timings[phase]) && sessionSpec.timings[phase] >= 0, phase);
    }
    assert.equal(sessionSpec.timings.recordingMs, sessionSpec.timings.baselineMs);
    assert.deepEqual(sessionSpec.diagnostics.map(gap => gap.verification), [
      { baselineWithWitness: 'passed', rewriteWithWitness: 'failed' },
      { baselineWithWitness: 'passed', rewriteWithWitness: 'failed' },
    ]);

    const scoped = analyzeAudit(root, '--since', 'HEAD');
    assert.equal(scoped.mutants.length, 1);
    assert.equal(scoped.mutants[0].site, boundary.site);
    assert.equal(scoped.mutants[0].status, boundary.status);
    assert.equal(readFileSync(file, 'utf8'), changed);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Playwright targeted session synthesizes thresholds/margins, separates INPUT vs ASSERTION GAPs across SSR + browser, amortizes webServer startup, and isolates polluted state', () => {
  assert.ok(process.env.PORT, 'Run this fixture with an assigned PORT');
  const root = mkdtempSync(join(tmpdir(), 'tmt-playwright-session-'));
  const bootLog = join(tmpdir(), `tmt-pw-boots-${process.pid}-${Date.now()}.log`);
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'e2e'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'pw-targeted-e2e', type: 'module' }));
    writeFileSync(join(root, 'playwright.config.ts'), `
import { defineConfig } from '@playwright/test';
const port = Number(process.env.PORT);
const baseURL = 'http://127.0.0.1:' + port;
export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  retries: 0,
  use: { baseURL, browserName: 'chromium' },
  projects: [{ name: 'chromium' }],
  webServer: { command: 'node server.mjs', url: baseURL, reuseExistingServer: false },
});
`);

    // 1. Server SSR module: constant-RHS threshold (`yen >= 5000`) + variable-RHS margin (`stock >= reserved`).
    writeFileSync(join(root, 'src/shipping.ts'), [
      'export const qualifiesForFreeShipping = (yen: number) => yen >= 5000;',
      'export const hasMargin = (stock: number, reserved: number) => stock >= reserved;',
    ].join('\n') + '\n');

    // 2. Browser ES module:
    // - `saving || !valid`: `saving` is never true -> INPUT GAP on `(saving, !valid)`; `!valid` -> killed
    // - `price * qty`: evaluated in browser with `(200, 3)` where test only checks status badge -> ASSERTION GAP!
    writeFileSync(join(root, 'src/client.ts'), [
      'export const saveDisabled = (saving: boolean, valid: boolean) => saving || !valid;',
      'export const computeSubtotal = (price: number, qty: number) => price * qty;',
    ].join('\n') + '\n');

    // 3. Unreached module: zero hits in server and browser -> `unreached` without running any E2E trial.
    writeFileSync(join(root, 'src/unused.ts'), 'export const deadCalc = (a: number, b: number) => a + b;\n');

    // 4. Stateful server lock module: dropping `finally` cleanup leaves `serverLocked = true` across requests,
    // which post-trial control catches and isolates cleanly.
    writeFileSync(join(root, 'src/lock.ts'), [
      'let busy = false;',
      'export function runExclusive(unlock: () => void): string {',
      '  if (busy) return "locked";',
      '  busy = true;',
      '  try {',
      '    return "ok";',
      '  } finally {',
      '    unlock();',
      '  }',
      '}',
      'export function clearBusy() { busy = false; }',
    ].join('\n') + '\n');

    writeFileSync(join(root, 'server.mjs'), `
import { appendFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import ts from 'typescript';

if (process.env.TMT_TEST_BOOT_LOG) {
  appendFileSync(process.env.TMT_TEST_BOOT_LOG, process.pid + '\\n');
}

const compile = file => ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
}).outputText;

const shippingCode = compile('./src/shipping.ts');
const clientCode = compile('./src/client.ts');
const lockCode = compile('./src/lock.ts');

const { qualifiesForFreeShipping, hasMargin } = await import('data:text/javascript,' + encodeURIComponent(shippingCode));
const { runExclusive, clearBusy } = await import('data:text/javascript,' + encodeURIComponent(lockCode));

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/client.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }).end(clientCode);
    return;
  }
  if (url.pathname === '/shipping') {
    const yen = Number(url.searchParams.get('yen') ?? 0);
    const free = qualifiesForFreeShipping(yen);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
      '<!doctype html><div id="badge">' + (free ? 'FREE' : 'PAID') + '</div>',
    );
    return;
  }
  if (url.pathname === '/stock') {
    const stock = Number(url.searchParams.get('stock') ?? 0);
    const reserved = Number(url.searchParams.get('reserved') ?? 0);
    const ok = hasMargin(stock, reserved);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
      '<!doctype html><div id="stock">' + (ok ? 'AVAILABLE' : 'SHORT') + '</div>',
    );
    return;
  }
  if (url.pathname === '/lock') {
    const state = runExclusive(() => clearBusy());
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
      '<!doctype html><div id="lock">' + state + '</div>',
    );
    return;
  }
  const valid = url.searchParams.get('valid') === '1';
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(\`<!doctype html>
    <button id="save">Save</button>
    <output id="ready"></output>
    <script type="module">
      import { saveDisabled, computeSubtotal } from '/client.js';
      const btn = document.getElementById('save');
      btn.disabled = saveDisabled(false, \${valid});
      const sub = computeSubtotal(200, 3);
      document.getElementById('ready').dataset.computed = String(sub > 0);
      document.getElementById('ready').textContent = 'ready';
    </script>\`);
});

server.listen(Number(process.env.PORT), '127.0.0.1');
`);

    writeFileSync(join(root, 'e2e/shop.spec.ts'), `
import { expect, test } from '@playwright/test';

test('checks shipping at 4800 and 5000 across multiple navigations', async ({ page }) => {
  await page.goto('/shipping?yen=4800');
  await expect(page.locator('#badge')).toHaveText('PAID');
  await page.goto('/shipping?yen=5000');
  await expect(page.locator('#badge')).toHaveText('FREE');
});

test('checks stock margin with varying reservations', async ({ page }) => {
  await page.goto('/stock?stock=15&reserved=10');
  await expect(page.locator('#stock')).toHaveText('AVAILABLE');
  await page.goto('/stock?stock=18&reserved=20');
  await expect(page.locator('#stock')).toHaveText('SHORT');
});

test('renders browser form state without pinning subtotal value', async ({ page, context }) => {
  // Also open and explicitly close an extra page mid-test to verify page.close() flushes browser observations before closing.
  const popup = await context.newPage();
  await popup.goto('/checkout?valid=0');
  await expect(popup.locator('#save')).toBeDisabled();
  await popup.close();
  await page.goto('/checkout?valid=1');
  await expect(page.locator('#save')).toBeEnabled();
  await expect(page.locator('#ready')).toHaveText('ready');
});
`);

    // Part A: Pure warm session (shipping + client + unused — zero server state pollution, so server boots ONCE!).
    const report = JSON.parse(exec(process.execPath, [
      'bin/tmt.mjs', 'analyze', '--no-fail-on-gaps', root, 'src/shipping.ts', 'src/client.ts', 'src/unused.ts', '--runner', 'playwright',
    ], { ...process.env, TMT_TEST_BOOT_LOG: bootLog }));

    assert.equal(report.runner, 'playwright');
    assert.equal(report.operatorExecution, 'session');
    assert.equal(report.evaluation, 'evaluated');
    assert.equal(report.trials.isolated, 0);
    assert.ok(report.trials.inWorker >= 6);

    const boots = readFileSync(bootLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(Number);
    assert.equal(boots.length, 1, 'warm Playwright session should start webServer only once when control passes');
    for (const pid of boots) assert.equal(isPidAlive(pid), false, `server pid ${pid} should be terminated`);

    // Synthesized constant-RHS threshold `4999` + INPUT GAP witness `4999`.
    const thresholdMutant = report.mutants.find(m => m.rule === 'comparison-threshold/v1' && m.replacement === '4999');
    assert.ok(thresholdMutant, 'expected synthesized 4999 threshold mutant');
    assert.equal(thresholdMutant.status, 'survived');
    const thresholdGap = report.diagnostics.find(d => d.kind === 'INPUT GAP' && d.witness?.input === 4999);
    assert.ok(thresholdGap, 'expected INPUT GAP naming witness 4999');

    // Synthesized variable-RHS margin `((reserved) - 1)`.
    const marginMutant = report.mutants.find(m => m.rule === 'comparison-margin/v1');
    assert.ok(marginMutant, 'expected synthesized comparison-margin/v1 mutant');
    assert.equal(marginMutant.status, 'survived');

    // Browser-side INPUT GAP (`saving || !valid` -> `(saving, !valid)`) and killed right-drop.
    const browserInputGap = report.diagnostics.find(d => d.kind === 'INPUT GAP' && d.location.file === 'src/client.ts' && d.rule === 'ignored-operand/v1');
    assert.ok(browserInputGap, 'expected browser INPUT GAP on saving || !valid');
    assert.match(browserInputGap.missing, /saving/);
    const killedRight = report.mutants.find(m => m.location.file === 'src/client.ts' && m.rule === 'ignored-operand/v1' && m.status === 'killed');
    assert.ok(killedRight, 'expected right-operand drop in browser to be killed');

    // Browser-side ASSERTION GAP (`price * qty` diverged in `renders browser form state` with operands 200, 3).
    const browserAssertionGap = report.diagnostics.find(d => d.kind === 'ASSERTION GAP' && d.location.file === 'src/client.ts' && d.rule === 'arithmetic-swap/v1');
    assert.ok(browserAssertionGap, 'expected browser ASSERTION GAP on computeSubtotal(200, 3)');
    assert.ok(browserAssertionGap.tests.some(t => t.name.includes('renders browser form state')));
    assert.deepEqual(browserAssertionGap.example?.operands, ['200', '3']);

    // Unreached module marked `unreached` without running trials.
    const unusedMutants = report.mutants.filter(m => m.location.file === 'src/unused.ts');
    assert.ok(unusedMutants.length >= 2);
    assert.ok(unusedMutants.every(m => m.status === 'unreached'));

    // Part B: `--deterministic` skips eligible comparison trials via Lean `tmt-decide` (`evidence: "predicted"`).
    const detReport = JSON.parse(exec(process.execPath, [
      'bin/tmt.mjs', 'analyze', '--no-fail-on-gaps', root, 'src/shipping.ts', '--runner', 'playwright', '--deterministic',
      '--test', 'e2e/shop.spec.ts',
    ]));
    const predictedThreshold = detReport.mutants.find(m => m.rule === 'comparison-threshold/v1' && m.replacement === '4999');
    assert.ok(predictedThreshold);
    assert.equal(predictedThreshold.evidence, 'predicted');
    assert.equal(predictedThreshold.status, 'survived');

    // Part C: Stateful server lock pollution -> post-trial control catches dirty server and isolates cleanly!
    writeFileSync(join(root, 'e2e/lock.spec.ts'), `
import { expect, test } from '@playwright/test';

test('acquires and releases exclusive server lock', async ({ page }) => {
  await page.goto('/lock');
  await expect(page.locator('#lock')).toHaveText('ok');
});
`);
    rmSync(bootLog, { force: true });
    const lockReport = JSON.parse(exec(process.execPath, [
      'bin/tmt.mjs', 'analyze', '--no-fail-on-gaps', root, 'src/lock.ts', '--runner', 'playwright', '--test', 'e2e/lock.spec.ts',
    ], { ...process.env, TMT_TEST_BOOT_LOG: bootLog }));
    assert.equal(lockReport.evaluation, 'evaluated');
    const cleanupMutant = lockReport.mutants.find(m => m.rule === 'cleanup-dropped/v1');
    assert.ok(cleanupMutant, 'expected cleanup-dropped/v1 mutant');
    // On a single clean request `/lock` returns "ok", while the post-trial control run sees "locked" and forces an isolated run (`survived` with `fallback: "control-differs"`).
    assert.equal(cleanupMutant.status, 'survived');
    assert.equal(cleanupMutant.fallback, 'control-differs');
    const lockBoots = existsSync(bootLog)
      ? readFileSync(bootLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(Number)
      : [];
    for (const pid of lockBoots) assert.equal(isPidAlive(pid), false, `isolated server pid ${pid} should be terminated`);

    // Part D: `--isolated-trials` activates browser-only switches cleanly and kills `!valid` drop.
    const isoClientReport = JSON.parse(exec(process.execPath, [
      'bin/tmt.mjs', 'analyze', '--no-fail-on-gaps', root, 'src/client.ts', '--runner', 'playwright', '--isolated-trials', '--test', 'e2e/shop.spec.ts',
    ]));
    assert.equal(isoClientReport.evaluation, 'evaluated');
    assert.equal(isoClientReport.trials.inWorker, 0);
    assert.ok(isoClientReport.trials.isolated >= 3);
    assert.ok(
      isoClientReport.mutants.some(m => m.rule === 'ignored-operand/v1' && m.status === 'killed'),
      JSON.stringify(isoClientReport.mutants),
    );

    // Part D2: `--mutators full` shares trial execution across overlapping built-in/targeted mutations (`price * qty` -> `price / qty`)
    // and attaches relational-complement / ConditionalExpression diagnostics on Playwright with 100% `--audit` verdict parity.
    const fullSessionReport = JSON.parse(exec(process.execPath, [
      'bin/tmt.mjs', 'analyze', '--no-fail-on-gaps', root, 'src/shipping.ts', 'src/client.ts', '--runner', 'playwright', '--mutators', 'full', '--test', 'e2e/shop.spec.ts',
    ]));
    assert.equal(fullSessionReport.evaluation, 'evaluated');
    assert.equal(fullSessionReport.operatorExecution, 'session');
    const arithFullBuiltin = fullSessionReport.mutants.find(m => m.location.file === 'src/client.ts' && m.mutatorName === 'ArithmeticOperator');
    const arithFullTargeted = fullSessionReport.mutants.find(m => m.location.file === 'src/client.ts' && m.mutatorName === 'arithmetic-swap/v1' && m.replacement === '(price / qty)');
    assert.equal(arithFullBuiltin?.status, 'survived');
    assert.equal(arithFullTargeted?.status, 'survived');
    assert.ok(arithFullBuiltin?.sharedWith, 'Playwright --mutators full should share execution on overlapping arithmetic swap');

    const fullAuditClient = JSON.parse(exec(process.execPath, [
      'bin/tmt.mjs', 'analyze', '--no-fail-on-gaps', root, 'src/client.ts', '--runner', 'playwright', '--mutators', 'full', '--audit', '--test', 'e2e/shop.spec.ts',
    ]));
    const auditMap = new Map(fullAuditClient.mutants.map(m => [`${m.location.start}:${m.location.end}:${m.rule ?? m.mutatorName}:${m.replacement}`, m.status]));
    for (const m of fullSessionReport.mutants.filter(x => x.location.file === 'src/client.ts')) {
      const k = `${m.location.start}:${m.location.end}:${m.rule ?? m.mutatorName}:${m.replacement}`;
      if (auditMap.has(k)) {
        assert.equal(m.status, auditMap.get(k), `Playwright full session vs --audit parity mismatch on ${k}`);
      }
    }

    // Part E: Failed baseline tears down `webServer` + `browserServer` cleanly with zero orphan processes.
    writeFileSync(join(root, 'e2e/failing.spec.ts'), `
import { expect, test } from '@playwright/test';
test('fails during baseline', async ({ page }) => {
  await page.goto('/shipping?yen=4800');
  await expect(page.locator('#badge')).toHaveText('WRONG');
});
`);
    rmSync(bootLog, { force: true });
    const failedRun = spawnSync(process.execPath, [
      'bin/tmt.mjs', 'analyze', root, 'src/shipping.ts', '--runner', 'playwright', '--test', 'e2e/failing.spec.ts',
    ], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, TMT_TEST_BOOT_LOG: bootLog } });
    assert.equal(failedRun.status, 1);
    const failedBoots = existsSync(bootLog)
      ? readFileSync(bootLog, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(Number)
      : [];
    assert.equal(failedBoots.length, 1);
    for (const pid of failedBoots) assert.equal(isPidAlive(pid), false, `failed-baseline server pid ${pid} should be terminated`);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(bootLog, { force: true });
  }
});

test('Playwright warm session reports reachedTests on equality survivor, distinguishes killed comparison tests, and omits reachedTests on unreached edits', () => {
  assert.ok(process.env.PORT, 'Run this fixture with an assigned PORT');
  const root = mkdtempSync(join(tmpdir(), 'tmt-playwright-reached-tests-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'e2e'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'pw-reached-tests-e2e', type: 'module' }));
    writeFileSync(join(root, 'playwright.config.ts'), `
import { defineConfig } from '@playwright/test';
const port = Number(process.env.PORT);
const baseURL = 'http://127.0.0.1:' + port;
export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  retries: 0,
  use: { baseURL, browserName: 'chromium' },
  projects: [{ name: 'chromium' }],
  webServer: { command: 'node server.mjs', url: baseURL, reuseExistingServer: false },
});
`);
    writeFileSync(join(root, 'src/overview.ts'), [
      'export function formatOverview(status: string, count: number): { ready: boolean; hasItems: boolean } {',
      '  const ready = status === "ready";',
      '  const hasItems = count >= 1;',
      '  return { ready, hasItems };',
      '}',
      '',
      'export function unreachedHelper(x: number): number {',
      '  return x + 1;',
      '}',
    ].join('\n') + '\n');

    writeFileSync(join(root, 'server.mjs'), `
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import ts from 'typescript';

const overviewCode = ts.transpileModule(readFileSync(new URL('./src/overview.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
}).outputText;

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/overview.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }).end(overviewCode);
    return;
  }
  const status = url.searchParams.get('status') ?? 'ready';
  const count = Number(url.searchParams.get('count') ?? 0);
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(\`<!doctype html>
    <div id="items"></div>
    <div id="status"></div>
    <script type="module">
      import { formatOverview } from '/overview.js';
      const out = formatOverview(\${JSON.stringify(status)}, \${count});
      document.getElementById('items').textContent = out.hasItems ? 'ITEMS' : 'EMPTY';
      document.getElementById('status').dataset.ready = String(out.ready);
      document.getElementById('status').textContent = 'rendered';
    </script>\`);
});

server.listen(Number(process.env.PORT), '127.0.0.1');
`);

    writeFileSync(join(root, 'e2e/overview.spec.ts'), `
import { expect, test } from '@playwright/test';

test('renders overview items boundary', async ({ page }) => {
  await page.goto('/?status=ready&count=0');
  await expect(page.locator('#items')).toHaveText('EMPTY');
  await page.goto('/?status=ready&count=1');
  await expect(page.locator('#items')).toHaveText('ITEMS');
  await expect(page.locator('#status')).toHaveText('rendered');
});

test('unrelated page load without overview module', async ({ page }) => {
  await page.setContent('<div id="ok">ok</div>');
  await expect(page.locator('#ok')).toHaveText('ok');
});
`);

    const report = JSON.parse(exec(process.execPath, [
      'bin/tmt.mjs', 'analyze', '--no-fail-on-gaps', root, 'src/overview.ts', '--runner', 'playwright', '--mutators', 'full', '--project', 'chromium',
    ]));
    assert.equal(report.operatorExecution, 'session');
    assert.equal(report.evaluation, 'evaluated');

    // 1. Equality survivor: survived without `tests` (failed tests), but with `reachedTests` naming only the reaching Overview test.
    const eqSurvivor = report.mutants.find(
      m => m.location.line === 2 && m.mutatorName === 'EqualityOperator' && m.status === 'survived',
    );
    assert.ok(eqSurvivor, `expected survived EqualityOperator on line 2, got ${JSON.stringify(report.mutants)}`);
    assert.ok(Number.isInteger(eqSurvivor.durationMs) && eqSurvivor.durationMs >= 0);
    assert.ok(Number.isInteger(report.timings.serverStartupMs) && report.timings.serverStartupMs >= 0);
    assert.ok(report.timings.serverStartupMs <= report.timings.totalMs);
    assert.equal(eqSurvivor.evidence, 'reexecuted');
    assert.equal(eqSurvivor.tests, undefined, 'survived mutant must not set `tests` (reserved for killing tests)');
    assert.ok(Array.isArray(eqSurvivor.reachedTests) && eqSurvivor.reachedTests.length === 1);
    assert.equal(eqSurvivor.reachedTests[0].file, 'e2e/overview.spec.ts');
    assert.equal(eqSurvivor.reachedTests[0].name, 'renders overview items boundary');

    // 2. Killed comparison: `tests` names the failing test, distinct from `reachedTests`.
    const killedComparison = report.mutants.find(
      m => m.location.line === 3 && (m.rule === 'comparison-boundary/v1' || m.mutatorName === 'EqualityOperator') && m.status === 'killed',
    );
    assert.ok(killedComparison, 'expected killed comparison on line 3');
    assert.ok(Array.isArray(killedComparison.tests) && killedComparison.tests.length === 1);
    assert.equal(killedComparison.tests[0].name, 'renders overview items boundary');
    assert.ok(Array.isArray(killedComparison.reachedTests) && killedComparison.reachedTests.length === 1);

    // 3. Unreached edit: status is `unreached` with neither `tests` nor `reachedTests`.
    const unreached = report.mutants.find(m => m.location.line === 8 && m.status === 'unreached');
    assert.ok(unreached, 'expected unreached edit on line 8');
    assert.equal(unreached.tests, undefined);
    assert.equal(unreached.reachedTests, undefined);

    // 4. Text output includes compact `(reached by: ...)` hint on the survivor lacking a specialized gap diagnostic.
    const textOutput = exec(process.execPath, [
      'bin/tmt.mjs', 'analyze', '--no-fail-on-gaps', root, 'src/overview.ts', '--runner', 'playwright', '--mutators', 'full', '--project', 'chromium', '--format', 'text',
    ]);
    assert.match(textOutput, /EqualityOperator:.*\(reached by: e2e\/overview\.spec\.ts > renders overview items boundary\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Playwright source-rewrite fallback preserves --project and --test filters (single and repeated projects) with unselected specs present, matching warm session scope', () => {
  assert.ok(process.env.PORT, 'Run this fixture with an assigned PORT');
  const root = mkdtempSync(join(tmpdir(), 'tmt-playwright-project-test-filter-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'e2e'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'pw-project-test-filter-e2e', type: 'module' }));
    writeFileSync(join(root, 'playwright.config.ts'), `
import { defineConfig } from '@playwright/test';
const port = Number(process.env.PORT);
const baseURL = 'http://127.0.0.1:' + port;
export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  retries: 0,
  use: { baseURL, browserName: 'chromium' },
  projects: [
    { name: 'chromium' },
    { name: 'chromium-alt' },
  ],
  webServer: { command: 'node server.mjs', url: baseURL, reuseExistingServer: false },
});
`);
    writeFileSync(join(root, 'src/badge.ts'), [
      'export function formatBadge(count: number): string {',
      '  return count >= 1 ? "ACTIVE" : "IDLE";',
      '}',
    ].join('\n') + '\n');

    writeFileSync(join(root, 'server.mjs'), `
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import ts from 'typescript';

const serveFrozen = process.env.SERVE_FROZEN === '1';
const badgeCode = serveFrozen
  ? 'export function formatBadge(count) { return count >= 1 ? "ACTIVE" : "IDLE"; }'
  : ts.transpileModule(readFileSync(new URL('./src/badge.ts', import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  }).outputText;

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/badge.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }).end(badgeCode);
    return;
  }
  const count = Number(url.searchParams.get('count') ?? 1);
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(\`<!doctype html>
    <div id="badge"></div>
    <script type="module">
      import { formatBadge } from '/badge.js';
      document.getElementById('badge').textContent = formatBadge(\${count});
    </script>\`);
});

server.listen(Number(process.env.PORT), '127.0.0.1');
`);

    writeFileSync(join(root, 'e2e/selected.spec.ts'), `
import { expect, test } from '@playwright/test';

test('checks selected badge', async ({ page }) => {
  await page.goto('/?count=1');
  await expect(page.locator('#badge')).toHaveText('ACTIVE');
  await page.goto('/?count=0');
  await expect(page.locator('#badge')).toHaveText('IDLE');
});
`);

    // Unselected spec intentionally fails so any accidental inclusion causes baseline_error.
    writeFileSync(join(root, 'e2e/unselected.spec.ts'), `
import { expect, test } from '@playwright/test';

test('must not be selected', async () => {
  expect(false).toBe(true);
});
`);

    // Nested spec sharing the exact same suffix (`e2e/selected.spec.ts`) also intentionally fails
    // to verify exact anchored path filtering.
    mkdirSync(join(root, 'e2e/nested/e2e'), { recursive: true });
    writeFileSync(join(root, 'e2e/nested/e2e/selected.spec.ts'), `
import { expect, test } from '@playwright/test';

test('nested suffix match must not be selected', async () => {
  expect(false).toBe(true);
});
`);

    // 1. Fallback with single --project and single --test: baseline passes with exactly 1 test in 1 project.
    const singleFallbackRun = spawnSync(process.execPath, [
      'bin/tmt.mjs', 'analyze', root, 'src/badge.ts',
      '--runner', 'playwright', '--mutators', 'targeted',
      '--project', 'chromium',
      '--test', 'e2e/selected.spec.ts',
    ], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, SERVE_FROZEN: '1' } });
    assert.equal(singleFallbackRun.status, 3, `expected exit 3 for unconfirmed frozen fallback, got ${singleFallbackRun.status}\n${singleFallbackRun.stderr}`);
    const singleFallback = JSON.parse(singleFallbackRun.stdout);
    assert.equal(singleFallback.operatorExecution, 'source-rewrite');
    assert.equal(singleFallback.baseline?.status, 'passed');
    assert.equal(singleFallback.baseline?.tests?.length ?? singleFallback.baseline?.tests, 1);
    assert.equal(singleFallback.baseline.tests[0].project, 'chromium');
    assert.equal(singleFallback.baseline.tests[0].file, 'e2e/selected.spec.ts');

    // 2. Fallback with repeated --project flags and single --test: baseline passes with exactly 2 tests (2 projects x 1 spec).
    const multiFallbackRun = spawnSync(process.execPath, [
      'bin/tmt.mjs', 'analyze', root, 'src/badge.ts',
      '--runner', 'playwright', '--mutators', 'targeted',
      '--project', 'chromium', '--project', 'chromium-alt',
      '--test', 'e2e/selected.spec.ts',
    ], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, SERVE_FROZEN: '1' } });
    assert.equal(multiFallbackRun.status, 3, `expected exit 3 for unconfirmed frozen fallback, got ${multiFallbackRun.status}\n${multiFallbackRun.stderr}`);
    const multiFallback = JSON.parse(multiFallbackRun.stdout);
    assert.equal(multiFallback.operatorExecution, 'source-rewrite');
    assert.equal(multiFallback.baseline?.status, 'passed');
    assert.equal(multiFallback.baseline?.tests?.length ?? multiFallback.baseline?.tests, 2);
    assert.deepEqual(multiFallback.baseline.tests.map(t => t.project).sort(), ['chromium', 'chromium-alt']);
    assert.ok(multiFallback.baseline.tests.every(t => t.file === 'e2e/selected.spec.ts'));

    // 3. Warm session with same --project and --test uses the exact same project and file scope.
    const warmRun = JSON.parse(exec(process.execPath, [
      'bin/tmt.mjs', 'analyze', '--no-fail-on-gaps', root, 'src/badge.ts',
      '--runner', 'playwright', '--mutators', 'targeted',
      '--project', 'chromium',
      '--test', 'e2e/selected.spec.ts',
    ], { ...process.env, SERVE_FROZEN: '0' }));
    assert.equal(warmRun.operatorExecution, 'session');
    assert.equal(warmRun.evaluation, 'evaluated');
    assert.equal(warmRun.baseline?.tests, 1);
    assert.ok(warmRun.mutants.some(m => m.status === 'killed'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Playwright flags frozen prebuilt bundle without gap recommendations, reports kills and reachedTests for copied source, and retains unreached for loaded unvisited branches', () => {
  assert.ok(process.env.PORT, 'Run this fixture with an assigned PORT');
  const root = mkdtempSync(join(tmpdir(), 'tmt-playwright-prebuilt-vs-source-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'e2e'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'pw-prebuilt-vs-source-e2e', type: 'module' }));
    writeFileSync(join(root, 'playwright.config.ts'), `
import { defineConfig } from '@playwright/test';
const port = Number(process.env.PORT);
const baseURL = 'http://127.0.0.1:' + port;
export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  retries: 0,
  use: { baseURL, browserName: 'chromium' },
  projects: [{ name: 'chromium' }],
  webServer: { command: 'node server.mjs', url: baseURL, reuseExistingServer: false },
});
`);
    writeFileSync(join(root, 'src/clock.ts'), [
      'export function clockLabel(frozen: boolean, offset: number): string {',
      '  if (frozen) {',
      '    return offset >= 1 ? "FROZEN+" : "FROZEN";',
      '  }',
      '  return offset >= 10 ? "LIVE+" : "LIVE";',
      '}',
    ].join('\n') + '\n');

    writeFileSync(join(root, 'server.mjs'), `
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import ts from 'typescript';

const serveFrozen = process.env.SERVE_FROZEN === '1';
const clockCode = serveFrozen
  ? 'export function clockLabel(frozen, offset) { if (frozen) { return offset >= 1 ? "FROZEN+" : "FROZEN"; } return offset >= 10 ? "LIVE+" : "LIVE"; }'
  : ts.transpileModule(readFileSync(new URL('./src/clock.ts', import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  }).outputText;

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/clock.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }).end(clockCode);
    return;
  }
  const offset = Number(url.searchParams.get('offset') ?? 1);
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(\`<!doctype html>
    <div id="clock"></div>
    <script type="module">
      import { clockLabel } from '/clock.js';
      document.getElementById('clock').textContent = clockLabel(true, \${offset});
    </script>\`);
});

server.listen(Number(process.env.PORT), '127.0.0.1');
`);

    writeFileSync(join(root, 'e2e/clock.spec.ts'), `
import { expect, test } from '@playwright/test';

test('checks frozen clock badge', async ({ page }) => {
  await page.goto('/?offset=1');
  await expect(page.locator('#clock')).toHaveText('FROZEN+');
  await page.goto('/?offset=0');
  await expect(page.locator('#clock')).toHaveText('FROZEN');
});
`);

    // 1. Frozen bundle run: flags unresolved source application and avoids test gap recommendations.
    const frozenJsonRun = spawnSync(process.execPath, [
      'bin/tmt.mjs', 'analyze', root, 'src/clock.ts',
      '--runner', 'playwright', '--mutators', 'targeted',
      '--project', 'chromium', '--test', 'e2e/clock.spec.ts',
    ], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, SERVE_FROZEN: '1' } });
    assert.equal(frozenJsonRun.status, 3, `expected exit 3 for incomplete frozen bundle run, got ${frozenJsonRun.status}\n${frozenJsonRun.stderr}`);
    const frozenJson = JSON.parse(frozenJsonRun.stdout);
    assert.equal(frozenJson.operatorExecution, 'source-rewrite');
    assert.equal(frozenJson.sessionFallbackReason, 'no-runtime-switch-observations');
    assert.equal(frozenJson.sourceApplication, 'unconfirmed');
    assert.equal(frozenJson.evaluation, 'incomplete');
    assert.equal(frozenJson.diagnostics.length, 0, 'frozen bundle must not emit test gap recommendations');
    assert.ok(frozenJson.mutants.length > 1);
    assert.ok(frozenJson.mutants.every(m => m.status === 'unevaluated' && m.sourceVerdict === undefined && /reachability probe/.test(m.statusReason)));

    const frozenTextRun = spawnSync(process.execPath, [
      'bin/tmt.mjs', 'analyze', root, 'src/clock.ts',
      '--runner', 'playwright', '--mutators', 'targeted',
      '--project', 'chromium', '--test', 'e2e/clock.spec.ts',
      '--format', 'text',
    ], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, SERVE_FROZEN: '1' } });
    assert.equal(frozenTextRun.status, 3, frozenTextRun.stderr);
    const frozenText = frozenTextRun.stdout;
    assert.match(frozenText, /Warning: no runtime switch observations were recorded and source-rewrite edits may not have reached the app/);
    assert.match(frozenText, /external daemon or serves a prebuilt UI bundle/);
    assert.doesNotMatch(frozenText, /Test gaps:/);

    // 2. Copied-source run: warm session reports kills with reaching test identities,
    //    while the unvisited branch (line 5) retains its existing `unreached` status.
    const sourceJson = JSON.parse(exec(process.execPath, [
      'bin/tmt.mjs', 'analyze', '--no-fail-on-gaps', root, 'src/clock.ts',
      '--runner', 'playwright', '--mutators', 'targeted',
      '--project', 'chromium', '--test', 'e2e/clock.spec.ts',
    ], { ...process.env, SERVE_FROZEN: '0' }));
    assert.equal(sourceJson.operatorExecution, 'session');
    assert.equal(sourceJson.evaluation, 'evaluated');
    assert.equal(sourceJson.sourceApplication, undefined);
    const killed = sourceJson.mutants.find(m => m.location.line === 3 && m.status === 'killed');
    assert.ok(killed, `expected killed mutant on line 3, got ${JSON.stringify(sourceJson.mutants)}`);
    assert.ok(Array.isArray(killed.reachedTests) && killed.reachedTests.length === 1);
    assert.equal(killed.reachedTests[0].file, 'e2e/clock.spec.ts');
    assert.equal(killed.reachedTests[0].name, 'checks frozen clock badge');

    const unreachedBranch = sourceJson.mutants.find(m => m.location.line === 5 && m.status === 'unreached');
    assert.ok(unreachedBranch, `expected unreached mutant on unvisited branch (line 5), got ${JSON.stringify(sourceJson.mutants)}`);
    assert.equal(unreachedBranch.reachedTests, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Playwright live checkpoint persists each trial incrementally, flushes partial JSON on duplicate SIGTERM, and respects config timeout', async () => {
  assert.ok(process.env.PORT, 'Run this fixture with an assigned PORT');
  const root = mkdtempSync(join(tmpdir(), 'tmt-pw-live-ckpt-'));
  const ckptPath = join(root, 'pw-live.jsonl');
  // The full wait of an assertion (5 s) outlasts the test's own 3 s limit, which this test reads from the report.
  // A shortened wait would fail the assertion first and give `killed`.
  const env = { ...process.env, TMT_PLAYWRIGHT_TRIAL_SHORTCUTS: '0' };
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'e2e'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'pw-live-ckpt-e2e', type: 'module' }));
    writeFileSync(join(root, 'playwright.config.ts'), `
import { defineConfig } from '@playwright/test';
const port = Number(process.env.PORT);
const baseURL = 'http://127.0.0.1:' + port;
export default defineConfig({
  testDir: './e2e',
  timeout: 3_000,
  fullyParallel: false,
  retries: 0,
  use: { baseURL, browserName: 'chromium' },
  projects: [{ name: 'chromium' }],
  webServer: { command: 'node server.mjs', url: baseURL, reuseExistingServer: false },
});
`);
    writeFileSync(join(root, 'src/widget.ts'), [
      'export function renderState(a: number, b: number, c: number): string {',
      '  const x = a + 1;',
      '  const y = b + 2;',
      '  const z = c + 3;',
      '  return `${x}:${y}:${z}`;',
      '}',
    ].join('\n') + '\n');
    writeFileSync(join(root, 'server.mjs'), `
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import ts from 'typescript';

const widgetCode = ts.transpileModule(readFileSync(new URL('./src/widget.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
}).outputText;

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/widget.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }).end(widgetCode);
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(\`<!doctype html>
    <div id="state"></div>
    <script type="module">
      import { renderState } from '/widget.js';
      document.getElementById('state').textContent = renderState(1, 2, 3);
    </script>\`);
});

server.listen(Number(process.env.PORT), '127.0.0.1');
`);
    writeFileSync(join(root, 'e2e/widget.spec.ts'), `
import { expect, test } from '@playwright/test';

test('checks rendered state', async ({ page }) => {
  await page.waitForTimeout(350);
  await page.goto('/');
  await expect(page.locator('#state')).toHaveText('2:4:6');
});
`);

    const parseCkpt = () => existsSync(ckptPath)
      ? readFileSync(ckptPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
      : [];

    // 1. Interrupt after 1st mutant completes and verify checkpoint ALREADY has an outcome on disk before completion.
    const interrupted: any = await new Promise((resolveDone, rejectDone) => {
      const child = spawn(process.execPath, [
        'bin/tmt.mjs', 'analyze', root, 'src/widget.ts',
        '--runner', 'playwright', '--mutators', 'full',
        '--project', 'chromium', '--test', 'e2e/widget.spec.ts',
        '--timeout', '30', '--progress', '--checkpoint', ckptPath, '--format', 'json',
      ], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      let signaled = false;
      let midRunOutcomes = 0;
      const killGuard = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        rejectDone(new Error(`Timed out waiting for Playwright live checkpoint test.\nstderr:\n${stderr}`));
      }, 90_000);
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => {
        stderr += chunk;
        if (!signaled && /(?:Trials|Mutants): [1-9]\d*\/\d+ completed/.test(stderr)) {
          signaled = true;
          midRunOutcomes = parseCkpt().filter(e => e.event === 'outcome').length;
          // Send duplicate SIGTERM burst (GNU timeout pattern).
          child.kill('SIGTERM');
          setTimeout(() => { try { child.kill('SIGTERM'); } catch {} }, 15);
        }
      });
      child.on('error', err => { clearTimeout(killGuard); rejectDone(err); });
      child.on('close', (code, signal) => { clearTimeout(killGuard); resolveDone({ code, signal, stdout, stderr, midRunOutcomes }); });
    });

    assert.equal(interrupted.code, 143, `expected exit 143, got ${interrupted.code}\nstderr:\n${interrupted.stderr}`);
    assert.match(interrupted.stderr, /completed.*src\/widget\.ts:\d+ (killed|survived|timeout) \d+ms/);
    assert.ok(interrupted.midRunOutcomes >= 1, `expected >= 1 outcome already persisted to checkpoint mid-run, got ${interrupted.midRunOutcomes}`);
    assert.ok(interrupted.stdout.trim().length > 0, 'Playwright partial JSON must not be 0 bytes on duplicate SIGTERM');
    const partial = JSON.parse(interrupted.stdout);
    assert.equal(partial.evaluation, 'incomplete');
    assert.equal(partial.interrupted, true);
    const timedOutMutant = partial.mutants.find(m => m.status === 'timeout');
    assert.ok(timedOutMutant, `expected timeout mutant (from 3s config timeout) preserved in partial report, got ${JSON.stringify(partial.mutants.map(m => m.status))}`);
    assert.match(timedOutMutant.statusReason ?? '', /^Playwright test timed out after 3s \(.*trial limit: 30s/);

    // 2. Resume with the same checkpoint and verify cached outcomes are reused.
    const resumed = JSON.parse(exec(process.execPath, [
      'bin/tmt.mjs', 'analyze', '--no-fail-on-gaps', root, 'src/widget.ts',
      '--runner', 'playwright', '--mutators', 'full',
      '--project', 'chromium', '--test', 'e2e/widget.spec.ts',
      '--timeout', '30', '--checkpoint', ckptPath, '--format', 'json',
    ], env));
    assert.equal(resumed.evaluation, 'evaluated');
    assert.ok(resumed.checkpoint?.reused >= 1, `expected resumed run to reuse checkpoint outcomes, got ${JSON.stringify(resumed.checkpoint)}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function runBeforeAllFixture(specs, check) {
  assert.ok(process.env.PORT, 'Run this fixture with an assigned PORT');
  const root = mkdtempSync(join(tmpdir(), 'tmt-playwright-before-all-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'e2e'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'pw-before-all-e2e', type: 'module' }));
    writeFileSync(join(root, 'playwright.config.ts'), `
import { defineConfig } from '@playwright/test';
const port = Number(process.env.PORT);
const baseURL = 'http://127.0.0.1:' + port;
export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  use: { baseURL, browserName: 'chromium' },
  projects: [{ name: 'chromium' }],
  webServer: { command: 'node server.mjs', url: baseURL, reuseExistingServer: false },
});
`);
    writeFileSync(join(root, 'src/label.ts'), 'export function label(n: number): string {\n  return n >= 10 ? "big" : "small";\n}\nexport function size(n: number): string {\n  return n > 100 ? "L" : "S";\n}\n');
    writeFileSync(join(root, 'server.mjs'), `
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import ts from 'typescript';

const labelCode = ts.transpileModule(readFileSync(new URL('./src/label.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
}).outputText;

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/label.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }).end(labelCode);
    return;
  }
  const n = Number(url.searchParams.get('n') ?? 0);
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(\`<!doctype html>
    <div id="out"></div>
    <script type="module">
      import { label, size } from '/label.js';
      document.getElementById('out').textContent = \${url.searchParams.get('fn') === 'size' ? 'size' : 'label'}(\${n});
    </script>\`);
});

server.listen(Number(process.env.PORT), '127.0.0.1');
`);
    for (const [name, source] of Object.entries<any>(specs)) writeFileSync(join(root, 'e2e', name), source);

    const report = JSON.parse(exec(process.execPath, [
      'bin/tmt.mjs', 'analyze', '--no-fail-on-gaps', root, 'src/label.ts', '--runner', 'playwright', '--project', 'chromium',
    ]));
    check(report);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('Playwright attributes coverage from pages opened in beforeAll to the tests of that file', () => {
  // The only page that loads the module is opened in beforeAll; the test only reads it.
  runBeforeAllFixture({ 'label.spec.ts': `
import { expect, test, type Page } from '@playwright/test';

let page: Page;
test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  await page.goto('/?n=10');
});
test.afterAll(async () => {
  await page.close();
});

test('reads the label rendered in beforeAll', async () => {
  await expect(page.locator('#out')).toHaveText('big');
});
` }, report => {
    assert.equal(report.operatorExecution, 'session', JSON.stringify(report.trials ?? report.capabilities));
    const boundary = report.mutants.filter(m => m.location.line === 2);
    assert.ok(boundary.length >= 1, JSON.stringify(report.mutants));
    assert.ok(boundary.every(m => m.status !== 'unreached'), `beforeAll coverage was dropped: ${JSON.stringify(boundary.map(m => [m.rule, m.status]))}`);
    assert.ok(boundary.some(m => m.status === 'killed'), `expected the >= to > boundary to be killed: ${JSON.stringify(boundary.map(m => [m.rule, m.status]))}`);
  });
});

// A beforeAll page whose result the test does not check: the surviving edit must be reported as a gap naming that
// test, not sent to an isolated run of the whole suite that ends as `unstable`.
test('Playwright reports a surviving edit reached only from a beforeAll page as a gap naming the test', () => {
  // The only page that loads the module is opened in beforeAll; the test only reads it.
  runBeforeAllFixture({ 'label.spec.ts': `
import { expect, test, type Page } from '@playwright/test';

let page: Page;
test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  await page.goto('/?n=5');
});
test.afterAll(async () => {
  await page.close();
});

test('shows the label rendered in beforeAll', async () => {
  await expect(page.locator('#out')).not.toBeEmpty();
});
` }, report => {
    assert.equal(report.operatorExecution, 'session', JSON.stringify(report.trials ?? report.capabilities));
    const line = report.mutants.filter(m => m.location.line === 2);
    assert.ok(line.length >= 1, JSON.stringify(report.mutants));
    assert.ok(line.every(m => m.status !== 'unreached' && m.status !== 'unstable' && m.status !== 'error'),
      `unexpected statuses: ${JSON.stringify(line.map(m => [m.rule, m.replacement, m.status, m.statusReason]))}`);
    assert.ok(line.some(m => m.status === 'survived'), JSON.stringify(line.map(m => [m.rule, m.replacement, m.status])));
    const gaps = report.diagnostics.filter(d => d.location.file === 'src/label.ts' && d.location.line === 2 && /GAP/.test(d.kind));
    assert.ok(gaps.length >= 1, JSON.stringify(report.diagnostics));
    assert.ok(gaps.every(d => (d.reachedTests ?? d.tests ?? []).some(t => t.name.includes('shows the label rendered in beforeAll'))),
      JSON.stringify({ gaps, mutants: line }));
    assert.ok(line.filter(m => m.status === 'survived').every(m => m.reachedTests?.some(t => t.name.includes('shows the label rendered in beforeAll'))),
      JSON.stringify(line));
  });
});

// a.spec.ts reaches the module only in its afterAll, after its last test; b.spec.ts runs next in the same worker and
// never reaches it (it renders only `size`). That coverage must not be credited to b.spec.ts's test.
test('Playwright does not credit coverage reported in afterAll to the next spec file in the worker', () => {
  runBeforeAllFixture({
    'a.spec.ts': `
import { expect, test, type Page } from '@playwright/test';

let page: Page;
test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
});
test.afterAll(async () => {
  await page.goto('/?n=10');
  await expect(page.locator('#out')).toHaveText('big');
  await page.goto('about:blank');
});

test('a does not render the label', async () => {
  expect(1).toBe(1);
});
`,
    'b.spec.ts': `
import { expect, test } from '@playwright/test';

test('b renders only the size', async ({ page }) => {
  await page.goto('/?n=5&fn=size');
  await expect(page.locator('#out')).toHaveText('S');
});
`,
  }, report => {
    assert.equal(report.operatorExecution, 'session', JSON.stringify(report.trials ?? report.capabilities));
    const line = report.mutants.filter(m => m.location.line === 2);
    assert.ok(line.length >= 1, JSON.stringify(report.mutants));
    // No test reached the module, so every edit of it is unreached rather than planned against b.spec.ts.
    assert.ok(line.every(m => m.status === 'unreached' && !(m.reachedTests ?? []).some(t => t.file === 'e2e/b.spec.ts')),
      `afterAll coverage was credited to b.spec.ts: ${JSON.stringify(line.map(m => [m.rule, m.status, m.reachedTests]))}`);
  });
});

function runCachedServerFixture(comparison, cacheAll, check) {
  assert.ok(process.env.PORT, 'Run this fixture with an assigned PORT');
  const root = mkdtempSync(join(tmpdir(), 'tmt-playwright-server-cache-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'e2e'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'pw-server-cache-e2e', type: 'module' }));
    writeFileSync(join(root, 'playwright.config.ts'), `
import { defineConfig } from '@playwright/test';
const port = Number(process.env.PORT);
const baseURL = 'http://127.0.0.1:' + port;
export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  use: { baseURL, browserName: 'chromium' },
  projects: [{ name: 'chromium' }],
  webServer: { command: 'node server.mjs', url: baseURL, reuseExistingServer: false },
});
`);
    writeFileSync(join(root, 'src/badge.ts'), `export const freeShipping = (yen: number) => yen ${comparison};\n`);
    writeFileSync(join(root, 'server.mjs'), `
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import ts from 'typescript';

const badgeCode = ts.transpileModule(readFileSync(new URL('./src/badge.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
}).outputText;
const { freeShipping } = await import('data:text/javascript,' + encodeURIComponent(badgeCode));

const pages = new Map();
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const free = freeShipping(Number(url.searchParams.get('yen') ?? 0));
  if (!pages.has(req.url) || (!${cacheAll} && url.searchParams.get('yen') !== '5000')) pages.set(req.url, '<!doctype html><div id="badge">' + (free ? 'FREE' : 'PAID') + '</div>');
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-free': String(free) }).end(pages.get(req.url));
});

server.listen(Number(process.env.PORT), '127.0.0.1');
`);
    writeFileSync(join(root, 'e2e/badge.spec.ts'), `
import { expect, test } from '@playwright/test';

test('free shipping starts at 5000 yen', async ({ page }) => {
  await page.goto('/?yen=5000');
  await expect(page.locator('#badge')).toHaveText('FREE');
  await page.goto('/?yen=4999');
  await expect(page.locator('#badge')).toHaveText('PAID');
});
`);
    const analyze = (...extra) => JSON.parse(exec(process.execPath, [
      'bin/tmt.mjs', 'analyze', '--no-fail-on-gaps', root, 'src/badge.ts', '--runner', 'playwright', ...extra,
    ]));
    check(analyze);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// The webServer caches each rendered page by URL from the baseline on, while still evaluating the edit on every
// request (for a header the test does not read). The warm session therefore sees the edit evaluated, the original page
// served, and a clean control run: the boundary edit survives there. A fresh webServer renders the page with the edit
// active and kills it, so the warm survivor is marked and `--verify-trials` re-runs it first.
test('Playwright marks warm survivors on server-side edits and --verify-trials confirms them on a fresh webServer', () => {
  runCachedServerFixture('>= 5000', true, analyze => {
    const boundaryOf = report => report.mutants.find(m => m.rule === 'comparison-boundary/v1');

    const warm = analyze();
    assert.equal(warm.operatorExecution, 'session', JSON.stringify(warm.trials ?? warm.capabilities));
    const warmBoundary = boundaryOf(warm);
    assert.deepEqual([warmBoundary?.status, warmBoundary?.warmServer], ['survived', true], JSON.stringify(warm.mutants));

    const verified = analyze('--verify-trials', '1');
    const freshBoundary = boundaryOf(verified);
    assert.equal(freshBoundary?.status, 'killed', JSON.stringify(verified.mutants));
    assert.equal(freshBoundary.warmServer, undefined);
    assert.equal(verified.trials.verified.sampled, 1);
    assert.deepEqual(verified.trials.verified.mismatches.map(m => [m.worker, m.fresh]), [['survived', 'killed']]);
  });
});

test('Playwright verifies a derived warm server survivor before a planned warm kill', () => {
  // Only the 5000 response is cached. The boundary edit changes 4999 and dies in the warm pass.
  // The tightening changes 5000 and is only caught by a fresh server.
  runCachedServerFixture('> 4999', false, analyze => {
    const report = analyze('--displace-thresholds', '--verify-trials', '1');
    assert.equal(report.operatorExecution, 'session');
    const selected = report.mutants.filter(m => m.rule === 'comparison-boundary/v1' || m.rule === 'comparison-tighten/v1');
    assert.deepEqual(selected.map(m => [m.rule, m.status]).sort(), [
      ['comparison-boundary/v1', 'killed'], ['comparison-tighten/v1', 'killed'],
    ], JSON.stringify(report.mutants));
    assert.equal(report.trials.verified.sampled, 1);
    assert.deepEqual(report.trials.verified.mismatches.map(m => [m.id, m.worker, m.fresh]), [['extra:0', 'survived', 'killed']]);
  });
});

test('Playwright confirms edits on a test timeout and reuses the outcome on checkpoint resume', () => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-pw-resume-'));
  try {
    writeFileSync(join(root, 'package.json'), '{"type":"module"}');
    cpSync('fixtures/playwright/playwright.config.ts', join(root, 'playwright.config.ts'));
    mkdirSync(join(root, 'e2e'));
    writeFileSync(join(root, 'server.mjs'), `
      import { createServer } from 'node:http';
      createServer((req, res) => res.end('<p>Frozen</p>')).listen(Number(process.env.PORT), '127.0.0.1');
    `);
    writeFileSync(join(root, 'subject.mjs'), 'export const eligible = x => x >= 18;');
    writeFileSync(join(root, 'e2e/frozen.spec.mjs'), `
      import { readFileSync } from 'node:fs';
      import { test } from '@playwright/test';
      test('frozen page', async ({ page }) => {
        await page.goto('/');
        // Only the source rewrite stalls. The instrumented and original baselines both pass.
        if (readFileSync(new URL('../subject.mjs', import.meta.url), 'utf8').trim() === 'export const eligible = x => x > 18;') {
          test.setTimeout(500);
          await new Promise(() => {});
        }
      });
    `);
    for (let attempt = 0; attempt < 2; attempt++) {
      const run = spawnSync(process.execPath, [
        'bin/tmt.mjs', 'analyze', root, 'subject.mjs', '--runner', 'playwright',
        '--project', 'chromium', '--test', 'e2e/frozen.spec.mjs', '--checkpoint', join(root, 'resume.jsonl'), '--format', 'json',
      ], { encoding: 'utf8', timeout: 120_000 });
      assert.equal(run.status, 0, run.stderr || run.stdout);
      const report = JSON.parse(run.stdout);
      assert.equal(report.sessionFallbackReason, 'no-runtime-switch-observations', run.stdout);
      assert.equal(report.evaluation, 'evaluated');
      assert.equal(report.sourceApplication, undefined);
      assert.equal(report.mutants.find(m => m.rule === 'comparison-boundary/v1')?.status, 'timeout');
      assert.equal(report.checkpoint.applied, attempt);
      assert.equal(report.checkpoint.resumed, attempt === 1);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Playwright gives same-document nested beforeAll hits to the following test', () => {
  runBeforeAllFixture({ 'reuse.spec.ts': `
import { expect, test, type Page } from '@playwright/test';
let page: Page;
test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  await page.goto('/?fn=size&n=2');
});
test('outer reads only the size', async () => {
  await expect(page.locator('#out')).toHaveText('S');
});
test.describe('inner', () => {
  test.beforeAll(async () => {
    await page.evaluate(async () => {
      const { label } = await import('/label.js');
      document.getElementById('out').textContent = label(10);
    });
  });
  test('inner sees the label', async () => {
    await expect(page.locator('#out')).not.toBeEmpty();
  });
});
test.afterAll(async () => { await page.close(); });
` }, report => {
    assert.equal(report.operatorExecution, 'session');
    const edit = report.mutants.find(m => m.location.line === 2 && m.rule === 'comparison-boundary/v1');
    assert.equal(edit?.status, 'survived', JSON.stringify(edit));
    const gap = report.diagnostics.find(g => g.site === edit.site);
    assert.equal(gap?.kind, 'ASSERTION GAP', JSON.stringify(report.diagnostics));
    for (const hits of [edit.reachedTests, gap.tests]) {
      assert.equal(hits?.length, 1, JSON.stringify(edit));
      assert.match(hits[0].name, /inner sees the label/);
    }
  });
});

test('Playwright discards same-document afterAll hits before the next spec', () => {
  runBeforeAllFixture({
    'a.spec.ts': `
import { expect, test, type Page } from '@playwright/test';
let page: Page;
test.beforeAll(async ({ browser }) => {
  const context = await browser.newContext();
  page = await context.newPage();
  await page.goto('/?fn=size&n=2');
});
test('first only reads the size', async () => {
  await expect(page.locator('#out')).toHaveText('S');
});
test.afterAll(async () => {
  await page.evaluate(async () => (await import('/label.js')).label(10));
});
`,
    'b.spec.ts': `
import { test } from '@playwright/test';
test('second does not use the old page', async () => {});
`,
  }, report => {
    assert.equal(report.operatorExecution, 'session');
    const edits = report.mutants.filter(m => m.location.line === 2);
    assert.ok(edits.length > 0);
    assert.ok(edits.every(m => m.status === 'unreached'), JSON.stringify(edits));
  });
});

// A server whose state lives in a file outside the project copy, as a database would: a restart keeps it.
function externalStateProject(root) {
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'e2e'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'pw-external-state', type: 'module' }));
  writeFileSync(join(root, 'playwright.config.ts'), `
import { defineConfig } from '@playwright/test';
const baseURL = 'http://127.0.0.1:' + process.env.PORT;
export default defineConfig({
  testDir: './e2e',
  use: { baseURL, trace: 'on' },
  expect: { timeout: 1_500 },
  webServer: { command: 'node server.mjs', url: baseURL + '/ready', reuseExistingServer: false },
});
`);
  // The first edit (\`>=\`) writes to the shared state and its own test does not notice. The second one is harmless:
  // no test passes the boundary value.
  writeFileSync(join(root, 'src/rules.ts'), [
    'export const writesAudit = (amount: number) => amount > 5;',
    'export const isLarge = (amount: number) => amount >= 10;',
  ].join('\n') + '\n');
  writeFileSync(join(root, 'server.mjs'), `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import ts from 'typescript';
const js = ts.transpileModule(readFileSync('src/rules.ts', 'utf8'), { compilerOptions: { target: 'ESNext', module: 'ESNext' } }).outputText;
writeFileSync('rules.gen.mjs', js);
const rules = await import('./rules.gen.mjs');
createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const amount = Number(url.searchParams.get('amount'));
  let body = 'ready';
  if (url.pathname === '/save') { if (rules.writesAudit(amount)) writeFileSync(process.env.TMT_TEST_STATE, 'dirty'); body = 'saved'; }
  if (url.pathname === '/size') { body = rules.isLarge(amount) ? 'large' : 'small'; if (existsSync(process.env.TMT_TEST_STATE)) body = 'conflict'; }
  res.setHeader('content-type', 'text/html');
  res.end('<p id="out">' + body + '</p>');
}).listen(Number(process.env.PORT), '127.0.0.1');
`);
  const header = `
import { appendFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
test.beforeEach(({}, testInfo) => { appendFileSync(process.env.TMT_TEST_RUNS, testInfo.title + ' ' + testInfo.project.use.trace + '\\n'); });
`;
  // Separate files: an isolated run takes every test of the file, and must not see its own edit's writes here.
  writeFileSync(join(root, 'e2e/save.spec.ts'), header + `
test('saves', async ({ page }) => {
  await page.goto('/save?amount=5');
  await expect(page.locator('#out')).toHaveText('saved');
});
`);
  writeFileSync(join(root, 'e2e/size.spec.ts'), header + `
test('sizes', async ({ page }) => {
  await page.goto('/size?amount=12');
  await expect(page.locator('#out')).toHaveText('large');
  await page.goto('/size?amount=3');
  await expect(page.locator('#out')).toHaveText('small');
});
`);
}

test('Playwright does not count state an earlier edit left outside the server as a kill, with a hook, without one, or isolated', () => {
  assert.ok(process.env.PORT, 'Run this fixture with an assigned PORT');
  const root = mkdtempSync(join(tmpdir(), 'tmt-pw-external-'));
  const outside = mkdtempSync(join(tmpdir(), 'tmt-pw-external-state-'));
  try {
    externalStateProject(root);
    const state = join(outside, 'state');
    const runs = join(outside, 'runs');
    const analyze = (...flags) => {
      rmSync(state, { force: true });
      rmSync(runs, { force: true });
      return JSON.parse(exec(process.execPath, ['bin/tmt.mjs', 'analyze', '--no-fail-on-gaps', root, 'src/rules.ts', '--runner', 'playwright', '--mutators', 'targeted', ...flags],
        { ...process.env, TMT_TEST_STATE: state, TMT_TEST_RUNS: runs }));
    };
    const boundary = (report, line) => report.mutants.find(m => m.location.line === line && m.rule === 'comparison-boundary/v1');
    const hook = ['--after-failed-trial', 'rm -f "$TMT_TEST_STATE"'];
    for (const [flags, expected] of [[hook, 'survived'], [[], 'unstable'], [['--isolated-trials'], 'unstable'], [['--isolated-trials', ...hook], 'survived']] as [string[], string][]) {
      const report = analyze(...flags);
      assert.equal(report.operatorExecution, 'session');
      assert.equal(boundary(report, 1).status, 'survived', JSON.stringify(report.mutants));
      assert.equal(boundary(report, 2).status, expected, `${flags.join(' ')}: ${JSON.stringify(report.mutants)}`);
      const traces = new Set(readFileSync(runs, 'utf8').trim().split('\n').map(line => line.split(' ')[1]));
      // Warm runs record nothing; the baseline and isolated runs keep the project's setting.
      assert.deepEqual([...traces].sort(), flags.includes('--isolated-trials') ? ['on'] : ['off', 'on']);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('Playwright warm trials wait less for a failing assertion and reach the verdicts of the full wait', () => {
  assert.ok(process.env.PORT, 'Run this fixture with an assigned PORT');
  const root = mkdtempSync(join(tmpdir(), 'tmt-pw-expect-'));
  const outside = mkdtempSync(join(tmpdir(), 'tmt-pw-expect-state-'));
  try {
    externalStateProject(root);
    // Every edit of this rule is caught: both sides of the limit are asserted.
    const config = join(root, 'playwright.config.ts');
    writeFileSync(config, readFileSync(config, 'utf8').replace('timeout: 1_500', 'timeout: 5_000'));
    const spec = join(root, 'e2e/size.spec.ts');
    // The limit that applied is read from the failure itself: elapsed time says little on a busy machine.
    writeFileSync(spec, readFileSync(spec, 'utf8').replace('amount=12', 'amount=10').replace('amount=3', 'amount=9') + `
test.afterEach(({}, info) => {
  const limit = info.errors.map(error => /Timeout:\\s+(\\d+)ms/.exec(error.message ?? '')?.[1]).find(Boolean);
  if (limit) appendFileSync(process.env.TMT_TEST_WAITS, limit + '\\n');
});
`);
    const waits = join(outside, 'waits');
    const analyze = env => {
      rmSync(waits, { force: true });
      const report = JSON.parse(exec(process.execPath, ['bin/tmt.mjs', 'analyze', '--no-fail-on-gaps', root, 'src/rules.ts', '--lines', 'src/rules.ts:2-2', '--runner', 'playwright', '--mutators', 'full'],
        { ...process.env, TMT_TEST_STATE: join(outside, 'state'), TMT_TEST_RUNS: join(outside, 'runs'), TMT_TEST_WAITS: waits, ...env }));
      return { report, waits: readFileSync(waits, 'utf8').trim().split('\n').map(Number) };
    };
    const short = analyze({});
    const full = analyze({ TMT_PLAYWRIGHT_TRIAL_SHORTCUTS: '0' });
    const verdicts = ({ report }) => report.mutants.map(m => `${m.location.start} ${m.rule ?? m.mutatorName} ${m.replacement} ${m.status}`).sort();
    assert.deepEqual(verdicts(short), verdicts(full));
    const kills = short.report.mutants.filter(m => m.status === 'killed' && !m.sharedWith).length;
    assert.ok(kills >= 2, JSON.stringify(short.report.mutants));
    assert.ok(short.report.trials.expectTimeoutCapMs >= 1_000 && short.report.trials.expectTimeoutCapMs < 5_000, JSON.stringify(short.report.trials));
    assert.equal(full.report.trials.expectTimeoutCapMs, undefined);
    // Only an isolated run, which keeps the project's settings, waits in full.
    const inFull = short.waits.filter(ms => ms === 5_000).length;
    const shortened = short.waits.filter(ms => ms === short.report.trials.expectTimeoutCapMs).length;
    assert.ok(shortened >= 2 && shortened + inFull === short.waits.length && inFull <= short.report.trials.isolated, JSON.stringify([short.waits, short.report.trials]));
    assert.ok(full.waits.length >= kills && full.waits.every(ms => ms === 5_000), JSON.stringify(full.waits));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('Playwright --audit overrides retries that CI turns on, stops at the first failure, and warns about a webServer that depends on CI', () => {
  assert.ok(process.env.PORT, 'Run this fixture with an assigned PORT');
  const root = mkdtempSync(join(tmpdir(), 'tmt-pw-retries-'));
  const outside = mkdtempSync(join(tmpdir(), 'tmt-pw-retries-state-'));
  try {
    externalStateProject(root);
    const config = join(root, 'playwright.config.ts');
    writeFileSync(config, readFileSync(config, 'utf8')
      .replace("testDir: './e2e',", "testDir: './e2e', retries: process.env.CI ? 2 : 0,")
      .replace("command: 'node server.mjs'", "command: process.env.CI ? 'node server.mjs' : 'node server.mjs --dev'"));
    rmSync(join(root, 'e2e/save.spec.ts'));
    writeFileSync(join(root, 'e2e/size.spec.ts'), `
import { appendFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
for (const title of ['first', 'second']) {
  test(title, async ({ page }) => {
    appendFileSync(process.env.TMT_TEST_RUNS, title + '\\n');
    await page.goto('/size?amount=10');
    await expect(page.locator('#out')).toHaveText('large', { timeout: 1_000 });
  });
}
`);
    const runs = join(outside, 'runs');
    const child = spawnSync(process.execPath, ['bin/tmt.mjs', 'analyze', root, 'src/rules.ts', '--lines', 'src/rules.ts:2-2', '--runner', 'playwright', '--audit'],
      { encoding: 'utf8', timeout: 300_000, env: { ...process.env, TMT_TEST_STATE: join(outside, 'state'), TMT_TEST_RUNS: runs } });
    assert.equal(child.status, 0, child.stderr + child.stdout);
    const report = JSON.parse(child.stdout);
    assert.deepEqual(report.mutants.map(m => [m.status, m.audit?.status]), [['killed', 'reexecuted']], child.stdout);
    // Two baseline tests, then one failing test for the audited rewrite.
    assert.deepEqual(readFileSync(runs, 'utf8').trim().split('\n'), ['first', 'second', 'first']);
    assert.equal(child.stderr.match(/starts a different webServer when CI is set/g)?.length, 1, child.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('Playwright leaves the Vite dependency cache of the original checkout alone', () => {
  assert.ok(process.env.PORT, 'Run this fixture with an assigned PORT');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-pw-vite-')));
  try {
    for (const directory of ['src', 'e2e', 'node_modules/tiny-dep']) mkdirSync(join(root, directory), { recursive: true });
    mkdirSync(join(root, 'node_modules/@playwright'));
    for (const name of ['vite', '@playwright/test']) symlinkSync(realpathSync(join('node_modules', name)), join(root, 'node_modules', name), 'dir');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'pw-vite', type: 'module', dependencies: { 'tiny-dep': '1.0.0' } }));
    writeFileSync(join(root, 'package-lock.json'), '{"lockfileVersion":3}');
    writeFileSync(join(root, 'node_modules/tiny-dep/package.json'), JSON.stringify({ name: 'tiny-dep', version: '1.0.0', main: 'index.js' }));
    writeFileSync(join(root, 'node_modules/tiny-dep/index.js'), 'module.exports = { unit: "yen" };\n');
    writeFileSync(join(root, 'index.html'), '<p id="out"></p><script type="module" src="/src/main.ts"></script>');
    writeFileSync(join(root, 'src/main.ts'), "import dep from 'tiny-dep';\nimport { isLarge } from './rules.ts';\ndocument.querySelector('#out')!.textContent = (isLarge(10) ? 'large ' : 'small ') + dep.unit;\n");
    writeFileSync(join(root, 'src/rules.ts'), 'export const isLarge = (amount: number) => amount >= 10;\n');
    writeFileSync(join(root, 'playwright.config.ts'), `
import { defineConfig } from '@playwright/test';
const baseURL = 'http://127.0.0.1:' + process.env.PORT;
export default defineConfig({
  testDir: './e2e',
  use: { baseURL },
  webServer: { command: 'node node_modules/vite/bin/vite.js --host 127.0.0.1 --strictPort --port ' + process.env.PORT, url: baseURL },
});
`);
    writeFileSync(join(root, 'e2e/a.spec.ts'), `
import { expect, test } from '@playwright/test';
test('shows the size', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#out')).toHaveText('large yen');
});
`);
    exec(process.execPath, ['node_modules/vite/bin/vite.js', 'optimize', root]);
    const cache = join(root, 'node_modules/.vite');
    const snapshot = () => readdirSync(cache, { recursive: true }).map(String).sort().map(path => {
      const st = statSync(join(cache, path));
      return [path, st.mtimeMs, st.isFile() ? readFileSync(join(cache, path), 'utf8') : null];
    });
    const before = snapshot();
    assert.ok(before.some(([path]) => String(path).includes('tiny-dep')), JSON.stringify(before.map(([path]) => path)));
    const report = JSON.parse(exec(process.execPath, ['bin/tmt.mjs', 'analyze', '--no-fail-on-gaps', root, 'src/rules.ts', '--runner', 'playwright']));
    assert.equal(report.operatorExecution, 'session', JSON.stringify(report).slice(0, 2_000));
    assert.equal(report.mutants.find(m => m.rule === 'comparison-boundary/v1').status, 'killed');
    assert.deepEqual(snapshot(), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Playwright evaluates both listed boundaries on a comparison-only line without switches', () => {
  assert.ok(process.env.PORT, 'Run this fixture with an assigned PORT');
  const root = mkdtempSync(join(tmpdir(), 'tmt-pw-digit-'));
  try {
    symlinkSync(join(process.cwd(), 'node_modules'), join(root, 'node_modules'), 'junction');
    writeFileSync(join(root, 'playwright.config.ts'), `export default { webServer: { command: 'node server.mjs', url: 'http://127.0.0.1:' + process.env.PORT } };`);
    writeFileSync(join(root, 'server.mjs'), `import { createServer } from 'node:http';
createServer((_, res) => res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');`);
    writeFileSync(join(root, 'digit.ts'), 'export function digit(c: number) {\n  return (c >= 48 && c <= 57) as boolean;\n}');
    writeFileSync(join(root, 'digit.spec.ts'), `import { test, expect } from '@playwright/test';
import { digit } from './digit';
test('includes both endpoints', () => { expect(digit(48)).toBe(true); expect(digit(57)).toBe(true); });`);
    const run = (...args: string[]) => JSON.parse(exec(process.execPath, ['bin/tmt.mjs', 'analyze', root, 'digit.ts', '--runner', 'playwright', '--lines', 'digit.ts:2', '--no-fail-on-gaps', ...args]));
    const listed = run('--list').mutants;
    assert.equal(listed.length, 2);
    const report = run();
    assert.equal(report.evaluation, 'evaluated');
    for (const { rule, replacement, location } of listed) {
      assert.equal(rule, 'comparison-boundary/v1');
      assert.ok(report.mutants.some(m => m.rule === rule && m.replacement === replacement && m.location.column === location.column && m.status === 'killed'));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
