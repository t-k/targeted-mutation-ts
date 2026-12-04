import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { decisionBinaryName } from '../src/runtime-binaries.mjs';
import { mainManifest } from '../scripts/release-manifests.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const BIN = resolve(ROOT, 'bin/tmt.mjs');
const PICT_ROWS = readFileSync(new URL('../verification/pict/ci-build-and-manifest.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1).map(line => line.split('\t'));
const PICT_SEEDS = readFileSync(new URL('../verification/pict/ci-build-and-manifest.seed.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1);

test('ci-build-and-manifest PICT table retains every required seed row', () => {
  const rows = new Set(PICT_ROWS.map(row => row.join('\t')));
  for (const seed of PICT_SEEDS) assert.ok(rows.has(seed), seed);
});

test('build-lean skips redundant lake build when decision binary is newer than all Lean inputs and rebuilds when stale or forced', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'tmt-lean-fresh-'));
  try {
    mkdirSync(join(scratch, 'scripts'), { recursive: true });
    mkdirSync(join(scratch, 'src'), { recursive: true });
    cpSync(resolve(ROOT, 'scripts/build-lean.mjs'), join(scratch, 'scripts/build-lean.mjs'));
    cpSync(resolve(ROOT, 'src/runtime-binaries.mjs'), join(scratch, 'src/runtime-binaries.mjs'));
    const leanDir = join(scratch, 'proof/lean');
    const binDir = join(leanDir, '.lake/build/bin');
    mkdirSync(join(leanDir, 'Decision'), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    const leanSource = join(leanDir, 'Decision/Main.lean');
    const toolchain = join(leanDir, 'lean-toolchain');
    const lakefile = join(leanDir, 'lakefile.lean');
    const manifest = join(leanDir, 'lake-manifest.json');
    const backupFile = join(leanDir, 'Main.lean.bak');
    const lakeInternalLean = join(leanDir, '.lake/cached.lean');
    writeFileSync(toolchain, 'leanprover/lean4:v4.29.0\n');
    writeFileSync(lakefile, '-- lakefile\n');
    writeFileSync(manifest, '{}\n');
    writeFileSync(leanSource, 'def main : IO Unit := pure ()\n');
    writeFileSync(backupFile, '-- ignored backup\n');
    writeFileSync(lakeInternalLean, '-- ignored .lake file\n');

    const binName = decisionBinaryName();
    const builtBin = join(binDir, binName);
    const logPath = join(scratch, 'lake-calls.log');
    const fakeLake = join(scratch, process.platform === 'win32' ? 'fake-lake.cmd' : 'fake-lake.sh');
    if (process.platform === 'win32') {
      writeFileSync(fakeLake, `@echo off\r\nif "%FAIL_LAKE%"=="1" exit /b 5\r\necho called>> "${logPath}"\r\necho binary> "${builtBin}"\r\n`);
    } else {
      writeFileSync(fakeLake, `#!/bin/sh\nif [ "$FAIL_LAKE" = "1" ]; then exit 5; fi\necho called >> "${logPath}"\nprintf 'binary' > "${builtBin}"\n`);
      chmodSync(fakeLake, 0o755);
    }

    const runBuild = (extraEnv = {}) => spawnSync(process.execPath, [join(scratch, 'scripts/build-lean.mjs')], {
      cwd: scratch,
      encoding: 'utf8',
      env: { ...process.env, LAKE: fakeLake, ...extraEnv },
    });

    // 1. Missing binary -> invokes lake build and copies to build/<binName>
    assert.equal(runBuild().status, 0);
    assert.equal(existsSync(join(scratch, 'build', binName)), true);
    assert.equal(readFileSync(logPath, 'utf8').trim().split(/\r?\n/).length, 1);

    // 2. Equal or newer binary mtime, even when .lake/ or non-.lean backup files are newer -> skips lake build
    const t0 = new Date(1_700_000_000_000);
    const newerIgnored = new Date(1_700_000_020_000);
    for (const f of [toolchain, lakefile, manifest, leanSource, builtBin]) utimesSync(f, t0, t0);
    utimesSync(backupFile, newerIgnored, newerIgnored);
    utimesSync(lakeInternalLean, newerIgnored, newerIgnored);
    rmSync(join(scratch, 'build', binName));
    assert.equal(runBuild().status, 0);
    assert.equal(existsSync(join(scratch, 'build', binName)), true);
    assert.equal(readFileSync(logPath, 'utf8').trim().split(/\r?\n/).length, 1, 'equal mtime + newer .lake/backup must skip lake build');

    // 3. Stale binary from .lean, lean-toolchain, or lake-manifest.json -> invokes lake build each time
    let expectedCalls = 1;
    let tick = 1_700_000_030_000;
    for (const trackedInput of [leanSource, toolchain, manifest]) {
      const inputTime = new Date(tick);
      utimesSync(trackedInput, inputTime, inputTime);
      assert.equal(runBuild().status, 0);
      expectedCalls++;
      assert.equal(readFileSync(logPath, 'utf8').trim().split(/\r?\n/).length, expectedCalls);
      const binTime = new Date(tick + 5_000);
      utimesSync(builtBin, binTime, binTime);
      tick += 10_000;
    }

    // 4. Forced build via TMT_FORCE_LEAN_BUILD=1 -> invokes lake build, and propagates non-zero exit code
    assert.equal(runBuild({ TMT_FORCE_LEAN_BUILD: '1' }).status, 0);
    expectedCalls++;
    assert.equal(readFileSync(logPath, 'utf8').trim().split(/\r?\n/).length, expectedCalls);
    assert.equal(runBuild({ TMT_FORCE_LEAN_BUILD: '1', FAIL_LAKE: '1' }).status, 5);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('build-all runs task scripts concurrently and propagates non-zero exit codes cleanly', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'tmt-build-all-'));
  try {
    const okA = join(scratch, 'ok-a.mjs');
    const okB = join(scratch, 'ok-b.mjs');
    const failFive = join(scratch, 'fail-5.mjs');
    const failSeven = join(scratch, 'fail-7.mjs');
    const sigChild = join(scratch, 'sig-child.mjs');
    writeFileSync(okA, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(join(scratch, 'a.out'))}, 'a');\n`);
    writeFileSync(okB, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(join(scratch, 'b.out'))}, 'b');\n`);
    writeFileSync(failFive, `process.stderr.write('boom-5\\n'); process.exit(5);\n`);
    writeFileSync(failSeven, `process.stderr.write('boom-7\\n'); process.exit(7);\n`);
    writeFileSync(sigChild, `process.kill(process.pid, 'SIGTERM');\n`);

    const pass = spawnSync(process.execPath, [resolve(ROOT, 'scripts/build-all.mjs'), okA, okB], { encoding: 'utf8' });
    assert.equal(pass.status, 0, pass.stderr);
    assert.equal(readFileSync(join(scratch, 'a.out'), 'utf8'), 'a');
    assert.equal(readFileSync(join(scratch, 'b.out'), 'utf8'), 'b');

    const fail = spawnSync(process.execPath, [resolve(ROOT, 'scripts/build-all.mjs'), okA, failFive, failSeven], { encoding: 'utf8' });
    assert.equal(fail.status, 5);
    assert.match(fail.stderr, /boom-5/);
    assert.match(fail.stderr, /boom-7/);

    if (process.platform !== 'win32') {
      const signaled = spawnSync(process.execPath, [resolve(ROOT, 'scripts/build-all.mjs'), sigChild], { encoding: 'utf8' });
      assert.equal(signaled.status, 1);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('PICT matrix covers manifest overrides stripping and node runner flag contracts', () => {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
  const emptyDir = mkdtempSync(join(tmpdir(), 'tmt-flag-matrix-'));
  try {
    mkdirSync(join(emptyDir, 'src'), { recursive: true });
    mkdirSync(join(emptyDir, 'test'), { recursive: true });
    writeFileSync(join(emptyDir, 'package.json'), JSON.stringify({ name: 'flag-check', type: 'module' }));
    writeFileSync(join(emptyDir, 'src/a.mjs'), 'export const ok = n => n >= 1;\n');
    writeFileSync(join(emptyDir, 'test/a.test.mjs'),
      "import test from 'node:test'; import assert from 'node:assert/strict'; import { ok } from '../src/a.mjs'; test('ok', () => assert.equal(ok(1), true));\n");

    const checkedFlags = new Set();
    for (const [buildMode, , manifestOverrides, nodeRunnerFlag] of PICT_ROWS) {
      const candidateRoot = manifestOverrides === 'Present'
        ? { ...pkg, overrides: { minimatch: '^11.0.10' } }
        : (() => { const copy = { ...pkg }; delete copy.overrides; return copy; })();
      const main = mainManifest(candidateRoot);
      assert.equal(Object.hasOwn(main, 'overrides'), false);
      assert.ok(buildMode === 'Ordinary' || buildMode === 'AuditV8');

      if (checkedFlags.has(nodeRunnerFlag)) continue;
      checkedFlags.add(nodeRunnerFlag);

      if (nodeRunnerFlag === 'AuditAllowed') {
        const res = spawnSync(process.execPath, [BIN, 'analyze', emptyDir, 'src/a.mjs', '--runner', 'node', '--audit', '--format', 'json'], {
          cwd: emptyDir, encoding: 'utf8', timeout: 15_000,
        });
        assert.equal(res.status, 0, res.stderr);
        const report = JSON.parse(res.stdout);
        assert.equal(report.evaluation, 'evaluated');
        assert.equal(report.operatorExecution, 'source-rewrite');
      } else {
        const argsByKind = {
          RelatedRejected: [['analyze', emptyDir, '--runner', 'node', '--related'], /--related requires Vitest/],
          WitnessesRejected: [['analyze', emptyDir, 'src/a.mjs', '--runner', 'node', '--witnesses'], /--witnesses runs its own Vitest source trials/],
          ConfigRejected: [['analyze', emptyDir, '--runner', 'node', '--config', 'vitest.config.ts'], /--config does not apply to --runner node/],
          InvalidRunner: [['analyze', emptyDir, '--runner', 'jest'], /Expected --runner vitest\|playwright\|node/],
        };
        const [cliArgs, expectedPattern] = argsByKind[nodeRunnerFlag];
        const res = spawnSync(process.execPath, [BIN, ...cliArgs], { cwd: emptyDir, encoding: 'utf8', timeout: 10_000 });
        assert.notEqual(res.status, 0);
        assert.match(res.stderr, expectedPattern);
      }
    }
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }
});
