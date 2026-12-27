import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { analyzeNodeAsync, verdict } from '../src/analysis.mjs';
import { alignNodeTrial, classifyNodeTestEvents, runNodeTest, type NodeTestReport } from '../src/node-test.mjs';
import { timeoutRecorder } from '../src/node-test-events.mjs';
import { mergeProjectConfig } from '../src/project-config.mjs';

const pictRows = readFileSync(new URL('../verification/pict/node-test-runner.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1).map(row => row.split('\t'));

function buildSyntheticEvents(structure, outcome, inventory) {
  const file = 'test/sample.test.mjs';
  if (outcome === 'MalformedReport') return { report: null, exitCode: 1 };
  if (outcome === 'Timeout') {
    return {
      report: {
        events: [
          { type: 'test:start', file, name: 'slow test', nesting: 0, line: 3, column: 1 },
          { type: 'test:fail', file, name: 'slow test', nesting: 0, line: 3, column: 1, testType: 'test',
            error: { message: 'test timed out', failureType: 'testTimeoutFailure' } },
        ],
        summary: { success: false, counts: { tests: 1, failed: 1, passed: 0 } },
      },
      exitCode: 1,
    };
  }
  if (outcome === 'ModuleLoadError') {
    return {
      report: {
        events: [
          { type: 'test:start', file, name: file, nesting: 0, line: 1, column: 1 },
          { type: 'test:fail', file, name: file, nesting: 0, line: 1, column: 1,
            error: { message: 'load sentinel', failureType: 'testCodeFailure' } },
        ],
        summary: { success: false, counts: { tests: 1, failed: 1, passed: 0 } },
      },
      exitCode: 1,
    };
  }
  if (outcome === 'MissingFiles') {
    return {
      report: {
        events: [
          { type: 'test:start', file: 'test/other.test.mjs', name: 'other', nesting: 0, line: 3, column: 1 },
          { type: 'test:pass', file: 'test/other.test.mjs', name: 'other', nesting: 0, line: 3, column: 1, testType: 'test' },
        ],
        summary: { success: true, counts: { tests: 1, failed: 0, passed: 1 } },
      },
      exitCode: 0,
    };
  }

  const events = [];
  const failFirst = outcome === 'FailedAssertion';
  const hookErr = outcome === 'HookError';

  if (structure === 'NestedDescribe') {
    events.push({ type: 'test:start', file, name: 'suite', nesting: 0, line: 2, column: 1 });
    if (hookErr) {
      events.push({ type: 'test:fail', file, name: 'suite', nesting: 0, line: 2, column: 1, testType: 'suite',
        error: { message: 'before hook boom', failureType: 'hookFailed' } });
    } else {
      const names = inventory === 'MissingTest' ? ['a']
        : inventory === 'ExtraTest' ? ['a', 'b', 'c']
          : inventory === 'RenamedTest' ? ['a-renamed', 'b']
            : ['a', 'b'];
      for (let i = 0; i < names.length; i++) {
        events.push({ type: 'test:start', file, name: names[i], nesting: 1, line: 3 + i, column: 3 });
        if (failFirst && i === 0) {
          events.push({ type: 'test:fail', file, name: names[i], nesting: 1, line: 3 + i, column: 3, testType: 'test',
            error: { message: 'expected 1 to equal 2', failureType: 'testCodeFailure', code: 'ERR_ASSERTION' } });
        } else {
          events.push({ type: 'test:pass', file, name: names[i], nesting: 1, line: 3 + i, column: 3, testType: 'test' });
        }
      }
      if (failFirst) {
        events.push({ type: 'test:fail', file, name: 'suite', nesting: 0, line: 2, column: 1, testType: 'suite',
          error: { message: '1 subtest failed', failureType: 'subtestsFailed' } });
      } else {
        events.push({ type: 'test:pass', file, name: 'suite', nesting: 0, line: 2, column: 1, testType: 'suite' });
      }
    }
  } else if (structure === 'DuplicateNames') {
    const names = inventory === 'MissingTest' ? ['dup']
      : inventory === 'ExtraTest' ? ['dup', 'dup', 'dup']
        : inventory === 'RenamedTest' ? ['dup-x', 'dup']
          : ['dup', 'dup'];
    for (let i = 0; i < names.length; i++) {
      events.push({ type: 'test:start', file, name: names[i], nesting: 0, line: 3 + i, column: 1 });
      if (failFirst && i === 0) {
        events.push({ type: 'test:fail', file, name: names[i], nesting: 0, line: 3 + i, column: 1, testType: 'test',
          error: { message: 'dup failed', failureType: 'testCodeFailure', code: 'ERR_ASSERTION' } });
      } else {
        events.push({ type: 'test:pass', file, name: names[i], nesting: 0, line: 3 + i, column: 1, testType: 'test' });
      }
    }
  } else if (structure === 'SkippedAndTodo') {
    const cases = [
      { name: 'runs', kind: 'run' },
      { name: 'skip-me', kind: 'skip' },
      { name: 'todo-me', kind: 'todo' },
    ];
    const chosen = inventory === 'MissingTest' ? cases.slice(0, 2)
      : inventory === 'ExtraTest' ? [...cases, { name: 'extra', kind: 'run' }]
        : inventory === 'RenamedTest' ? [{ name: 'runs-x', kind: 'run' }, cases[1], cases[2]]
          : cases;
    for (let i = 0; i < chosen.length; i++) {
      const c = chosen[i];
      events.push({ type: 'test:start', file, name: c.name, nesting: 0, line: 3 + i, column: 1 });
      if (c.kind === 'skip') {
        events.push({ type: 'test:pass', file, name: c.name, nesting: 0, line: 3 + i, column: 1, testType: 'test', skip: true });
      } else if (c.kind === 'todo') {
        events.push({ type: 'test:pass', file, name: c.name, nesting: 0, line: 3 + i, column: 1, testType: 'test', todo: true });
      } else if (failFirst && i === 0) {
        events.push({ type: 'test:fail', file, name: c.name, nesting: 0, line: 3 + i, column: 1, testType: 'test',
          error: { message: 'assertion failed', failureType: 'testCodeFailure', code: 'ERR_ASSERTION' } });
      } else {
        events.push({ type: 'test:pass', file, name: c.name, nesting: 0, line: 3 + i, column: 1, testType: 'test' });
      }
    }
  } else {
    // Flat
    const names = inventory === 'MissingTest' ? ['t1']
      : inventory === 'ExtraTest' ? ['t1', 't2', 't3']
        : inventory === 'RenamedTest' ? ['t1-renamed', 't2']
          : ['t1', 't2'];
    for (let i = 0; i < names.length; i++) {
      events.push({ type: 'test:start', file, name: names[i], nesting: 0, line: 3 + i, column: 1 });
      if (hookErr && i === 0) {
        events.push({ type: 'test:fail', file, name: names[i], nesting: 0, line: 3 + i, column: 1, testType: 'test',
          error: { message: 'hook failure', failureType: 'hookFailed' } });
      } else if (failFirst && i === 0) {
        events.push({ type: 'test:fail', file, name: names[i], nesting: 0, line: 3 + i, column: 1, testType: 'test',
          error: { message: 'assertion failed', failureType: 'testCodeFailure', code: 'ERR_ASSERTION' } });
      } else {
        events.push({ type: 'test:pass', file, name: names[i], nesting: 0, line: 3 + i, column: 1, testType: 'test' });
      }
    }
  }

  const failed = failFirst || hookErr;
  return {
    report: { events, summary: { success: !failed, counts: { tests: events.length } } },
    exitCode: failed ? 1 : 0,
  };
}

for (const [outcome, structure, inventory] of pictRows) {
  test(`node:test classification PICT: ${outcome} / ${structure} / ${inventory}`, () => {
    const baseInput = buildSyntheticEvents(structure, 'Passed', 'MatchesBaseline');
    const baseline = classifyNodeTestEvents(baseInput.report, baseInput.exitCode, ['test/sample.test.mjs']);
    assert.equal(baseline.status, 'passed');
    if (structure === 'SkippedAndTodo') {
      assert.deepEqual(baseline.tests.map(t => t.status), ['passed', 'skipped', 'todo']);
    }
    if (structure === 'DuplicateNames') {
      assert.equal(new Set(baseline.tests.map(t => t.id)).size, 2);
    }

    const trialInput = buildSyntheticEvents(structure, outcome, inventory);
    const trial = classifyNodeTestEvents(trialInput.report, trialInput.exitCode, ['test/sample.test.mjs']);
    const v = verdict(trial, baseline);

    if (outcome === 'Timeout') {
      assert.equal(trial.status, 'timeout');
      assert.equal(v, 'timeout');
    } else if (outcome === 'ModuleLoadError') {
      assert.equal(trial.status, 'error');
      assert.equal(trial.moduleErrors.length, 1);
      assert.equal(trial.fileErrors[0].file, 'test/sample.test.mjs');
      assert.equal(v, 'error');
    } else if (outcome === 'HookError' || outcome === 'MalformedReport' || outcome === 'MissingFiles') {
      assert.equal(trial.status, 'error');
      assert.equal(v, 'error');
    } else if (inventory !== 'MatchesBaseline') {
      assert.equal(v, 'unstable');
    } else if (outcome === 'Passed') {
      assert.equal(v, 'survived');
    } else if (outcome === 'FailedAssertion') {
      assert.equal(v, 'killed');
    }
  });
}

test('runNodeTest distinguishes pass, assertion kill, module load error, hook error, and timeout on real processes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-node-runner-int-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'test'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
    writeFileSync(join(dir, 'src/math.mjs'), 'export function isAdult(age) { return age >= 18; }\n');
    writeFileSync(join(dir, 'test/math.test.mjs'), `
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isAdult } from '../src/math.mjs';
describe('isAdult', () => {
  it('checks boundary', () => {
    assert.equal(isAdult(20), true);
    assert.equal(isAdult(10), false);
  });
  it('checks boundary', () => {
    assert.equal(isAdult(18), true);
  });
  it.skip('skipped case', () => {});
  it.todo('todo case');
});
`);

    const passRun = runNodeTest(dir, dir, { testFiles: ['test/math.test.mjs'], timeout: 10_000 });
    assert.equal(passRun.status, 'passed');
    assert.deepEqual(passRun.files, ['test/math.test.mjs']);
    assert.equal(passRun.tests.length, 4);
    assert.equal(new Set(passRun.tests.map(t => t.id)).size, 4);
    assert.deepEqual(passRun.tests.map(t => t.status), ['passed', 'passed', 'skipped', 'todo']);

    // Mutate >= to > -> killed by the second duplicate-named test!
    writeFileSync(join(dir, 'src/math.mjs'), 'export function isAdult(age) { return age > 18; }\n');
    const killRun = runNodeTest(dir, dir, { testFiles: ['test/math.test.mjs'], timeout: 10_000 });
    assert.equal(killRun.status, 'failed');
    assert.equal(verdict(killRun, passRun), 'killed');

    // Module load error -> error (NOT killed!)
    writeFileSync(join(dir, 'src/math.mjs'), 'throw new Error("boom at import");\nexport function isAdult(age) { return age >= 18; }\n');
    const loadErrRun = runNodeTest(dir, dir, { testFiles: ['test/math.test.mjs'], timeout: 10_000 });
    assert.equal(loadErrRun.status, 'error');
    assert.equal(loadErrRun.moduleErrors.length, 1);
    assert.equal(loadErrRun.fileErrors[0].file, 'test/math.test.mjs');
    assert.equal(verdict(loadErrRun, passRun), 'error');

    // Infinite loop -> timeout with statusReason
    writeFileSync(join(dir, 'src/math.mjs'), 'for (;;) {}\nexport function isAdult(age) { return age >= 18; }\n');
    const timeoutRun = runNodeTest(dir, dir, { testFiles: ['test/math.test.mjs'], timeout: 1_500 });
    assert.equal(timeoutRun.status, 'timeout');
    assert.match(timeoutRun.statusReason, /Node test (?:runner timed out|timeout)/);
    assert.match(timeoutRun.statusReason, /without a test failure/);
    assert.equal(verdict(timeoutRun, passRun), 'timeout');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('analyzeNodeAsync runs targeted mutations and emits SURVIVED diagnostics with equivalence hints', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-node-analyze-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'test'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
    writeFileSync(join(dir, 'src/calc.mjs'), `
export function isAdult(age) {
  return age >= 18;
}
export function shardSize(items, total) {
  return Math.floor(items.length / total);
}
`);
    writeFileSync(join(dir, 'test/calc.test.mjs'), `
import assert from 'node:assert/strict';
import test from 'node:test';
import { isAdult, shardSize } from '../src/calc.mjs';
test('adult checks', () => {
  assert.equal(isAdult(20), true);
  assert.equal(isAdult(10), false);
});
test('shard size', () => {
  assert.equal(shardSize([1, 2, 3, 4, 5], 2), 2);
});
`);
    const report = await analyzeNodeAsync(dir, ['src/calc.mjs'], {
      runner: 'node',
      mutators: 'targeted',
      test: ['test/calc.test.mjs'],
      concurrency: 2,
      timeout: 15,
    });
    assert.equal(report.runner, 'node');
    assert.equal(report.evaluation, 'evaluated');
    assert.equal((report.baseline as any).tests, 2);
    const boundary = report.mutants.find(m => m.rule === 'comparison-boundary/v1' && m.replacement === '>');
    assert.equal(boundary?.status, 'survived');
    assert.ok(Number.isInteger(boundary?.durationMs));
    assert.ok(report.timings!.copyMs >= 0);
    const floorTruncDiag = report.diagnostics.find(d => d.rule === 'rounding-swap/v1' && d.mutations?.[0]?.replacement?.includes('Math.trunc'));
    assert.ok(floorTruncDiag, 'expected surviving floor->trunc diagnostic');
    assert.equal(floorTruncDiag.equivalenceHint, 'likely-equivalent');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI validates --runner node flags and supports runner in project config', () => {
  const bin = resolve('bin/tmt.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'tmt-node-flags-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'flags-demo', type: 'module' }));
    writeFileSync(join(dir, 'src/a.mjs'), 'export const f = x => x > 0;\n');
    for (const [badArgs, expectedMessage] of [
      [['analyze', dir, '--runner', 'node', '--related'], /--related requires Vitest/],
      [['analyze', dir, '--runner', 'node', '--suggest-assertions'], /--suggest-assertions applies to the targeted and full profiles on Vitest/],
      [['analyze', dir, '--runner', 'node', '--displace-thresholds'], /--displace-thresholds does not apply to --runner node/],
      [['analyze', dir, '--runner', 'node', '--audit', '--isolated-trials'], /--isolated-trials applies to Vitest and Playwright sessions and to --runner node, but not to --witnesses and --audit/],
      [['analyze', dir, '--runner', 'node', '--verify-trials', '1'], /--verify-trials applies to Vitest and Playwright sessions/],
      [['analyze', dir, 'src/a.mjs', '--runner', 'node', '--witnesses'], /--witnesses runs its own Vitest source trials/],
      [['analyze', dir, '--runner', 'node', '--config', 'vitest.config.ts'], /--config does not apply to --runner node/],
      [['analyze', dir, '--runner', 'jest'], /Expected --runner vitest\|playwright\|node/],
    ] as [string[], RegExp][]) {
      const res = spawnSync(process.execPath, [bin, ...badArgs], { cwd: dir, encoding: 'utf8', timeout: 10_000 });
      assert.notEqual(res.status, 0, badArgs.join(' '));
      assert.match(res.stderr, expectedMessage, badArgs.join(' '));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const merged = mergeProjectConfig({ runner: 'node', tests: ['test/*.test.mjs'] }, {}, []);
  assert.equal(merged.values.runner, 'node');
  assert.deepEqual(merged.values.test, ['test/*.test.mjs']);
});

test('helper-registered tests, checkpoint resume, stderr load details, and all-skipped baseline work on --runner node', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-node-edge-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'test'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', type: 'module' }));
    writeFileSync(join(dir, 'src/check.mjs'), 'export function ok(n) { return n >= 10; }\n');
    writeFileSync(join(dir, 'test/helper.mjs'), `
import assert from 'node:assert/strict';
import { it } from 'node:test';
export function registerBoundary(fn, val, expected) {
  it('helper check ' + val, () => assert.equal(fn(val), expected));
}
`);
    writeFileSync(join(dir, 'test/a.test.mjs'), `
import { describe } from 'node:test';
import { ok } from '../src/check.mjs';
import { registerBoundary } from './helper.mjs';
describe('suite a', () => { registerBoundary(ok, 10, true); });
`);
    writeFileSync(join(dir, 'test/b.test.mjs'), `
import { describe } from 'node:test';
import { ok } from '../src/check.mjs';
import { registerBoundary } from './helper.mjs';
describe('suite b', () => { registerBoundary(ok, 5, false); });
`);

    // 1. Helper-registered tests across two selected files must not trigger selection mismatch
    const run = runNodeTest(dir, dir, { testFiles: ['test/a.test.mjs', 'test/b.test.mjs'], timeout: 10_000 });
    assert.equal(run.status, 'passed');
    assert.deepEqual(run.files, ['test/a.test.mjs', 'test/b.test.mjs']);
    assert.equal(run.tests.length, 2);
    assert.ok(run.tests.every(t => t.name.includes(' > helper check ')));

    // 2. Checkpoint resume restores full mutant metadata (location, rule, edit, replacement, statusReason)
    const { analyzeOperators } = await import('../src/operator-analysis.mjs');
    const ckptFile = join(dir, 'ckpt.jsonl');
    const first = await analyzeOperators(dir, ['src/check.mjs'], {
      runner: 'node', mutators: 'targeted', test: ['test/a.test.mjs', 'test/b.test.mjs'], checkpoint: ckptFile, timeout: 15,
    });
    assert.equal(first.evaluation, 'evaluated');
    // A checkpoint can contain a previous run's elapsed time. It does not apply to a resumed verdict.
    const log = readFileSync(ckptFile, 'utf8');
    assert.ok(!log.includes('"durationMs"'));
    writeFileSync(ckptFile, log.replace('"outcome":{', '"outcome":{"durationMs":1234,'));
    const second = await analyzeOperators(dir, ['src/check.mjs'], {
      runner: 'node', mutators: 'targeted', test: ['test/a.test.mjs', 'test/b.test.mjs'], checkpoint: ckptFile, timeout: 15,
    });
    assert.equal(second.evaluation, 'evaluated');
    assert.equal((second.checkpoint as any).resumed, true);
    assert.ok(first.mutants.some(m => Number.isInteger(m.durationMs)));
    assert.ok(second.mutants.every(m => m.durationMs === undefined));
    assert.equal(second.mutants.length, first.mutants.length);
    for (let i = 0; i < first.mutants.length; i++) {
      assert.deepEqual(second.mutants[i].location, first.mutants[i].location);
      assert.equal(second.mutants[i].rule, first.mutants[i].rule);
      assert.deepEqual(second.mutants[i].edit, first.mutants[i].edit);
      assert.equal(second.mutants[i].replacement, first.mutants[i].replacement);
      assert.equal(second.mutants[i].status, first.mutants[i].status);
    }

    // 3. Baseline error on missing import surfaces real stderr detail in fileErrors
    writeFileSync(join(dir, 'test/broken.test.mjs'), "import './does-not-exist.mjs';\n");
    const broken: any = await analyzeNodeAsync(dir, ['src/check.mjs'], {
      runner: 'node', mutators: 'targeted', test: ['test/broken.test.mjs'], timeout: 10,
    });
    assert.equal(broken.evaluation, 'baseline_error');
    assert.equal(broken.baseline.fileErrors?.[0]?.file, 'test/broken.test.mjs');
    assert.match(broken.baseline.fileErrors?.[0]?.message ?? '', /ERR_MODULE_NOT_FOUND|Cannot find module/);

    // 4. All-skipped baseline surfaces statusReason in baseline.errors
    writeFileSync(join(dir, 'test/skipped.test.mjs'), "import { it } from 'node:test'; it.skip('only skipped', () => {});\n");
    const skipped: any = await analyzeNodeAsync(dir, ['src/check.mjs'], {
      runner: 'node', mutators: 'targeted', test: ['test/skipped.test.mjs'], timeout: 10,
    });
    assert.equal(skipped.evaluation, 'baseline_error');
    assert.match(skipped.baseline.statusReason ?? '', /executed no tests/);
    assert.ok(skipped.baseline.errors.some(err => /executed no tests/.test(err)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('self-dogfooding: CLI --runner node analyzes TMT src/source-text.mjs with unmodified test/source-text.test.mts', () => {
  const bin = resolve('bin/tmt.mjs');
  const stdout = execFileSync(process.execPath, [
    bin, 'analyze', '--runner', 'node', '--no-config', '--format', 'json',
    '--test', 'test/source-text.test.mts',
    '--lines', 'src/source-text.mjs:7',
    '--concurrency', '2',
    '--copy-exclude-gitignore',
    '--copy-include', 'src/source-text.mjs',
    '--copy-exclude', 'proof',
    '--copy-exclude', 'fixtures',
    '.', 'src/source-text.mjs',
  ], { encoding: 'utf8', timeout: 60_000 });
  const report = JSON.parse(stdout);
  assert.equal(report.runner, 'node');
  assert.equal(report.evaluation, 'evaluated');
  assert.ok(report.baseline.tests >= 4);
  assert.ok(report.mutants.length >= 1);
  assert.ok(report.mutants.some(m => m.status === 'killed'));
});

test('file-only trials distinguish exit status, signals and errors inside long stderr', t => {
  const root = mkdtempSync(join(tmpdir(), 'node-exit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = (body: string) => {
    writeFileSync(join(root, 'a.mjs'), body);
    return runNodeTest(root, root, { testFiles: ['a.mjs'], trial: true });
  };
  assert.equal(run("console.error('warning'); process.exitCode = 1").status, 'failed');
  assert.equal(run("process.kill(process.pid, 'SIGKILL')").status, 'error');
  assert.equal(JSON.parse(readFileSync(join(root, 'node-test-report.json'), 'utf8')).events.find(event => event.error).error.signal, 'SIGKILL');
  assert.equal(run("console.error('Error: expected log'); console.error('x'.repeat(3000)); throw new Error('connect ECONNREFUSED')").status, 'error');
  const stderr = JSON.parse(readFileSync(join(root, 'node-test-report.json'), 'utf8')).fileStderr['a.mjs'];
  assert.match(stderr, /^Error: expected log/);
  assert.match(stderr, /ECONNREFUSED/);
  assert.equal(run("console.error('TypeError: log'); console.error('x'.repeat(3000)); console.error('EADDRINUSE'); console.error('y'.repeat(3000)); process.exitCode = 1").status, 'error');
  assert.equal(run("console.error('TypeError: expected log'); throw new Error('load failed')").status, 'failed');
  assert.equal(run("throw Object.assign(new Error('bad'), { name: 'RequestError' })").status, 'failed');
  assert.equal(run("throw new Error('EACCES')").status, 'error');
  assert.equal(run("throw new Error('ENOENT')").status, 'error');
  assert.equal(run("import test from 'node:test'; import assert from 'node:assert/strict'; test('logs enoent then fails', () => { console.error('warn: ENOENT config.json'); assert.equal(1, 2); });").status, 'failed');
});

// Pairwise coverage of execution mode, event and stderr, including the four required cases.
for (const [mode, event, env] of [
  ['trial', 'fail', 'clean'], ['baseline', 'fail', 'clean'],
  ['trial', 'none', 'clean'], ['trial', 'fail', 'stderr'],
  ['baseline', 'none', 'stderr'], ['baseline', 'todo', 'clean'], ['trial', 'todo', 'stderr'],
  ['trial', 'todo', 'clean'], ['trial', 'fail', 'event'],
]) {
  test(`open handle after ${mode} ${event} (${env})`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'node-open-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, 'a.mjs'), `
      import test from 'node:test';
      import { writeFileSync } from 'node:fs';
      writeFileSync('worker.pid', String(process.pid));
      setInterval(() => {}, 1000);
      test('first', { todo: ${event === 'todo'} }, () => {
        ${env === 'stderr' ? "setTimeout(() => console.error('EADDRINUSE'), 20);" : ''}
        ${event === 'none' ? '' : env === 'event' ? "throw new SyntaxError('invalid');" : "throw Error('failed');"}
      });
    `);
    const early = mode === 'trial' && event === 'fail' && env === 'clean';
    const start = Date.now();
    if (mode === 'baseline' && event === 'fail') {
      writeFileSync(join(root, 'target.mjs'), 'export const f = a => a > 1;');
      const report = await analyzeNodeAsync(root, ['target.mjs'], { runner: 'node', test: ['a.mjs'], timeout: 1 });
      assert.equal(report.evaluation, 'baseline_error');
      assert.match((report.baseline as { statusReason: string }).statusReason, /after a test failure/);
      assert.ok(Date.now() - start >= 900);
      return;
    }
    const result = runNodeTest(root, root, { testFiles: ['a.mjs'], trial: mode === 'trial', timeout: early ? 10_000 : 1_800 });
    assert.equal(result.status, early ? 'failed' : 'timeout');
    if (!early) assert.match(result.statusReason, event === 'fail' ? /after a test failure/ : /without a test failure/);
    if (early) {
      assert.ok(Date.now() - start < 2000);
      assert.throws(() => process.kill(Number(readFileSync(join(root, 'worker.pid'))), 0), { code: 'ESRCH' });
      writeFileSync(join(root, 'a.mjs'), "import test from 'node:test'; test('first', () => {});");
      assert.equal(verdict(result, runNodeTest(root, root, { testFiles: ['a.mjs'] })), 'killed');
    }
  });
}

for (const failure of ["JSON.parse('{')", "throw Object.assign(Error('missing'), { code: 'ENOENT' })", "throw Error('failed')"]) {
  test(`completed trial keeps a test failure for ${failure}`, t => {
    const root = mkdtempSync(join(tmpdir(), 'node-complete-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const testFiles = ['a.mjs', 'b.mjs'];
    writeFileSync(join(root, 'a.mjs'), "import test from 'node:test'; test('log', () => console.error('ECONNREFUSED'));");
    const write = (body: string) => writeFileSync(join(root, 'b.mjs'), `import test from 'node:test'; test('case', () => { ${body} });`);
    write('');
    const baseline = runNodeTest(root, root, { testFiles });
    write(failure);
    const result = runNodeTest(root, root, { testFiles, trial: true });
    assert.equal(result.status, 'failed');
    assert.ok(!result.bailed);
    assert.equal(verdict(result, baseline), 'killed');
  });
}

for (const [bail, nested, log] of [
  [false, false, false], [true, true, true], [true, false, false], [false, true, false], [false, false, true],
]) {
  test(`cut after an empty file (bail=${bail}, nested=${nested}, log=${log})`, t => {
    const root = mkdtempSync(join(tmpdir(), 'node-cut-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const testFiles = ['a.mjs', 'b.mjs'];
    writeFileSync(join(root, 'a.mjs'), log ? "console.error('ECONNREFUSED')" : '');
    const write = (fail: boolean) => writeFileSync(join(root, 'b.mjs'), `
      import test, { describe } from 'node:test';
      const child = () => { if (${fail}) throw Error('failed'); };
      if (${nested}) describe('suite', () => test('parent', async t => {
        await t.test('child', child);
        if (${fail}) { setInterval(() => {}, 1000); await new Promise(() => {}); }
      }));
      else { test('child', child); if (${fail}) setInterval(() => {}, 1000); }
    `);
    write(false);
    const baseline = runNodeTest(root, root, { testFiles });
    write(true);
    const result = runNodeTest(root, root, { testFiles, trial: true, bail, timeout: 5000 });
    assert.equal(result.status, 'failed');
    assert.equal(result.bailed, true);
    assert.equal(result.tests[1].testFile, 'b.mjs');
    assert.equal(result.tests[1].id, baseline.tests[1].id);
    const aligned = alignNodeTrial(result, baseline);
    assert.equal(verdict({ ...result, tests: aligned.tests }, { tests: aligned.baselineTests }), 'killed');
    assert.equal(verdict(result, baseline), 'killed');
  });
}

test('completed failure clears the timer before the next slow file', t => {
  const root = mkdtempSync(join(tmpdir(), 'node-slow-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'a.mjs'), "import test from 'node:test'; test('first', () => { throw Error('failed'); });");
  writeFileSync(join(root, 'b.mjs'), "import test from 'node:test'; test('slow', () => new Promise(resolve => setTimeout(resolve, 250)));");
  const result = runNodeTest(root, root, { testFiles: ['a.mjs', 'b.mjs'], trial: true });
  assert.equal(result.status, 'failed');
  assert.ok(!result.bailed);
  assert.equal(result.tests[1].status, 'passed');
});

test('a JSON parse failure waits for the next slow test in the same file', t => {
  const root = mkdtempSync(join(tmpdir(), 'node-json-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const testFiles = ['a.mjs'];
  const write = (body: string) => writeFileSync(join(root, 'a.mjs'), `
    import test from 'node:test';
    test('parse', () => { ${body} });
    test('slow', () => new Promise(resolve => setTimeout(resolve, 250)));
  `);
  write('');
  const baseline = runNodeTest(root, root, { testFiles });
  write("JSON.parse('{')");
  const result = runNodeTest(root, root, { testFiles, trial: true });
  assert.equal(verdict(result, baseline), 'killed');
  assert.ok(!result.bailed);
  assert.equal(result.tests[1].status, 'passed');
});

for (const missing of [true, false]) {
  test(`early cut checks completed file inventory (missing=${missing})`, t => {
    const root = mkdtempSync(join(tmpdir(), 'node-inventory-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const testFiles = ['a.mjs', 'b.mjs', 'c.mjs'];
    const first = "import test from 'node:test'; test('first', () => {});";
    const second = "test('second', () => {});";
    for (const file of testFiles) writeFileSync(join(root, file), first + second);
    const baseline = runNodeTest(root, root, { testFiles });
    if (missing) writeFileSync(join(root, 'a.mjs'), first);
    writeFileSync(join(root, 'b.mjs'), "import test from 'node:test'; test('first', () => { throw Error('failed'); }); setInterval(() => {}, 1000);");
    const result = runNodeTest(root, root, { testFiles, trial: true, bail: true, timeout: 5000 });
    assert.equal(result.bailed, true);
    const expected = missing ? 'unstable' : 'killed';
    assert.equal(verdict(result, baseline), expected);
    const aligned = alignNodeTrial(result, baseline);
    assert.equal(verdict({ ...result, tests: aligned.tests }, { tests: aligned.baselineTests }), expected);
  });
}

test('suite after hook failure without a failed test does not early-cut subsequent slow tests', t => {
  const root = mkdtempSync(join(tmpdir(), 'node-after-hook-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const testFiles = ['a.mjs'];
  const write = (fail: boolean) => writeFileSync(join(root, 'a.mjs'), `
    import test, { describe, after } from 'node:test';
    describe('s', () => {
      after(() => { if (${fail}) throw Error('boom'); });
      test('c', () => {});
    });
    test('slow', () => new Promise(r => setTimeout(r, 250)));
  `);
  write(false);
  const baseline = runNodeTest(root, root, { testFiles });
  write(true);
  for (const bail of [false, true]) {
    const result = runNodeTest(root, root, { testFiles, trial: true, bail });
    assert.equal(result.status, 'failed');
    assert.ok(!result.bailed);
    assert.equal(verdict(result, baseline), 'killed');
    const aligned = alignNodeTrial(result, baseline);
    assert.equal(verdict({ ...result, tests: aligned.tests }, { tests: aligned.baselineTests }), 'killed');
  }
});

for (const missing of [true, false]) {
  test(`early cut checks completed file inventory for shared helper tests (missing=${missing})`, t => {
    const root = mkdtempSync(join(tmpdir(), 'node-shared-helper-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const testFiles = ['a.mjs', 'b.mjs'];
    writeFileSync(join(root, 'helper.mjs'), `
      import test from 'node:test';
      export function registerShared(fail = false) {
        test('shared', () => { if (fail) throw Error('failed'); });
      }
    `);
    writeFileSync(join(root, 'a.mjs'), "import test from 'node:test'; import { registerShared } from './helper.mjs'; test('a-only', () => {}); registerShared(false);");
    writeFileSync(join(root, 'b.mjs'), "import { registerShared } from './helper.mjs'; registerShared(false);");
    const baseline = runNodeTest(root, root, { testFiles });
    if (missing) writeFileSync(join(root, 'a.mjs'), "import test from 'node:test'; test('a-only', () => {});");
    writeFileSync(join(root, 'b.mjs'), "import { registerShared } from './helper.mjs'; registerShared(true); setInterval(() => {}, 1000);");
    const result = runNodeTest(root, root, { testFiles, trial: true, bail: true, timeout: 5000 });
    assert.equal(result.bailed, true);
    const expected = missing ? 'unstable' : 'killed';
    assert.equal(verdict(result, baseline), expected);
    const aligned = alignNodeTrial(result, baseline);
    assert.equal(verdict({ ...result, tests: aligned.tests }, { tests: aligned.baselineTests }), expected);
  });
}

test('Node timeout reasons distinguish earlier failures from the timeout itself', () => {
  const report: NodeTestReport = buildSyntheticEvents('', 'Timeout', '').report;
  const reason = () => classifyNodeTestEvents(report, 1).statusReason;
  assert.match(reason(), /without a test failure/);
  report.events.unshift({ type: 'test:diagnostic', file: 'a.mjs', message: 'triggered an unhandledRejection event.' });
  assert.match(reason(), /after a hook failure or async runtime error/);
  report.events.unshift({ type: 'test:fail', file: 'a.mjs', name: 'bad', testType: 'test', error: { failureType: 'testCodeFailure' } });
  assert.match(reason(), /after a test failure/);
});

const evidenceRows = readFileSync(new URL('../verification/pict/timeout-evidence.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1).map(row => row.split('\t'));

for (const [mode, kind, position] of evidenceRows) {
  test(`timeout evidence agrees for ${mode} ${kind} ${position}`, t => {
    const root = mkdtempSync(join(tmpdir(), 'timeout-evidence-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, 'report');
    const record = timeoutRecorder(path);
    const file = position === 'completed' ? 'a.mjs' : 'b.mjs';
    const failure = (failureType: string) => ({
      type: 'test:fail', file, name: 'case', nesting: 0, testNumber: 1, line: 2, column: 1,
      testType: failureType === 'hookFailed' ? 'suite' : 'test', error: { failureType, message: 'failed' },
    });
    const timeout = { ...failure('testTimeoutFailure'), file: 'b.mjs' };
    const evidence = kind === 'diagnostic' ? { type: 'test:diagnostic', message: 'triggered an unhandledRejection event.' } : failure(kind);
    const events = position === 'after' ? [timeout, evidence] : position === 'completed'
      ? [evidence, { type: 'test:file-summary', file }, timeout] : [evidence, timeout];
    for (const event of events) {
      if ('error' in event) record(event);
      else if (event.type === 'test:diagnostic') record();
      else record.resetFile();
    }
    record.resetFile();
    const result = classifyNodeTestEvents({ events }, 1, [], { trial: mode === 'trial' });
    const failed = position === 'before' && kind === 'testCodeFailure';
    const runtime = position === 'before' && !failed;
    assert.match(result.statusReason, failed ? /after a test failure/ : runtime ? /hook failure or async runtime error/ : /without a test failure/);
    assert.equal(existsSync(path + '.failure'), failed);
    assert.equal(existsSync(path + '.runtime'), runtime);
  });
}

test('timeout evidence excludes a failed file before a hanging file', t => {
  const root = mkdtempSync(join(tmpdir(), 'timeout-files-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'a.mjs'), "import test from 'node:test'; test('bad', () => { throw Error('bad'); });");
  writeFileSync(join(root, 'b.mjs'), "import test from 'node:test'; test('hang', () => { while (true) {} });");
  const result = runNodeTest(root, root, { testFiles: ['a.mjs', 'b.mjs'], timeout: 1500 });
  assert.equal(result.status, 'timeout');
  assert.match(result.statusReason, /^Node test runner timed out after \d+s/);
  assert.match(result.statusReason, /without a test failure/);
});
