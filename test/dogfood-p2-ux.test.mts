import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatInitialEta } from '../src/cli-output.mjs';
import { resolveExplainTarget } from '../src/explain.mjs';
import { analyzeOperators } from '../src/operator-analysis.mjs';
import {
  detectTestSelectionBaselineHints,
  mergeProjectConfig,
  missingVitestHint,
  validateAndExpandInputs,
} from '../src/project-config.mjs';
import { selectScope } from '../src/scope.mjs';
import { reachedTestsMs } from '../src/standard-plan.mjs';

const cliPath = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));

function withProject<T>(files: Record<string, string>, run: (root: string) => T): T {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-dogfood-p2-')));
  try {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function cli(args: string[], cwd?: string) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', timeout: 120_000, ...(cwd ? { cwd } : {}) });
}

const posix = (files: string[] | undefined) => (files ?? []).map(file => file.replaceAll('\\', '/')).sort();

describe('O-1: a baseline whose tests fail does not run the whole suite a second time', () => {
  const failed = { file: 'a.test.ts', name: 'fails', failures: ['expected 1 to be 2'] };
  const noSites = { schemaVersion: 1, runner: 'vitest', extraction: [{ file: 'a.ts', path: 'fast' }], mutants: [], diagnostics: [], evaluation: 'no_sites' };
  const passedFocus = { ...noSites, evaluation: 'evaluated', baseline: { status: 'passed', tests: 1 } };
  const sessionWith = (baseline: object) => ({ schemaVersion: 1, runner: 'vitest', extraction: [], mutants: [], diagnostics: [], evaluation: 'baseline_error', baseline });

  async function run(focused: any, baseline: object, plain: object = { status: 'failed', tests: [{ ...failed, id: 't', status: 'failed' }] }, options: object = {}) {
    const calls: Array<string | string[]> = [];
    const report: any = await analyzeOperators('.', [], { mutators: 'targeted', ...options }, {
      runPlainTests: async (_project: string, testFiles: string[]) => { calls.push(testFiles); return plain; },
      analyze: () => { calls.push('rewrite'); return { ...noSites, evaluation: 'evaluated' }; },
      prepareAnalysis: () => focused.evaluation === 'no_sites'
        ? { report: focused }
        : { report: focused, trials: [], baseline: { status: 'passed', tests: [{ id: 't', status: 'passed' }] } },
      completeAnalysis: (prepared: any) => prepared.report,
      analyzeConventional: async () => sessionWith(baseline),
    } as any);
    return { calls, report };
  }

  it('runs only the failed files again, and reports the tests that fail there too', async () => {
    const workerOnly = { ...failed, file: 'b.test.ts', name: 'worker only' };
    const { calls, report } = await run(noSites, { status: 'error', errors: [], output: 'x', failedTests: [failed, workerOnly, failed] });
    assert.deepEqual(calls, [['a.test.ts', 'b.test.ts']]);
    assert.equal(report.evaluation, 'baseline_error');
    assert.equal(report.baseline.status, 'failed');
    assert.deepEqual(report.baseline.failedTests, [failed]);
    assert.deepEqual(report.extraction, noSites.extraction);
    assert.equal(report.mutators, 'targeted');
  });

  it('still falls back when the session could not run the suite, or fails a suite that passes outside it', async () => {
    const cases: Array<[string, any, object]> = [
      ['unsupported version', noSites, { status: 'error', output: 'The Vitest session requires Vitest 4, found 3.2.4' }],
      ['nothing collected', noSites, { status: 'error', errors: ['No tests were collected.'], failedTests: [] }],
      ['worker-only restriction', noSites, { status: 'error', failedTests: [{ ...failed, failures: ['TypeError: process.chdir() is not supported in workers'] }] }],
      ['worker-only restriction beside another failure', noSites, { status: 'error', failedTests: [failed, { ...failed, failures: ['x', 'process.chdir() is not supported in workers'] }] }],
      ['plain baseline passed', passedFocus, { status: 'error', failedTests: [failed] }],
      ['no file to run again', noSites, { status: 'error', failedTests: [{ ...failed, file: undefined }] }],
    ];
    for (const [label, focused, baseline] of cases) {
      const { calls, report } = await run(focused, baseline);
      assert.deepEqual(calls, ['rewrite'], label);
      assert.equal(report.operatorExecution, 'source-rewrite', label);
    }
  });

  it('falls back when the failed files pass outside the session, or that run settles nothing', async () => {
    const session = { status: 'error', failedTests: [failed] };
    for (const plain of [{ status: 'passed', tests: [{ id: 't', status: 'passed' }] }, { status: 'error', output: 'Vitest test selection mismatch' }]) {
      const { calls, report } = await run(noSites, session, plain);
      assert.deepEqual(calls, [['a.test.ts'], 'rewrite'], plain.status);
      assert.equal(report.operatorExecution, 'source-rewrite');
    }
    // A run that timed out would do so again; the failures of the session are all there is to report.
    const { calls, report } = await run(noSites, session, { status: 'timeout' });
    assert.deepEqual(calls, [['a.test.ts']]);
    assert.deepEqual([report.evaluation, report.baseline.failedTests], ['baseline_error', [failed]]);
    // An unhandled error beside a failed test.
    assert.deepEqual((await run(noSites, session, { status: 'error', tests: [{ ...failed, status: 'failed' }], errors: ['x'] })).calls, [['a.test.ts']]);
  });

  const labelSource = 'export const label = (name?: string) => name ?? "anon";\n';
  const labelTest = 'import { appendFileSync } from "node:fs"; import { expect, it } from "vitest"; import { label } from "./subject";\n' +
    'it("labels", () => { appendFileSync(process.env.TMT_TEST_COUNTER!, "label\\n"); expect(label()).toBe("anon"); expect(label("")).toBe(""); });\n';
  const forksOnly: Array<[string, string]> = [
    ['the main thread', 'import { isMainThread } from "node:worker_threads"; import { expect, it } from "vitest";\nit("main", () => { expect(isMainThread).toBe(true); });\n'],
    ['process.env.TZ', 'import { expect, it } from "vitest";\nit("zones", () => { for (const [zone, hour] of [["Asia/Tokyo", 9], ["America/New_York", 19]] as const) { process.env.TZ = zone; expect(new Date(0).getHours()).toBe(hour); } });\n'],
  ];
  for (const [name, source] of forksOnly) {
    it(`completes a suite that needs ${name}, which worker threads do not give it`, { skip: process.platform === 'win32' }, () => withProject({
      'subject.ts': labelSource, 'subject.test.ts': labelTest, 'forks.test.ts': source,
      'vitest.config.ts': 'import { defineConfig } from "vitest/config"; export default defineConfig({ test: { pool: "forks" } });\n',
    }, root => {
      const result = spawnSync(process.execPath, [cliPath, 'analyze', root, 'subject.ts', '--format', 'json'], {
        encoding: 'utf8', timeout: 120_000, env: { ...process.env, TMT_TEST_COUNTER: join(root, 'counter.log') },
      });
      assert.equal(result.status, 0, result.stderr + result.stdout);
      const report = JSON.parse(result.stdout);
      assert.equal(report.evaluation, 'evaluated');
      assert.equal(report.operatorExecution, 'source-rewrite');
      assert.ok(report.mutants.length >= 1);
      assert.ok(report.mutants.every((mutant: any) => mutant.status === 'killed'), result.stdout);
    }));
  }

  it('runs a failing Vitest file once more from the CLI, and the other files only once', () => withProject({
    'subject.ts': labelSource,
    'other.test.ts': labelTest,
    'subject.test.ts': [
      'import { appendFileSync } from "node:fs";',
      'import { expect, it } from "vitest";',
      'import { label } from "./subject";',
      'it("fails", () => { appendFileSync(process.env.TMT_TEST_COUNTER!, "fails\\n"); expect(label()).toBe("nobody"); });',
      '',
    ].join('\n'),
  }, root => {
    const counter = join(root, 'counter.log');
    const result = spawnSync(process.execPath, [cliPath, 'analyze', root, 'subject.ts', '--format', 'json'], {
      encoding: 'utf8', timeout: 120_000, env: { ...process.env, TMT_TEST_COUNTER: counter },
    });
    assert.equal(result.status, 1, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.evaluation, 'baseline_error');
    assert.deepEqual(report.baseline.failedTests.map((entry: any) => entry.name), ['fails']);
    assert.ok(existsSync(counter));
    const runs = readFileSync(counter, 'utf8').trim().split('\n');
    // The session baseline runs with bail: 1, so other.test.ts may run once or be skipped when subject.test.ts fails first,
    // but it must never be re-run by the plain CLI fallback.
    assert.equal(runs.filter(name => name === 'fails').length, 2, JSON.stringify(runs));
    assert.ok(runs.filter(name => name === 'label').length <= 1, JSON.stringify(runs));
    assert.ok(runs.every(name => name === 'fails' || name === 'label'), JSON.stringify(runs));
    // O-2: the failure of a run with a named source file points at the narrower selections.
    assert.ok(report.baseline.hints.some((hint: string) => /--related/.test(hint) && /--test/.test(hint)), JSON.stringify(report.baseline.hints));
  }));
});

describe('O-2: first-run guidance', () => {
  const failing: any = { status: 'failed', failedTests: [{ file: 'a.test.ts', name: 'x' }] };

  it('suggests a test selection only when it can help', () => {
    const [vitest] = detectTestSelectionBaselineHints(failing, ['src/a.ts'], {});
    assert.match(vitest, /--related/);
    assert.match(vitest, /--test <file\|glob>/);
    assert.deepEqual(detectTestSelectionBaselineHints(failing, ['src/a.ts'], { runner: 'vitest' }), [vitest]);
    assert.deepEqual(detectTestSelectionBaselineHints(failing, ['src/a!b.ts'], {}), [vitest]);
    assert.deepEqual(detectTestSelectionBaselineHints(undefined, ['src/a.ts'], {}), []);
    const [node] = detectTestSelectionBaselineHints(failing, ['src/a.ts'], { runner: 'node' });
    assert.doesNotMatch(node, /--related/);
    assert.match(node, /--test <file\|glob>/);
    assert.equal(detectTestSelectionBaselineHints({ status: 'timeout' }, ['src/a.ts'], {}).length, 1);
    assert.equal(detectTestSelectionBaselineHints({ status: 'error', fileErrors: [{ message: 'x' }] }, ['src/a.ts'], {}).length, 1);

    assert.deepEqual(detectTestSelectionBaselineHints(failing, [], {}), []);
    assert.deepEqual(detectTestSelectionBaselineHints(failing, ['!src/a.ts'], {}), []);
    assert.deepEqual(detectTestSelectionBaselineHints(failing, ['src/a.ts'], { related: true }), []);
    assert.deepEqual(detectTestSelectionBaselineHints(failing, ['src/a.ts'], { test: ['a.test.ts'] }), []);
    assert.deepEqual(detectTestSelectionBaselineHints({ status: 'error', errors: ['config broke'] }, ['src/a.ts'], {}), []);
  });

  it('recognises node:test and borp scripts and nothing that merely looks like them', () => {
    const hintFor = (script: unknown) => withProject({ 'package.json': JSON.stringify({ scripts: { unit: script } }) }, root => missingVitestHint(root));
    for (const script of ['node --test', 'node --import tsx --test test/*.ts', 'c8 node --test --test-reporter=spec', 'npm run build && node --test', 'borp', 'c8 borp --coverage', 'npx borp']) {
      assert.match(hintFor(script) ?? '', /--runner node/, script);
    }
    for (const script of ['jest', 'node build.js && jest --test', 'node --test-reporter=spec run.js', 'borped', 'mocha', 7]) {
      assert.equal(hintFor(script), undefined, String(script));
    }
    const scripts = JSON.stringify({ scripts: { build: 'tsc', unit: 'node --test', all: 'borp' } });
    assert.match(withProject({ 'package.json': scripts }, root => missingVitestHint(root)) ?? '', /^The "unit" script/);
    for (const manifest of ['{}', '{"scripts":null}', '{"scripts":"node --test"}']) {
      assert.equal(withProject({ 'package.json': manifest }, root => missingVitestHint(root)), undefined, manifest);
    }
    assert.equal(withProject({ 'README.md': '' }, root => missingVitestHint(root)), undefined);
    assert.equal(withProject({ 'package.json': '{ broken' }, root => missingVitestHint(root)), undefined);
  });

  it('adds the runner to the missing-Vitest error of the CLI', () => {
    const files = (script: string) => ({
      'package.json': JSON.stringify({ name: 'app', type: 'module', scripts: { test: script } }),
      'node_modules/.keep': '',
      'src/a.mjs': 'export const a = x => x > 1;\n',
      'test/a.test.mjs': 'import test from "node:test"; test("ok", () => {});\n',
    });
    withProject(files('node --test'), root => {
      for (const extra of [[], ['--related']]) {
        const result = cli(['analyze', root, 'src/a.mjs', ...extra]);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /Install Vitest in the project/);
        assert.match(result.stderr.split("\n")[0], /--runner node/);
      }
    });
    withProject(files('jest'), root => {
      const result = cli(['analyze', root, 'src/a.mjs']);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Install Vitest in the project/);
      assert.doesNotMatch(result.stderr, /--runner node/);
    });
  });
});

