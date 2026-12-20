import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { detectRunSpecificTestNameHint } from '../src/analysis.mjs';
import { renderText } from '../src/cli-output.mjs';
import { formatPlaywrightTimeoutReason, resolvePlaywrightTestTimeout } from '../src/playwright-plan.mjs';
import { createPlaywrightConfigWrapper } from '../src/playwright.mjs';

const cliPath = resolve('bin/tmt.mjs');

function makeTempProject(files) {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-dogfood-0106-'));
  for (const [rel, content] of Object.entries<any>(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

test('New 14: Vitest runner flushes partial JSON on back-to-back duplicate SIGTERM burst (GNU timeout pattern)', async () => {
  const dir = makeTempProject({
    'package.json': JSON.stringify({ name: 'vitest-sigterm-burst', type: 'module', dependencies: { vitest: '*' } }),
    'src/subject.ts': [
      'export async function fn(a: number, b: number, c: number) {',
      '  await new Promise(r => setTimeout(r, 250));',
      '  if (a > 10) return 1;',
      '  if (b > 20) return 2;',
      '  if (c > 30) return 3;',
      '  return 0;',
      '}',
      '',
    ].join('\n'),
    'test/subject.test.ts': [
      'import { expect, it } from "vitest";',
      'import { fn } from "../src/subject.ts";',
      'it("checks thresholds", async () => {',
      '  expect(await fn(11, 0, 0)).toBe(1);',
      '  expect(await fn(0, 21, 0)).toBe(2);',
      '  expect(await fn(0, 0, 31)).toBe(3);',
      '});',
      '',
    ].join('\n'),
  });
  const ckptPath = join(dir, 'vitest-burst.jsonl');
  try {
    const out: any = await new Promise((resolveDone, rejectDone) => {
      const child = spawn(process.execPath, [
        cliPath, 'analyze', dir, 'src/subject.ts',
        '--mutators', 'full', '--checkpoint', ckptPath, '--progress', '--format', 'json',
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      let signaled = false;
      const killGuard = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        rejectDone(new Error(`Timed out waiting for Vitest SIGTERM flush.\nstderr:\n${stderr}`));
      }, 60_000);
      const ckptWatch = setInterval(() => {
        if (signaled || !existsSync(ckptPath)) return;
        const raw = readFileSync(ckptPath, 'utf8');
        if (raw.includes('"event":"outcome"')) {
          signaled = true;
          clearInterval(ckptWatch);
          // Simulate GNU `timeout` without --foreground: kill(pid, SIGTERM) + kill(0, SIGTERM).
          try { child.kill('SIGTERM'); } catch {}
          setTimeout(() => {
            try { child.kill('SIGTERM'); } catch {}
          }, 15);
        }
      }, 50);
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', err => { clearInterval(ckptWatch); clearTimeout(killGuard); rejectDone(err); });
      child.on('close', (code, signal) => { clearInterval(ckptWatch); clearTimeout(killGuard); resolveDone({ code, signal, stdout, stderr }); });
    });
    assert.equal(out.code, 143, `expected exit 143, got code=${out.code} signal=${out.signal}\nstderr=${out.stderr}`);
    assert.ok(out.stdout.trim().length > 0, `stdout JSON must not be 0 bytes on duplicate SIGTERM burst.\nstderr:\n${out.stderr}`);
    const report = JSON.parse(out.stdout);
    assert.equal(report.evaluation, 'incomplete');
    assert.equal(report.interrupted, true);
    assert.ok(report.unevaluatedCount > 0, `expected unevaluatedCount > 0, got ${report.unevaluatedCount}`);
    assert.ok(report.mutants.some(m => m.status === 'killed'), 'expected at least 1 evaluated mutant preserved');
    assert.ok(report.mutants.some(m => m.status === 'unevaluated'), 'expected remaining mutants marked unevaluated');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('New 14: Vitest runner flushes partial JSON on duplicate SIGTERM burst during isolated fallback', async () => {
  const dir = makeTempProject({
    'package.json': JSON.stringify({ name: 'vitest-isolated-sigterm', type: 'module', dependencies: { vitest: '*' } }),
    'vitest.config.ts': 'import { defineConfig } from "vitest/config"; export default defineConfig({ test: { testTimeout: 15000 } });\n',
    'src/subject.ts': [
      'export async function polluteOnFlip(flag: boolean): Promise<string> {',
      '  if (flag) {',
      '    return (globalThis as Record<string, unknown>).__tmtPolluted ? "polluted" : "ok";',
      '  }',
      '  (globalThis as Record<string, unknown>).__tmtPolluted = true;',
      '  const delay = Number(process.env.TMT_FIXTURE_DELAY_MS ?? 0);',
      '  if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));',
      '  return "flipped";',
      '}',
      'export function warmAdd(n: number): number {',
      '  return n + 1;',
      '}',
      '',
    ].join('\n'),
    'test/subject.test.ts': [
      'import { expect, it } from "vitest";',
      'import { polluteOnFlip, warmAdd } from "../src/subject.ts";',
      'it("keeps polluteOnFlip clean", async () => {',
      '  expect(await polluteOnFlip(true)).toBe("ok");',
      '});',
      'it("kills warmAdd mutation", () => {',
      '  expect(warmAdd(2)).toBe(3);',
      '});',
      '',
    ].join('\n'),
  });
  try {
    const out: any = await new Promise((resolveDone, rejectDone) => {
      const child = spawn(process.execPath, [
        cliPath, 'analyze', dir, 'src/subject.ts',
        '--mutators', 'full',
        '--lines', 'src/subject.ts:2-2',
        '--lines', 'src/subject.ts:11-11',
        '--timeout', '15',
        '--baseline-timeout', '15',
        '--progress', '--format', 'json',
      ], {
        env: { ...process.env, TMT_FIXTURE_DELAY_MS: '4000' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let signaled = false;
      const killGuard = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        rejectDone(new Error(`Timed out waiting for isolated fallback SIGTERM flush.\nstderr:\n${stderr}`));
      }, 60_000);
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => {
        stderr += chunk;
        if (!signaled && /isolated fallback/i.test(stderr)) {
          signaled = true;
          child.kill('SIGTERM');
          setTimeout(() => {
            try { child.kill('SIGTERM'); } catch {}
          }, 15);
        }
      });
      child.on('error', err => { clearTimeout(killGuard); rejectDone(err); });
      child.on('close', (code, signal) => { clearTimeout(killGuard); resolveDone({ code, signal, stdout, stderr }); });
    });
    assert.equal(out.code, 143, `expected exit 143, got code=${out.code} signal=${out.signal}\nstderr=${out.stderr}`);
    assert.ok(out.stdout.trim().length > 0, `stdout JSON must not be 0 bytes on isolated fallback SIGTERM.\nstderr:\n${out.stderr}`);
    const report = JSON.parse(out.stdout);
    assert.equal(report.evaluation, 'incomplete');
    assert.equal(report.interrupted, true);
    assert.ok(report.mutants.some(m => m.status === 'killed'), 'expected settled warm kill to be preserved');
    assert.ok(report.mutants.some(m => m.status === 'unevaluated'), 'expected interrupted isolated trial to be unevaluated');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('New 15: resolvePlaywrightTestTimeout respects config timeout within trial budget and caps otherwise', () => {
  const respected = resolvePlaywrightTestTimeout(
    { projects: [{ project: { name: 'chromium', timeout: 60_000 } }] },
    [{ project: { name: 'chromium', timeout: 60_000 } }],
    300_000,
  );
  assert.equal(respected.overrideTimeoutMs, undefined);
  assert.equal(respected.effectiveTestTimeoutMs, 60_000);
  assert.equal(respected.configTimeoutMs, 60_000);
  assert.equal(respected.cappedFromConfig, false);

  const multiProject = resolvePlaywrightTestTimeout(
    { projects: [{ project: { name: 'a', timeout: 30_000 } }, { project: { name: 'b', timeout: 45_000 } }] },
    [{ project: { name: 'a', timeout: 30_000 } }, { project: { name: 'b', timeout: 45_000 } }],
    300_000,
  );
  assert.equal(multiProject.overrideTimeoutMs, undefined);
  assert.equal(multiProject.effectiveTestTimeoutMs, 45_000);
  assert.equal(multiProject.cappedFromConfig, false);

  const capped = resolvePlaywrightTestTimeout(
    { projects: [{ project: { name: 'chromium', timeout: 60_000 } }] },
    [{ project: { name: 'chromium', timeout: 60_000 } }],
    30_000,
  );
  assert.equal(capped.overrideTimeoutMs, 28_000);
  assert.equal(capped.effectiveTestTimeoutMs, 28_000);
  assert.equal(capped.configTimeoutMs, 60_000);
  assert.equal(capped.cappedFromConfig, true);

  const unlimited = resolvePlaywrightTestTimeout(
    { projects: [{ project: { name: 'chromium', timeout: 0 } }] },
    [{ project: { name: 'chromium', timeout: 0 } }],
    120_000,
  );
  assert.equal(unlimited.overrideTimeoutMs, 118_000);
  assert.equal(unlimited.effectiveTestTimeoutMs, 118_000);
  assert.equal(unlimited.cappedFromConfig, false);

  const topLevelFallback = resolvePlaywrightTestTimeout(
    { config: { timeout: 30_000 }, projects: [] },
    [],
    300_000,
  );
  assert.equal(topLevelFallback.overrideTimeoutMs, undefined);
  assert.equal(topLevelFallback.effectiveTestTimeoutMs, 30_000);
  assert.equal(topLevelFallback.cappedFromConfig, false);
});

test('New 15: formatPlaywrightTimeoutReason reports config test timeout and cap details', () => {
  const respected = formatPlaywrightTimeoutReason(300_000, {
    testTimeoutMs: 60_000,
    configTestTimeoutMs: 60_000,
    testTimeoutCapped: false,
    testMs: 60_200,
    startedTests: 1,
    completedTests: 1,
  });
  assert.equal(respected, 'Playwright timed out after 300s (test timeout: 60s, tests: 60.2s, completed: 1)');

  const capped = formatPlaywrightTimeoutReason(30_000, {
    testTimeoutMs: 28_000,
    configTestTimeoutMs: 60_000,
    testTimeoutCapped: true,
    testMs: 28_100,
    startedTests: 1,
    completedTests: 1,
  });
  assert.equal(capped, 'Playwright timed out after 30s (test timeout: 28s (capped from config 60s), tests: 28.1s, completed: 1)');
});

test('New 15: Playwright config wrapper caps per-project timeouts individually without extending shorter projects', async () => {
  const dir = makeTempProject({
    'package.json': JSON.stringify({ name: 'pw-multi-timeout', type: 'module' }),
    'playwright.config.mjs': `
export default {
  webServer: { command: 'node server.mjs', url: 'http://127.0.0.1:19999' },
  projects: [
    { name: 'short', timeout: 3_000 },
    { name: 'long', timeout: 60_000 },
    { name: 'unlimited', timeout: 0 },
  ],
};
`,
  });
  const prevWorkspace = process.env.TMT_WORKSPACE;
  const prevCap = process.env.TMT_PW_TEST_TIMEOUT_CAP_MS;
  try {
    process.env.TMT_WORKSPACE = realpathSync(dir);
    const wrapperPath = createPlaywrightConfigWrapper(dir, 'playwright.config.mjs');
    const mod = await import(`${wrapperPath}?t=${Date.now()}`);
    const cfg = mod.default;

    delete process.env.TMT_PW_TEST_TIMEOUT_CAP_MS;
    assert.deepEqual(cfg.projects.map(p => [p.name, p.timeout]), [
      ['short', 3_000],
      ['long', 60_000],
      ['unlimited', 0],
    ]);

    process.env.TMT_PW_TEST_TIMEOUT_CAP_MS = '28000';
    assert.deepEqual(cfg.projects.map(p => [p.name, p.timeout]), [
      ['short', 3_000],
      ['long', 28_000],
      ['unlimited', 28_000],
    ]);

    process.env.TMT_PW_TEST_TIMEOUT_CAP_MS = '2000';
    assert.deepEqual(cfg.projects.map(p => [p.name, p.timeout]), [
      ['short', 2_000],
      ['long', 2_000],
      ['unlimited', 2_000],
    ]);
  } finally {
    if (prevWorkspace === undefined) delete process.env.TMT_WORKSPACE;
    else process.env.TMT_WORKSPACE = prevWorkspace;
    if (prevCap === undefined) delete process.env.TMT_PW_TEST_TIMEOUT_CAP_MS;
    else process.env.TMT_PW_TEST_TIMEOUT_CAP_MS = prevCap;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Go New 14 parity: detectRunSpecificTestNameHint detects UUID, hex ID, and numeric ID differences and renders note', () => {
  const uuidHint = detectRunSpecificTestNameHint(
    ['test/api.test.ts > DELETE /v1/passkeys/6059dae8-1234-4abc-8def-0123456789ab'],
    ['test/api.test.ts > DELETE /v1/passkeys/9a12bc34-5678-4def-9abc-fedcba987654'],
  );
  assert.ok(uuidHint, 'expected hint for UUID differences');
  assert.match(uuidHint, /UUID/);

  const hexHint = detectRunSpecificTestNameHint(
    ['test/api.test.ts > handles token 9f8e7d6c5b4a'],
    ['test/api.test.ts > handles token 1a2b3c4d5e6f'],
  );
  assert.ok(hexHint, 'expected hint for hex ID differences');
  assert.match(hexHint, /hex ID/);

  const numHint = detectRunSpecificTestNameHint(
    ['test/api.test.ts > run at 1795997000123'],
    ['test/api.test.ts > run at 1795997009876'],
  );
  assert.ok(numHint, 'expected hint for numeric ID differences');
  assert.match(numHint, /numeric ID/);

  assert.equal(
    detectRunSpecificTestNameHint(['test/a.test.ts > case alpha'], ['test/a.test.ts > case beta']),
    null,
    'static test name differences must not trigger run-specific hint',
  );
  assert.equal(
    detectRunSpecificTestNameHint(['test/a.test.ts > feedback loop'], ['test/a.test.ts > feedback test']),
    null,
    'ordinary a-f English words without digits must not trigger hex ID hint',
  );

  const rendered = renderText({
    runner: 'vitest',
    evaluation: 'evaluated',
    baseline: { status: 'passed', tests: 1 },
    instrumented: { status: 'unstable', hint: uuidHint },
    mutants: [{ id: 'm1', status: 'killed', location: { file: 'src/a.ts', line: 1, column: 1 }, original: '>', replacement: '>=' }],
    diagnostics: [],
  });
  assert.match(rendered, /Note: Test names appear to contain run-specific values \(UUID\)/);
});
