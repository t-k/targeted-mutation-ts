import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { collectAuditedKilledTmtIgnores, loadKilledMutantsFromReports, matchPriorKilled, tmtIgnoreLineSymbol } from '../src/baseline.mjs';
import { renderText } from '../src/cli-output.mjs';
import { classifyIsolatedStartupFailure, formatPlaywrightTimeoutReason } from '../src/playwright-plan.mjs';
import { mergeProjectConfig } from '../src/project-config.mjs';
import { runAfterFailedTrialHook } from '../src/standard-plan.mjs';

const cliPath = resolve(import.meta.dirname, '../bin/tmt.mjs');

function makeTempProject(files) {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-v0105-'));
  for (const [rel, content] of Object.entries<any>(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return dir;
}

test('New 9: runner-specific config sections override top-level keys and CLI overrides both', () => {
  const warnings = [];
  const configObj = {
    runner: 'vitest',
    config: 'vitest.mutation.config.ts',
    concurrency: 6,
    related: true,
    exclude: ['**/*.stories.tsx'],
    copyExclude: ['dist'],
    playwright: {
      config: 'playwright.mutation.config.ts',
      timeout: 300,
    },
    node: {
      concurrency: 2,
    },
  };

  // Running with --runner playwright picks up playwright section + shared keys, warns/drops top-level vitest keys.
  const pw = mergeProjectConfig(configObj, { runner: 'playwright' }, [], {
    sourceName: 'targeted-mutation.config.json',
    onWarning: msg => warnings.push(msg),
  });
  assert.equal(pw.values.runner, 'playwright');
  assert.equal(pw.values.config, 'playwright.mutation.config.ts');
  assert.equal(pw.values.timeout, '300');
  assert.deepEqual(pw.values.exclude, ['**/*.stories.tsx']);
  assert.deepEqual(pw.values['copy-exclude'], ['dist']);
  assert.equal(pw.values.concurrency, undefined);
  assert.equal(pw.values.related, undefined);
  assert.ok(warnings.some(w => w.includes('"concurrency"') && w.includes('--runner playwright')));
  assert.ok(warnings.some(w => w.includes('"related"') && w.includes('--runner playwright')));

  // CLI flag overrides runner section.
  const pwCli = mergeProjectConfig(configObj, { runner: 'playwright', timeout: '120' }, [], {
    sourceName: 'targeted-mutation.config.json',
    onWarning: () => {},
  });
  assert.equal(pwCli.values.timeout, '120');
  assert.equal(pwCli.configSourcedKeys.has('timeout'), false);
  assert.equal(pwCli.configSourcedKeys.has('config'), true);
});

test('New 9: CLI warns and ignores inapplicable config-file keys while still rejecting explicit CLI flags', () => {
  const dir = makeTempProject({
    'package.json': JSON.stringify({ name: 'cfg-test', type: 'module' }),
    'targeted-mutation.config.json': JSON.stringify({
      runner: 'vitest',
      config: 'vitest.mutation.config.ts',
      concurrency: 6,
      related: true,
      exclude: ['src/ignored.mjs'],
    }),
    'src/math.mjs': 'export const isAdult = (age) => age >= 18;\n',
    'src/ignored.mjs': 'export const unused = (x) => x > 0;\n',
    'test/math.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { isAdult } from '../src/math.mjs';\ntest('adult', () => { assert.equal(isAdult(18), true); assert.equal(isAdult(17), false); });\n",
  });
  try {
    // Switching to --runner node via CLI should warn & ignore vitest config keys (config, related), keep exclude, and succeed!
    const ok = spawnSync(process.execPath, [
      cliPath, 'analyze', dir, '--runner', 'node', '--test', 'test/math.test.mjs', '--format', 'json',
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stderr, /Warning: Ignoring top-level "config"/);
    assert.match(ok.stderr, /Warning: Ignoring top-level "related"/);
    const report = JSON.parse(ok.stdout);
    assert.equal(report.evaluation, 'evaluated');
    assert.equal(report.mutants.some(m => m.location.file.includes('ignored.mjs')), false);

    // Explicit --related on CLI with --runner node must still fail with exit 1!
    const bad = spawnSync(process.execPath, [
      cliPath, 'analyze', dir, '--runner', 'node', '--related', '--test', 'test/math.test.mjs',
    ], { encoding: 'utf8', timeout: 15_000 });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--related requires Vitest/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('New 10: SIGTERM flushes partial JSON report with interrupted: true and unevaluatedCount', async () => {
  const dir = makeTempProject({
    'package.json': JSON.stringify({ name: 'sigterm-test', type: 'module' }),
    'src/calc.mjs': [
      'export function check(a, b, c) {',
      '  if (a >= 10) return 1;',
      '  if (b >= 20) return 2;',
      '  if (c >= 30) return 3;',
      '  return 0;',
      '}',
      '',
    ].join('\n'),
    'test/calc.test.mjs': [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { check } from '../src/calc.mjs';",
      "test('slow check', async () => {",
      '  await new Promise(r => setTimeout(r, 400));',
      '  assert.equal(check(10, 0, 0), 1);',
      '  assert.equal(check(0, 20, 0), 2);',
      '  assert.equal(check(0, 0, 30), 3);',
      '});',
      '',
    ].join('\n'),
  });
  try {
    const out: any = await new Promise((resolveDone, rejectDone) => {
      const child = spawn(process.execPath, [
        cliPath, 'analyze', dir, 'src/calc.mjs',
        '--runner', 'node', '--concurrency', '1', '--test', 'test/calc.test.mjs',
        '--progress', '--format', 'json',
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      let signaled = false;
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => {
        stderr += chunk;
        // Send SIGTERM as soon as 1 mutant finishes so we have both evaluated and unevaluated mutants!
        if (!signaled && /Mutants: 1\/\d+ completed/.test(stderr)) {
          signaled = true;
          child.kill('SIGTERM');
        }
      });
      child.on('error', rejectDone);
      child.on('close', (code, signal) => resolveDone({ code, signal, stdout, stderr }));
    });
    assert.equal(out.code, 143, `expected exit 143, got code=${out.code} signal=${out.signal}\nstderr=${out.stderr}`);
    assert.ok(out.stdout.trim().length > 0, 'stdout JSON must not be 0 bytes on SIGTERM');
    const report = JSON.parse(out.stdout);
    assert.equal(report.evaluation, 'incomplete');
    assert.equal(report.interrupted, true);
    assert.ok(report.unevaluatedCount > 0, `expected unevaluatedCount > 0, got ${report.unevaluatedCount}`);
    assert.ok(report.mutants.some(m => m.status === 'killed'), 'expected at least 1 evaluated mutant preserved');
    assert.ok(report.mutants.some(m => m.status === 'unevaluated'), 'expected remaining mutants marked unevaluated');

    const rendered = renderText(report);
    assert.match(rendered, /Interrupted: evaluated \d+\/\d+ mutant\(s\) \(\d+ unevaluated\)\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('New 11: Playwright timeout statusReason includes phase timing breakdown and startup timing', () => {
  const full = formatPlaywrightTimeoutReason(300_000, {
    serverStopMs: 2_300,
    serverStartMs: 12_400,
    testMs: 285_000,
    startedTests: 1,
    completedTests: 0,
    activeTest: 'tags.spec.ts > create and delete tag',
    cleanupMs: 1_500,
  });
  assert.equal(
    full,
    'Playwright timed out after 300s (server stop: 2.3s, webServer start: 12.4s, tests: 285.0s, active test: "tags.spec.ts > create and delete tag", cleanup: 1.5s)',
  );

  const noStart = formatPlaywrightTimeoutReason(60_000, {
    testMs: 60_000,
    startedTests: 0,
    completedTests: 0,
  });
  assert.equal(noStart, 'Playwright timed out after 60s (tests: 60.0s, no test started)');

  const startupErr: any = classifyIsolatedStartupFailure({
    plan: { serverStatic: false },
    started: { errors: ['Server failed to bind'] },
    startupHitCount: 0,
    passedTests: new Map(),
    fallbackReason: 'control-differs',
    serverStartMs: 15_200,
  });
  assert.equal(startupErr.status, 'error');
  assert.equal(startupErr.statusReason, 'Server failed to bind (webServer start: 15.2s)');
});

test('New 11: --after-failed-trial hook runs on failed trial with environment metadata', () => {
  const dir = makeTempProject({
    'package.json': JSON.stringify({ name: 'hook-test', type: 'module' }),
    'src/gate.mjs': 'export const allow = (x) => x >= 10;\n',
    'test/gate.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { allow } from '../src/gate.mjs';\ntest('gate', () => { assert.equal(allow(10), true); assert.equal(allow(9), false); });\n",
  });
  const logFile = join(dir, 'hook.log');
  const helperScript = join(dir, 'record-hook.mjs');
  writeFileSync(
    helperScript,
    "import { appendFileSync } from 'node:fs';\nappendFileSync(process.argv[2], `${process.env.TMT_FAILED_TRIAL_REASON}:${process.env.TMT_MUTANT_ID}\\n`);\n",
    'utf8',
  );
  try {
    // Unit check of runAfterFailedTrialHook
    const hookRes = runAfterFailedTrialHook(
      `${JSON.stringify(process.execPath)} ${JSON.stringify(helperScript)} ${JSON.stringify(logFile)}`,
      { cwd: dir, reason: 'failed', mutantId: 'm-1', workspace: dir, originalRoot: dir },
    );
    assert.equal(hookRes.ran, true);
    assert.equal(hookRes.status, 0, hookRes.stderr);
    assert.match(readFileSync(logFile, 'utf8'), /failed:m-1/);

    // CLI integration with --runner node
    const cliLog = join(dir, 'cli-hook.log');
    const run = spawnSync(process.execPath, [
      cliPath, 'analyze', dir, 'src/gate.mjs',
      '--runner', 'node', '--test', 'test/gate.test.mjs',
      '--after-failed-trial', `${JSON.stringify(process.execPath)} ${JSON.stringify(helperScript)} ${JSON.stringify(cliLog)}`,
      '--format', 'json',
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(run.status, 0, run.stderr);
    assert.match(readFileSync(cliLog, 'utf8'), /killed:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('New 12: --audit-ignores evaluates ignored mutants, preserves status: ignored, and warns when killed', () => {
  const dir = makeTempProject({
    'package.json': JSON.stringify({ name: 'audit-ignore-test', type: 'module' }),
    'src/check.mjs': [
      'export function isAdult(age) {',
      '  // tmt:ignore overly broad ignore',
      '  return age >= 18;',
      '}',
      '',
    ].join('\n'),
    'test/check.test.mjs': [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { isAdult } from '../src/check.mjs';",
      "test('boundary', () => { assert.equal(isAdult(18), true); assert.equal(isAdult(17), false); });",
      '',
    ].join('\n'),
  });
  try {
    const run = spawnSync(process.execPath, [
      cliPath, 'analyze', dir, 'src/check.mjs',
      '--runner', 'node', '--test', 'test/check.test.mjs',
      '--audit-ignores', '--format', 'json',
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /Warning: tmt:ignore at src\/check\.mjs:2 also matched 1 killed mutation\(s\)/);
    const report = JSON.parse(run.stdout);
    assert.equal(report.mutants.length, 1);
    assert.equal(report.mutants[0].status, 'ignored');
    assert.equal(report.mutants[0].auditStatus, 'killed');
    assert.equal(report.diagnostics.length, 0);

    // Unit check for collectAuditedKilledTmtIgnores
    const warnings = collectAuditedKilledTmtIgnores(
      [['src/a.ts', '// tmt:ignore reason\nconst x = a >= 1;\n']],
      {
        mutants: [{
          status: 'ignored',
          auditStatus: 'killed',
          rule: 'comparison-boundary/v1',
          original: '>=',
          replacement: '>',
          location: { file: 'src/a.ts', line: 2 } as any,
          [tmtIgnoreLineSymbol]: 1,
        }],
      },
    );
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /tmt:ignore at src\/a\.ts:1 also matched 1 killed mutation\(s\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Proposal: --skip-killed-from skips mutants killed in a prior JSON report and excludes them from --require-exercised', () => {
  const dir = makeTempProject({
    'package.json': JSON.stringify({ name: 'skip-killed-test', type: 'module' }),
    'src/bounds.mjs': [
      'export function classify(x) {',
      '  if (x >= 10) return "high";',
      '  if (x >= 5) return "mid";',
      '  return "low";',
      '}',
      '',
    ].join('\n'),
    'test/bounds.test.mjs': [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { classify } from '../src/bounds.mjs';",
      "test('only tests high', () => { assert.equal(classify(10), 'high'); assert.equal(classify(9), 'mid'); });",
      '',
    ].join('\n'),
  });
  const priorPath = join(dir, 'vitest-report.json');
  try {
    // First run produces a report where `x >= 10` is killed and `x >= 5` survives.
    const first = spawnSync(process.execPath, [
      cliPath, 'analyze', dir, 'src/bounds.mjs',
      '--runner', 'node', '--test', 'test/bounds.test.mjs',
      '--json-out', priorPath, '--format', 'json',
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(first.status, 2, first.stderr);
    const firstReport = JSON.parse(first.stdout);
    assert.equal(firstReport.mutants.filter(m => m.status === 'killed').length, 1);
    assert.ok(firstReport.mutants.filter(m => m.status === 'survived').length >= 1);

    // Loader unit check
    const loaded = loadKilledMutantsFromReports([priorPath]);
    assert.ok(loaded.size >= 1);
    const killedMutant = firstReport.mutants.find(m => m.status === 'killed');
    assert.ok(matchPriorKilled(loaded, killedMutant));

    // Second run with --skip-killed-from skips the killed mutant and marks it evidence: 'prior-report'.
    const second = spawnSync(process.execPath, [
      cliPath, 'analyze', dir, 'src/bounds.mjs',
      '--runner', 'node', '--test', 'test/bounds.test.mjs',
      '--skip-killed-from', priorPath, '--format', 'json',
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(second.status, 2, second.stderr);
    const secondReport = JSON.parse(second.stdout);
    const priorSkipped = secondReport.mutants.find(m => m.evidence === 'prior-report');
    assert.ok(priorSkipped, 'expected killed mutant to be skipped with evidence: prior-report');
    assert.equal(priorSkipped.status, 'killed');
    assert.ok(secondReport.mutants.filter(m => m.status === 'survived').length >= 1);

    // Scope narrowed to only line 2 (which was killed in prior report) has 0 exercised edits in THIS run -> exit 1 under --require-exercised.
    const reqEx = spawnSync(process.execPath, [
      cliPath, 'analyze', dir, 'src/bounds.mjs',
      '--runner', 'node', '--test', 'test/bounds.test.mjs',
      '--lines', 'src/bounds.mjs:2',
      '--skip-killed-from', priorPath, '--require-exercised', '--format', 'json',
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(reqEx.status, 1);
    assert.match(reqEx.stderr, /--require-exercised failed/);

    // Same-length edit to src/bounds.mjs (`10` -> `20`) must invalidate prior report via sourceDigests.
    writeFileSync(
      join(dir, 'src/bounds.mjs'),
      [
        'export function classify(x) {',
        '  if (x >= 20) return "high";',
        '  if (x >= 5) return "mid";',
        '  return "low";',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    const staleLoaded = loadKilledMutantsFromReports([priorPath], { root: dir });
    assert.equal(staleLoaded.size, 0, 'stale prior report for modified file must be ignored');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex review regressions: prototype safety, runner section tests vs top-level related, and Stryker disable isolation', () => {
  const malicious = JSON.parse('{"__proto__":{"afterFailedTrial":"echo pwn","runner":"node"}}');
  assert.throws(() => mergeProjectConfig(malicious, {}, []), /unknown key "__proto__"/);
  const merged = mergeProjectConfig({ related: true, vitest: { tests: ['test/a.test.ts'] } }, {}, [], {
    sourceName: 'targeted-mutation.config.json',
  });
  assert.equal(merged.values['after-failed-trial'], undefined);
  assert.equal(merged.values.runner, undefined);
  assert.equal(merged.values.related, undefined, 'vitest.tests should override top-level related: true');
  assert.deepEqual(merged.values.test, ['test/a.test.ts']);

  // Stryker disable (without tmtIgnoreLineSymbol) must not emit tmt:ignore warnings.
  const warningsNoSymbol = collectAuditedKilledTmtIgnores(
    [['src/a.ts', '// Stryker disable next-line\nconst x = a >= 1;\n']],
    {
      mutants: [{
        status: 'ignored',
        auditStatus: 'killed',
        rule: 'comparison-boundary/v1',
        original: '>=',
        replacement: '>',
        location: { file: 'src/a.ts', line: 2 } as any,
      }],
    },
  );
  assert.equal(warningsNoSymbol.length, 0);
});
