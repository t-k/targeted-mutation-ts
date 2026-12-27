import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasCompleteNodeObservations } from '../src/node-test-instrumented.mjs';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));

function makeFixture(files) {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-node-inst-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content as any, 'utf8');
  }
  return dir;
}

describe('Wave 2B: instrumented --runner node (operand recording, threshold synthesis, reachability)', () => {
  it('detects the 23-hour refund threshold regression under --runner node with exit 2 and INPUT GAP', () => {
    const dir = makeFixture({
      'package.json': '{"type":"module"}\n',
      'src/refund.js': 'export function canRefund(hoursBeforeDeparture) {\n  return hoursBeforeDeparture >= 24;\n}\n',
      'test/refund.test.mjs': [
        "import { test } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { canRefund } from '../src/refund.js';",
        "test('accepts 24h and rejects 4h in ' + process.cwd(), () => {",
        '  assert.equal(canRefund(24), true);',
        '  assert.equal(canRefund(4), false);',
        '});',
        '',
      ].join('\n'),
    });
    try {
      const res = spawnSync(process.execPath, [
        cli, 'analyze', dir, 'src/refund.js',
        '--runner', 'node', '--test', 'test/refund.test.mjs',
        '--fail-on-gaps', '--format', 'json',
      ], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(res.status, 2, res.stderr || res.stdout);
      const report = JSON.parse(res.stdout);
      assert.equal(report.capabilities?.operandRecording, true);
      assert.equal(report.capabilities?.thresholdSynthesis, true);
      assert.equal(report.capabilities?.reachability, true);
      const threshold = report.mutants.find(m => m.rule === 'comparison-threshold/v1');
      assert.ok(threshold, `expected synthesized comparison-threshold/v1:\n${res.stdout}`);
      assert.equal(threshold.status, 'survived');
      assert.equal(threshold.replacement, '23');
      const gap = report.diagnostics.find(d => d.kind === 'INPUT GAP');
      assert.ok(gap, 'expected INPUT GAP diagnostic');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('distinguishes reached weakly-asserted site (exit 2) from unimported file (exit 1) under --require-exercised --fail-on-gaps', () => {
    const dir = makeFixture({
      'package.json': '{"type":"module"}\n',
      'src/transfer.js': 'export function canTransfer(hours) {\n  return hours >= 6;\n}\n',
      'src/unused.js': 'export function unusedCheck(n) {\n  return n >= 10;\n}\n',
      'test/transfer.test.mjs': [
        "import { test } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { canTransfer } from '../src/transfer.js';",
        "test('weak assertion on 6', () => {",
        "  assert.equal(typeof canTransfer(6), 'boolean');",
        '});',
        '',
      ].join('\n'),
    });
    try {
      // Reached but weakly asserted: exercised by tests -> --require-exercised passes, --fail-on-gaps exits 2!
      const weakRes = spawnSync(process.execPath, [
        cli, 'analyze', dir, 'src/transfer.js',
        '--runner', 'node', '--test', 'test/transfer.test.mjs',
        '--require-exercised', '--fail-on-gaps', '--format', 'json',
      ], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(weakRes.status, 2, weakRes.stderr || weakRes.stdout);
      const weakReport = JSON.parse(weakRes.stdout);
      assert.equal(weakReport.capabilities?.reachability, true);
      assert.ok(weakReport.diagnostics.some(d => d.kind === 'ASSERTION GAP'), 'expected ASSERTION GAP for weak assertion');

      // Unimported file: unreached -> --require-exercised fails with exit 1!
      const unusedRes = spawnSync(process.execPath, [
        cli, 'analyze', dir, 'src/unused.js',
        '--runner', 'node', '--test', 'test/transfer.test.mjs',
        '--require-exercised', '--fail-on-gaps', '--format', 'json',
      ], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(unusedRes.status, 1, unusedRes.stderr || unusedRes.stdout);
      const unusedReport = JSON.parse(unusedRes.stdout);
      assert.ok(unusedReport.mutants.every(m => m.status === 'unreached'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires observations from every executed baseline test file to consider reachability complete', () => {
    assert.equal(hasCompleteNodeObservations(['test/a.test.mjs', 'test/b.test.mjs'], [{ file: 'test/a.test.mjs' }]), false);
    assert.equal(hasCompleteNodeObservations(['test/a.test.mjs', 'test/b.test.mjs'], [{ file: 'test/a.test.mjs' }, { file: 'test/b.test.mjs' }]), true);
    assert.equal(hasCompleteNodeObservations([], []), false);
  });

  it('propagates preload to child processes spawned by tests and aligns IDs past skipped duplicate-named tests', () => {
    const dir = makeFixture({
      'package.json': '{"type":"module"}\n',
      'src/cli-lib.js': 'export function isEligible(n) {\n  return n >= 10;\n}\n',
      'src/entry.js': "import { isEligible } from './cli-lib.js';\nconsole.log(isEligible(Number(process.argv[2])));\n",
      'test/spawn.test.mjs': [
        "import { test } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { execFileSync } from 'node:child_process';",
        "import { fileURLToPath } from 'node:url';",
        "const entry = fileURLToPath(new URL('../src/entry.js', import.meta.url));",
        "test.skip('checks eligibility', () => {});",
        "test('checks eligibility', () => {",
        "  assert.equal(execFileSync(process.execPath, [entry, '10'], { encoding: 'utf8' }).trim(), 'true');",
        "  assert.equal(execFileSync(process.execPath, [entry, '9'], { encoding: 'utf8' }).trim(), 'false');",
        '});',
        '',
      ].join('\n'),
    });
    try {
      const res = spawnSync(process.execPath, [
        cli, 'analyze', dir, 'src/cli-lib.js',
        '--runner', 'node', '--test', 'test/spawn.test.mjs',
        '--format', 'json',
      ], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(res.status, 0, res.stderr || res.stdout);
      const report = JSON.parse(res.stdout);
      const boundary = report.mutants.find(m => m.rule === 'comparison-boundary/v1');
      assert.ok(boundary, 'expected boundary mutant');
      assert.equal(boundary.status, 'killed', `child-process-only site must not be marked unreached: ${JSON.stringify(boundary)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not misclassify clean-env child-process hits as unreached', () => {
    const dir = makeFixture({
      'package.json': '{"type":"module"}\n',
      'src/cli-lib.js': 'export function isEligible(n) {\n  return n >= 10;\n}\n',
      'src/entry.js': "import { isEligible } from './cli-lib.js';\nconsole.log(isEligible(Number(process.argv[2])));\n",
      'test/clean-env.test.mjs': [
        "import { test } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { execFileSync } from 'node:child_process';",
        "import { fileURLToPath } from 'node:url';",
        "const entry = fileURLToPath(new URL('../src/entry.js', import.meta.url));",
        "test('clean-env child process kills boundary', () => {",
        "  assert.equal(execFileSync(process.execPath, [entry, '10'], { encoding: 'utf8', env: {} }).trim(), 'true');",
        "  assert.equal(execFileSync(process.execPath, [entry, '9'], { encoding: 'utf8', env: {} }).trim(), 'false');",
        '});',
        '',
      ].join('\n'),
    });
    try {
      const res = spawnSync(process.execPath, [
        cli, 'analyze', dir, 'src/cli-lib.js',
        '--runner', 'node', '--test', 'test/clean-env.test.mjs',
        '--format', 'json',
      ], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(res.status, 0, res.stderr || res.stdout);
      const report = JSON.parse(res.stdout);
      const boundary = report.mutants.find(m => m.rule === 'comparison-boundary/v1');
      assert.ok(boundary, 'expected boundary mutant');
      assert.equal(boundary.status, 'killed', `clean-env child process must not be marked unreached: ${JSON.stringify(boundary)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still synthesizes the 23-hour refund threshold gap under concurrent node:test subtests (exit 2)', () => {
    const dir = makeFixture({
      'package.json': '{"type":"module"}\n',
      'src/refund.js': 'export function canRefund(hoursBeforeDeparture) {\n  return hoursBeforeDeparture >= 24;\n}\n',
      'test/refund-parallel.test.mjs': [
        "import { describe, it } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { canRefund } from '../src/refund.js';",
        "describe('refund parallel', { concurrency: true }, () => {",
        "  it('accepts 24h', async () => {",
        '    await new Promise(r => setTimeout(r, 20));',
        '    assert.equal(canRefund(24), true);',
        '  });',
        "  it('rejects 4h', async () => {",
        '    await new Promise(r => setTimeout(r, 10));',
        '    assert.equal(canRefund(4), false);',
        '  });',
        '});',
        '',
      ].join('\n'),
    });
    try {
      const res = spawnSync(process.execPath, [
        cli, 'analyze', dir, 'src/refund.js',
        '--runner', 'node', '--test', 'test/refund-parallel.test.mjs',
        '--fail-on-gaps', '--format', 'json',
      ], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(res.status, 2, res.stderr || res.stdout);
      const report = JSON.parse(res.stdout);
      const threshold = report.mutants.find(m => m.rule === 'comparison-threshold/v1');
      assert.ok(threshold, `expected comparison-threshold/v1 under concurrent subtests:\n${res.stdout}`);
      assert.equal(threshold.status, 'survived');
      assert.equal(threshold.replacement, '23');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies a weakly-asserted boundary input under concurrent node:test subtests as ASSERTION GAP (not INPUT GAP)', () => {
    const dir = makeFixture({
      'package.json': '{"type":"module"}\n',
      'src/refund.js': 'export function canRefund(hoursBeforeDeparture) {\n  return hoursBeforeDeparture >= 24;\n}\n',
      'test/refund-parallel-weak.test.mjs': [
        "import { describe, it } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { canRefund } from '../src/refund.js';",
        "describe('refund parallel weak', { concurrency: true }, () => {",
        "  it('checks type at 24h', async () => {",
        '    await new Promise(r => setTimeout(r, 20));',
        "    assert.equal(typeof canRefund(24), 'boolean');",
        '  });',
        "  it('rejects 4h', async () => {",
        '    await new Promise(r => setTimeout(r, 10));',
        '    assert.equal(canRefund(4), false);',
        '  });',
        '});',
        '',
      ].join('\n'),
    });
    try {
      const res = spawnSync(process.execPath, [
        cli, 'analyze', dir, 'src/refund.js',
        '--runner', 'node', '--test', 'test/refund-parallel-weak.test.mjs',
        '--fail-on-gaps', '--format', 'json',
      ], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(res.status, 2, res.stderr || res.stdout);
      const report = JSON.parse(res.stdout);
      const boundaryGap = report.diagnostics.find(d => d.rule === 'comparison-boundary/v1' || d.mutations?.some(m => m.rule === 'comparison-boundary/v1'));
      assert.ok(boundaryGap, `expected diagnostic for boundary edit:\n${res.stdout}`);
      assert.equal(boundaryGap.kind, 'ASSERTION GAP', `must classify observed boundary 24 as ASSERTION GAP, got: ${JSON.stringify(boundaryGap)}`);
      assert.deepEqual(boundaryGap.example?.operands, [24, 24]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

for (const [body, expected] of [
  ["throw new Error('Warning code must not be empty')", 'killed'],
  ["throw new SyntaxError('invalid source')", 'error'],
  ["require('./missing.cjs')", 'error'],
]) {
  it(`classifies a CJS load failure from ${body}`, t => {
    const dir = makeFixture({
      'package.json': '{"type":"commonjs"}',
      'lib.js': `const limit = Number('100'); if (!(limit >= 100)) { ${body}; }`,
      'test.js': "require('./lib.js'); require('node:test')('loaded', () => {});",
    });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const result = spawnSync(process.execPath, [cli, 'analyze', dir, 'lib.js', '--runner', 'node', '--test', 'test.js', '--format', 'json'], { encoding: 'utf8', timeout: 30000 });
    const report = JSON.parse(result.stdout);
    assert.equal(report.mutants.find(m => m.rule === 'comparison-boundary/v1')?.status, expected, result.stdout);
    assert.equal(report.evaluation, expected === 'error' ? 'incomplete' : 'evaluated');
    assert.equal(result.status, expected === 'error' ? 3 : 0, result.stderr);
  });
}

for (const explicit of [true, false]) {
  it(`audit limits a hanging trial with the ${explicit ? 'explicit' : 'adaptive'} timeout`, t => {
    const dir = makeFixture({
      'package.json': '{}',
      'lib.js': "module.exports = (x, y) => x >= y;",
      'test.js': "const ok = require('./lib'); require('node:test')('check', () => { if (!ok(1, 1)) for (;;) {} });",
    });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const result = spawnSync(process.execPath, [cli, 'analyze', dir, 'lib.js', '--runner', 'node', '--test', 'test.js', '--audit', '--format', 'json', ...(explicit ? ['--timeout', '2'] : [])], { encoding: 'utf8', timeout: 20000 });
    assert.ifError(result.error);
    const mutant = JSON.parse(result.stdout).mutants[0];
    assert.equal(mutant.status, 'timeout', result.stdout);
    if (/after \d+s/.test(mutant.statusReason ?? '')) {
      assert.match(mutant.statusReason, explicit ? /after 2s/ : /after (?:[5-9]|1\d)s/);
    } else {
      assert.match(mutant.statusReason ?? '', /Node test timeout/);
      assert.ok(explicit ? mutant.durationMs < 3_500 : mutant.durationMs >= 3_500 && mutant.durationMs < 15_000, result.stdout);
    }
  });
}