describe('O-3: the initial estimate follows the tests the edits reach', () => {
  it('adds the reached test time to one suite run instead of repeating the suite per edit', () => {
    // 47 edits against a 60 s suite, each reached by 100 ms of tests.
    assert.equal(formatInitialEta(60_000, 47, 1), ' (est. ~47m)');
    assert.equal(formatInitialEta(60_000, 47, 1, 4_700), ' (est. ~1m 5s)');
    assert.equal(formatInitialEta(60_000, 47, 4, 40_000), ' (est. ~1m 10s with 4 workers)');
  });

  it('never exceeds the whole-suite estimate and ignores an unusable measurement', () => {
    assert.equal(formatInitialEta(10_000, 3, 1, 900_000), formatInitialEta(10_000, 3, 1));
    assert.equal(formatInitialEta(10_000, 1, 1, 5_000), formatInitialEta(10_000, 1, 1));
    for (const unusable of [undefined, Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      assert.equal(formatInitialEta(10_000, 3, 2, unusable), formatInitialEta(10_000, 3, 2));
    }
  });

  it('sums the time of the covering tests, and of every test for an edit made while a file loads', () => {
    const durations = new Map([['a', 10], ['b', 20], ['c', 400]]);
    const plan = (covered: string[], everyTest = false) => ({ covered, everyTest });
    assert.equal(reachedTestsMs([plan(['a']), plan(['a', 'b'])], durations), 40);
    assert.equal(reachedTestsMs([plan(['a'], true)], durations), 430);
    assert.equal(reachedTestsMs([plan(['missing'])], durations), 0);
    assert.equal(reachedTestsMs([], durations), 0);
  });

  it('stays below the whole-suite estimate in a Vitest run with many unrelated slow test files', () => {
    const files: Record<string, string> = {
      'subject.ts': 'export const f = (a: number, b: number) => (a > 1 && b > 2) || (a > 3 && b > 4) || (a > 5 && b > 6);\n',
      'subject.test.ts': 'import { expect, it } from "vitest"; import { f } from "./subject"; it("f", () => { expect(f(2, 3)).toBe(true); expect(f(0, 0)).toBe(false); });\n',
    };
    for (let i = 0; i < 4; i++) {
      files[`slow${i}.test.ts`] = 'import { it } from "vitest"; it("slow", async () => { await new Promise(done => setTimeout(done, 700)); });\n';
    }
    withProject(files, root => {
      const result = cli(['analyze', root, 'subject.ts', '--mutators', 'full', '--concurrency', '1', '--progress', '--format', 'json']);
      assert.equal(result.status, 2, result.stderr);
      const line = /Baseline passed \(\d+ tests, ([\d.]+)s\)\. Running (\d+) mutant\(s\) \(est\. (?:~(\d+)s|<1s)\)/.exec(result.stderr);
      assert.ok(line, result.stderr);
      const [, baselineSeconds, count, estimate = '0'] = line;
      assert.ok(Number(count) >= 10, line[0]);
      assert.ok(Number(estimate) <= Number(baselineSeconds) * 2, line[0]);
    });
  });
});

describe('O-4: test files are not mutated', () => {
  const layout = {
    'package.json': '{}',
    'src/a.ts': 'export const a = 1 < 2;\n',
    'src/a.test.ts': '', 'src/a.spec.ts': '',
    'src/a.test-d.ts': '', 'src/a.spec-d.tsx': '',
    'src/checks.ts': 'export const check = 1 < 2;\n',
    'src/commands/test/run.ts': 'export const run = 1 < 2;\n',
    'src/__tests__/helper.ts': 'export const h = 1 < 2;\n',
    'tests/foo.ts': 'export const foo = 1 < 2;\n',
    'test/setup.ts': 'export const setup = 1 < 2;\n',
    'packages/web/package.json': '{}',
    'packages/web/src/b.ts': 'export const b = 1 < 2;\n',
    'packages/web/tests/util.ts': 'export const util = 1 < 2;\n',
  };
  const sources = ['packages/web/src/b.ts', 'src/a.ts', 'src/checks.ts', 'src/commands/test/run.ts'];

  it('leaves them out of project discovery, directories and globs', () => withProject(layout, root => {
    assert.deepEqual(posix(selectScope(root, []).map(entry => entry.file)), sources);
    assert.deepEqual(posix(validateAndExpandInputs(root, ['src']).files), sources.filter(file => file.startsWith('src/')));
    assert.deepEqual(posix(validateAndExpandInputs(root, ['src/**/*.ts']).files), sources.filter(file => file.startsWith('src/')));
    for (const directory of ['tests', './tests', join(root, 'tests'), 'src/__tests__']) {
      assert.throws(() => validateAndExpandInputs(root, [directory]), new RegExp(`matched only test files: ${directory.replaceAll('\\', '\\\\')} `), directory);
    }
    // As with a glob, another entry that selects something does not hide the one that selects nothing.
    assert.throws(() => validateAndExpandInputs(root, ['src', 'tests']), /matched only test files: tests /);
    assert.throws(() => validateAndExpandInputs(root, ['src/commands'], { test: ['src/commands/test/run.ts'] }), /matched only test files: src\/commands /);
    // A directory without any source file is still an empty scope.
    mkdirSync(join(root, 'empty'));
    assert.equal(validateAndExpandInputs(root, ['empty']).emptyScope, true);
    assert.throws(() => validateAndExpandInputs(root, ['tests/**/*.ts']), /matched only test files: tests\/\*\*\/\*\.ts/);
  }));

  it('judges test directories from the project root, with or without a package.json', () => {
    withProject({ 'src/a.ts': '', 'tests/foo.ts': '', 'src/tests/b.ts': '' }, root => {
      assert.deepEqual(posix(selectScope(root, []).map(entry => entry.file)), ['src/a.ts', 'src/tests/b.ts']);
      assert.deepEqual(posix(validateAndExpandInputs(root, ['**/*.ts']).files), ['src/a.ts', 'src/tests/b.ts']);
    });
    // The project itself is called `tests` in its repository: that says nothing about the files in it.
    withProject({ 'package.json': '{}', 'tests/a.ts': '', 'tests/lib/b.ts': '' }, repository => {
      assert.deepEqual(posix(selectScope(join(repository, 'tests'), []).map(entry => entry.file)), ['a.ts', 'lib/b.ts']);
    });
  });

  it('leaves files given with --test out, but keeps a source file named exactly', () => withProject(layout, root => {
    const test = ['src/checks.ts'];
    assert.deepEqual(posix(selectScope(root, [], { test }).map(entry => entry.file)), sources.filter(file => file !== 'src/checks.ts'));
    assert.deepEqual(posix(selectScope(root, [], { test: ['./src/checks.ts'] }).map(entry => entry.file)), sources.filter(file => file !== 'src/checks.ts'));
    assert.deepEqual(posix(validateAndExpandInputs(root, ['src/*.ts'], { test }).files), ['src/a.ts']);
    assert.deepEqual(posix(validateAndExpandInputs(root, ['src'], { test }).files), ['src/a.ts', 'src/commands/test/run.ts']);
    // In-source tests: the same file is both the source and the test.
    assert.deepEqual(posix(validateAndExpandInputs(root, ['src/checks.ts'], { test }).files), ['src/checks.ts']);
    assert.deepEqual(posix(validateAndExpandInputs(root, ['tests/foo.ts']).files), ['tests/foo.ts']);
  }));

  it('refuses a directory of test files from the CLI with the message for a glob', () => withProject(layout, root => {
    for (const entry of ['test', 'test/*.ts']) {
      const result = cli(['analyze', '.', entry, '--list'], root);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stderr, /matched only test files: test.* \(name a file exactly to analyze it\)/);
    }
  }));

  it('lists no candidate in a test file from the CLI', () => withProject(layout, root => {
    const result = cli(['analyze', root, '--list', '--test', 'src/checks.ts', '--format', 'json']);
    assert.equal(result.status, 0, result.stderr);
    const listed = new Set<string>(JSON.parse(result.stdout).mutants.map((mutant: any) => mutant.location.file));
    assert.deepEqual(posix([...listed]), sources.filter(file => file !== 'src/checks.ts'));
  }));
});

