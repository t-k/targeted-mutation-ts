import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  narrowSiblingPath,
  testEndTargets,
  weakExpectations,
} from '../src/assertion-strength.mjs';
import { collectMutations } from '../src/builtin-mutations.mjs';
import { renderText } from '../src/cli-output.mjs';
import { synthesizeExampleCall } from '../src/prototype.mjs';
import { targetedGap } from '../src/targeted-gaps.mjs';
import { discoverWitnessRules, parseSource } from '../src/witness-rules.mjs';

test('W2-1 (OB-201, PICT): covers all 23 rows of verification/pict/dogfood-wave2.tsv for non-negative const propagation and rounding hints', () => {
  const pictPath = new URL('../verification/pict/dogfood-wave2.tsv', import.meta.url);
  const rows = readFileSync(pictPath, 'utf8').trim().split(/\r?\n/).slice(1).map(line => {
    const [SourceExpr, BindingKind, MathShadow, SwapTarget] = line.split('\t');
    return { SourceExpr, BindingKind, MathShadow, SwapTarget };
  });
  assert.equal(rows.length, 23);

  for (const row of rows) {
    const mathDecl = row.MathShadow === 'shadowed_math' ? 'const Math = { abs: (v: number) => v, floor: (v: number) => v, trunc: (v: number) => v, round: (v: number) => v, ceil: (v: number) => v, max: (a: number, b: number) => a };\n' : '';
    const callOp = row.SwapTarget === 'floor_trunc' ? 'Math.trunc' : row.SwapTarget === 'round_ceil' ? 'Math.round' : 'Math.floor';
    const wantSwap = row.SwapTarget === 'floor_trunc' ? 'floor' : row.SwapTarget === 'round_ceil' ? 'ceil' : 'round';
    let body = '';
    if (row.SourceExpr === 'math_max_zero') {
      if (row.BindingKind === 'inline') {
        body = `return Math.max(${callOp === 'Math.trunc' ? 'Math.floor' : callOp}(x), 0);`;
      } else if (row.BindingKind === 'const_single') {
        body = `const days = ${callOp === 'Math.trunc' ? 'Math.floor' : callOp}(x);\n  return Math.max(days, 0);`;
      } else if (row.BindingKind === 'let_reassigned') {
        body = `let days = ${callOp === 'Math.trunc' ? 'Math.floor' : callOp}(x);\n  days = x;\n  return Math.max(days, 0);`;
      } else {
        body = `const days = ${callOp === 'Math.trunc' ? 'Math.floor' : callOp}(x);\n  { const days = -1; return Math.max(days, 0); }`;
      }
    } else {
      const exprOf = (ref) => row.SourceExpr === 'math_abs' ? ref
        : row.SourceExpr === 'math_abs_div' ? `${ref} / 100`
          : row.SourceExpr === 'half_mul' ? `${ref} * 0.5`
            : ref;
      const initExpr = (row.SourceExpr === 'math_abs' || row.SourceExpr === 'math_abs_div') ? 'Math.abs(x)' : 'x';
      if (row.BindingKind === 'inline') {
        body = `return ${callOp}(${exprOf(initExpr)});`;
      } else if (row.BindingKind === 'const_single') {
        body = `const v = ${initExpr};\n  return ${callOp}(${exprOf('v')});`;
      } else if (row.BindingKind === 'let_reassigned') {
        body = `let v = ${initExpr};\n  v = -5;\n  return ${callOp}(${exprOf('v')});`;
      } else {
        body = `const v = ${initExpr};\n  { const v = x; return ${callOp}(${exprOf('v')}); }`;
      }
    }
    const code = `${mathDecl}export function f(x: number) {\n  ${body}\n}\n`;
    const targetSwap = (row.SourceExpr === 'math_max_zero' && row.SwapTarget === 'floor_trunc') ? 'trunc' : wantSwap;
    const muts = collectMutations(code, 'src/pict2.ts', { targeted: true })
      .filter(m => m.name === 'rounding-swap/v1' && m.targeted?.form === targetSwap);

    if (row.MathShadow === 'shadowed_math') {
      assert.equal(muts.length, 0, `Row ${JSON.stringify(row)}: shadowed Math must not emit rounding-swap`);
      continue;
    }
    assert.equal(muts.length, 1, `Row ${JSON.stringify(row)}: expected 1 rounding-swap:${targetSwap}`);
    const m = muts[0];
    const expectProvableIgnore = (row.SourceExpr === 'math_abs' || row.SourceExpr === 'math_abs_div') &&
      (row.BindingKind === 'inline' || row.BindingKind === 'const_single') &&
      row.SwapTarget === 'floor_trunc';
    if (expectProvableIgnore) {
      assert.ok(m.ignored, `Row ${JSON.stringify(row)}: const/inline Math.abs trunc<->floor must be ignored`);
    } else {
      assert.equal(m.ignored, undefined, `Row ${JSON.stringify(row)}: must NOT be silently ignored`);
    }
    const expectClampHint = row.SourceExpr === 'math_max_zero' &&
      (row.BindingKind === 'inline' || row.BindingKind === 'const_single') &&
      row.SwapTarget === 'floor_trunc';
    const expectHalfHint = row.SourceExpr === 'half_mul' && row.SwapTarget === 'round_ceil';
    if (expectClampHint || expectHalfHint) {
      assert.equal(m.targeted.equivalenceHint, 'likely-equivalent', `Row ${JSON.stringify(row)}: expected likely-equivalent hint`);
    }
  }
});

