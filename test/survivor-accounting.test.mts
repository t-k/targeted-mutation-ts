import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { completeAnalysis, defaultNodeConcurrency, prepareAnalysisFromTrace } from '../src/analysis.mjs';
import { countGateGaps } from '../src/cli-output.mjs';
import { countExercisedMutants } from '../src/exercise-gate.mjs';
import { loadCheckStallMs, reachedTrialsMs, stallStatement } from '../src/node-test-instrumented.mjs';
import { renderSarif } from '../src/sarif.mjs';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));

async function withProject(files: Record<string, string>, body: (root: string) => Promise<void> | void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-accounting-')));
  try {
    for (const [name, content] of Object.entries({ 'package.json': '{ "type": "module" }', ...files })) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    await body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function analyze(root: string, args: string[]): Promise<{ status: number; report: any; detail: string }> {
  const child = spawn(process.execPath, [cli, 'analyze', '.', 'src/limits.mjs', '--format', 'json', ...args], { cwd: root, timeout: 90_000 });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const status = await new Promise<number>(done => child.once('close', done));
  assert.ok(stdout.trim().startsWith('{'), stderr + stdout);
  return { status, report: JSON.parse(stdout), detail: stderr + stdout };
}

const isExplained = (report: any, mutant: any): boolean => report.diagnostics.some((gap: any) => gap.location.file === mutant.location.file &&
  gap.mutations.some((edit: any) => edit.replacement === mutant.replacement && edit.edit[0] === mutant.edit[0] && edit.edit[1] === mutant.edit[1]));

function assertAllAccounted(report: any, detail = JSON.stringify(report)) {
  for (const mutant of report.mutants) {
    if (mutant.status === 'survived') assert.ok(isExplained(report, mutant), `no diagnostic for ${mutant.original} -> ${mutant.replacement} on line ${mutant.location.line}\n${detail}`);
    if (mutant.status === 'ignored') assert.ok(mutant.statusReason, detail);
  }
}

// Two values away from the boundary and, where the row says so, the boundary itself.
const pairs: Record<string, { rhs: unknown; away: unknown[]; at: unknown }> = {
  Integer: { rhs: 18, away: [17, 20], at: 18 },
  NegativeZero: { rhs: 0, away: [-1, 2], at: -0 },
  Fraction: { rhs: 17.5, away: [16.5, 18.5], at: 17.5 },
  NaN: { rhs: 18, away: [NaN, NaN], at: NaN },
  BigInt: { rhs: 18n, away: [17n, 20n], at: 18n },
  String: { rhs: 'b', away: ['a', 'c'], at: 'b' },
  Date: { rhs: new Date(18), away: [new Date(17), new Date(20)], at: new Date(18) },
  Mixed: { rhs: 18, away: [17, 20, 20.5], at: 18 },
};

describe('every survivor of a comparison is reported or set aside with a reason', () => {
  const table = readFileSync(new URL('../verification/pict/survivor-accounting.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
  for (const line of table) {
    const [runner, values, place, boundary, constraint, recording] = line.split('\t');
    it(line.replaceAll('\t', ' '), () => withProject({
      'src/limits.mjs': constraint === 'None' ? 'export const f = (x, y) => x >= y;\n' : 'export const f = (x) => x % 10 >= 18;\n',
    }, async root => {
      const passed = { id: 't', project: '', file: 'test/a.test.mjs', name: 'a', status: 'passed' };
      const options = { runner: runner.toLowerCase() };
      const baseline = { status: 'passed', tests: [passed] };
      const { rhs, away, at } = pairs[values];
      // A remainder by 10 stays below 10, so 17 and 20 contradict the constraint and small values agree with it.
      const lefts = constraint === 'Unreachable' ? [3, 5, ...(values === 'Mixed' ? [5.5] : [])] : [...away, ...(boundary === 'Seen' ? [at] : [])];
      const site: any = (prepareAnalysisFromTrace(root, ['src/limits.mjs'], options, { baseline, trace: [] }) as any).subjects[0].sites[0];
      const trace = lefts.map(lhs => ({
        site: site.id,
        identity: place === 'Test' ? { id: 't', project: '', file: passed.file } : null,
        ...(place === 'Concurrent' ? { concurrent: true } : {}),
        operator: '>=',
        operands: Number.isSafeInteger(lhs) && Number.isSafeInteger(rhs) ? [lhs, rhs] : null,
        result: (lhs as number) >= (rhs as number),
      }));
      const prepared = prepareAnalysisFromTrace(root, ['src/limits.mjs'], options, { baseline, trace, observationsIncomplete: recording === 'Partial' });
      const report: any = await completeAnalysis(prepared, (() => ({ status: 'survived' })) as any);
      report.capabilities = { reachability: true };

      assertAllAccounted(report);
      const mutant = report.mutants.find((entry: any) => entry.rule === 'comparison-boundary/v1');
      const gap = report.diagnostics.find((entry: any) => entry.mutations.some((edit: any) => edit.rule === 'comparison-boundary/v1'));
      const isInteger = ['Integer', 'NegativeZero'].includes(values);
      const isComplete = isInteger && place !== 'Outside' && recording === 'Full';
      const expected = boundary === 'Seen' && (isInteger || values === 'Mixed') ? 'ASSERTION GAP'
        : isComplete && constraint === 'Unreachable' ? 'ignored'
          : isComplete ? 'INPUT GAP' : 'SURVIVED';
      assert.equal(countExercisedMutants(report) > 0, true);
      if (expected === 'ignored') {
        assert.equal(gap, undefined);
        assert.equal(mutant.status, 'ignored');
        assert.equal(mutant.sourceVerdict, 'survived');
        assert.match(mutant.statusReason, /can never equal 18 \(remainder constraint\)/);
        return;
      }
      assert.equal(mutant.status, 'survived');
      assert.equal(gap?.kind, expected);
      assert.ok(countGateGaps(report.diagnostics) > 0);
      if (expected === 'ASSERTION GAP') {
        assert.deepEqual(gap.tests.map((test: any) => test.name), place === 'Test' ? ['a'] : []);
        assert.equal(gap.outsideTests, place === 'Outside' ? true : undefined);
        assert.equal(gap.concurrentTests, place === 'Concurrent' ? true : undefined);
      }
      if (expected === 'SURVIVED') {
        assert.equal(gap.note !== undefined, !isInteger);
        assert.match(JSON.stringify(renderSarif(report)), /survived-mutation/);
      }
    }));
  }
});

const nonInteger = {
  source: `export const fraction = x => x >= 17.5;
export const nan = x => x > 0;
export const bigint = x => x >= 18n;
export const text = x => x >= 'b';
export const date = (x, y) => x >= y;
export const mixed = x => x >= 18;
`,
  calls: `fraction(16.5); fraction(18.5); nan(NaN); bigint(17n); bigint(20n); text('a'); text('c');
  date(new Date(1), new Date(2)); date(new Date(3), new Date(2)); mixed(17); mixed(20); mixed(20.5);`,
};
const names = 'fraction, nan, bigint, text, date, mixed';
const nodeTest = (body: string, imported = names) => `import assert from 'node:assert/strict';
import test from 'node:test';
import { ${imported} } from '../src/limits.mjs';
test('limits', () => {
  ${body}
});
`;

describe('--fail-on-gaps and survivors without integer operands', { concurrency: 3 }, () => {
  for (const [name, args, file, content] of [
    ['node', ['--runner', 'node', '--test', 'test/limits.test.mjs'], 'test/limits.test.mjs', nodeTest(nonInteger.calls)],
    ['node --audit', ['--runner', 'node', '--audit', '--test', 'test/limits.test.mjs'], 'test/limits.test.mjs', nodeTest(nonInteger.calls)],
    ['vitest', [], 'test/limits.test.mjs', `import { it } from 'vitest';\nimport { ${names} } from '../src/limits.mjs';\nit('limits', () => {\n  ${nonInteger.calls}\n});\n`],
  ] as Array<[string, string[], string, string]>) {
    it(`exits with 2 and names each of them (${name})`, () => withProject({ 'src/limits.mjs': nonInteger.source, [file]: content }, async root => {
      const { status, report, detail } = await analyze(root, [...args, '--fail-on-gaps']);
      const boundaries = report.mutants.filter((mutant: any) => mutant.rule === 'comparison-boundary/v1');
      assert.deepEqual(boundaries.map((mutant: any) => mutant.status), Array(6).fill('survived'), detail);
      assertAllAccounted(report, detail);
      assert.equal(status, 2, detail);
      assert.ok(Number.isInteger(report.timings.totalMs) && report.timings.totalMs > 0, detail);
    }));
  }

  it('reports targeted survivors of a Vitest --audit, and leaves the complete built-in set out of the gaps', () => withProject({
    'src/limits.mjs': 'export const pick = (a, b) => a ?? b;\n',
    'test/limits.test.mjs': "import { it } from 'vitest';\nimport { pick } from '../src/limits.mjs';\nit('limits', () => { pick(null, 1); pick(2, 1); });\n",
  }, async root => {
    const { status, report, detail } = await analyze(root, ['--audit', '--mutators', 'full', '--fail-on-gaps']);
    const survivors = report.mutants.filter((mutant: any) => mutant.status === 'survived');
    const isTargeted = (mutant: any) => /\/v\d+$/.test(mutant.rule);
    assert.ok(survivors.some(isTargeted) && survivors.some((mutant: any) => !isTargeted(mutant)), detail);
    for (const mutant of survivors) assert.equal(isExplained(report, mutant), isTargeted(mutant), `${mutant.rule}\n${detail}`);
    assert.equal(status, 2, detail);
  }));

  for (const mode of [[], ['--audit']]) {
    const label = mode.length ? 'node --audit' : 'node';
    it(`exits with 0 when the tests pin a fractional boundary (${label})`, () => withProject({
      'src/limits.mjs': 'export const fraction = x => x >= 17.5;\n',
      'test/limits.test.mjs': nodeTest('assert.equal(fraction(17.5), true); assert.equal(fraction(17.25), false);', 'fraction'),
    }, async root => {
      const { status, report, detail } = await analyze(root, ['--runner', 'node', '--test', 'test/limits.test.mjs', '--fail-on-gaps', ...mode]);
      assert.deepEqual(report.diagnostics, [], detail);
      assert.equal(status, 0, detail);
      const { baselineMs, trialsMs, totalMs } = report.timings;
      assert.ok([baselineMs, trialsMs, totalMs].every(ms => Number.isInteger(ms) && ms > 0), detail);
      assert.ok(baselineMs + trialsMs <= totalMs, detail);
      assert.equal(report.schemaVersion, 1);
    }));
  }

  it('sets an unreachable boundary aside and still counts it as exercised', () => withProject({
    'src/limits.mjs': 'export const f = x => x % 10 >= 18;\n',
    'test/limits.test.mjs': nodeTest('f(3); f(9);', 'f'),
  }, async root => {
    const { status, report, detail } = await analyze(root, ['--runner', 'node', '--test', 'test/limits.test.mjs', '--exclude-rule', 'arithmetic-swap/v1', '--fail-on-gaps', '--require-exercised']);
    assert.deepEqual(report.mutants.map((mutant: any) => [mutant.status, mutant.sourceVerdict]), [['ignored', 'survived']], detail);
    assert.match(report.mutants[0].statusReason, /can never equal 18/);
    assert.equal(status, 0, detail);
  }));
});

describe('targets that run where no mark can be written', { concurrency: 3 }, () => {
  // `n >= 100` throws inside a vm context, and the tests expect exactly that.
  const guard = 'if (n >= 100) throw new Error("too large");\n';
  const vmTest = (body: string) => `import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
const source = readFileSync(new URL('../src/limits.mjs', import.meta.url), 'utf8');
const run = n => vm.runInNewContext(source, { n });
test('guard', () => { ${body} });
`;
  for (const mode of [[], ['--audit']]) {
    for (const [name, body, expected] of [
      ['assert.throws at the boundary', 'assert.throws(() => run(100));', 'killed'],
      ['assert.throws away from the boundary', 'assert.throws(() => run(200));', 'survived'],
      ['a swallowed exception', 'try { run(100); } catch {}', 'survived'],
    ]) {
      it(`tries the edits as usual: ${name} (${mode[0] ?? 'instrumented'})`, () => withProject({ 'src/limits.mjs': guard, 'test/limits.test.mjs': vmTest(body) }, async root => {
        const { status, report, detail } = await analyze(root, ['--runner', 'node', '--test', 'test/limits.test.mjs', '--fail-on-gaps', ...mode]);
        assert.equal(report.operatorExecution, mode.length ? 'source-rewrite' : 'instrumented-baseline', detail);
        assert.equal(report.unloadedFiles, undefined, detail);
        assert.equal(report.capabilities.reachability, false, detail);
        assert.equal(report.mutants.find((mutant: any) => mutant.rule === 'comparison-boundary/v1').status, expected, detail);
        assertAllAccounted(report, detail);
        assert.equal(status, expected === 'survived' ? 2 : 0, detail);
      }));
    }

    it(`still sets an unloaded target aside when the tests use a vm context for other code (${mode[0] ?? 'instrumented'})`, () => withProject({
      'src/limits.mjs': guard,
      'lib/limits.mjs': guard,
      'test/limits.test.mjs': vmTest('assert.throws(() => run(100));').replace('../src/', '../lib/'),
    }, async root => {
      const { status, report, detail } = await analyze(root, ['--runner', 'node', '--test', 'test/limits.test.mjs', '--fail-on-gaps', ...mode]);
      assert.deepEqual(report.unloadedFiles, ['src/limits.mjs'], detail);
      assert.deepEqual([...new Set(report.mutants.map((mutant: any) => mutant.status))], ['unreached'], detail);
      assert.equal(status, 0, detail);
    }));
  }

  it('the stall ends by itself, also under a frozen clock, and then throws', () => {
    const stall = new Function('Date', stallStatement(50));
    const startedAt = Date.now();
    assert.throws(() => stall(Date), /load check/);
    assert.ok(Date.now() - startedAt >= 50);
    assert.throws(() => stall({ now: () => 7 }), /load check/);
  });

  it('the stall outlasts the suite', () => {
    assert.equal(loadCheckStallMs(100, 60_000), 5_000);
    assert.equal(loadCheckStallMs(10_000, 60_000), 30_000);
    assert.equal(loadCheckStallMs(50_000, 60_000), 60_000);
    assert.equal(loadCheckStallMs(59_900, 60_000), 60_900);
    assert.equal(loadCheckStallMs(100, 3_000), 3_000);
  });
});

describe('the estimate and the number of trials at once of --runner node', () => {
  it('counts the copy and the test files that reach each edit', () => {
    const cost = { files: ['a', 'b'], fileDurations: { a: 100, b: 700 }, suiteMs: 1_000, copyMs: 50 };
    assert.equal(reachedTrialsMs([], cost), 0);
    assert.equal(reachedTrialsMs([['a']], cost), 50 + 3 * 50 + 100);
    assert.equal(reachedTrialsMs([['a'], ['b'], ['a', 'b']], cost), 300 + 900 + 1_050);
    assert.equal(reachedTrialsMs([undefined], cost), 1_050);
    assert.equal(reachedTrialsMs([['a']], { files: ['a'], suiteMs: 400, copyMs: 0 }), 400);
    assert.equal(reachedTrialsMs([['a', 'b']], { ...cost, suiteMs: 500 }), 550);
  });

  it('follows the CPUs without falling below the former limit', () => {
    assert.deepEqual([1, 2, 3, 4, 5, 8, 9, 18, 64].map(cpus => defaultNodeConcurrency(cpus)), [1, 1, 2, 3, 4, 4, 4, 9, 32]);
  });
});
