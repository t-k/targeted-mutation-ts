import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { summarizeInstrumentedRun, warnIfDecisionBinaryUnavailable } from '../src/analysis.mjs';
import { formatInstrumentedFailure, renderMarkdown, renderText } from '../src/cli-output.mjs';
import { diagnoseProject, isCompatibleTestHierarchy, matchingTest } from '../src/doctor.mjs';
import { hasDecisionBinary } from '../src/lean-replay.mjs';

const require = createRequire(import.meta.url);
const sharedNodeModules = dirname(dirname(require.resolve('vitest/package.json')));
const cliPath = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));

function runCli(args: string[], cwd?: string, env = process.env) {
  return spawnSync(process.execPath, [cliPath, ...args], { cwd, env, encoding: 'utf8' });
}

function withTempProject<T>(files: Record<string, string>, fn: (root: string) => T, { linkNodeModules = false } = {}): T {
  const root = mkdtempSync(join(tmpdir(), 'tmt-batch27-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    if (linkNodeModules) {
      symlinkSync(sharedNodeModules, join(root, 'node_modules'), 'junction');
    }
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('P1-1: instrumented recording baseline failure details and hints', () => {
  it('records failed tests, total count, and --test exclusion hint when instrumented recording fails', () => {
    const baseline = {
      tests: [
        { id: '1', project: '', file: 'test/a.test.ts', name: 'a works', status: 'passed' },
        { id: '2', project: '', file: 'test/b.test.ts', name: 'b works', status: 'passed' },
      ],
    };
    const traced = {
      status: 'failed',
      tests: [
        { id: '1', project: '', file: 'test/a.test.ts', name: 'a works', status: 'failed' },
        { id: '2', project: '', file: 'test/b.test.ts', name: 'b works', status: 'passed' },
      ],
    };
    const summary = summarizeInstrumentedRun('killed', traced, baseline, 60);
    assert.equal(summary.status, 'killed');
    assert.deepEqual(summary.failedTests, [{ file: 'test/a.test.ts', name: 'a works' }]);
    assert.equal(summary.failedTestCount, 1);
    assert.equal(
      summary.hint,
      "Instrumented recording failed in test/a.test.ts; exclude it with --related --test '!test/a.test.ts'",
    );

    for (const selection of [{ related: true }, { test: ['test/*.ts'] }]) {
      assert.match(summarizeInstrumentedRun('killed', traced, baseline, 60, selection).hint!, /with --test '!test\/a.test.ts'$/);
    }
    const passed = summarizeInstrumentedRun('survived', { status: 'passed', tests: baseline.tests }, baseline, 60);
    assert.deepEqual(passed, { status: 'passed' });

    const timedOut = summarizeInstrumentedRun('timeout', { status: 'timeout', tests: [] }, baseline, 45);
    assert.deepEqual(timedOut, { status: 'timeout', timeoutSeconds: 45 });
  });

  it('caps failedTests to 5, caps hint files to 3, and safely quotes single quotes in file names', () => {
    const failedTests = Array.from({ length: 8 }, (_, i) => ({
      id: String(i),
      project: '',
      file: i === 0 ? "test/it's.test.ts" : `test/f${i % 4}.test.ts`,
      name: `case ${i}`,
      status: 'failed',
    }));
    const summary = summarizeInstrumentedRun('killed', { status: 'failed', tests: failedTests }, { tests: failedTests.map(t => ({ ...t, status: 'passed' })) }, 60);
    assert.equal(summary.failedTests?.length, 5);
    assert.equal(summary.failedTestCount, 8);
    assert.match(summary.hint ?? '', /--test '!test\/it'\\''s\.test\.ts'/);
    assert.match(summary.hint ?? '', /\(\+2 more\)/);
    assert.match(summary.hint ?? '', /exclude them with/);

    const formatted = formatInstrumentedFailure(summary);
    assert.match(formatted ?? '', /^Instrumented recording failed \(8 tests\):/);
    assert.match(formatted ?? '', /\(\+3 more\)\.$/);

    // Edge cases for formatInstrumentedFailure
    assert.equal(formatInstrumentedFailure(undefined), null);
    assert.equal(formatInstrumentedFailure({ failedTests: [] }), null);
    assert.equal(
      formatInstrumentedFailure({ failedTests: ['test/raw.test.ts > raw case'] }),
      'Instrumented recording failed (1 test): test/raw.test.ts > raw case.',
    );
    assert.equal(
      formatInstrumentedFailure({ failedTests: [{ file: undefined, name: '' }] }),
      'Instrumented recording failed (1 test).',
    );
    assert.equal(
      formatInstrumentedFailure({ failedTests: [{ file: 'test/a.test.ts', name: 'one' }, { file: 'test/b.test.ts', name: 'two' }], failedTestCount: 1 }),
      'Instrumented recording failed (2 tests): test/a.test.ts > one; test/b.test.ts > two.',
    );
    assert.equal(
      formatInstrumentedFailure({ failedTests: [{ file: 'test/a.test.ts', name: '' }] }),
      'Instrumented recording failed (1 test): test/a.test.ts.',
    );
    assert.equal(
      formatInstrumentedFailure({ failedTests: [{ file: null, name: 'only name' }], failedTestCount: '99' as unknown as number }),
      'Instrumented recording failed (1 test): only name.',
    );
  });

  it('renders failedTests and exclusion hint in text and Markdown while sanitizing control characters', () => {
    const summary = summarizeInstrumentedRun(
      'killed',
      {
        status: 'failed',
        tests: [{
          id: '1',
          project: '',
          file: 'test/\u001b[31mred\u001b[0m\u0001.test.ts',
          name: 'breaks\ninjected\rline',
          status: 'failed',
        }],
      },
      {
        tests: [{
          id: '1',
          project: '',
          file: 'test/\u001b[31mred\u001b[0m\u0001.test.ts',
          name: 'breaks\ninjected\rline',
          status: 'passed',
        }],
      },
      60,
    );
    const report = {
      runner: 'vitest',
      evaluation: 'incomplete',
      mutants: [{ id: 'm1', status: 'unevaluated', sourceVerdict: 'survived', location: { file: 'src/a.ts', line: 1 } }],
      diagnostics: [],
      instrumented: summary,
    };
    const text = renderText(report);
    const md = renderMarkdown(report);
    for (const rendered of [text, md]) {
      assert.match(rendered, /Instrumented recording failed \(1 test\):/);
      assert.doesNotMatch(rendered, /--test|--audit|\[31m/);
      assert.ok(!rendered.includes('\u001b'), 'ANSI escape must be stripped');
      assert.ok(!rendered.includes('\u0001'), 'C0 control chars must be sanitized');
      assert.ok(!rendered.includes('injected'), 'multiline test name must not inject extra lines');
    }
    assert.match(text, /Evaluation incomplete: An edit survived source-rewrite testing but remains unevaluated\./);
    assert.match(md, /> \*\*Warning:\*\* Instrumented recording failed \(1 test\):/);
    const unsafe = '[click](url)<img>*bold*' + String.fromCharCode(96);
    const escaped = renderMarkdown({ ...report, instrumented: { failedTests: [unsafe], hint: unsafe } });
    assert.doesNotMatch(escaped, /\[click\]|<img>|\*bold\*/);
  });

  it('keeps ANSI and newline filenames out of stderr commands', () => {
    withTempProject({
      'package.json': '{"type":"module","devDependencies":{"vitest":"*"}}',
      'src/a.ts': 'export function f(n: number) { return n > 0; }',
      'test/\u001b[31mred\u001b[0m\ninjected.test.ts': "import { it, expect } from 'vitest'; it('trace', () => expect(process.env.TMT_TRACE || '').toBe(''));",
    }, root => {
      const res = runCli(['analyze', root, 'src/a.ts', '--format', 'json'], root, { ...process.env, TMT_VITEST_RECORDING: 'separate' });
      assert.match(res.stderr, /Instrumented recording failed .*test\/red/);
      assert.doesNotMatch(res.stderr, /\u001b|\[31m|injected|--test '!/);
    }, { linkNodeModules: true });
  });

  it('end-to-end: reports instrumented failure details and keeps incomplete exit code 3 safety net', () => {
    const manifest = { name: 'inst-fail', type: 'module', scripts: { test: 'vitest run' }, devDependencies: { vitest: '*' } };
    const files = {
      'package.json': JSON.stringify(manifest),
      'src/check.ts': 'export function isPositive(n: number) {\n  return n > 0;\n}\n',
      'test/keep.test.ts': "import { it, expect } from 'vitest'; import { isPositive } from '../src/check.ts'; it('positive', () => expect(isPositive(5)).toBe(true));",
      'test/check.test.ts': [
        "import { expect, it } from 'vitest';",
        "import { isPositive } from '../src/check.ts';",
        "it('checks positive', () => {",
        '  expect(isPositive(5)).toBe(true);',
        '});',
        "it('fails only when instrumented', () => {",
        "  expect(process.env.TMT_TRACE || '').toBe('');",
        '});',
        '',
      ].join('\n'),
    };
    withTempProject(files, (root) => {
      const res = runCli(['analyze', root, 'src/check.ts', '--format', 'json'], root, { ...process.env, TMT_VITEST_RECORDING: 'separate' });
      assert.equal(res.status, 3, `expected exit 3 (incomplete), got ${res.status}\nstderr: ${res.stderr}\nstdout: ${res.stdout}`);
      const report = JSON.parse(res.stdout);
      assert.equal(report.evaluation, 'incomplete');
      assert.equal(report.instrumented?.status, 'killed');
      assert.deepEqual(report.instrumented?.failedTests, [
        { file: 'test/check.test.ts', name: 'fails only when instrumented' },
      ]);
      assert.equal(report.instrumented?.failedTestCount, 1);
      const flags = report.instrumented.hint.match(/(--related) (--test) '([^']+)'/);
      assert.ok(flags, report.instrumented.hint);
      const retry = runCli(['analyze', root, 'src/check.ts', '--format', 'json', ...flags.slice(1)], root, { ...process.env, TMT_VITEST_RECORDING: 'separate' });
      assert.equal(retry.status, 2, retry.stderr + retry.stdout);
      const retried = JSON.parse(retry.stdout);
      assert.equal(retried.evaluation, 'evaluated');
      assert.equal(retried.instrumented.status, 'passed');
      assert.match(report.instrumented?.hint ?? '', /--test '!test\/check\.test\.ts'/);
      assert.match(res.stderr, /Instrumented recording failed \(1 test\): test\/check\.test\.ts > fails only when instrumented/);
      assert.match(res.stderr, /--test '!test\/check\.test\.ts'/);
    }, { linkNodeModules: true });
  });
});

describe('P2-1: doctor excludes benchmarks, prevents cross-hierarchy test mismatches, and guides workspace root runs', () => {
  const source = 'export function parseDate(n: number) { return n >= 10 && n <= 20; }\n';
  const vitestManifest = { name: 'zod-like', type: 'module', scripts: { test: 'vitest run' }, devDependencies: { vitest: '*' } };
  const fillerTests = Object.fromEntries(
    Array.from({ length: 21 }, (_, i) => [`packages/zod/src/v4/classic/tests/t${i}.test.ts`, "import { it } from 'vitest';\nit('ok', () => {});\n"]),
  );

  it('excludes benchmarks/ and bench/ from recommended sources and does not pair v3 with v4 tests', () => {
    withTempProject({
      'package.json': JSON.stringify(vitestManifest),
      'packages/zod/src/v3/benchmarks/datetime.ts': source,
      'packages/zod/src/v3/bench/other.ts': source,
      'packages/zod/src/v4/__benchmarks__/datetime.ts': source,
      'packages/zod/src/v4/benchmark/datetime.ts': source,
      'packages/zod/src/v4/classic/datetime.ts': source,
      'packages/zod/src/v4/classic/tests/datetime.test.ts': "import { it } from 'vitest';\nit('ok', () => {});\n",
      ...fillerTests,
    }, (root) => {
      const report = diagnoseProject(root);
      assert.match(report.recommended.command, /packages\/zod\/src\/v4\/classic\/datetime\.ts/);
      assert.doesNotMatch(report.recommended.command, /benchmarks|bench/);
      assert.match(report.recommended.reason, /packages\/zod\/src\/v4\/classic\/tests\/datetime\.test\.ts/);
    }, { linkNodeModules: true });
  });

  it('does not match cross-version or cross-package tests by filename alone, but honors direct imports', () => {
    const priority = new Map<string, number>();
    for (const [src, test] of [
      ['src/date.ts', 'src/__tests__/date.test.ts'], ['src/utils/date.ts', 'src/tests/utils/date.test.ts'],
      ['app/utils/date.ts', 'test/date.test.ts'], ['server/date.ts', 'test/server/date.test.ts'], ['app/page.tsx', 'e2e/page.spec.ts'],
    ]) assert.equal(matchingTest(src, [test], priority), test);
    for (const [src, test] of [
      ['src/domain/v3/foo.ts', 'test/domain/v4/foo.test.ts'], ['src/v3/foo.ts', 'test/unit/v4/foo.test.ts'],
      ['src/foo.ts', 'src/v4/tests/foo.test.ts'], ['foo.ts', 'packages/b/test/foo.test.ts'],
    ]) assert.equal(matchingTest(src, [test], priority), undefined);
    assert.equal(
      matchingTest('packages/zod/src/v3/benchmarks/datetime.ts', ['packages/zod/src/v4/classic/tests/datetime.test.ts'], priority),
      undefined,
    );
    assert.equal(
      matchingTest('packages/zod/src/v3/datetime.ts', ['packages/zod/src/v4/classic/tests/datetime.test.ts'], priority),
      undefined,
    );
    assert.equal(
      matchingTest('packages/pkg-a/src/utils.ts', ['packages/pkg-b/test/utils.test.ts'], priority),
      undefined,
    );
    assert.equal(
      matchingTest('packages/zod/src/v4/classic/datetime.ts', ['packages/zod/src/v4/classic/tests/datetime.test.ts'], priority),
      'packages/zod/src/v4/classic/tests/datetime.test.ts',
    );
    withTempProject({
      'packages/zod/src/v3/datetime.ts': source,
      'packages/zod/src/v4/classic/tests/datetime.test.ts': "import { parseDate } from '../../../v3/datetime.ts';\nexport { parseDate };\n",
      'packages/zod/src/v3/tests/datetime.test.ts': "import { it } from 'vitest';\nit('unrelated', () => {});\n",
    }, (root) => {
      // Direct import wins even over a compatible non-importing test and even across versions
      assert.equal(
        matchingTest(
          'packages/zod/src/v3/datetime.ts',
          ['packages/zod/src/v3/tests/datetime.test.ts', 'packages/zod/src/v4/classic/tests/datetime.test.ts'],
          priority,
          root,
        ),
        'packages/zod/src/v4/classic/tests/datetime.test.ts',
      );
    });
    // Deeper shared path wins among compatible candidates; co-located, unit subdir, and Playwright priority work
    assert.equal(
      matchingTest(
        'packages/a/src/sub/foo.ts',
        ['packages/a/test/foo.test.ts', 'packages/a/src/sub/foo.test.ts'],
        priority,
      ),
      'packages/a/src/sub/foo.test.ts',
    );
    assert.equal(isCompatibleTestHierarchy('src/v4/foo.ts', 'test/v4/foo.test.ts', false), true);
    assert.equal(isCompatibleTestHierarchy('src/v4/foo.ts', 'test/v3/foo.test.ts', false), false);
    assert.equal(isCompatibleTestHierarchy('src/v4/foo.ts', 'test/unit/foo.test.ts', false), true);
    assert.equal(isCompatibleTestHierarchy('src/v4/foo.ts', 'test/foo.test.ts', false), true);
    assert.equal(isCompatibleTestHierarchy('src/foo.ts', 'src/foo.test.ts', false), true);
    const pwPriority = new Map<string, number>([['e2e/foo-test.ts', 3], ['other/foo.spec.ts', 1]]);
    assert.equal(
      matchingTest('src/foo.ts', ['other/foo.spec.ts', 'e2e/foo-test.ts'], pwPriority),
      'e2e/foo-test.ts',
    );
  });

  it('guides workspace-root execution when tsconfig-outside-root is detected in a monorepo', () => {
    for (const config of [true, false]) {
      withTempProject({
        ...(config ? { 'packages/zod/vitest.config.ts': 'export default {}' } : {}),
        'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
        'tsconfig.base.json': '{"compilerOptions":{"strict":true}}',
        'packages/zod/package.json': JSON.stringify(vitestManifest),
        'packages/zod/tsconfig.json': '{"extends":"../../tsconfig.base.json"}',
        'packages/zod/src/age.ts': source,
        'packages/zod/test/age.test.ts': "import { it } from 'vitest';\nit('ok', () => {});\n",
      }, (root) => {
        symlinkSync(sharedNodeModules, join(root, 'packages/zod/node_modules'), 'junction');
        const pkgDir = join(root, 'packages/zod');
        const negative = diagnoseProject(pkgDir, [], { testArguments: ['!test/skip.test.ts'] });
        assert.match(negative.recommended.command, /--related .*--test '!packages\/zod\/test\/skip.test.ts'/);
        for (const projectArgument of ['.', './packages/zod', 'packages/zod/', pkgDir]) {
          for (const exclude of [true, false]) {
            const test = exclude ? ['test/*.test.ts', '!test/skip.test.ts'] : [];
            const report = diagnoseProject(pkgDir, [], { projectArgument, test, 'copy-include': ['test'] });
            assert.match(report.warnings.find(w => w.code === 'tsconfig-outside-root')?.suggestion ?? '', /workspace root/);
            assert.match(report.recommended.reason, /Run from the workspace root/);
            const cmd = report.recommended.command;
            assert.match(cmd, /^npx targeted-mutation analyze \. packages\/zod\b/);
            assert.match(cmd, /--copy-include packages\/zod\/test/);
            assert.equal(cmd.includes('--config packages/zod/vitest.config.ts'), config);
            assert.equal(cmd.includes("--test '!packages/zod/test/skip.test.ts'"), exclude);
          }
        }
      });
    }
  });
});

describe('P2-4: --deterministic warns once when Lean decision binary is unavailable', () => {
  it('warns exactly once per options object (including shallow spreads) only when deterministic and binary missing', () => {
    const messages: string[] = [];
    const write = (m: string) => { messages.push(m); };
    const opts = { deterministic: true, runner: 'vitest' };

    assert.equal(warnIfDecisionBinaryUnavailable(opts, () => false, write), true);
    assert.equal(warnIfDecisionBinaryUnavailable(opts, () => false, write), false);
    assert.equal(warnIfDecisionBinaryUnavailable({ ...opts }, () => false, write), false);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /--deterministic/);
    assert.match(messages[0], /tmt-decide/);
    assert.doesNotMatch(messages[0], /all trials/);

    // No warning when binary is available
    assert.equal(warnIfDecisionBinaryUnavailable({ deterministic: true, runner: 'vitest' }, () => true, write), false);
    // No warning when --deterministic is not set
    assert.equal(warnIfDecisionBinaryUnavailable({ deterministic: false, runner: 'vitest' }, () => false, write), false);
    assert.equal(warnIfDecisionBinaryUnavailable({ runner: 'vitest' }, () => false, write), false);
    // No duplicate warning for node/e2e runners
    assert.equal(warnIfDecisionBinaryUnavailable({ deterministic: true, runner: 'node' }, () => false, write), false);
    assert.equal(warnIfDecisionBinaryUnavailable({ deterministic: true, runner: 'e2e' }, () => false, write), false);
    assert.equal(messages.length, 1);
    assert.equal(typeof hasDecisionBinary(), 'boolean');
  });
});

describe('P2-5: --witnesses --list returns clear error with exit code 1', () => {
  it('rejects --witnesses combined with --list', () => {
    withTempProject({
      'package.json': JSON.stringify({ name: 'w-list', type: 'module' }),
      'src/a.ts': 'export function f(x: number) { return x > 1; }\n',
    }, (root) => {
      const res = runCli(['analyze', root, 'src/a.ts', '--witnesses', '--list'], root);
      assert.equal(res.status, 1);
      assert.match(res.stderr, /--list cannot be used with --witnesses/);
    });
  });
});

describe('Seeded PRNG Property-Based Tests (200 iterations)', () => {
  it('PBT: matchingTest and isCompatibleTestHierarchy never cross-match distinct packages/versions and always match same hierarchy', () => {
    const rng = mulberry32(0x2700_BEEF);
    const stems = ['datetime', 'schema', 'parser', 'coerce', 'error', 'union', 'object', 'string'];
    const pkgs = ['zod', 'core', 'mini', 'locales', 'classic', 'utils'];
    const versions = ['v2', 'v3', 'v4', 'v5'];
    const testDirs = ['test', 'tests', '__tests__'];
    const exts = ['.test.ts', '.spec.ts'];
    const priority = new Map<string, number>();

    for (let iter = 0; iter < 200; iter++) {
      const stem = stems[Math.floor(rng() * stems.length)];
      const pkgA = pkgs[Math.floor(rng() * pkgs.length)];
      let pkgB = pkgs[Math.floor(rng() * pkgs.length)];
      if (pkgB === pkgA) pkgB = pkgs[(pkgs.indexOf(pkgA) + 1) % pkgs.length];
      const verA = versions[Math.floor(rng() * versions.length)];
      let verB = versions[Math.floor(rng() * versions.length)];
      if (verB === verA) verB = versions[(versions.indexOf(verA) + 1) % versions.length];
      const tDir = testDirs[Math.floor(rng() * testDirs.length)];
      const ext = exts[Math.floor(rng() * exts.length)];

      assert.equal(matchingTest(`app/utils/${stem}.ts`, [`${tDir}/${stem}${ext}`], priority), `${tDir}/${stem}${ext}`);
      assert.equal(matchingTest(`src/domain/${verA}/${stem}.ts`, [`${tDir}/unit/${verB}/${stem}${ext}`], priority), undefined);
      // Cross-package must not match
      const srcCrossPkg = `packages/${pkgA}/src/${stem}.ts`;
      const testCrossPkg = `packages/${pkgB}/${tDir}/${stem}${ext}`;
      assert.equal(isCompatibleTestHierarchy(srcCrossPkg, testCrossPkg, false), false, `iter ${iter}: ${srcCrossPkg} vs ${testCrossPkg}`);
      assert.equal(matchingTest(srcCrossPkg, [testCrossPkg], priority), undefined, `iter ${iter}`);

      // Cross-version within same package must not match
      const srcCrossVer = `packages/${pkgA}/src/${verA}/${stem}.ts`;
      const testCrossVer = `packages/${pkgA}/src/${verB}/${tDir}/${stem}${ext}`;
      assert.equal(isCompatibleTestHierarchy(srcCrossVer, testCrossVer, false), false, `iter ${iter}: ${srcCrossVer} vs ${testCrossVer}`);
      assert.equal(matchingTest(srcCrossVer, [testCrossVer], priority), undefined, `iter ${iter}`);

      // Same package & version must match, even when a cross-version distractor is also present
      const testSameVer = `packages/${pkgA}/src/${verA}/${tDir}/${stem}${ext}`;
      assert.equal(isCompatibleTestHierarchy(srcCrossVer, testSameVer, false), true, `iter ${iter}`);
      assert.equal(matchingTest(srcCrossVer, [testCrossVer, testSameVer], priority), testSameVer, `iter ${iter}`);
    }
  });

  it('PBT: instrumented failure summary and text/Markdown renderers bound counts and strip all control characters', () => {
    const rng = mulberry32(0x2700_CAFE);
    const controls = ['', '\u001b[31m', '\u001b[0m', '\u0007', '\u0008', '\u001f', '\r', '\n'];
    const rawControlRe = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

    for (let iter = 0; iter < 200; iter++) {
      const count = 1 + Math.floor(rng() * 20);
      const tests = Array.from({ length: count }, (_, idx) => {
        const c1 = controls[Math.floor(rng() * controls.length)];
        const c2 = controls[Math.floor(rng() * controls.length)];
        return {
          id: `t-${idx}`,
          project: '',
          file: `test/file_${idx % 6}${c1}.test.ts`,
          name: `case_${idx}${c2}_tail`,
          status: 'failed',
        };
      });
      const baseline = { tests: tests.map(t => ({ ...t, status: 'passed' })) };
      const summary = summarizeInstrumentedRun('killed', { status: 'failed', tests }, baseline, 60);

      assert.equal(summary.status, 'killed');
      assert.equal(summary.failedTests?.length, Math.min(count, 5));
      assert.equal(summary.failedTestCount, count);
      assert.equal(summary.hint?.includes("--test '!"), tests.some(t => !/[\p{Cc}]/u.test(t.file)));

      const formatted = formatInstrumentedFailure(summary);
      assert.ok(formatted);
      if (count > 5) {
        assert.ok(formatted.includes(`(+${count - 5} more)`), `iter ${iter}: ${formatted}`);
      } else {
        assert.ok(!formatted.includes('more)'), `iter ${iter}: ${formatted}`);
      }

      const report = { runner: 'vitest', evaluation: 'incomplete', mutants: [], diagnostics: [], instrumented: summary };
      const text = renderText(report);
      const md = renderMarkdown(report);
      assert.equal(rawControlRe.test(text), false, `iter ${iter}: raw control in text`);
      assert.equal(rawControlRe.test(md), false, `iter ${iter}: raw control in md`);
    }
  });
});