test('W2-1 (OB-202, OB-203): const lookup table gets likely-equivalent hint, non-negative rounding omits negative example, and text output prints copy-paste ignore', () => {
  const code = [
    'const LOAN_LIMITS: Record<string, number> = { standard: 5, student: 8, staff: 20 };',
    'export function limit(tier: string) { return LOAN_LIMITS[tier] ?? 3; }',
    'export function half(x: number) { const a = Math.abs(x); return Math.round(a * 0.5); }',
  ].join('\n') + '\n';
  const muts = collectMutations(code, 'src/fees.ts', { targeted: true });
  const fallback = muts.find(m => m.name === 'nullish-fallback/v1');
  assert.ok(fallback);
  assert.equal(fallback.ignored, undefined, 'const lookup table must NOT be silently ignored (prototype chain caveat)');
  assert.equal(fallback.targeted.equivalenceHint, 'likely-equivalent');
  assert.match(fallback.targeted.equivalenceReason, /LOAN_LIMITS/);

  const roundCeil = muts.find(m => m.name === 'rounding-swap/v1' && m.targeted?.form === 'ceil');
  assert.ok(roundCeil);
  assert.equal(roundCeil.targeted.nonNegativeArg, true);
  const gap = targetedGap({ ...roundCeil, id: 'r1', mutatorName: roundCeil.name, status: 'survived' }, { agreeing: 2, differing: [], unsure: [], agree: ['12.5'] });
  assert.doesNotMatch(gap.missing, /-1\.6/, 'non-negative rounding hint must omit negative example -1.6');

  const text = renderText({
    runner: 'vitest',
    baseline: { tests: [{ id: 't1' }] },
    mutants: [{ id: 'r1', site: 'r1', status: 'survived', location: { file: 'src/fees.ts', line: 3, column: 60 }, rule: 'rounding-swap/v1' }],
    diagnostics: [{ ...gap, location: { file: 'src/fees.ts', line: 3, column: 60 }, ignoreSelector: 'rounding-swap:ceil' }],
  });
  assert.match(text, /to ignore: \/\/ tmt:ignore\[rounding-swap:ceil\] <reason>/);
});

test('W2-3 (OB-204, OB-205): weakExpectations accepts DOM querySelector?.textContent and testEndTargets captures describe-scoped let root', () => {
  const testCode = [
    'import { beforeEach, describe, expect, it } from "vitest";',
    'describe("loan panel", () => {',
    '  let root: HTMLElement;',
    '  beforeEach(() => { root = document.createElement("div"); });',
    '  it("shows the total due", () => {',
    '    mount(root, state());',
    '    expect(root.querySelector(\'[data-testid="total-due"]\')?.textContent).toContain("Total due");',
    '  });',
    '});',
  ].join('\n') + '\n';

  const weak = weakExpectations(testCode, 'test/loan-panel.test.ts', ['loan panel > shows the total due']);
  assert.equal(weak.length, 1);
  assert.equal(weak[0].text, 'root.querySelector(\'[data-testid="total-due"]\')?.textContent');

  const endTargets = testEndTargets(testCode, 'test/loan-panel.test.ts', ['loan panel > shows the total due']);
  assert.equal(endTargets.length, 1);
  assert.ok(endTargets[0].vars.includes('root'), 'must capture describe-scoped let root referenced inside it()');
});

