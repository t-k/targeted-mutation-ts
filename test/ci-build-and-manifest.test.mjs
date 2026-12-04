import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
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
    const lakefileToml = join(leanDir, 'lakefile.toml');
    const manifest = join(leanDir, 'lake-manifest.json');
    const backupFile = join(leanDir, 'Main.lean.bak');
    const lakeInternalLean = join(leanDir, '.lake/cached.lean');
    writeFileSync(toolchain, 'leanprover/lean4:v4.29.0\n');
    writeFileSync(lakefileToml, 'name = "tmt-decide"\n');
    writeFileSync(manifest, '{}\n');
    writeFileSync(leanSource, 'def main : IO Unit := pure ()\n');
    writeFileSync(backupFile, '-- ignored backup\n');
    writeFileSync(lakeInternalLean, '-- ignored .lake file\n');

    const binName = decisionBinaryName();
    const builtBin = join(binDir, binName);
    const logPath = join(scratch, 'lake-calls.log');
    // Place fake lake under a directory containing a space to verify spaced paths on all platforms including Windows .cmd.
    const spacedBinDir = join(scratch, 'spaced bin');
    mkdirSync(spacedBinDir, { recursive: true });
    const fakeLake = join(spacedBinDir, process.platform === 'win32' ? 'fake-lake.cmd' : 'fake-lake.sh');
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
    const first = runBuild();
    assert.equal(first.status, 0, first.stderr);
    assert.equal(existsSync(join(scratch, 'build', binName)), true);
    assert.equal(readFileSync(logPath, 'utf8').trim().split(/\r?\n/).length, 1);

    // 2. Equal or newer binary mtime, even when .lake/ or non-.lean backup files are newer -> skips lake build
    const t0 = new Date(1_700_000_000_000);
    const newerIgnored = new Date(1_700_000_020_000);
    for (const f of [toolchain, lakefileToml, manifest, leanSource, builtBin]) utimesSync(f, t0, t0);
    utimesSync(backupFile, newerIgnored, newerIgnored);
    utimesSync(lakeInternalLean, newerIgnored, newerIgnored);
    rmSync(join(scratch, 'build', binName));
    assert.equal(runBuild().status, 0);
    assert.equal(existsSync(join(scratch, 'build', binName)), true);
    assert.equal(readFileSync(logPath, 'utf8').trim().split(/\r?\n/).length, 1, 'equal mtime + newer .lake/backup must skip lake build');

    // 3. Stale binary from .lean, lean-toolchain, lake-manifest.json, or lakefile.toml -> invokes lake build each time
    let expectedCalls = 1;
    let tick = 1_700_000_030_000;
    for (const trackedInput of [leanSource, toolchain, manifest, lakefileToml]) {
      const inputTime = new Date(tick);
      utimesSync(trackedInput, inputTime, inputTime);
      assert.equal(runBuild().status, 0);
      expectedCalls++;
      assert.equal(readFileSync(logPath, 'utf8').trim().split(/\r?\n/).length, expectedCalls, `updating ${trackedInput} must rebuild`);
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

test('build-compiler waits for all parallel compiler jobs to settle before removing scratch on failure', { skip: process.platform === 'win32' }, () => {
  const scratch = mkdtempSync(join(tmpdir(), 'tmt-compiler-settle-'));
  try {
    mkdirSync(join(scratch, 'scripts'), { recursive: true });
    mkdirSync(join(scratch, 'headers'), { recursive: true });
    mkdirSync(join(scratch, 'native/compiler/generated/direct'), { recursive: true });
    mkdirSync(join(scratch, 'native/runtime'), { recursive: true });
    writeFileSync(join(scratch, 'headers/node_api.h'), '/* stub */\n');
    writeFileSync(join(scratch, 'native/compiler/validate-js.cc'), '/* stub */\n');
    writeFileSync(join(scratch, 'native/compiler/addon.c'), '/* stub */\n');
    writeFileSync(join(scratch, 'native/compiler/lowering.c'), '/* stub */\n');
    writeFileSync(join(scratch, 'native/compiler/generated/Custard.c'), '/* stub */\n');
    writeFileSync(join(scratch, 'native/compiler/generated/direct/Custard.c'), '/* stub */\n');
    for (const script of ['build-compiler.mjs', 'native-simd-source.mjs']) {
      cpSync(resolve(ROOT, 'scripts', script), join(scratch, 'scripts', script));
    }

    const logFile = join(scratch, 'settle.log');
    const fakeCc = join(scratch, 'fake-cc.sh');
    writeFileSync(fakeCc, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "clang 18.0"; exit 0; fi
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-o" ]; then out="$arg"; fi
  prev="$arg"
done
case "$out" in
  *compiler.node)
    echo "direct-compiler-boom" >&2
    exit 2
    ;;
  *)
    sleep 0.25
    dir="$(dirname "$out")"
    if [ -d "$dir" ]; then
      echo "scratch-alive" >> "${logFile}"
    else
      echo "scratch-deleted-early" >> "${logFile}"
    fi
    printf 'ok' > "$out"
    exit 0
    ;;
esac
`);
    chmodSync(fakeCc, 0o755);

    const res = spawnSync(process.execPath, [join(scratch, 'scripts/build-compiler.mjs')], {
      cwd: scratch,
      encoding: 'utf8',
      env: { ...process.env, CC: fakeCc, CXX: fakeCc, TMT_NODE_INCLUDE: join(scratch, 'headers') },
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /direct-compiler-boom/);
    const lines = readFileSync(logFile, 'utf8').trim().split(/\r?\n/);
    assert.ok(lines.length >= 1 && lines.every(line => line === 'scratch-alive'), `expected scratch to stay alive until sibling compilers finish, got: ${lines.join(', ')}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('pack-runtime reuses only the three syntax assets and omits stray files in build/typescript-syntax', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'tmt-pack-syntax-'));
  try {
    for (const item of ['package.json', 'package-lock.json', 'LICENSE', 'NOTICE', 'README.md', 'bin', 'src', 'docs']) {
      cpSync(resolve(ROOT, item), join(scratch, item), { recursive: true });
    }
    symlinkSync(resolve(ROOT, 'node_modules'), join(scratch, 'node_modules'), 'junction');
    mkdirSync(join(scratch, 'scripts'), { recursive: true });
    for (const script of ['pack-runtime.mjs', 'release-manifests.mjs', 'build-typescript-syntax.mjs']) {
      cpSync(resolve(ROOT, 'scripts', script), join(scratch, 'scripts', script));
    }
    const syntaxDir = join(scratch, 'build/typescript-syntax');
    mkdirSync(syntaxDir, { recursive: true });
    cpSync(resolve(ROOT, 'build/typescript-syntax'), syntaxDir, { recursive: true });
    const strayFile = join(syntaxDir, 'stray-debug.txt');
    writeFileSync(strayFile, 'must not be published\n');
    const future = new Date(Date.now() + 60_000);
    for (const name of ['typescript-syntax.cjs', 'LICENSE.txt', 'ThirdPartyNoticeText.txt']) {
      utimesSync(join(syntaxDir, name), future, future);
    }

    const packed = spawnSync(process.execPath, [join(scratch, 'scripts/pack-runtime.mjs'), '--only', 'main'], {
      cwd: scratch,
      encoding: 'utf8',
    });
    assert.equal(packed.status, 0, packed.stderr);
    const tarball = packed.stdout.trim();
    const unpacked = mkdtempSync(join(scratch, 'unpacked-'));
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    writeFileSync(join(unpacked, 'package.json'), '{"name":"verify-tarball","version":"1.0.0","private":true}\n');
    const installed = spawnSync(npm, ['install', tarball, '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund'], {
      cwd: unpacked,
      encoding: 'utf8',
      shell: process.platform === 'win32',
    });
    assert.equal(installed.status, 0, installed.stderr);
    const installedSyntax = join(unpacked, 'node_modules/targeted-mutation/build/typescript-syntax');
    assert.equal(existsSync(join(installedSyntax, 'typescript-syntax.cjs')), true);
    assert.equal(existsSync(join(installedSyntax, 'LICENSE.txt')), true);
    assert.equal(existsSync(join(installedSyntax, 'ThirdPartyNoticeText.txt')), true);
    assert.equal(existsSync(join(installedSyntax, 'stray-debug.txt')), false, 'stray file in build/typescript-syntax must not enter published tarball');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('PICT matrix executes all four axes across build-compiler, build-lean, manifest stripping, and node runner flags', { skip: process.platform === 'win32' }, () => {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
  const fixture = mkdtempSync(join(tmpdir(), 'tmt-pict-all-'));
  try {
    // 1. Minimal compiler + Lean sandbox with fast stub CC/CXX and LAKE
    mkdirSync(join(fixture, 'scripts'), { recursive: true });
    mkdirSync(join(fixture, 'src'), { recursive: true });
    mkdirSync(join(fixture, 'headers'), { recursive: true });
    mkdirSync(join(fixture, 'native/compiler/generated/direct'), { recursive: true });
    mkdirSync(join(fixture, 'native/runtime'), { recursive: true });
    mkdirSync(join(fixture, 'proof/lean/Decision'), { recursive: true });
    mkdirSync(join(fixture, 'proof/lean/.lake/build/bin'), { recursive: true });
    for (const script of ['build-compiler.mjs', 'native-simd-source.mjs', 'build-lean.mjs']) {
      cpSync(resolve(ROOT, 'scripts', script), join(fixture, 'scripts', script));
    }
    cpSync(resolve(ROOT, 'src/runtime-binaries.mjs'), join(fixture, 'src/runtime-binaries.mjs'));
    writeFileSync(join(fixture, 'headers/node_api.h'), '/* stub */\n');
    writeFileSync(join(fixture, 'native/compiler/validate-js.cc'), '/* stub */\n');
    writeFileSync(join(fixture, 'native/compiler/addon.c'), '/* stub */\n');
    writeFileSync(join(fixture, 'native/compiler/lowering.c'), '/* stub */\n');
    writeFileSync(join(fixture, 'native/compiler/generated/Custard.c'), '/* stub */\n');
    writeFileSync(join(fixture, 'native/compiler/generated/direct/Custard.c'), '/* stub */\n');

    const leanToolchain = join(fixture, 'proof/lean/lean-toolchain');
    const lakeToml = join(fixture, 'proof/lean/lakefile.toml');
    const lakeManifest = join(fixture, 'proof/lean/lake-manifest.json');
    const leanMain = join(fixture, 'proof/lean/Decision/Main.lean');
    writeFileSync(leanToolchain, 'leanprover/lean4:v4.29.0\n');
    writeFileSync(lakeToml, 'name = "tmt-decide"\n');
    writeFileSync(lakeManifest, '{}\n');
    writeFileSync(leanMain, 'def main : IO Unit := pure ()\n');

    const decideName = decisionBinaryName();
    const builtDecide = join(fixture, 'proof/lean/.lake/build/bin', decideName);
    const lakeCountFile = join(fixture, 'lake.count');
    const stubCc = join(fixture, 'stub-cc.sh');
    const stubLake = join(fixture, 'stub-lake.sh');
    writeFileSync(stubCc, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "clang 18.0"; exit 0; fi
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "-o" ]; then out="$arg"; fi
  prev="$arg"
done
printf 'stub' > "$out"
`);
    writeFileSync(stubLake, `#!/bin/sh
echo 1 >> "${lakeCountFile}"
printf 'decide' > "${builtDecide}"
`);
    chmodSync(stubCc, 0o755);
    chmodSync(stubLake, 0o755);

    // 2. Minimal node runner project
    const proj = join(fixture, 'proj');
    mkdirSync(join(proj, 'src'), { recursive: true });
    mkdirSync(join(proj, 'test'), { recursive: true });
    writeFileSync(join(proj, 'package.json'), JSON.stringify({ name: 'flag-check', type: 'module' }));
    writeFileSync(join(proj, 'src/a.mjs'), 'export const ok = n => n >= 1;\n');
    writeFileSync(join(proj, 'test/a.test.mjs'),
      "import test from 'node:test'; import assert from 'node:assert/strict'; import { ok } from '../src/a.mjs'; test('ok', () => assert.equal(ok(1), true));\n");

    const compilerCache = new Map();
    const flagCache = new Map();

    for (const [buildMode, leanState, manifestOverrides, nodeRunnerFlag] of PICT_ROWS) {
      // Axis 1: BuildMode (Ordinary builds compiler.node + compiler-module.node + compiler-js.node; AuditV8 builds compiler-v8-audit/{compiler-module.node,compiler-js.node} without compiler.node)
      if (!compilerCache.has(buildMode)) {
        rmSync(join(fixture, 'build'), { recursive: true, force: true });
        const cArgs = [join(fixture, 'scripts/build-compiler.mjs'), ...(buildMode === 'AuditV8' ? ['--audit-v8'] : [])];
        const cRes = spawnSync(process.execPath, cArgs, {
          cwd: fixture,
          encoding: 'utf8',
          env: { ...process.env, CC: stubCc, CXX: stubCc, TMT_NODE_INCLUDE: join(fixture, 'headers') },
        });
        assert.equal(cRes.status, 0, cRes.stderr);
        const outDir = buildMode === 'AuditV8' ? join(fixture, 'build/compiler-v8-audit') : join(fixture, 'build');
        compilerCache.set(buildMode, {
          hasModule: existsSync(join(outDir, 'compiler-module.node')),
          hasJs: existsSync(join(outDir, 'compiler-js.node')),
          hasDirect: existsSync(join(outDir, 'compiler.node')),
        });
      }
      const cState = compilerCache.get(buildMode);
      assert.equal(cState.hasModule, true);
      assert.equal(cState.hasJs, true);
      assert.equal(cState.hasDirect, buildMode === 'Ordinary');

      // Axis 2: LeanBuildState
      rmSync(lakeCountFile, { force: true });
      const baseTime = new Date(1_700_000_000_000);
      for (const f of [leanToolchain, lakeToml, lakeManifest, leanMain]) utimesSync(f, baseTime, baseTime);
      if (leanState === 'MissingBinary') {
        rmSync(builtDecide, { force: true });
      } else {
        writeFileSync(builtDecide, 'decide');
        const binTime = leanState === 'StaleBinary' ? new Date(1_699_999_990_000) : new Date(1_700_000_010_000);
        utimesSync(builtDecide, binTime, binTime);
      }
      const lRes = spawnSync(process.execPath, [join(fixture, 'scripts/build-lean.mjs')], {
        cwd: fixture,
        encoding: 'utf8',
        env: {
          ...process.env,
          LAKE: stubLake,
          ...(leanState === 'ForceEnv' ? { TMT_FORCE_LEAN_BUILD: '1' } : { TMT_FORCE_LEAN_BUILD: '' }),
        },
      });
      assert.equal(lRes.status, 0, lRes.stderr);
      const invokedLake = existsSync(lakeCountFile);
      assert.equal(invokedLake, leanState !== 'FreshBinary', `${buildMode}/${leanState}`);
      assert.equal(existsSync(join(fixture, 'build', decideName)), true);

      // Axis 3: ManifestOverrides
      const candidateRoot = manifestOverrides === 'Present'
        ? { ...pkg, overrides: { minimatch: '^11.0.10', qs: '^6.17.1' } }
        : (() => { const copy = { ...pkg }; delete copy.overrides; return copy; })();
      const main = mainManifest(candidateRoot);
      assert.equal(Object.hasOwn(main, 'overrides'), false);

      // Axis 4: NodeRunnerFlag
      if (!flagCache.has(nodeRunnerFlag)) {
        if (nodeRunnerFlag === 'AuditAllowed') {
          const res = spawnSync(process.execPath, [BIN, 'analyze', proj, 'src/a.mjs', '--runner', 'node', '--audit', '--format', 'json'], {
            cwd: proj, encoding: 'utf8', timeout: 15_000,
          });
          flagCache.set(nodeRunnerFlag, { status: res.status, stdout: res.stdout, stderr: res.stderr });
        } else {
          const argsByKind = {
            RelatedRejected: ['analyze', proj, '--runner', 'node', '--related'],
            WitnessesRejected: ['analyze', proj, 'src/a.mjs', '--runner', 'node', '--witnesses'],
            ConfigRejected: ['analyze', proj, '--runner', 'node', '--config', 'vitest.config.ts'],
            InvalidRunner: ['analyze', proj, '--runner', 'jest'],
          };
          const res = spawnSync(process.execPath, [BIN, ...argsByKind[nodeRunnerFlag]], { cwd: proj, encoding: 'utf8', timeout: 10_000 });
          flagCache.set(nodeRunnerFlag, { status: res.status, stdout: res.stdout, stderr: res.stderr });
        }
      }
      const fState = flagCache.get(nodeRunnerFlag);
      if (nodeRunnerFlag === 'AuditAllowed') {
        assert.equal(fState.status, 0, fState.stderr);
        const report = JSON.parse(fState.stdout);
        assert.equal(report.operatorExecution, 'source-rewrite');
      } else {
        const expectedByKind = {
          RelatedRejected: /--related requires Vitest/,
          WitnessesRejected: /--witnesses runs its own Vitest source trials/,
          ConfigRejected: /--config does not apply to --runner node/,
          InvalidRunner: /Expected --runner vitest\|playwright\|node/,
        };
        assert.notEqual(fState.status, 0);
        assert.match(fState.stderr, expectedByKind[nodeRunnerFlag]);
      }
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
