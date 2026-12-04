import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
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

test('build-all runs task scripts concurrently and propagates the first non-zero exit code cleanly', () => {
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
  *validate-js.o)
    printf 'ok' > "$out"
    exit 0
    ;;
  *compiler.node)
    echo "direct-compiler-boom" >&2
    exit 2
    ;;
  *)
    sleep 0.25
    dir="$(dirname "$out")"
    base="$(basename "$out")"
    if [ -d "$dir" ]; then
      echo "scratch-alive:$base" >> "${logFile}"
    else
      echo "scratch-deleted-early:$base" >> "${logFile}"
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
    const lines = readFileSync(logFile, 'utf8').trim().split(/\r?\n/).sort();
    assert.deepEqual(lines, ['scratch-alive:compiler-js.node', 'scratch-alive:compiler-module.node']);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('PICT combinations exercise build-all + build-compiler interaction, manifest overrides stripping, and node runner flags', () => {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
  const fixture = mkdtempSync(join(tmpdir(), 'tmt-pict-all-'));
  try {
    mkdirSync(join(fixture, 'scripts'), { recursive: true });
    mkdirSync(join(fixture, 'headers'), { recursive: true });
    mkdirSync(join(fixture, 'native/compiler/generated/direct'), { recursive: true });
    mkdirSync(join(fixture, 'native/runtime'), { recursive: true });
    for (const script of ['build-all.mjs', 'build-compiler.mjs', 'native-simd-source.mjs']) {
      cpSync(resolve(ROOT, 'scripts', script), join(fixture, 'scripts', script));
    }
    writeFileSync(join(fixture, 'headers/node_api.h'), '/* stub */\n');
    writeFileSync(join(fixture, 'native/compiler/validate-js.cc'), '/* stub */\n');
    writeFileSync(join(fixture, 'native/compiler/addon.c'), '/* stub */\n');
    writeFileSync(join(fixture, 'native/compiler/lowering.c'), '/* stub */\n');
    writeFileSync(join(fixture, 'native/compiler/generated/Custard.c'), '/* stub */\n');
    writeFileSync(join(fixture, 'native/compiler/generated/direct/Custard.c'), '/* stub */\n');

    const stubCc = join(fixture, process.platform === 'win32' ? 'stub-cc.cmd' : 'stub-cc.sh');
    const stubHelper = join(fixture, 'stub-cc-impl.mjs');
    writeFileSync(stubHelper, `import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('clang 18.0'); process.exit(0); }
const outIdx = args.lastIndexOf('-o');
if (outIdx >= 0 && args[outIdx + 1]) writeFileSync(args[outIdx + 1], 'stub');
`);
    if (process.platform === 'win32') {
      writeFileSync(stubCc, `@"${process.execPath}" "${stubHelper}" %*\r\n`);
    } else {
      writeFileSync(stubCc, `#!/bin/sh\nexec "${process.execPath}" "${stubHelper}" "$@"\n`);
      chmodSync(stubCc, 0o755);
    }

    const invokeOrdinary = join(fixture, 'run-ordinary.mjs');
    const invokeAudit = join(fixture, 'run-audit.mjs');
    const siblingPass = join(fixture, 'sibling-pass.mjs');
    const siblingFail = join(fixture, 'sibling-fail.mjs');
    writeFileSync(invokeOrdinary, `import { spawnSync } from 'node:child_process';
const r = spawnSync(process.execPath, ['scripts/build-compiler.mjs'], { stdio: 'inherit' });
process.exit(r.status ?? 1);
`);
    writeFileSync(invokeAudit, `import { spawnSync } from 'node:child_process';
const r = spawnSync(process.execPath, ['scripts/build-compiler.mjs', '--audit-v8'], { stdio: 'inherit' });
process.exit(r.status ?? 1);
`);
    writeFileSync(siblingPass, `process.stdout.write('sibling-ok\\n');\n`);
    writeFileSync(siblingFail, `process.stderr.write('sibling-fail\\n'); process.exit(6);\n`);

    const proj = join(fixture, 'proj');
    mkdirSync(join(proj, 'src'), { recursive: true });
    mkdirSync(join(proj, 'test'), { recursive: true });
    writeFileSync(join(proj, 'package.json'), JSON.stringify({ name: 'flag-check', type: 'module' }));
    writeFileSync(join(proj, 'src/a.mjs'), 'export const ok = n => n >= 1;\n');
    writeFileSync(join(proj, 'test/a.test.mjs'),
      "import test from 'node:test'; import assert from 'node:assert/strict'; import { ok } from '../src/a.mjs'; test('ok', () => assert.equal(ok(1), true));\n");

    // Node CLI flag behavior is orthogonal to compiler build directories; evaluate each distinct flag once against `proj` and assert on every row.
    const flagCache = new Map();

    for (const [buildMode, parallelOutcome, manifestOverrides, nodeRunnerFlag] of PICT_ROWS) {
      // Uncached per-row interaction between BuildMode and ParallelOutcome inside build-all.mjs (skip stubbed shell CC on Windows where spawn without shell expects .exe)
      if (process.platform !== 'win32') {
        rmSync(join(fixture, 'build'), { recursive: true, force: true });
        const compilerTask = buildMode === 'AuditV8' ? invokeAudit : invokeOrdinary;
        const tasks = parallelOutcome === 'AllPass'
          ? [compilerTask, siblingPass]
          : parallelOutcome === 'FirstFails'
            ? [siblingFail, compilerTask]
            : [compilerTask, siblingFail];
        const buildRes = spawnSync(process.execPath, [join(fixture, 'scripts/build-all.mjs'), ...tasks], {
          cwd: fixture,
          encoding: 'utf8',
          env: { ...process.env, CC: stubCc, CXX: stubCc, TMT_NODE_INCLUDE: join(fixture, 'headers') },
        });
        assert.equal(buildRes.status, parallelOutcome === 'AllPass' ? 0 : 6, buildRes.stderr);
        const outDir = buildMode === 'AuditV8' ? join(fixture, 'build/compiler-v8-audit') : join(fixture, 'build');
        assert.equal(existsSync(join(outDir, 'compiler-module.node')), true);
        assert.equal(existsSync(join(outDir, 'compiler-js.node')), true);
        assert.equal(existsSync(join(outDir, 'compiler.node')), buildMode === 'Ordinary');
      }

      const candidateRoot = manifestOverrides === 'Present'
        ? { ...pkg, overrides: { minimatch: '^11.0.10', qs: '^6.17.1' } }
        : (() => { const copy = { ...pkg }; delete copy.overrides; return copy; })();
      const main = mainManifest(candidateRoot);
      assert.equal(Object.hasOwn(main, 'overrides'), false);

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