test('W2-3 (OB-206): narrowSiblingPath narrows array order diffs to minimal [0].field path', () => {
  const orig = '[{ isbn: "A", title: "New", year: 2020 }, { isbn: "B", title: "Old", year: 1990 }]';
  const edit = '[{ isbn: "B", title: "Old", year: 1990 }, { isbn: "A", title: "New", year: 2020 }]';
  const narrowed = narrowSiblingPath(orig, edit);
  assert.ok(narrowed, 'expected array diff to narrow to a concrete element field');
  assert.equal(narrowed.path[0], '0');
  assert.equal(narrowed.path.length, 2);
  assert.notEqual(narrowed.original, narrowed.edited);
});

test('W2-2 (OB-207): synthesizeExampleCall builds multi-arg non-boolean call from reaching test', () => {
  const subjectSrc = [
    'export function lateFee(days: number, tier: string): number {',
    '  if (days <= 2) return 0;',
    '  return (days - 2) * 25;',
    '}',
  ].join('\n') + '\n';
  const testSrc = [
    'import { expect, it } from "vitest";',
    'import { lateFee } from "../src/fees.ts";',
    'it("charges late fee", () => { expect(lateFee(5, "standard")).toBe(75); });',
  ].join('\n') + '\n';
  const cmpOffset = subjectSrc.indexOf('days <= 2');
  const call = synthesizeExampleCall(subjectSrc, 'src/fees.ts', cmpOffset, 'days', 3, [testSrc]);
  assert.equal(call, 'lateFee(3, "standard")');
});

test('W2-4 (OB-208, OB-209): discoverWitnessRules resolves named interface/type aliases and renderText explains 0-site --witnesses', () => {
  const code = [
    'export interface Book { isbn: string; year: number; pages: number; }',
    'export function newestFirst(books: readonly Book[]) {',
    '  return [...books].sort((a, b) => b.year - a.year);',
    '}',
  ].join('\n') + '\n';
  const rules = discoverWitnessRules(parseSource('src/catalog.ts', code));
  assert.ok(rules.some(r => r.name === 'newestFirst' && r.rule === 'substitute-sort-key/v1'),
    `expected substitute-sort-key/v1 on named interface Book, got ${JSON.stringify(rules.map(r => [r.name, r.rule]))}`);

  const noSitesText = renderText({
    runner: 'vitest',
    profile: 'witnesses',
    evaluation: 'no_sites',
    extraction: [{ file: 'src/a.ts' }, { file: 'src/b.ts' }],
    mutants: [],
    diagnostics: [],
    witnessSearch: { candidates: 0, matched: 0, unmatched: 0, evaluated: 0, omitted: 0 },
  });
  assert.match(noSitesText, /No witness-eligible edit sites/);
  assert.match(noSitesText, /--suggest-assertions/);
});

test('W2-5 (OB-211): renderText collapses unloadedFiles unreached edits into one summary line (and lists them in --verbose)', () => {
  const report = {
    runner: 'vitest',
    evaluation: 'evaluated',
    baseline: { tests: [{ id: 't1' }] },
    unloadedFiles: ['src/main.ts'],
    mutants: [
      { id: 'u1', status: 'unreached', location: { file: 'src/main.ts', line: 3, column: 1 }, rule: 'StringLiteral', original: '"a"', replacement: '""' },
      { id: 'u2', status: 'unreached', location: { file: 'src/main.ts', line: 5, column: 1 }, rule: 'StringLiteral', original: '"b"', replacement: '""' },
      { id: 'k1', status: 'killed', location: { file: 'src/fees.ts', line: 1, column: 1 }, rule: 'comparison-boundary/v1', original: '<', replacement: '<=' },
    ],
    diagnostics: [],
  };
  const text = renderText(report);
  assert.doesNotMatch(text, /^src\/main\.ts:3:1\s+unreached/m);
  assert.match(text, /Unloaded by tests: src\/main\.ts \(2 unreached edits; consider --exclude\)/);

  const verboseText = renderText(report, { verbose: true });
  assert.match(verboseText, /^src\/main\.ts:3:1\s+unreached/m);
});
