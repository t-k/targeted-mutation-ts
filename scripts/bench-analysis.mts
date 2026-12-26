import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { arch, cpus, platform, release } from 'node:os';

interface BenchRun {
  elapsedMs: number;
  evidence: unknown;
  tests: unknown;
  timings: Record<string, number>;
}

const replayModes: Record<string, string[]> = {
  'full-scope / source replay': [],
  'full-scope / Lean replay': ['--deterministic'],
  'line-scope / source replay': ['--lines', 'src/eligibility.ts:1-1'],
  'line-scope / Lean replay': ['--lines', 'src/eligibility.ts:1-1', '--deterministic'],
};
const fixture = ['bin/tmt.mjs', 'analyze', 'fixtures/eligibility', 'src/eligibility.ts', '--spec', 'spec.json', '--no-fail-on-gaps'];
const { values } = parseArgs({ options: {
  'perf-suite': { type: 'boolean' },
  runs: { type: 'string', default: '5' },
} });
const repetitions = Number(values.runs);
assert(Number.isSafeInteger(repetitions) && repetitions > 0, '--runs must be a positive integer');

function median(sorted: number[]) {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const suites = {
  'no-comparison': { tests: 100, status: null },
  'comparison-small': { tests: 2, status: 'survived' },
  'many-tests-early-kill': { tests: 100, status: 'killed' },
  'many-tests-survivor': { tests: 100, status: 'survived' },
};

function prepareSuite(root: string, tests: number, status: string | null) {
  mkdirSync(root);
  writeFileSync(root + '/subject.ts', status
    ? 'export const subject = (age: number) => age >= 18;'
    : 'export const subject = (age: number) => age + 1;');
  const cases = Array.from({ length: tests }, (_, i) => {
    const age = status === 'killed' && i === 0 ? 18 : 19 + i;
    return `it('case ${i}', () => expect(subject(${age})).toBe(${status ? true : age + 1}));`;
  });
  writeFileSync(root + '/subject.test.ts', [
    "import { expect, it } from 'vitest';",
    "import { subject } from './subject';",
    ...cases,
  ].join('\n'));
  return ['bin/tmt.mjs', 'analyze', root, 'subject.ts', '--exclude-rule', 'comparison-threshold/v1', '--no-fail-on-gaps'];
}

const temp = values['perf-suite'] ? mkdtempSync('bench-analysis-') : undefined;
try {
  const modes = temp
    ? Object.fromEntries(Object.entries(suites).map(([name, suite]) =>
      [name, prepareSuite(temp + '/' + name, suite.tests, suite.status)]))
    : Object.fromEntries(Object.entries(replayModes).map(([name, flags]) => [name, [...fixture, ...flags]]));
  benchmark(modes);
} finally {
  if (temp) rmSync(temp, { recursive: true, force: true });
}

function benchmark(modes: Record<string, string[]>) {
  const results: Record<string, BenchRun[]> = Object.fromEntries(Object.keys(modes).map(mode => [mode, []]));
  let expected: [unknown, unknown][] | undefined;
  for (let repeat = 0; repeat < repetitions; repeat++) {
    const entries = Object.entries(modes);
    if (repeat % 2) entries.reverse();
    for (const [mode, args] of entries) {
      const start = performance.now();
      const run = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 30_000 });
      const elapsedMs = performance.now() - start;
      assert.equal(run.status, 0, run.error?.message ?? run.stderr + run.stdout);
      const report = JSON.parse(run.stdout);
      if (values['perf-suite']) {
        const suite = suites[mode as keyof typeof suites];
        assert.ok(report.baseline, JSON.stringify(report));
        assert.equal(report.baseline.status, 'passed');
        assert.equal(report.baseline.tests, suite.tests);
        assert.deepEqual(report.mutants.map((trial: { status: string }) => trial.status), suite.status ? [suite.status] : ['killed', 'killed']);
      } else {
        const outcome: [unknown, unknown][] = report.mutants.map((trial: { site: unknown; status: unknown }) => [trial.site, trial.status]);
        if (!expected) expected = outcome;
        assert.deepEqual(outcome, expected);
        assert.equal(report.diagnostics[0]?.suggestedTest, 'expect(eligible(18)).toBe(true)');
      }
      results[mode].push({ elapsedMs, evidence: report.mutants[0]?.evidence, timings: report.timings, tests: report.baseline.tests });
    }
  }
  console.log(JSON.stringify({
    node: process.version, os: [platform(), release(), arch()].join(' '), cpu: cpus()[0]?.model, repetitions,
    startup: 'new process per run, warmed filesystem caches',
    modes: Object.entries(results).map(([mode, runs]) => {
      const sorted = runs.map(run => run.elapsedMs).sort((a, b) => a - b);
      const keys = new Set(runs.flatMap(run => Object.keys(run.timings)));
      const medianTimings = Object.fromEntries(Array.from(keys, key => {
        const samples = runs.map(run => run.timings[key]).filter(Number.isFinite);
        return [key, median(samples.sort((a, b) => a - b))];
      }));
      return { mode, medianTimings, evidence: runs[0].evidence, baselineTests: runs[0].tests, medianMs: median(sorted), minMs: sorted[0], maxMs: sorted.at(-1) };
    }),
  }, null, 2));
}
