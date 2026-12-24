import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const subject = `export const DAY = new Date('2026-01-02T00:00:00.000Z');
export const fractionInput = (elapsed) => elapsed >= 0.25;
export const fractionPinned = (ratio) => ratio >= 0.25;
export const fractionAssertion = (ratio, log) => { log(ratio > 0.25); return 1; };
export const bigInput = (wei) => wei < 10n;
export const textInput = (version) => version >= '2.0';
export const dateInput = (day) => day < DAY;
export const onlyNaN = (score) => score >= 0.5;
export const oneSide = (rate) => rate <= 0.5;
export const computed = (price) => price * 1.1 >= 0.5;
export const variable = (a, b) => a < b;
export const box = (value) => value < 0.5;
export const wholeNumbers = (n) => n >= 18;
`;
const suite = (runner: string) => `${runner === 'vitest' ? "import { it } from 'vitest';" : "import { it } from 'node:test';"}
import assert from 'node:assert/strict';
import * as s from './subject.mjs';
it('fraction input', () => { assert.equal(s.fractionInput(0.1), false); assert.equal(s.fractionInput(0.4), true); });
it('fraction pinned', () => { assert.equal(s.fractionPinned(0.25), true); assert.equal(s.fractionPinned(0.2), false); });
it('fraction assertion', () => { s.fractionAssertion(0.25, () => {}); s.fractionAssertion(0.3, () => {}); s.fractionAssertion(0.2, () => {}); });
it('big input', () => { assert.equal(s.bigInput(4n), true); assert.equal(s.bigInput(2n ** 70n), false); });
it('text input', () => { assert.equal(s.textInput('1.9'), false); assert.equal(s.textInput('3.1'), true); });
it('date input', () => { assert.equal(s.dateInput(new Date('2026-01-01T00:00:00.000Z')), true); assert.equal(s.dateInput(new Date('2026-02-01T00:00:00.000Z')), false); });
it('only NaN', () => { assert.equal(s.onlyNaN(NaN), false); });
it('one side', () => { assert.equal(s.oneSide(0.5), true); });
it('computed', () => { assert.equal(s.computed(1), true); assert.equal(s.computed(0.1), false); });
it('variable', () => { assert.equal(s.variable(0.5, 0.75), true); assert.equal(s.variable(0.9, 0.8), false); });
it('box', () => { let calls = 0; assert.equal(s.box({ valueOf() { calls++; return 0.1; } }), true); assert.equal(calls, 1); });
it('whole numbers', () => { assert.equal(s.wholeNumbers(18), true); assert.equal(s.wholeNumbers(17), false); });
`;
const lines = subject.split('\n');
const functionAt = (line: number) => /const (\w+)/.exec(lines[line - 1])![1];

function analyzeProject(runner: string, args: string[] = [], format = 'json') {
  const root = mkdtempSync(join(tmpdir(), 'tmt-value-threshold-'));
  try {
    for (const [name, content] of Object.entries({ 'subject.mjs': subject, 'package.json': '{"type":"module"}', 'subject.test.mjs': suite(runner) })) writeFileSync(join(root, name), content);
    const run = spawnSync(process.execPath, ['bin/tmt.mjs', 'analyze', root, 'subject.mjs', '--runner', runner, '--format', format, '--no-fail-on-gaps', ...args], { encoding: 'utf8', timeout: 120_000 });
    assert.equal(run.status, 0, run.stderr);
    // The session tries every threshold itself: no edit falls back to a run of its own.
    if (runner === 'vitest') assert.doesNotMatch(run.stderr, /source-rewrite/i);
    return format === 'json' ? JSON.parse(run.stdout) : run.stdout;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const rule = 'comparison-value-threshold/v1';

for (const runner of ['vitest', 'node']) {
  test(`${runner}: a threshold that is no integer names the inputs no test has`, () => {
    const report = analyzeProject(runner);
    assert.equal(report.evaluation, 'evaluated');
    const edits = Object.fromEntries(report.mutants.filter((m: any) => m.rule === rule).map((m: any) => [functionAt(m.location.line), [m.replacement, m.status]]));
    assert.deepEqual(edits, {
      fractionInput: ['0.4', 'survived'], bigInput: ['1180591620717411303424n', 'survived'], textInput: ['"3.1"', 'survived'],
      dateInput: ['new Date("2026-02-01T00:00:00.000Z")', 'survived'], oneSide: ['Infinity', 'survived'], computed: ['1.1', 'survived'],
    });
    const gaps: Record<string, any[]> = {};
    for (const gap of report.diagnostics) (gaps[functionAt(gap.location.line)] ??= []).push(gap);
    const text = (name: string) => gaps[name].map(gap => [gap.kind, gap.untestedInputs?.text ?? gap.missing ?? gap.note]);
    const open = (name: string, inputs: string) => assert.deepEqual(text(name), [['INPUT GAP', `no test has \`${name === 'x' ? '' : /\((\w+)/.exec(lines.find(line => line.includes(` ${name} `))!)![1]}\` in ${inputs}; every threshold there passes`]], name);
    open('fractionInput', '[0.25, 0.4)');
    open('bigInput', '[10n, 1180591620717411303424n)');
    open('textInput', '["2.0", "3.1")');
    open('dateInput', '[2026-01-02T00:00:00.000Z, 2026-02-01T00:00:00.000Z)');
    // The boundary edit asks for the same input, so there is one finding with both edits.
    assert.deepEqual(gaps.fractionInput[0].mutations.map((m: any) => m.rule), ['comparison-boundary/v1', rule]);
    assert.deepEqual(gaps.fractionInput[0].witness.operands, [0.25, 0.25]);
    assert.deepEqual(gaps.fractionInput[0].untestedInputs.thresholds, { low: 0.1, lowClosed: false, high: 0.4, highClosed: true });
    assert.equal(gaps.fractionPinned, undefined);
    assert.equal(gaps.wholeNumbers, undefined);
    assert.deepEqual(gaps.fractionAssertion.map(gap => [gap.kind, gap.tests.map((t: any) => t.name), gap.example.operands]), [['ASSERTION GAP', ['fraction assertion'], [0.25, 0.25]]]);
    assert.match(gaps.onlyNaN[0].missing, /it was NaN in every recorded evaluation/);
    assert.deepEqual(text('oneSide'), [['INPUT GAP', 'no test has `rate` in (0.5, ∞); every threshold there passes']]);
    assert.equal(gaps.computed[0].uncertain, true);
    assert.equal(gaps.fractionInput[0].uncertain, undefined);
    assert.match(gaps.variable[0].missing, /both sides of `a < b` are equal/);
    // An object is compared once and not looked into.
    assert.equal(gaps.box[0].kind, 'SURVIVED');
  });
}

test('the text report and an ignore comment', () => {
  const text = analyzeProject('vitest', ['--exclude-rule', 'comparison-boundary/v1'], 'text');
  assert.match(text, /INPUT GAP[^\n]*comparison-value-threshold\/v1/);
  assert.match(text, /this comparison never saw elapsed = 0\.25 \(original true, edited false\)\n\s+no test has `elapsed` in \[0\.25, 0\.4\); every threshold there passes/);
});
