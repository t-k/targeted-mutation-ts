import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { diagnoseProject } from '../src/doctor.mjs';
import { hasVitestProjects, selectScope, vitestIncludes, workspaceVitestCoversPackage, withoutTestFiles } from '../src/scope.mjs';
import { computeShardSelection, listCandidates } from '../src/shard.mjs';
import { detectExternalTsconfigErrorHint, relatedResolutionBaselineError } from '../src/since-related.mjs';
import { selectExactVitestFiles } from '../src/vitest.mjs';

const cli = resolve('bin/tmt.mjs');

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(resolve(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
}

// Seeded deterministic PRNG (Mulberry32) for dependency-free PBT.
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[randInt(rng, 0, items.length - 1)];
}

// ---------------------------------------------------------------------------
// P1-2: vitestIncludes expands `projects` globs and resolves `dir` / `root`
// ---------------------------------------------------------------------------
test('P1-2: vitestIncludes expands projects globs with child dir and include patterns while keeping explicit files', () => {
  const root = makeTempDir('tmt-p1-2-');
  try {
    writeFiles(root, {
      'package.json': JSON.stringify({ name: 'monorepo', private: true, devDependencies: { vitest: '^4.0.0' } }),
      'vitest.config.ts': 'export default { test: { projects: ["pkgs/*", "!pkgs/ignored"] } };',
      'pkgs/core/vitest.config.ts': 'export default { test: { dir: "src", include: ["**/test.ts"] } };',
      'pkgs/core/src/addMonths/index.ts': 'export const addMonths = (n: number) => n >= 1 ? n + 1 : 0;',
      'pkgs/core/src/addMonths/test.ts': 'import { it, expect } from "vitest"; it("works", () => expect(1).toBe(1));',
      'pkgs/extra/vitest.config.ts': 'export default { test: { include: ["src/**/test.ts"] } };',
      'pkgs/extra/src/util/index.ts': 'export const util = (n: number) => n > 0;',
      'pkgs/extra/src/util/test.ts': 'import { it, expect } from "vitest"; it("works", () => expect(1).toBe(1));',
      'pkgs/ignored/vitest.config.ts': 'export default { test: { dir: "src", include: ["**/test.ts"] } };',
      'pkgs/ignored/src/skip/test.ts': 'export const notExcludedByIgnoredProject = 1;',
    });

    const matchers = vitestIncludes(join(root, 'vitest.config.ts'), root);
    assert.ok(matchers.some(m => m(join(root, 'pkgs/core/src/addMonths/test.ts'))));
    assert.ok(matchers.some(m => m(join(root, 'pkgs/extra/src/util/test.ts'))));
    assert.equal(matchers.some(m => m(join(root, 'pkgs/core/src/addMonths/index.ts'))), false);
    assert.equal(matchers.some(m => m(join(root, 'pkgs/ignored/src/skip/test.ts'))), false);

    const discovered = withoutTestFiles(root, [
      'pkgs/core/src/addMonths/index.ts',
      'pkgs/core/src/addMonths/test.ts',
      'pkgs/extra/src/util/index.ts',
      'pkgs/extra/src/util/test.ts',
    ], [], { runner: 'vitest' });
    assert.deepEqual(discovered, [
      'pkgs/core/src/addMonths/index.ts',
      'pkgs/extra/src/util/index.ts',
    ]);

    // Explicit file path must still be analyzed even when it matches a project test pattern.
    const explicitScope = selectScope(root, ['pkgs/core/src/addMonths/test.ts'], { runner: 'vitest' });
    assert.deepEqual(explicitScope.map(s => s.file), ['pkgs/core/src/addMonths/test.ts']);

    // Doctor at workspace root counts test.ts as tests, not sources.
    const report = diagnoseProject(root);
    assert.equal(report.size.sourceFiles, 3); // addMonths/index.ts, util/index.ts, ignored/src/skip/test.ts
    assert.equal(report.size.testFiles, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P1-2: vitestIncludes supports vitest.workspace.json and stops on cyclic project references', () => {
  const root = makeTempDir('tmt-p1-2-cycle-');
  try {
    writeFiles(root, {
      'vitest.workspace.json': JSON.stringify(['pkgs/*']),
      'pkgs/a/vitest.config.ts': 'export default { test: { projects: ["../../vitest.workspace.json", "../b"] } };',
      'pkgs/b/vitest.config.ts': 'export default { test: { dir: "src", include: ["**/check.ts"] } };',
      'pkgs/b/src/fn/check.ts': 'export {};',
      'pkgs/b/src/fn/index.ts': 'export const x = 1;',
    });
    assert.equal(hasVitestProjects(join(root, 'vitest.workspace.json'), root), true);
    const matchers = vitestIncludes(join(root, 'vitest.workspace.json'), root);
    assert.ok(matchers.some(m => m(join(root, 'pkgs/b/src/fn/check.ts'))));
    assert.equal(matchers.some(m => m(join(root, 'pkgs/b/src/fn/index.ts'))), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P1-1: doctor omits subpackage --config when workspace root has Vitest projects
// ---------------------------------------------------------------------------
test('P1-1: doctor omits subpackage --config when workspace root has Vitest projects, but keeps explicit or rootless --config', () => {
  const root = makeTempDir('tmt-p1-1-');
  try {
    writeFiles(root, {
      'package.json': JSON.stringify({ name: 'ws-root', private: true, workspaces: ['pkgs/*'] }),
      'pnpm-workspace.yaml': 'packages:\n  - "pkgs/*"\n',
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
      'vitest.config.ts': 'export default { test: { projects: ["pkgs/*"] } };',
      'pkgs/core/package.json': JSON.stringify({ name: '@ws/core', devDependencies: { vitest: '^4.0.0' } }),
      'pkgs/core/tsconfig.json': JSON.stringify({ extends: '../../tsconfig.json' }),
      'pkgs/core/vitest.config.ts': 'export default { test: { dir: "src", include: ["**/test.ts"] } };',
      'pkgs/core/vitest.custom.config.ts': 'export default { test: { include: ["src/**/test.ts"] } };',
      'pkgs/core/src/isValid/index.ts': 'export const isValid = (n: number) => n >= 0;',
      'pkgs/core/src/isValid/test.ts': 'import { it, expect } from "vitest"; import { isValid } from "./index"; it("ok", () => expect(isValid(1)).toBe(true));',
    });

    // Root has `projects: ["pkgs/*"]` and user did not pass `--config`: omit `--config pkgs/core/vitest.config.ts`.
    const withRootProjects = diagnoseProject(join(root, 'pkgs/core'), ['src/isValid/index.ts'], { projectArgument: 'pkgs/core' });
    assert.match(withRootProjects.recommended.command, /analyze \. pkgs\/core\/src\/isValid\/index\.ts/);
    assert.doesNotMatch(withRootProjects.recommended.command, /--config/);

    // Explicit `--config` is preserved even when workspace root has projects.
    const withExplicitConfig = diagnoseProject(join(root, 'pkgs/core'), ['src/isValid/index.ts'], {
      projectArgument: 'pkgs/core',
      config: 'vitest.custom.config.ts',
    });
    assert.match(withExplicitConfig.recommended.command, /--config pkgs\/core\/vitest\.custom\.config\.ts/);

    const fromProject = diagnoseProject(join(root, 'pkgs/core'), [], {
      config: 'vitest.custom.config.ts', configFromProject: true,
    });
    assert.match(fromProject.recommended.command, /--config pkgs\/core\/vitest\.custom\.config\.ts/);

    // Root Vitest config WITHOUT projects: keep subpackage `--config`.
    writeFileSync(join(root, 'vitest.config.ts'), 'export default { test: { include: ["test/*.test.ts"] } };', 'utf8');
    const withoutRootProjects = diagnoseProject(join(root, 'pkgs/core'), ['src/isValid/index.ts'], { projectArgument: 'pkgs/core' });
    assert.match(withoutRootProjects.recommended.command, /--config pkgs\/core\/vitest\.config\.ts/);

    // No root Vitest config at all: keep subpackage `--config`.
    rmSync(join(root, 'vitest.config.ts'));
    // Lookalike workspace filenames (prefix/suffix) must NOT omit subpackage `--config`.
    writeFileSync(join(root, 'my-vitest.workspace.ts'), 'export default ["pkgs/*"];', 'utf8');
    writeFileSync(join(root, 'vitest.workspace.json.bak'), '["pkgs/*"]', 'utf8');
    const withoutRootConfig = diagnoseProject(join(root, 'pkgs/core'), ['src/isValid/index.ts'], { projectArgument: 'pkgs/core' });
    assert.match(withoutRootConfig.recommended.command, /--config pkgs\/core\/vitest\.config\.ts/);

    for (const field of ['dependencies', 'devDependencies']) {
      writeFiles(root, {
        'pkgs/core/package.json': JSON.stringify({ name: '@ws/core', [field]: { vitest: '^3.2.0' } }),
        'vitest.workspace.json': '["pkgs/*"]',
      });
      assert.doesNotMatch(diagnoseProject(join(root, 'pkgs/core')).recommended.command, /--config/);
      rmSync(join(root, 'vitest.workspace.json'));
    }
    for (const major of [3, 4]) {
      writeFiles(root, { 'pkgs/core/node_modules/vitest/package.json': JSON.stringify({ name: 'vitest', version: major + '.0.0' }) });
      for (const workspace of [false, true]) {
        const file = join(root, workspace ? 'vitest.workspace.json' : 'vitest.config.ts');
        for (const projects of [['pkgs/*'], ['pkgs/*', '!pkgs/core'], ['pkgs/other'], ['pkgs/*', undefined]]) {
          const list = JSON.stringify(projects).replace('null', workspace ? 'null' : 'dynamic');
          writeFileSync(file, workspace ? list : 'export default { test: { projects: ' + list + ' } };');
          const report = diagnoseProject(join(root, 'pkgs/core'), ['src/isValid/index.ts'], { projectArgument: 'pkgs/core' });
          const covered = (!workspace || major < 4) && projects.length === 1 && projects[0] === 'pkgs/*';
          assert.equal(report.recommended.command.includes('--config'), !covered, JSON.stringify({ major, file, list }));
        }
        rmSync(file);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P1-3: Vitest --test exact selection prevents substring / case collisions
// ---------------------------------------------------------------------------
test('P1-3: Vitest --test selects exact file without pulling in intlFormatDistance/test.ts', () => {
  const root = makeTempDir('tmt-p1-3-');
  try {
    writeFiles(root, {
      'package.json': JSON.stringify({ name: 'exact-test-fixture', type: 'module' }),
      'vitest.config.mjs': 'export default { test: { dir: "pkgs/core/src", include: ["**/test.ts"] } };',
      'pkgs/core/src/formatDistance/index.ts': 'export const formatDistance = (n: number) => n >= 10 ? "far" : "near";',
      'pkgs/core/src/formatDistance/test.ts': [
        'import { expect, it } from "vitest";',
        'import { formatDistance } from "./index.ts";',
        'it("formats boundary", () => {',
        '  expect(formatDistance(10)).toBe("far");',
        '  expect(formatDistance(9)).toBe("near");',
        '});',
      ].join('\n'),
      'pkgs/core/src/intlFormatDistance/test.ts': [
        'import { expect, it } from "vitest";',
        'it("must not be selected by formatDistance/test.ts", () => {',
        '  throw new Error("Unexpected sibling test ran");',
        '});',
      ].join('\n'),
    });

    // Warm session path
    const warm = spawnSync(process.execPath, [
      cli, 'analyze', root, 'pkgs/core/src/formatDistance/index.ts',
      '--test', 'pkgs/core/src/formatDistance/test.ts',
      '--format', 'json',
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(warm.status, 0, warm.stderr + warm.stdout);
    const warmReport = JSON.parse(warm.stdout);
    assert.equal(warmReport.evaluation, 'evaluated');
    assert.equal(warmReport.baseline.tests, 1);

    writeFileSync(join(root, 'setup.mjs'), 'export default function setup() { setInterval(() => {}, 60000); }');
    writeFileSync(join(root, 'vitest.config.mjs'), `
      if (process.env.TEST !== 'true' || process.env.VITEST !== 'true' || process.env.NODE_ENV !== ${JSON.stringify(process.env.NODE_ENV ?? 'test')}) throw Error('bad worker environment');
      export default { test: { globalSetup: './setup.mjs', teardownTimeout: 250, dir: 'pkgs/core/src', include: ['**/test.ts'] } };`);
    // Source-rewrite path (--audit)
    const audit = spawnSync(process.execPath, [
      cli, 'analyze', root, 'pkgs/core/src/formatDistance/index.ts',
      '--test', 'pkgs/core/src/formatDistance/test.ts',
      '--audit',
      '--format', 'json',
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(audit.status, 0, audit.stderr + audit.stdout);
    const auditReport = JSON.parse(audit.stdout);
    assert.equal(auditReport.evaluation, 'evaluated');
    assert.equal(auditReport.baseline.tests, 1);
    writeFileSync(join(root, 'vitest.config.mjs'), 'export default { test: { include: ["**/intlFormatDistance/test.ts"] } };');
    const missing = spawnSync(process.execPath, [cli, 'analyze', root, 'pkgs/core/src/formatDistance/index.ts',
      '--test', 'pkgs/core/src/formatDistance/test.ts', '--audit', '--format', 'json'], { encoding: 'utf8', timeout: 30_000 });
    const reason = JSON.parse(missing.stdout).baseline.statusReason;
    assert.match(reason, /^Vitest test selection mismatch \(missing: pkgs\/core\/src\/formatDistance\/test.ts/);
    assert.ok(!reason.includes('${'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P1-4: --shard keeps comparison mutations in Vitest warm session
// ---------------------------------------------------------------------------
test('P1-4: --shard keeps comparison boundary and threshold mutations in warm session with exact union parity', () => {
  const root = makeTempDir('tmt-p1-4-');
  try {
    writeFiles(root, {
      'package.json': JSON.stringify({ name: 'shard-warm-fixture', type: 'module' }),
      'vitest.config.mjs': 'export default { test: { include: ["test/*.test.ts"] } };',
      'src/calc.ts': [
        'export function score(a: number, b: number): number {',
        '  if (a >= 10) return a + b;',
        '  if (b < 5) return a - b;',
        '  return a * b;',
        '}',
      ].join('\n'),
      'test/calc.test.ts': [
        'import { expect, it } from "vitest";',
        'import { score } from "../src/calc.ts";',
        'it("checks ranges", () => {',
        '  expect(score(10, 2)).toBe(12);',
        '  expect(score(9, 2)).toBe(7);',
        '  expect(score(9, 5)).toBe(45);',
        '  expect(score(2, 6)).toBe(12);',
        '});',
      ].join('\n'),
    });

    const runAnalyze = (extra: string[]) => {
      const res = spawnSync(process.execPath, [
        cli, 'analyze', root, 'src/calc.ts', '--format', 'json', ...extra,
      ], { encoding: 'utf8', timeout: 45_000 });
      assert.ok(res.status === 0 || res.status === 2, `status=${res.status}\n${res.stderr}\n${res.stdout}`);
      return JSON.parse(res.stdout);
    };

    const full = runAnalyze([]);
    const singleShard = runAnalyze(['--shard', '0/1']);
    assert.equal(full.operatorExecution, 'session');
    assert.equal(singleShard.operatorExecution, 'session');
    assert.ok((singleShard.trials?.inWorker ?? 0) > 0, 'single shard must settle mutations in-worker');
    assert.equal(singleShard.trials?.inWorker, full.trials?.inWorker);
    assert.equal(singleShard.trials?.isolated ?? 0, 0);

    const mutantSig = (m: { location: { file: string; start: number; end: number }; rule?: string; replacement: string; status: string }) =>
      `${m.location.file}:${m.location.start}:${m.location.end}:${m.rule}:${m.replacement}:${m.status}`;

    for (const strategy of ['slice', 'round-robin'] as const) {
      const s0 = runAnalyze(['--shard', '0/2', '--sharding', strategy]);
      const s1 = runAnalyze(['--shard', '1/2', '--sharding', strategy]);
      assert.equal(s0.operatorExecution, 'session');
      assert.equal(s1.operatorExecution, 'session');
      assert.equal(s0.trials?.isolated ?? 0, 0, `${strategy} shard 0/2 should not fall back to isolated`);
      assert.equal(s1.trials?.isolated ?? 0, 0, `${strategy} shard 1/2 should not fall back to isolated`);

      const combined = [...s0.mutants, ...s1.mutants].map(mutantSig);
      const uniqueCombined = new Set(combined);
      assert.equal(uniqueCombined.size, combined.length, `${strategy}: no duplicate mutants across shards`);
      const fullSigs = new Set(full.mutants.map(mutantSig));
      assert.deepEqual([...uniqueCombined].sort(), [...fullSigs].sort(), `${strategy}: union matches unsharded`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P2-1: --related resolution failure returns structured baseline_error report
// ---------------------------------------------------------------------------
test('P2-1: relatedResolutionBaselineError and CLI --related report structured baseline_error on external tsconfig', () => {
  const tsconfckOnly = detectExternalTsconfigErrorHint('TSConfckParseError: invalid tsconfig syntax');
  assert.equal(tsconfckOnly, null);

  const extendsOnly = detectExternalTsconfigErrorHint('Error: failed to resolve "extends":"../../tsconfig.json"');
  assert.ok(extendsOnly);

  const enoentHint = detectExternalTsconfigErrorHint("ENOENT: no such file or directory, open '/tmp/tsconfig.base.json'");
  assert.ok(enoentHint);

  assert.equal(detectExternalTsconfigErrorHint(''), null);
  assert.equal(detectExternalTsconfigErrorHint('SyntaxError: unexpected token in tsconfig.json'), null);
  assert.equal(detectExternalTsconfigErrorHint("ENOENT: no such file or directory, open '/tmp/other.txt'"), null);

  const report = relatedResolutionBaselineError(
    new Error('TSConfckParseError: failed to resolve "extends":"../../tsconfig.json"\n    at parse (/node_modules/tsconfck/dist/index.js:1:1)'),
    { mutators: 'targeted' },
  ) as { evaluation: string; baseline: { status: string; statusReason: string; hints?: string[] } };
  assert.equal(report.evaluation, 'baseline_error');
  assert.equal(report.baseline.status, 'error');
  assert.match(report.baseline.statusReason, /TSConfckParseError/);
  assert.ok(report.baseline.hints?.some(h => /workspace root/i.test(h)));

  // End-to-end CLI test with a broken Vitest config in a subpackage whose tsconfig extends outside root.
  const root = makeTempDir('tmt-p2-1-');
  try {
    const req = createRequire(import.meta.url);
    const vitestDir = dirname(req.resolve('vitest/package.json'));
    const nodeModulesDir = dirname(vitestDir);
    symlinkSync(nodeModulesDir, join(root, 'node_modules'), 'dir');
    writeFiles(root, {
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
      'pkgs/core/package.json': JSON.stringify({ name: '@ws/core', type: 'module' }),
      'pkgs/core/tsconfig.json': JSON.stringify({ extends: '../../tsconfig.json' }),
      'pkgs/core/vitest.config.mjs': 'throw new Error("TSConfckParseError: failed to resolve \\"extends\\":\\"../../tsconfig.json\\"");',
      'pkgs/core/src/isValid/index.ts': 'export const isValid = (n: number) => n >= 0;',
    });

    const res = spawnSync(process.execPath, [
      cli, 'analyze', join(root, 'pkgs/core'), 'src/isValid/index.ts', '--related', '--format', 'json',
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(res.status, 1, res.stderr + res.stdout);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.evaluation, 'baseline_error');
    assert.equal(parsed.baseline.status, 'error');
    assert.ok(Array.isArray(parsed.baseline.hints) && parsed.baseline.hints.some((h: string) => /workspace root/i.test(h)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P2-2: --audit + --checkpoint emits one stderr warning and avoids misleading reused count
// ---------------------------------------------------------------------------
test('P2-2: --audit + --checkpoint warns once on stderr without polluting JSON and reports resumed=false, reused=0', () => {
  const root = makeTempDir('tmt-p2-2-');
  try {
    writeFiles(root, {
      'package.json': JSON.stringify({ name: 'audit-ckpt-fixture', type: 'module' }),
      'src/math.mjs': 'export const check = (n) => n >= 10;',
      'test/math.test.mjs': [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { check } from "../src/math.mjs";',
        'test("check", () => { assert.equal(check(10), true); assert.equal(check(9), false); });',
      ].join('\n'),
    });
    const ckpt = join(root, 'audit.ckpt.jsonl');

    const run1 = spawnSync(process.execPath, [
      cli, 'analyze', root, 'src/math.mjs', '--runner', 'node', '--audit', '--checkpoint', ckpt, '--format', 'json',
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(run1.status, 0, run1.stderr + run1.stdout);
    const r1 = JSON.parse(run1.stdout);
    assert.equal(r1.checkpoint.resumed, false);
    assert.equal(r1.checkpoint.reused, 0);
    assert.equal(r1.checkpoint.applied, 0);

    const run2 = spawnSync(process.execPath, [
      cli, 'analyze', root, 'src/math.mjs', '--runner', 'node', '--audit', '--checkpoint', ckpt, '--format', 'json',
    ], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(run2.status, 0, run2.stderr + run2.stdout);
    const r2 = JSON.parse(run2.stdout);
    assert.equal(r2.checkpoint.resumed, false);
    assert.equal(r2.checkpoint.reused, 0);
    assert.equal(r2.checkpoint.applied, 0);
    assert.equal(r2.checkpoint.records.reused, 0);
    const warnings = run2.stderr.match(/Warning: --audit re-executes every eligible edit/g) ?? [];
    assert.equal(warnings.length, 1, `expected exactly one warning, got stderr:\n${run2.stderr}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// P2-5: TypeScript 7 error message suggests both reinstall and typescript@6
// ---------------------------------------------------------------------------
test('P2-5: TypeScript 7 error message preserves reinstall hint and adds typescript@6 guidance', () => {
  const src = readFileSync(resolve('src/typescript-compiler.mjs'), 'utf8');
  assert.match(src, /Reinstall the npm package to restore the bundled TypeScript 6 compiler\./);
  assert.match(src, /typescript@6 in the tool environment/);
});

// ---------------------------------------------------------------------------
// PBT 1: vitestIncludes / withoutTestFiles projects glob + dir + cycle invariants (120 iterations)
// ---------------------------------------------------------------------------
test('PBT: vitestIncludes and withoutTestFiles preserve source/test separation across projects globs, dir, and cycles (120 iterations)', () => {
  const rng = mulberry32(20260529);
  const root = makeTempDir('tmt-pbt-scope-');
  try {
    for (let iter = 0; iter < 120; iter++) {
      const iterDir = join(root, `i${iter}`);
      const container = pick(rng, ['pkgs', 'packages', 'libs']);
      const pkgCount = randInt(rng, 1, 3);
      const useDir = rng() < 0.5;
      const useCycle = rng() < 0.25;
      const testBase = pick(rng, ['test.ts', 'spec.ts', 'check.ts']);
      const files: Record<string, string> = {
        'vitest.config.ts': `export default { test: { projects: ["${container}/*"] } };`,
      };
      const expectedTests: string[] = [];
      const expectedSources: string[] = [];
      for (let p = 0; p < pkgCount; p++) {
        const pkg = `${container}/p${p}`;
        const subDir = useDir ? 'src' : '.';
        const includePat = useDir ? `**/${testBase}` : `src/**/${testBase}`;
        if (useCycle && p === 0) {
          files[`${pkg}/vitest.config.ts`] = `export default { test: { projects: ["../../vitest.config.ts"] } };`;
          continue;
        }
        files[`${pkg}/vitest.config.ts`] = `export default { test: { dir: ${JSON.stringify(subDir)}, include: [${JSON.stringify(includePat)}] } };`;
        const feat = `fn${randInt(rng, 0, 9)}`;
        const srcFile = `${pkg}/src/${feat}/index.ts`;
        const tstFile = `${pkg}/src/${feat}/${testBase}`;
        files[srcFile] = 'export const f = (x: number) => x > 0;';
        files[tstFile] = 'export const t = 1;';
        expectedSources.push(srcFile);
        expectedTests.push(tstFile);
      }
      writeFiles(iterDir, files);

      const allFiles = [...expectedSources, ...expectedTests];
      const filtered = withoutTestFiles(iterDir, allFiles, [], { runner: 'vitest' });
      assert.deepEqual(filtered, expectedSources, `iter ${iter}: sources kept and tests excluded`);

      if (expectedTests.length > 0) {
        const explicit = selectScope(iterDir, [expectedTests[0]], { runner: 'vitest' });
        assert.deepEqual(explicit.map(s => s.file), [expectedTests[0]], `iter ${iter}: explicit test file stays in scope`);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// PBT 2: --shard partitioning completeness and boundarySwapKeys parity (120 iterations)
// ---------------------------------------------------------------------------
test('PBT: computeShardSelection partitions all candidates with 0 duplicates, 0 gaps, and exact boundarySwapKeys (120 iterations)', () => {
  const rng = mulberry32(20260530);
  const root = makeTempDir('tmt-pbt-shard-');
  const ops = ['<', '<=', '>', '>='];
  try {
    for (let iter = 0; iter < 120; iter++) {
      const iterDir = join(root, `i${iter}`);
      const fileCount = randInt(rng, 1, 3);
      const fileNames: string[] = [];
      const files: Record<string, string> = {};
      for (let f = 0; f < fileCount; f++) {
        const name = `src/m${f}.ts`;
        fileNames.push(name);
        const cmpCount = randInt(rng, 1, 3);
        const lines: string[] = [];
        for (let c = 0; c < cmpCount; c++) {
          const op = pick(rng, ops);
          const threshold = randInt(rng, 1, 20);
          lines.push(`export const f${c} = (x: number) => x ${op} ${threshold} ? x + 1 : 0;`);
        }
        files[name] = lines.join('\n');
      }
      writeFiles(iterDir, files);

      const unsharded = listCandidates(iterDir, fileNames, { mutators: 'targeted', 'type-check': false });
      const expectedKeys = new Set(unsharded.mutants.map(m => `${m.location.file}:${m.location.start}:${m.location.end}:${m.rule}:${m.replacement}`));
      const expectedBoundarySwaps = new Set(
        unsharded.mutants
          .filter(m => m.rule === 'comparison-boundary/v1')
          .map(m => `${m.location.file}:${m.edit![0]}:${m.replacement}`),
      );

      const totalShards = randInt(rng, 1, 5);
      const strategy = pick(rng, ['slice', 'round-robin'] as const);
      const seenKeys = new Set<string>();
      const seenBoundarySwaps = new Set<string>();
      let keyCount = 0;

      for (let k = 0; k < totalShards; k++) {
        const sel = computeShardSelection(iterDir, fileNames, {
          mutators: 'targeted',
          'type-check': false,
          shard: `${k}/${totalShards}`,
          sharding: strategy,
        })!;
        for (const key of sel.keys) {
          assert.equal(seenKeys.has(key), false, `iter ${iter} (${strategy} ${k}/${totalShards}): duplicate key ${key}`);
          seenKeys.add(key);
          keyCount++;
        }
        for (const swap of sel.boundarySwapKeys ?? []) {
          assert.equal(seenBoundarySwaps.has(swap), false, `iter ${iter} (${strategy} ${k}/${totalShards}): duplicate boundary swap ${swap}`);
          seenBoundarySwaps.add(swap);
        }
      }
      assert.equal(keyCount, expectedKeys.size, `iter ${iter}: total sharded keys match unsharded`);
      assert.deepEqual([...seenKeys].sort(), [...expectedKeys].sort(), `iter ${iter}: union of shard keys matches unsharded`);
      assert.deepEqual([...seenBoundarySwaps].sort(), [...expectedBoundarySwaps].sort(), `iter ${iter}: union of boundarySwapKeys matches unsharded`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// PBT 3: selectExactVitestFiles suffix / prefix / case collision freedom (150 iterations)
// ---------------------------------------------------------------------------
test('PBT: selectExactVitestFiles never pulls in suffix, prefix, or case-colliding sibling test files (150 iterations)', () => {
  const rng = mulberry32(20260531);
  const root = makeTempDir('tmt-pbt-exact-');
  const bases = ['formatDistance', 'addMonths', 'parseISO', 'isValid', 'differenceInDays'];
  const prefixes = ['', 'intl', 'utc', 'strict', 'legacy'];
  try {
    const allRelFiles = new Set<string>();
    for (const base of bases) {
      for (const pre of prefixes) {
        const dir = pre ? `${pre}${base[0].toUpperCase()}${base.slice(1)}` : base;
        allRelFiles.add(`pkgs/core/src/${dir}/test.ts`);
        allRelFiles.add(`pkgs/core/src/${dir}/test.ts.extra.test.ts`);
      }
    }
    const fileList = [...allRelFiles].sort();
    writeFiles(root, Object.fromEntries(fileList.map(f => [f, 'export {};'])));

    const allSpecs = fileList.map(f => ({
      project: { name: 'core' },
      moduleId: join(root, f),
    }));

    for (let iter = 0; iter < 150; iter++) {
      const pickCount = randInt(rng, 1, 5);
      const chosenSet = new Set<string>();
      while (chosenSet.size < pickCount) chosenSet.add(pick(rng, fileList));
      const requested = [...chosenSet];

      const selected = selectExactVitestFiles(root, allSpecs, requested);
      assert.equal(selected.length, requested.length, `iter ${iter}: exact count`);
      const selectedPaths = new Set(selected.map(s => s.moduleId));
      for (const req of requested) {
        assert.ok(selectedPaths.has(join(root, req)), `iter ${iter}: includes ${req}`);
      }

      // Missing file must throw Vitest test selection mismatch
      const withoutFirst = allSpecs.filter(s => s.moduleId !== join(root, requested[0]));
      assert.throws(
        () => selectExactVitestFiles(root, withoutFirst, requested),
        /Vitest test selection mismatch/,
        `iter ${iter}: missing file throws mismatch`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('R1: project targets stay inside the real root and only config files contribute', () => {
  const base = makeTempDir('tmt-project-');
  const root = join(base, 'root');
  try {
    const config = 'export default defineProject({ test: { dir: "src", include: ["**/check.ts"] } });';
    writeFiles(base, {
      'outside/vitest.config.ts': config.replace('defineProject', 'defineConfig'),
      'outside/p/vitest.config.ts': config.replace('defineProject', 'defineConfig'),
      'root/p/core/vitest.config.ts': config,
      'root/p/core/src/check.ts': '', 'outside/test.ts': '',
      'root/p/business/vitest.config.ts': config,
      'root/p/linked/src/check.ts': '',
      'root/files/README.md': config.replace('defineProject', 'defineConfig'),
      'root/files/data.json': '{"test":{"include":["**/data.ts"]}}',
    });
    symlinkSync(join(base, 'outside'), join(root, 'escape'), 'dir');
    symlinkSync(join(base, 'outside/vitest.config.ts'), join(root, 'p/linked/vitest.config.ts'));
    for (const pattern of ['escape', 'escape/*', 'p/linked', 'files/*', 'p/\0bad']) {
      writeFiles(root, { 'vitest.config.ts': 'export default { test: { projects: ' + JSON.stringify([pattern]) + ' } };' });
      assert.equal(vitestIncludes(join(root, 'vitest.config.ts'), root).length, 0, pattern);
    }
    writeFiles(root, { 'vitest.config.ts': 'export default { test: { projects: ["p/!(business)"] } };' });
    const matches = vitestIncludes(join(root, 'vitest.config.ts'), root);
    assert.equal(matches.length, 1);
    assert.ok(matches[0](join(root, 'p/core/src/check.ts')));
    assert.ok(!matches[0](join(root, 'p/core/check.ts')));
    const tooMany = Array.from({ length: 128 }, (_, i) => 'p/c' + i);
    writeFiles(root, Object.fromEntries(tooMany.map(dir => [dir + '/vitest.config.ts', config])));
    writeFiles(root, { 'vitest.config.ts': 'export default { test: { projects: ["p/*"] } };' });
    assert.equal(workspaceVitestCoversPackage(root, join(root, 'p/c0'), 4), false);
    const valid = { moduleId: join(root, 'p/core/src/check.ts') };
    const outside = { moduleId: join(base, 'outside/test.ts') };
    assert.deepEqual(selectExactVitestFiles(root, [outside, valid], [valid.moduleId]), [valid]);
    assert.throws(() => selectExactVitestFiles(root, [outside], [outside.moduleId]), /escapes/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('R1: related errors require same-line resolution evidence and prefer clean error summaries', () => {
  assert.equal(detectExternalTsconfigErrorHint('ENOENT: other.txt\nSyntaxError: tsconfig.json'), null);
  for (const line of ['cannot find tsconfig.json', 'tsconfig.json not found', 'TSConfckParseError: failed to resolve extends']) {
    assert.ok(detectExternalTsconfigErrorHint(line));
  }
  const summary = (detail: unknown) => relatedResolutionBaselineError(detail) as {
    baseline: { statusReason: string; status: string }; mutators: string;
  };
  assert.equal(summary('file:///tmp/app.js\nError: broken\nat frame').baseline.statusReason, 'Error: broken');
  assert.equal(summary('file:///tmp/app.js\nfailed to load config\nat frame').baseline.statusReason, 'failed to load config');
  assert.equal(summary('at frame\nmessage\nat footer').baseline.statusReason, 'message');
  for (const first of ['Error: first', 'failed to load config one', 'plain message']) {
    assert.equal(summary(first + '\n' + first + ' later').baseline.statusReason, first);
  }
  assert.equal(summary('at a\nat b').baseline.statusReason, 'at a');
  assert.equal(summary(undefined).baseline.statusReason, 'Failed to resolve related Vitest tests');
  assert.equal(summary(null).baseline.statusReason, 'Failed to resolve related Vitest tests');
  assert.equal(summary('at stack\nloading at root').baseline.statusReason, 'loading at root');
  assert.equal(summary('at stack').baseline.statusReason, 'at stack');
  assert.equal(summary('  ' + 'a'.repeat(301)).baseline.statusReason, 'a'.repeat(300));
  assert.equal(summary(new Error('timed out')).baseline.status, 'timeout');
  assert.equal(summary(Object.assign(new Error('slow'), { isTimeout: true })).baseline.status, 'timeout');
  assert.equal(summary('broken').mutators, 'targeted');
  assert.equal(relatedResolutionBaselineError('broken', { mutators: 'full' }).mutators, 'full');
  for (const line of ['Error: broken', 'failed to load config from vite.config.ts']) {
    const report = relatedResolutionBaselineError('(node:123) ExperimentalWarning: Error: warning failed to load config\nfile:///tmp/a.js\n\x1b[31m' + line + '\x1b[0m');
    assert.equal((report.baseline as { statusReason: string }).statusReason, line);
  }
});
