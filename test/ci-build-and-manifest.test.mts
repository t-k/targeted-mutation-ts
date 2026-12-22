import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { mainManifest } from '../scripts/release-manifests.mts';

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

test('build-ts removes stale .mjs outputs when their source .mts is deleted and preserves outputs on compile failure', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'tmt-build-ts-prune-'));
  try {
    mkdirSync(join(fixture, 'scripts'), { recursive: true });
    mkdirSync(join(fixture, 'ts/bin'), { recursive: true });
    mkdirSync(join(fixture, 'ts/src'), { recursive: true });
    symlinkSync(resolve(ROOT, 'node_modules'), join(fixture, 'node_modules'));
    cpSync(resolve(ROOT, 'scripts/build-ts.mts'), join(fixture, 'scripts/build-ts.mts'));
    writeFileSync(join(fixture, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(join(fixture, 'ts/bin/tmt.mts'), 'export const cli: number = 1;\n');
    writeFileSync(join(fixture, 'ts/src/keep.mts'), 'export const keep: number = 1;\n');
    writeFileSync(join(fixture, 'ts/src/removed.mts'), 'export const gone: number = 2;\n');

    const first = spawnSync(process.execPath, [join(fixture, 'scripts/build-ts.mts')], { cwd: fixture, encoding: 'utf8' });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(existsSync(join(fixture, 'bin/tmt.mjs')), true);
    assert.equal(existsSync(join(fixture, 'src/keep.mjs')), true);
    assert.equal(existsSync(join(fixture, 'src/removed.mjs')), true);

    // Non-.mjs files in output directories must not be touched.
    writeFileSync(join(fixture, 'src/notes.txt'), 'keep me\n');

    // Delete ts/src/removed.mts and rebuild: src/removed.mjs should disappear.
    rmSync(join(fixture, 'ts/src/removed.mts'));
    const second = spawnSync(process.execPath, [join(fixture, 'scripts/build-ts.mts')], { cwd: fixture, encoding: 'utf8' });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(existsSync(join(fixture, 'src/keep.mjs')), true);
    assert.equal(existsSync(join(fixture, 'src/removed.mjs')), false);
    assert.equal(existsSync(join(fixture, 'src/notes.txt')), true);

    // If compilation fails, stale .mjs outputs are preserved rather than deleted mid-error.
    writeFileSync(join(fixture, 'src/orphan.mjs'), 'export const orphan = 1;\n');
    writeFileSync(join(fixture, 'ts/src/keep.mts'), 'export const broken = (;\n');
    const failed = spawnSync(process.execPath, [join(fixture, 'scripts/build-ts.mts')], { cwd: fixture, encoding: 'utf8' });
    assert.notEqual(failed.status, 0);
    assert.equal(existsSync(join(fixture, 'src/orphan.mjs')), true);

    // --noEmit must not delete existing .mjs outputs.
    writeFileSync(join(fixture, 'ts/src/keep.mts'), 'export const keep: number = 1;\n');
    writeFileSync(join(fixture, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { target: 'esnext', module: 'nodenext', moduleResolution: 'nodenext', outDir: '.', rootDir: 'ts', skipLibCheck: true, types: [] },
      include: ['ts/**/*.mts'],
      exclude: [],
    }));
    const noEmit = spawnSync(process.execPath, [join(fixture, 'scripts/build-ts.mts'), '--noEmit', '-p', join(fixture, 'tsconfig.json')], {
      cwd: fixture,
      encoding: 'utf8',
    });
    assert.equal(noEmit.status, 0, noEmit.stdout + noEmit.stderr);
    assert.equal(existsSync(join(fixture, 'src/orphan.mjs')), true);

    // Symlinked .mjs files in outDir are not deleted by pruneStaleOutputs.
    const externalFile = join(fixture, 'external.mjs');
    writeFileSync(externalFile, 'export const ext = 1;\n');
    symlinkSync(externalFile, join(fixture, 'src/linked.mjs'));
    const rebuild = spawnSync(process.execPath, [join(fixture, 'scripts/build-ts.mts')], { cwd: fixture, encoding: 'utf8' });
    assert.equal(rebuild.status, 0, rebuild.stderr);
    assert.equal(existsSync(join(fixture, 'src/orphan.mjs')), false);
    assert.equal(existsSync(join(fixture, 'src/linked.mjs')), true);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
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

    const pass = spawnSync(process.execPath, [resolve(ROOT, 'scripts/build-all.mts'), okA, okB], { encoding: 'utf8' });
    assert.equal(pass.status, 0, pass.stderr);
    assert.equal(readFileSync(join(scratch, 'a.out'), 'utf8'), 'a');
    assert.equal(readFileSync(join(scratch, 'b.out'), 'utf8'), 'b');

    const fail = spawnSync(process.execPath, [resolve(ROOT, 'scripts/build-all.mts'), okA, failFive, failSeven], { encoding: 'utf8' });
    assert.equal(fail.status, 5);
    assert.match(fail.stderr, /boom-5/);
    assert.match(fail.stderr, /boom-7/);

    if (process.platform !== 'win32') {
      const signaled = spawnSync(process.execPath, [resolve(ROOT, 'scripts/build-all.mts'), sigChild], { encoding: 'utf8' });
      assert.equal(signaled.status, 1);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('build-all builds TypeScript first, then the native extractor, the TypeScript syntax projection and Lean by default, and nothing else', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'tmt-build-all-defaults-'));
  try {
    mkdirSync(join(fixture, 'scripts'), { recursive: true });
    cpSync(resolve(ROOT, 'scripts/build-all.mts'), join(fixture, 'scripts/build-all.mts'));
    // A stub for every build script the checkout has ever run by default, including the removed compiler build.
    const stubs = ['build-ts', 'build-native', 'build-typescript-syntax', 'build-lean', 'build-compiler'];
    for (const name of stubs) {
      writeFileSync(join(fixture, `scripts/${name}.mts`),
        `import { appendFileSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(fixture, `${name}.out`))}, '');
appendFileSync(${JSON.stringify(join(fixture, 'order.log'))}, ${JSON.stringify(name + '\n')});
`);
    }
    const run = spawnSync(process.execPath, [join(fixture, 'scripts/build-all.mts')], { cwd: fixture, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(stubs.filter(name => existsSync(join(fixture, `${name}.out`))),
      ['build-ts', 'build-native', 'build-typescript-syntax', 'build-lean']);
    const order = readFileSync(join(fixture, 'order.log'), 'utf8').trim().split('\n');
    assert.equal(order[0], 'build-ts');

    // If build-ts fails, none of the downstream tasks should run.
    for (const name of stubs) rmSync(join(fixture, `${name}.out`), { force: true });
    writeFileSync(join(fixture, 'scripts/build-ts.mts'), "process.stderr.write('ts-fail\\n'); process.exit(2);\n");
    const failed = spawnSync(process.execPath, [join(fixture, 'scripts/build-all.mts')], { cwd: fixture, encoding: 'utf8' });
    assert.equal(failed.status, 2);
    assert.match(failed.stderr, /ts-fail/);
    assert.deepEqual(stubs.filter(name => existsSync(join(fixture, `${name}.out`))), []);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('PICT combinations exercise build-all with a failing sibling, manifest overrides stripping, and node runner flags', () => {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
  const fixture = mkdtempSync(join(tmpdir(), 'tmt-pict-all-'));
  try {
    mkdirSync(join(fixture, 'scripts'), { recursive: true });
    cpSync(resolve(ROOT, 'scripts/build-all.mts'), join(fixture, 'scripts/build-all.mts'));

    // The slow task finishes after a failing sibling has already exited: build-all must still wait for its output.
    const slowTask = join(fixture, 'slow-task.mjs');
    const siblingPass = join(fixture, 'sibling-pass.mjs');
    const siblingFail = join(fixture, 'sibling-fail.mjs');
    writeFileSync(slowTask, `import { mkdirSync, writeFileSync } from 'node:fs';
await new Promise(resolve => setTimeout(resolve, 200));
mkdirSync('build', { recursive: true });
writeFileSync('build/slow.out', 'done');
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

    // Node CLI flag behavior is orthogonal to the build tasks; evaluate each distinct flag once against `proj` and assert on every row.
    const flagCache = new Map();

    for (const [parallelOutcome, manifestOverrides, nodeRunnerFlag] of PICT_ROWS) {
      rmSync(join(fixture, 'build'), { recursive: true, force: true });
      const tasks = parallelOutcome === 'AllPass'
        ? [slowTask, siblingPass]
        : parallelOutcome === 'FirstFails'
          ? [siblingFail, slowTask]
          : [slowTask, siblingFail];
      const buildRes = spawnSync(process.execPath, [join(fixture, 'scripts/build-all.mts'), ...tasks], { cwd: fixture, encoding: 'utf8' });
      assert.equal(buildRes.status, parallelOutcome === 'AllPass' ? 0 : 6, buildRes.stderr);
      assert.equal(readFileSync(join(fixture, 'build/slow.out'), 'utf8'), 'done');
      if (parallelOutcome !== 'AllPass') assert.match(buildRes.stderr, /sibling-fail/);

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
