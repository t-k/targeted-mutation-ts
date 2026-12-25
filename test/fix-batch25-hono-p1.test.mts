import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { trialReason, verdict } from '../src/analysis.mjs';
import { createScopeDigest, serializeSuiteSelection } from '../src/baseline.mjs';
import { collectMutations } from '../src/builtin-mutations.mjs';
import { analyzeUndoneChanges, analyzeUndoneChangesAsync } from '../src/change-undone.mjs';
import { renderText } from '../src/cli-output.mjs';
import { detectTestSelectionBaselineHints } from '../src/project-config.mjs';
import { assessTrial, settleInThread } from '../src/standard-plan.mjs';
import { vitestOutcome } from '../src/vitest.mjs';

const require = createRequire(import.meta.url);
const sharedNodeModules = dirname(dirname(require.resolve('vitest/package.json')));
const cliPath = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));

function runCli(args: string[], cwd?: string) {
  return spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: 'utf8' });
}

async function withTempProject<T>(files: Record<string, string>, fn: (root: string) => T, { linkNodeModules = false }: { linkNodeModules?: boolean } = {}): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'tmt-batch25-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    if (linkNodeModules) {
      symlinkSync(sharedNodeModules, join(root, 'node_modules'), 'junction');
    }
    return await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Deterministic seeded PRNG (Mulberry32) for reproducible property-based tests.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: readonly T[], rng: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