describe("O-5: --test '!pattern' leaves test files out", () => {
  const layout = {
    'package.json': '{}',
    'src/a.ts': '',
    'tests/a.test.ts': '', 'tests/skip.test.ts': '', 'tests/slow/b.test.ts': '',
  };
  const select = (root: string, test: string[], extra = {}) => validateAndExpandInputs(root, [], { test, ...extra });

  it('applies exclusions to globs and files in any order', () => withProject(layout, root => {
    assert.deepEqual(posix(select(root, ['tests/*.test.ts', '!tests/skip.test.ts']).tests), ['tests/a.test.ts']);
    assert.deepEqual(posix(select(root, ['!tests/skip.test.ts', 'tests/*.test.ts']).tests), ['tests/a.test.ts']);
    assert.deepEqual(posix(select(root, ['tests/**/*.test.ts', '!tests/slow']).tests), ['tests/a.test.ts', 'tests/skip.test.ts']);
    assert.deepEqual(posix(select(root, ['tests/**/*.test.ts', '!**/skip.*']).tests), ['tests/a.test.ts', 'tests/slow/b.test.ts']);
    assert.deepEqual(select(root, ['./tests/a.test.ts', join(root, 'tests/skip.test.ts'), '!tests/skip.test.ts']).tests, ['./tests/a.test.ts']);
  }));

  it('refuses selections that exclusions cannot narrow', () => withProject(layout, root => {
    assert.throws(() => select(root, ['tests/*.test.ts', '!tests']), /All selected test files were excluded/);
    assert.throws(() => select(root, ['!tests/skip.test.ts']), /--test exclusions need/);
    assert.throws(() => select(root, ['tests/a.test.ts', '!../other']), /must be inside the project/);
    assert.throws(() => select(root, ['tests', '!tests/skip.test.ts']), /cannot narrow the directory tests/);
    const related = select(root, ['!tests/skip.test.ts'], { related: true });
    assert.equal(related.tests, undefined);
    assert.deepEqual(related.testExclude, ['tests/skip.test.ts']);
  }));

  it('narrows the configured tests when only exclusions are given on the command line', () => {
    const config = { tests: ['tests/**/*.test.ts'] };
    assert.deepEqual(mergeProjectConfig(config, { test: ['!tests/slow'] }, []).values.test, ['tests/**/*.test.ts', '!tests/slow']);
    assert.deepEqual(mergeProjectConfig(config, { test: ['tests/a.test.ts'] }, []).values.test, ['tests/a.test.ts']);
    const related = mergeProjectConfig({ related: true }, { test: ['!tests/slow'] }, []).values;
    assert.deepEqual([related.related, related.test], [true, ['!tests/slow']]);
    // A selection narrowed for this run is not the project's configured one.
    assert.equal(mergeProjectConfig(config, { test: ['!tests/slow'] }, []).configSourcedKeys.has('test'), false);
  });

  it('keeps an excluded failing file out of the run, with a glob and with --related', () => withProject({
    'package.json': JSON.stringify({ name: 'app', type: 'module' }),
    'src/a.ts': 'export const adult = (n: number) => n >= 18;\n',
    'tests/a.test.ts': 'import { expect, it } from "vitest"; import { adult } from "../src/a"; it("a", () => { expect(adult(18)).toBe(true); expect(adult(17)).toBe(false); });\n',
    'tests/skip.test.ts': 'import { expect, it } from "vitest"; import { adult } from "../src/a"; it("skip", () => { expect(adult(1)).toBe(true); });\n',
  }, root => {
    symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(root, 'node_modules'), 'junction');
    for (const selection of [['--test', 'tests/*.test.ts'], ['--related']]) {
      const result = cli(['analyze', root, 'src/a.ts', ...selection, '--test', '!tests/skip.test.ts', '--format', 'json']);
      assert.equal(result.status, 0, result.stderr + result.stdout);
      const report = JSON.parse(result.stdout);
      assert.equal(report.evaluation, 'evaluated');
      assert.equal(report.baseline.tests, 1);
    }
  }));
});

describe('O-6: explain accepts a finding hash without its tmt- prefix', () => {
  const location = (line: number) => ({ file: 'src/a.ts', line, column: 1, start: line, end: line + 1 });
  const report: any = {
    mutants: [
      { id: 'cafe000000000001', status: 'survived', rule: 'r/v1', location: location(9) },
      { id: 'dddd000000000001', status: 'survived', rule: 'r/v1', location: location(10) },
    ],
    diagnostics: [
      { kind: 'SURVIVED', findingId: 'tmt-bbcf900e11112222', rule: 'r/v1', location: location(1) },
      { kind: 'SURVIVED', findingId: 'tmt-bbcf900e33334444', rule: 'r/v1', location: location(2) },
      { kind: 'SURVIVED', findingId: 'tmt-77770000aaaabbbb', rule: 'r/v1', location: location(3) },
      { kind: 'SURVIVED', findingId: 'tmt-dddd000000000001', rule: 'r/v1', location: location(4) },
    ],
  };
  const idOf = (query: string) => resolveExplainTarget(report, query).primaryId;

  it('finds the same finding with and without the prefix', () => {
    for (const hash of ['77770000aaaabbbb', '7777', 'bbcf900e1']) {
      assert.equal(idOf(hash), idOf(`tmt-${hash}`));
    }
    assert.equal(idOf('7777'), 'tmt-77770000aaaabbbb');
    assert.equal(idOf('cafe'), 'cafe000000000001');
  });

  it('keeps an exact mutant ID first and reports ambiguous and unknown hashes', () => {
    assert.equal(idOf('dddd000000000001'), 'dddd000000000001');
    assert.throws(() => idOf('bbcf900e'), /Ambiguous prefix "bbcf900e" matched 2 entries/);
    assert.throws(() => idOf('tmt-bbcf900e'), /Ambiguous prefix "tmt-bbcf900e" matched 2 entries/);
    assert.throws(() => idOf('dddd'), /Ambiguous prefix "dddd" matched 2 entries/);
    assert.throws(() => idOf('9999'), /No mutant or finding matched "9999"/);
    assert.throws(() => idOf('900e'), /No mutant or finding matched "900e"/);
  });
});

it('explain requires a full parent ID when derived thresholds share its prefix', () => {
  const mutants = ['abcd1234', 'abcd1234:comparison-threshold/v1:+1'].map(id => ({ id, site: 'abcd1234' }));
  assert.equal(resolveExplainTarget({ mutants }, 'abcd1234').primaryId, 'abcd1234');
  assert.throws(() => resolveExplainTarget({ mutants }, 'abcd'), /Ambiguous prefix.*abcd1234 .*abcd1234:comparison-threshold/);
  assert.throws(() => resolveExplainTarget({ mutants: [...mutants, { id: 'abcd5678' }] }, 'abcd'), /Ambiguous/);
});