describe('P1-1: test failure coexisting with worker OOM / pending tests', () => {
  const mkTest = (id: string, file: string, status: string) => ({ id, project: '', file, name: id, status });
  const baselineTests = [
    mkTest('t1', 'test/a.test.ts', 'passed'),
    mkTest('t2', 'test/a.test.ts', 'passed'),
    mkTest('t3', 'test/b.test.ts', 'passed'),
    mkTest('t4', 'test/b.test.ts', 'skipped'),
  ];
  const baseline = { tests: baselineTests };
  const oomError = 'Worker terminated due to reaching memory limit: JS heap out of memory';

  function runVitestOutcomeWithReport(data: Record<string, unknown>, { trial, bail = false, status = 1, stderr = '', selected = [] }: { selected?: string[]; trial: boolean; bail?: boolean; status?: number; stderr?: string }) {
    const dir = mkdtempSync(join(tmpdir(), 'tmt-vitest-outcome-'));
    try {
      const report = join(dir, 'vitest.json');
      writeFileSync(report, JSON.stringify(data));
      return vitestOutcome(
        dir,
        { report, testsToRun: selected.map(file => join(dir, file)), product: true, trial, timeout: 60_000, bail, vitestVersion: '4.1.12', localReporter: undefined, args: [], options: {} as any },
        { status, stdout: '', stderr, error: undefined },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('distinguishes unhandled application errors from worker failures after a hit', () => {
    const passed = baselineTests[0];
    for (const error of ['Unexpected token x in JSON', 'Failed to parse cookie header', 'Invalid configuration', oomError, 'Allocation failed']) {
      const result = assessTrial({ snapshot: { tests: [passed], errors: [error], reason: 'failed' }, records: [{ hits: 1 }] } as any, new Map([[passed.id, passed]]), 100);
      if (error === oomError || error === 'Allocation failed') assert.equal(result.status, 'error');
      else {
        assert.equal(result.status, 'killed', error);
        assert.equal(result.killedBy, 'unhandled-error');
      }
    }
  });

  it('accepts missing selected modules only for a failed trial with worker errors', () => {
    const selected = ['test/a.test.ts', 'test/b.test.ts'];
    const tests = [mkTest('t1', selected[0], 'failed')];
    const report = { reason: 'interrupted', modules: selected.slice(0, 1), tests, errors: [oomError], fileErrors: [] };
    for (const [trial, failed, oom] of [[true,true,true], [false,true,true], [true,false,true], [true,true,false], [false,false,false]]) {
      const result = runVitestOutcomeWithReport({ ...report, tests: failed ? tests : [baselineTests[0]], errors: oom ? [oomError] : [] }, { trial, selected });
      assert.equal(result.status, trial && failed && oom ? 'failed' : 'error');
      assert.equal(verdict(result, baseline), trial && failed && oom ? 'killed' : 'error');
    }
    assert.equal(runVitestOutcomeWithReport({ ...report, modules: [...report.modules, 'extra.ts'] }, { trial: true, selected }).status, 'error');
    const stderrOnly = runVitestOutcomeWithReport({ ...report, errors: [] }, { trial: true, selected, stderr: oomError });
    assert.equal(verdict(stderrOnly, baseline), 'killed');
    const reason = trialReason('unstable', { status: 'failed', tests: [...tests, mkTest('extra', selected[0], 'passed')], errors: [oomError] }, baseline);
    assert.match(reason!, /extra /);
    assert.doesNotMatch(reason!, /missing /);
  });

  it('classifies trial with failed test + sibling worker OOM / pending as killed across all paths regardless of order', () => {
    const expectedMap = new Map(baselineTests.filter(t => t.status === 'passed').map(t => [t.id, { id: t.id, project: t.project, file: t.file, name: t.name }]));
    const orders = [
      [mkTest('t1', 'test/a.test.ts', 'failed'), mkTest('t2', 'test/a.test.ts', 'passed'), mkTest('t3', 'test/b.test.ts', 'pending'), mkTest('t4', 'test/b.test.ts', 'pending')],
      [mkTest('t3', 'test/b.test.ts', 'pending'), mkTest('t4', 'test/b.test.ts', 'pending'), mkTest('t1', 'test/a.test.ts', 'failed'), mkTest('t2', 'test/a.test.ts', 'passed')],
    ];

    for (const tests of orders) {
      // 1. Standalone / --audit path: vitestOutcome + verdict
      const outcome = runVitestOutcomeWithReport(
        { reason: 'interrupted', modules: ['test/a.test.ts', 'test/b.test.ts'], tests, errors: [oomError], fileErrors: [] },
        { trial: true, stderr: 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory' },
      );
      assert.equal(outcome.status, 'failed');
      assert.equal(verdict(outcome, baseline), 'killed');

      // 2. --isolated-trials / fresh fallback path: assessTrial
      const isolated = assessTrial(
        { snapshot: { reason: 'interrupted', tests, errors: [oomError], timeout: false }, records: [{ hits: 1 }] } as any,
        expectedMap,
        100,
      );
      assert.equal(isolated.status, 'killed');
      assert.deepEqual(isolated.tests?.map(t => t.id), ['t1']);
    }

    // 3. Warm session in-worker path: settleInThread
    const plans = {
      '["","test/a.test.ts"]': [{ id: 'm1', hits: 1, hitLimit: 100 }],
      '["","test/b.test.ts"]': [{ id: 'm1', hits: 1, hitLimit: 100 }],
    };
    const settled = settleInThread(plans as any, [
      { module: '["","test/b.test.ts"]', id: 'm1', hits: 0, errors: [oomError], failed: [], passed: 0, expected: 1, elapsed: 10 },
      { module: '["","test/a.test.ts"]', id: 'm1', hits: 1, failed: ['t1'], passed: 1, expected: 2, elapsed: 5 },
    ] as any, expectedMap);
    assert.equal(settled.get('m1')?.status, 'killed');
  });

  it('keeps error when worker OOMs with 0 failed tests (trial) and strictly errors on baseline OOM', () => {
    const expectedMap = new Map(baselineTests.filter(t => t.status === 'passed').map(t => [t.id, { id: t.id, project: t.project, file: t.file, name: t.name }]));
    const zeroFailedTests = [
      mkTest('t1', 'test/a.test.ts', 'passed'),
      mkTest('t2', 'test/a.test.ts', 'passed'),
      mkTest('t3', 'test/b.test.ts', 'pending'),
      mkTest('t4', 'test/b.test.ts', 'pending'),
    ];

    // Trial OOM with 0 failed tests -> error
    const trialOomOnly = runVitestOutcomeWithReport(
      { reason: 'interrupted', modules: ['test/a.test.ts', 'test/b.test.ts'], tests: zeroFailedTests, errors: [oomError], fileErrors: [] },
      { trial: true, stderr: 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory' },
    );
    assert.equal(trialOomOnly.status, 'error');
    assert.equal(verdict(trialOomOnly, baseline), 'error');

    const isolatedOomOnly = assessTrial(
      { snapshot: { reason: 'interrupted', tests: zeroFailedTests, errors: [oomError], timeout: false }, records: [{ hits: 1 }] } as any,
      expectedMap,
      100,
    );
    assert.equal(isolatedOomOnly.status, 'error');

    // Baseline with failed test + OOM -> strictly error
    const baselineFailWithOom = runVitestOutcomeWithReport(
      {
        reason: 'failed',
        modules: ['test/a.test.ts', 'test/b.test.ts'],
        tests: [mkTest('t1', 'test/a.test.ts', 'failed'), mkTest('t2', 'test/a.test.ts', 'passed'), mkTest('t3', 'test/b.test.ts', 'pending'), mkTest('t4', 'test/b.test.ts', 'skipped')],
        errors: [oomError],
        fileErrors: [],
      },
      { trial: false, stderr: 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory' },
    );
    assert.equal(baselineFailWithOom.status, 'error');
  });

  it('agrees across warm session, --isolated-trials, and --audit in real Vitest when a mutant kills one file and crashes another worker', async () => {
    await withTempProject({
      'package.json': JSON.stringify({ name: 'p1-1-vitest', type: 'module' }),
      'src/check.ts': 'export const ok = (n: number) => n >= 10;\n',
      'test/a.test.ts': `import { expect, it } from 'vitest';
import { ok } from '../src/check';
it('checks boundary', () => {
  expect(ok(10)).toBe(true);
  expect(ok(9)).toBe(false);
});
`,
      'test/b.test.ts': `import { expect, it } from 'vitest';
import { ok } from '../src/check';
it('triggers unhandled error under mutant', async () => {
  if (!ok(10)) {
    setTimeout(() => { throw new Error('Worker terminated due to reaching memory limit: JS heap out of memory'); }, 0);
    await new Promise(r => setTimeout(r, 30));
  }
  expect(ok(11)).toBe(true);
});
`,
    }, root => {
      for (const extraArgs of [[], ['--isolated-trials'], ['--audit']]) {
        const res = runCli(['analyze', root, 'src/check.ts', '--format', 'json', ...extraArgs]);
        assert.equal(res.status, 0, `args=${extraArgs.join(' ')}\nstderr=${res.stderr}\nstdout=${res.stdout}`);
        const report = JSON.parse(res.stdout);
        assert.equal(report.evaluation, 'evaluated');
        assert.ok(report.mutants.length >= 1);
        assert.ok(report.mutants.every((m: any) => m.status === 'killed'), JSON.stringify(report.mutants));
      }
    }, { linkNodeModules: true });
  });

  it('property (200 seeded runs): verdict is order-independent, monotonic for baseline-failing + pending, and strict when 0 tests fail', () => {
    const rng = mulberry32(0x25_00_01);
    for (let iter = 0; iter < 200; iter++) {
      const count = 2 + Math.floor(rng() * 8);
      const baseTests = Array.from({ length: count }, (_, i) => ({
        id: `t${i}`,
        project: '',
        file: `test/f${i % 3}.test.ts`,
        name: `test ${i}`,
        status: i === 0 || rng() > 0.2 ? 'passed' : 'skipped',
      }));
      const base = { tests: baseTests };
      const passingIndices = baseTests.map((t, i) => (t.status === 'passed' ? i : -1)).filter(i => i >= 0);

      // Case A: at least 1 baseline-passed test fails, others are passed/failed/pending (skipped stays skipped or pending).
      const killerIdx = passingIndices[Math.floor(rng() * passingIndices.length)];
      const withFailure = baseTests.map((t, i) => {
        if (i === killerIdx) return { ...t, status: 'failed' };
        if (t.status === 'skipped') return { ...t, status: rng() > 0.5 ? 'skipped' : 'pending' };
        const roll = rng();
        return { ...t, status: roll < 0.4 ? 'passed' : roll < 0.7 ? 'pending' : 'failed' };
      });
      const shuffledA = shuffle(withFailure, rng);
      const errors = rng() > 0.5 ? [oomError] : [];
      assert.equal(verdict({ status: 'failed', tests: withFailure, errors }, base), 'killed');
      assert.equal(verdict({ status: 'failed', tests: shuffledA, errors }, base), 'killed');

      // Also if errors is non-empty and some non-killer tests are omitted (worker died before reporting them), still killed.
      const subsetWithKiller = shuffle(withFailure.filter(t => t.id === `t${killerIdx}` || rng() > 0.4), rng);
      assert.equal(verdict({ status: 'failed', tests: subsetWithKiller, errors: [oomError] }, base), 'killed');

      const killer = withFailure[killerIdx];
      const peer = mkTest('peer', killer.file, 'passed');
      const skipped = mkTest('skip', killer.file, 'skipped');
      const original = { tests: [baseTests[killerIdx], peer, skipped] };
      for (const invalid of [
        [killer, { ...peer, id: 'unknown' }, skipped],
        [killer, killer, skipped],
        [killer, peer, { ...skipped, status: 'failed' }],
        [{ ...killer, name: 'renamed' }, { ...peer, status: 'pending' }, skipped],
      ]) assert.equal(verdict({ status: 'failed', tests: shuffle(invalid, rng), errors }, original), 'unstable');

      // Case B: 0 failed tests + at least 1 pending test -> MUST be unstable for both 'failed' and 'passed'.
      const pendingIdx = passingIndices[Math.floor(rng() * passingIndices.length)];
      const noFailurePending = shuffle(baseTests.map((t, i) => (i === pendingIdx ? { ...t, status: 'pending' } : { ...t })), rng);
      assert.equal(verdict({ status: 'failed', tests: noFailurePending, errors: [oomError] }, base), 'unstable');
      assert.equal(verdict({ status: 'passed', tests: noFailurePending }, base), 'unstable');
    }
  });
});

describe('P1-2: --related --write-baseline and --related --baseline scopeDigest', () => {
  it('supports --related in createScopeDigest and keeps non-related serialization backward compatible', () => {
    const fileDigest = (file: string) => (file === 'src/a.ts' ? 'sha-a' : undefined);
    assert.equal(
      serializeSuiteSelection({}),
      JSON.stringify(['vitest', 'targeted', null, [], [], null, [], []]),
    );
    const nonRelated = serializeSuiteSelection({
      runner: 'node',
      mutators: 'full',
      config: 'vitest.config.ts',
      test: ['test/b.test.ts', 'test/a.test.ts'],
      project: ['unit'],
      spec: 'spec.json',
      copyExclude: ['dist'],
      copyInclude: ['gen'],
    });
    assert.equal(
      nonRelated,
      JSON.stringify(['node', 'full', 'vitest.config.ts', ['test/b.test.ts', 'test/a.test.ts'], ['unit'], 'spec.json', ['dist'], ['gen']]),
    );
    assert.equal(
      serializeSuiteSelection({ related: true }),
      JSON.stringify(['vitest', 'targeted', null, [], [], null, [], [], { related: true, specs: [], projects: [] }]),
    );
    assert.equal(
      serializeSuiteSelection({ related: true, testSpecs: [{ file: 'test\\a.test.ts' }] }),
      JSON.stringify(['vitest', 'targeted', null, [], [], null, [], [], { related: true, specs: [JSON.stringify(['', 'test/a.test.ts'])], projects: [] }]),
    );

    const digestNonRelated = createScopeDigest(['--test'], {
      runner: 'vitest',
      mutators: 'targeted',
      test: ['test/a.test.ts', 'test/b.test.ts'],
    }, fileDigest);
    const digest1 = createScopeDigest(['--related'], {
      runner: 'vitest',
      mutators: 'targeted',
      related: true,
      test: ['test/b.test.ts', 'test/a.test.ts'],
      testSpecs: [{ project: 'unit', file: 'test/b.test.ts' }, { project: 'unit', file: 'test/a.test.ts' }],
      testProjects: ['unit'],
    }, fileDigest);
    const digest2 = createScopeDigest(['--related', '--lines'], {
      runner: 'vitest',
      mutators: 'targeted',
      related: true,
      test: ['test\\a.test.ts', 'test/b.test.ts', 'test/a.test.ts'],
      testSpecs: [{ project: 'unit', file: 'test/a.test.ts' }, { project: 'unit', file: 'test\\b.test.ts' }],
      testProjects: ['unit', 'unit'],
    }, fileDigest);
    const digestDifferent = createScopeDigest(['--related'], {
      runner: 'vitest',
      mutators: 'targeted',
      related: true,
      test: ['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts'],
      testSpecs: [{ project: 'unit', file: 'test/a.test.ts' }, { project: 'unit', file: 'test/b.test.ts' }, { project: 'unit', file: 'test/c.test.ts' }],
      testProjects: ['unit'],
    }, fileDigest);
    assert.ok(digestNonRelated && digest1 && digest2 && digestDifferent);
    assert.equal(digest1('src/a.ts'), digest2('src/a.ts'));
    assert.notEqual(digest1('src/a.ts'), digestNonRelated('src/a.ts'));
    assert.notEqual(digest1('src/a.ts'), digestDifferent('src/a.ts'));
    assert.equal(digest1('src/missing.ts'), undefined);
    assert.equal(createScopeDigest(['--unknown-flag'], { related: true }, fileDigest), undefined);
  });

  it('applies --related baseline on identical re-run and narrow --lines, and rejects when related tests change', async () => {
    await withTempProject({
      'package.json': JSON.stringify({ name: 'p1-2-related-baseline', type: 'module' }),
      'src/cors.ts': [
        'export function first(n: number) {',
        '  return n >= 10;',
        '}',
        'export function second(n: number) {',
        '  return n >= 10;',
        '}',
        '',
      ].join('\n'),
      'test/cors.test.ts': `import { expect, it } from 'vitest';
import { first, second } from '../src/cors';
it('kills second but leaves boundary gap in first', () => {
  expect(first(11)).toBe(true);
  expect(first(9)).toBe(false);
  expect(second(10)).toBe(true);
  expect(second(9)).toBe(false);
});
`,
    }, root => {
      const baseFile = join(root, 'base.json');
      // 1. Create baseline with --related --write-baseline
      const writeRun = runCli(['analyze', root, 'src/cors.ts', '--related', '--write-baseline', baseFile, '--format', 'json']);
      assert.equal(writeRun.status, 2, writeRun.stderr + writeRun.stdout);

      // 2. Re-run with --related --baseline -> exit 0, no ambiguity warning
      const applyRun = runCli(['analyze', root, 'src/cors.ts', '--related', '--baseline', baseFile, '--format', 'json']);
      assert.equal(applyRun.status, 0, applyRun.stderr + applyRun.stdout);
      assert.doesNotMatch(applyRun.stderr, /Warning: Baseline entry/);
      const appliedReport = JSON.parse(applyRun.stdout);
      assert.equal(appliedReport.diagnostics.length, 0);
      assert.equal(appliedReport.suppressed.baseline, 1);

      // 3. Re-run with narrower --lines -> exit 0, still applied via scopeDigest
      const linesRun = runCli(['analyze', root, 'src/cors.ts', '--related', '--lines', 'src/cors.ts:1-3', '--baseline', baseFile, '--format', 'json']);
      assert.equal(linesRun.status, 0, linesRun.stderr + linesRun.stdout);
      assert.doesNotMatch(linesRun.stderr, /Warning: Baseline entry/);

      const legacy = JSON.parse(readFileSync(baseFile, 'utf8'));
      const sha = createHash('sha256').update(readFileSync(join(root, 'src/cors.ts'))).digest('hex');
      const oldDigest = createScopeDigest(['--lines'], { test: ['test/cors.test.ts'] }, () => sha)!('src/cors.ts');
      for (const entry of legacy.findings) entry.scopeDigest = oldDigest;
      writeFileSync(join(root, 'legacy.json'), JSON.stringify(legacy));
      writeFileSync(join(root, 'targeted-mutation.config.json'), JSON.stringify({ related: true }));
      const oldRun = runCli(['analyze', root, 'src/cors.ts', '--lines', 'src/cors.ts:1-3', '--baseline', join(root, 'legacy.json'), '--format', 'json']);
      assert.equal(oldRun.status, 0, oldRun.stderr);
      assert.equal(JSON.parse(oldRun.stdout).suppressed.baseline, 1);

      // 4. Add another related test file -> related test set changes -> scopeDigest mismatch -> not applied (exit 2 + warning)
      writeFileSync(join(root, 'test/extra.test.ts'), `import { expect, it } from 'vitest';
import { second } from '../src/cors';
it('extra related test', () => { expect(second(12)).toBe(true); });
`);
      const changedRun = runCli(['analyze', root, 'src/cors.ts', '--related', '--baseline', baseFile, '--format', 'json']);
      assert.equal(changedRun.status, 2, changedRun.stderr + changedRun.stdout);
      assert.match(changedRun.stderr, /Warning: Baseline entry/);
      const changedReport = JSON.parse(changedRun.stdout);
      assert.equal(changedReport.diagnostics.length, 1);
    }, { linkNodeModules: true });
  });

  it('property (200 seeded runs): --related scopeDigest is permutation/duplicate-invariant and sensitive to any set change', () => {
    const rng = mulberry32(0x25_00_02);
    const pool = Array.from({ length: 12 }, (_, i) => `test/dir${i % 3}/t${i}.test.ts`);
    const fileDigest = () => 'fixed-file-sha';

    for (let iter = 0; iter < 200; iter++) {
      const size = 1 + Math.floor(rng() * 6);
      const chosen = shuffle(pool, rng).slice(0, size);
      const permutedWithDupsAndSlashes = shuffle(
        [...chosen, chosen[0], ...chosen.slice(0, Math.min(2, chosen.length)).map(p => p.replaceAll('/', '\\'))],
        rng,
      );
      const specsA = chosen.map(file => ({ project: 'p1', file }));
      const specsB = shuffle(specsA.map(s => ({ ...s, file: rng() > 0.5 ? s.file.replaceAll('/', '\\') : s.file })), rng);

      const dA = createScopeDigest(['--related'], { related: true, test: chosen, testSpecs: specsA, testProjects: ['p1'] }, fileDigest)!('src/x.ts');
      const dB = createScopeDigest(['--related'], { related: true, test: permutedWithDupsAndSlashes, testSpecs: specsB, testProjects: ['p1', 'p1'] }, fileDigest)!('src/x.ts');
      assert.equal(dA, dB);
      const changedProject = specsA.map((spec, i) => i ? spec : { ...spec, project: 'p2' });
      assert.notEqual(dA, createScopeDigest(['--related'], { related: true, test: chosen, testSpecs: changedProject, testProjects: ['p1'] }, fileDigest)!('src/x.ts'));

      // Adding a new test file must change the digest
      const added = pool.find(p => !chosen.includes(p))!;
      const dAdded = createScopeDigest(['--related'], { related: true, test: [...chosen, added], testSpecs: [...specsA, { project: 'p1', file: added }], testProjects: ['p1'] }, fileDigest)!('src/x.ts');
      assert.notEqual(dA, dAdded);

      // Removing a test file must change the digest
      const removed = chosen.slice(1);
      const dRemoved = createScopeDigest(['--related'], { related: true, test: removed, testSpecs: specsA.slice(1), testProjects: ['p1'] }, fileDigest)!('src/x.ts');
      assert.notEqual(dA, dRemoved);
    }
  });
});

describe('P2-3: pureEqualityOperand includes typeof <pure> and excludes impure typeof operands', () => {
  it('property (200 seeded runs): deduplicates ConditionalExpression for pure typeof operands and keeps it for impure ones', () => {
    const rng = mulberry32(0x25_00_03);
    const pureOperands = ['x', '(x)', 'this', '(this)', "'abc'", '42', 'true', 'null', 'typeof x', 'typeof (y)'];
    const impureOperands = ['f()', 'a.b', 'a[0]', 'a?.b', '+x', '-x', '+1n', '(a + b)', 'new Date()'];
    const types = ["'string'", "'number'", "'boolean'", "'object'", "'undefined'", "'function'"];

    for (let iter = 0; iter < 200; iter++) {
      const targetType = types[Math.floor(rng() * types.length)];
      const op = rng() > 0.5 ? '===' : '!==';
      const pureExpr = `typeof ${pureOperands[Math.floor(rng() * pureOperands.length)]} ${op} ${targetType}`;
      const impureExpr = `typeof ${impureOperands[Math.floor(rng() * impureOperands.length)]} ${op} ${targetType}`;

      const pureEdits = collectMutations(`if (${pureExpr}) work();`, 'a.ts', { targeted: true });
      assert.deepEqual(
        pureEdits.filter(m => m.name === 'equality-constant/v1').map(m => m.targeted?.pureOperands === true),
        [true, true],
        pureExpr,
      );
      assert.deepEqual(
        pureEdits.filter(m => m.name === 'ConditionalExpression').map(m => m.replacement),
        [],
        pureExpr,
      );

      const impureEdits = collectMutations(`if (${impureExpr}) work();`, 'a.ts', { targeted: true });
      assert.deepEqual(
        impureEdits.filter(m => m.name === 'equality-constant/v1').map(m => m.targeted?.pureOperands === true),
        [false, false],
        impureExpr,
      );
      assert.deepEqual(
        impureEdits.filter(m => m.name === 'ConditionalExpression').map(m => m.replacement),
        ['true', 'false'],
        impureExpr,
      );
    }
  });
});

describe('P2-5: --since --undo-changes baseline failure emits --related / --test narrowing hint', () => {
  it('suppresses timeout hints for automatic related selection and e2e undo', () => {
    const timeout = { status: 'timeout' };
    const options = { since: 'HEAD' };
    assert.deepEqual(detectTestSelectionBaselineHints(timeout, [], options, { files: 1 }), []);
    assert.equal(detectTestSelectionBaselineHints(timeout, [], options, { files: 1, wholeSuite: 'fallback' }).length, 1);
    for (const undo of [true, false]) assert.deepEqual(detectTestSelectionBaselineHints(timeout, [], { ...options, runner: 'e2e', 'undo-changes': undo }), []);
  });

  it('detectTestSelectionBaselineHints emits narrowing hint for --since even without explicit file positionals', () => {
    const failing = { status: 'failed', failedTests: [{ file: 'test/other.test.ts', name: 'unrelated', failures: ['boom'] }] };
    const [vitestHint] = detectTestSelectionBaselineHints(failing, [], { since: 'HEAD~1', 'undo-changes': true });
    assert.match(vitestHint, /--related/);
    assert.match(vitestHint, /--test <file\|glob>/);
    assert.deepEqual(detectTestSelectionBaselineHints(failing, [], { since: 'HEAD~1', 'undo-changes': true, runner: 'vitest' }), [vitestHint]);
    assert.deepEqual(detectTestSelectionBaselineHints(failing, ['src/a.ts'], {}), [vitestHint]);

    const [nodeHint] = detectTestSelectionBaselineHints(failing, [], { since: 'HEAD~1', 'undo-changes': true, runner: 'node' });
    assert.doesNotMatch(nodeHint, /--related/);
    assert.match(nodeHint, /--test <file\|glob>/);

    // Timeout, fileErrors, and OOM baseline errors under --since all get narrowing hint
    assert.deepEqual(detectTestSelectionBaselineHints({ status: 'timeout' }, [], { since: 'HEAD~1', 'undo-changes': true }), [vitestHint]);
    assert.deepEqual(detectTestSelectionBaselineHints({ status: 'error', fileErrors: [{ message: 'load failed' }] }, [], { since: 'HEAD~1', 'undo-changes': true }), [vitestHint]);
    const [oomHint] = detectTestSelectionBaselineHints(
      { status: 'error', errors: ['Worker terminated due to reaching memory limit: JS heap out of memory'] },
      [],
      { since: 'HEAD~1', 'undo-changes': true },
    );
    assert.match(oomHint, /--related/);
    assert.deepEqual(
      detectTestSelectionBaselineHints({ status: 'error', statusReason: 'JavaScript heap out of memory' }, [], { since: 'HEAD~1' }),
      [vitestHint],
    );

    // Non-narrowable config errors, missing baseline, already narrowed, or unscoped -> no hint
    assert.deepEqual(detectTestSelectionBaselineHints({ status: 'error', errors: ['config broke'] }, [], { since: 'HEAD~1' }), []);
    assert.deepEqual(detectTestSelectionBaselineHints(undefined, ['src/a.ts'], { since: 'HEAD~1' }), []);
    assert.deepEqual(detectTestSelectionBaselineHints(failing, ['!src/a.ts'], {}), []);
    assert.deepEqual(detectTestSelectionBaselineHints(failing, [], { since: 'HEAD~1', 'undo-changes': true, related: true }), []);
    assert.deepEqual(detectTestSelectionBaselineHints(failing, [], { since: 'HEAD~1', 'undo-changes': true, test: ['test/a.test.ts'] }), []);
    assert.deepEqual(detectTestSelectionBaselineHints(failing, [], {}), []);
  });

  it('analyzeUndoneChanges and analyzeUndoneChangesAsync include narrowing hint on baseline failure and render it', async () => {
    await withTempProject({
      'package.json': JSON.stringify({ name: 'p2-5-undo-hint', type: 'module' }),
      'src/a.ts': 'export const f = () => 1;\n',
    }, async root => {
      const git = (args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' });
      git(['init', '-q']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'Test']);
      git(['add', '.']);
      git(['commit', '-q', '--no-gpg-sign', '-m', 'init']);
      writeFileSync(join(root, 'src/a.ts'), 'export const f = () => 2;\n');

      const e2e = { since: 'HEAD', 'undo-changes': true, runner: 'e2e' };
      const timeout = { status: 'timeout', tests: [], errors: [], output: '' };
      for (const report of [
        analyzeUndoneChanges(root, [], e2e, { sourceTrials: () => () => timeout }),
        await analyzeUndoneChangesAsync(root, [], e2e, { sourceTrialsAsync: () => async () => timeout }),
      ]) {
        assert.equal(report.baseline?.status, 'timeout');
        assert.equal(report.baseline?.hints, undefined);
      }

      const failingBaseline = {
        status: 'failed',
        tests: [{ id: 't1', file: 'test/unrelated.test.ts', name: 'unrelated', status: 'failed', failures: ['boom'] }],
        errors: [],
        output: 'unrelated failed',
      };
      const syncReport = analyzeUndoneChanges(
        root,
        [],
        { since: 'HEAD', 'undo-changes': true },
        { sourceTrials: () => () => failingBaseline },
      );
      assert.equal(syncReport.evaluation, 'baseline_error');
      const syncHints = (syncReport.baseline?.hints as string[] | undefined) ?? [];
      assert.ok(syncHints.some(h => h.includes('--related') && h.includes('--test <file|glob>')), JSON.stringify(syncReport.baseline));
      const text = renderText(syncReport as any);
      assert.match(text, /Hint:.*--related.*--test <file\|glob>/);

      const asyncReport = await analyzeUndoneChangesAsync(
        root,
        [],
        { since: 'HEAD', 'undo-changes': true },
        { sourceTrialsAsync: () => async () => failingBaseline },
      );
      assert.equal(asyncReport.evaluation, 'baseline_error');
      const asyncHints = (asyncReport.baseline?.hints as string[] | undefined) ?? [];
      assert.ok(asyncHints.some(h => h.includes('--related') && h.includes('--test <file|glob>')), JSON.stringify(asyncReport.baseline));
    });
  });
});
