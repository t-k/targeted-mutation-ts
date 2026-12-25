import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { suppressEnclosingDiagnostics } from '../src/enclosing-suppression.mjs';
import { targetedGap } from '../src/targeted-gaps.mjs';
import { renderText } from '../src/cli-output.mjs';
import { prepareBuiltinSwitches, targetedOrBoundary } from '../src/builtin-switches.mjs';

describe('enclosing-site duplicate suppression', () => {
  const inner = {
    kind: 'INPUT GAP',
    location: { file: 'src/a.ts', line: 5, column: 10, start: 50, end: 55 },
    rule: 'equality-constant/v1',
  };
  const outerLogical = {
    kind: 'INPUT GAP',
    location: { file: 'src/a.ts', line: 5, column: 10, start: 50, end: 65 },
    rule: 'ignored-operand/v1',
    mutations: [{ rule: 'ignored-operand/v1', replacement: '(a === 1, b)' }],
  };
  const outerRightDrop = {
    kind: 'INPUT GAP',
    location: { file: 'src/a.ts', line: 5, column: 10, start: 50, end: 65 },
    rule: 'ignored-operand/v1',
    mutations: [{ rule: 'ignored-operand/v1', replacement: '(a === 1 && (b, true))' }],
  };
  const sameSpan = {
    kind: 'INPUT GAP',
    location: { file: 'src/a.ts', line: 5, column: 10, start: 50, end: 55 },
    rule: 'equality-constant/v1',
  };
  const outerAssertion = {
    kind: 'ASSERTION GAP',
    location: { file: 'src/a.ts', line: 5, column: 10, start: 50, end: 65 },
    rule: 'ignored-operand/v1',
  };

  it('suppresses strictly enclosing left-drop ignored-operand INPUT GAP over inner constant INPUT GAP while keeping right-drop', () => {
    const out = suppressEnclosingDiagnostics([inner, outerLogical, outerRightDrop]);
    assert.deepEqual(out, [inner, outerRightDrop]);
  });

  it('preserves same-span diagnostics and outer ASSERTION GAP diagnostics', () => {
    const out = suppressEnclosingDiagnostics([inner, sameSpan, outerAssertion]);
    assert.equal(out.length, 3);
  });

  it('does not suppress across different files', () => {
    const otherFile = {
      ...outerLogical,
      location: { ...outerLogical.location, file: 'src/b.ts' },
    };
    const out = suppressEnclosingDiagnostics([inner, otherFile]);
    assert.equal(out.length, 2);
  });

  it('uses AST direct leftSpan to handle parenthesized left operands and reject inner sub-comparisons or right-only equalities', () => {
    // 1. Parenthesized `(tier === "student") || tier === "senior"`: outer starts at '(' (50), inner starts at 'tier' (51..69), leftSpan is [51, 69].
    const parenInner = {
      kind: 'INPUT GAP',
      site: 'eq-student',
      location: { file: 'src/fees.ts', line: 39, column: 8, start: 51, end: 69 },
      rule: 'equality-constant/v1',
      constantForm: 'false',
    };
    const parenOuter = {
      kind: 'INPUT GAP',
      site: 'drop-left',
      location: { file: 'src/fees.ts', line: 39, column: 7, start: 50, end: 90 },
      rule: 'ignored-operand/v1',
      logicalOperator: '||',
      leftSpan: [51, 69],
      mutations: [{ rule: 'ignored-operand/v1', replacement: '((tier === "student"), tier === "senior")' }],
    };
    const mutants: any[] = [
      { id: 'drop-left', site: 'drop-left', location: parenOuter.location, rule: 'ignored-operand/v1', status: 'survived', original: '(tier === "student") || tier === "senior"', replacement: '((tier === "student"), tier === "senior")' },
      { id: 'eq-student', site: 'eq-student', location: parenInner.location, rule: 'equality-constant/v1', status: 'survived', original: 'tier === "student"', replacement: '(tier, "student", false)' },
    ];
    const out1 = suppressEnclosingDiagnostics([parenInner, parenOuter] as any, mutants);
    assert.deepEqual(out1.map(d => d.site), ['eq-student']);
    assert.equal(mutants[0].coveredBy?.site, 'eq-student');
    assert.equal(mutants[0].coveredBy?.rule, 'equality-constant/v1');
    // Persisted JSON roundtrip keeps coveredBy, and renderText hides the redundant bare survived line by default.
    const roundtripped = JSON.parse(JSON.stringify({ runner: 'playwright', evaluation: 'evaluated', mutants, diagnostics: out1 }));
    assert.equal(roundtripped.mutants[0].coveredBy?.site, 'eq-student');
    const defaultText = renderText(roundtripped);
    assert.ok(!defaultText.includes('survived  ignored-operand/v1'), `redundant bare survived leaked:\n${defaultText}`);
    const verboseText = renderText(roundtripped, { verbose: true });
    assert.match(verboseText, /covered by equality-constant\/v1/);

    // 2. `x === 1 === flag || rhs`: inner `x === 1` (50..57) has same start as outer (50..74) but direct leftSpan is [50, 66] -> must NOT suppress!
    const nestedInner = {
      kind: 'INPUT GAP',
      site: 'eq-nested',
      location: { file: 'src/a.ts', line: 5, column: 1, start: 50, end: 57 },
      rule: 'equality-constant/v1',
      constantForm: 'false',
    };
    const nestedOuter = {
      kind: 'INPUT GAP',
      site: 'drop-nested',
      location: { file: 'src/a.ts', line: 5, column: 1, start: 50, end: 74 },
      rule: 'ignored-operand/v1',
      logicalOperator: '||',
      leftSpan: [50, 66],
      mutations: [{ rule: 'ignored-operand/v1', replacement: '(x === 1 === flag, rhs)' }],
    };
    assert.equal(suppressEnclosingDiagnostics([nestedInner, nestedOuter] as any).length, 2);

    // 3. `flag || tier === "senior"`: right-only equality (58..75) does not match leftSpan [50, 54] -> must NOT suppress!
    const rightInner = {
      kind: 'INPUT GAP',
      site: 'eq-right',
      location: { file: 'src/a.ts', line: 5, column: 9, start: 58, end: 75 },
      rule: 'equality-constant/v1',
      constantForm: 'false',
    };
    const rightOuter = {
      kind: 'INPUT GAP',
      site: 'drop-flag',
      location: { file: 'src/a.ts', line: 5, column: 1, start: 50, end: 75 },
      rule: 'ignored-operand/v1',
      logicalOperator: '||',
      leftSpan: [50, 54],
      mutations: [{ rule: 'ignored-operand/v1', replacement: '(flag, tier === "senior")' }],
    };
    assert.equal(suppressEnclosingDiagnostics([rightInner, rightOuter] as any).length, 2);

    // 4. Verify prepareBuiltinSwitches attaches byte leftSpan for parenthesized left operand.
    const src = 'export const f = (tier: string) => (tier === "student") || tier === "senior";\n';
    const { mutants: prepared } = prepareBuiltinSwitches(
      [{ file: 'src/fees.ts', input: Buffer.from(src), selected: () => true }],
      { dialect: 'ts', targeted: true, keep: targetedOrBoundary },
    );
    const leftDrop = prepared.find(m => m.mutatorName === 'ignored-operand/v1' && m.targeted?.form === 'left');
    const eqStudent = prepared.find(m => m.mutatorName === 'equality-constant/v1' && m.original === 'tier === "student"');
    assert.ok(leftDrop?.targeted?.leftSpan, 'expected AST leftSpan on left-drop ignored-operand/v1');
    assert.deepEqual(leftDrop.targeted.leftSpan, [eqStudent.location.start, eqStudent.location.end]);
  });
});

it('links only matching boolean conditions to equality constants', () => {
  for (const kind of ['INPUT GAP', 'ASSERTION GAP']) for (const form of ['true', 'false']) {
    const location = { file: 'a.ts', start: 4, end: 11 };
    const constant = { pureOperands: true, kind, location, rule: 'equality-constant/v1', site: 'eq', findingId: 'finding',
      mutations: [{ replacement: `(a, b, ${form})` }] };
    const condition = { kind, location, rule: 'ConditionalExpression', site: 'cond', mutations: [{ replacement: form }] };
    const { pureOperands: _pure, ...unknown } = constant;
    for (const unsafe of [unknown, { ...constant, pureOperands: false }]) {
      assert.deepEqual(suppressEnclosingDiagnostics([condition, unsafe]), [condition, unsafe]);
    }
    const mutant = { site: 'cond' };
    assert.deepEqual(suppressEnclosingDiagnostics([condition, constant], [mutant]), [constant]);
    assert.deepEqual(mutant, { site: 'cond', coveredBy: { site: 'eq', rule: constant.rule, findingId: 'finding' } });
    for (const other of [
      { ...condition, kind: kind === 'INPUT GAP' ? 'ASSERTION GAP' : 'INPUT GAP' },
      { ...condition, mutations: [{ replacement: form === 'true' ? 'false' : 'true' }] },
      { ...condition, location: { ...location, end: 12 } },
      { ...condition, location: { ...location, file: 'b.ts' } },
    ]) assert.deepEqual(suppressEnclosingDiagnostics([other, constant]), [other, constant]);
  }
});

it('carries operand purity from prepared equality edits into diagnostics', () => {
  for (const expression of ['a === b', 'next() === 1', 'q.shift() === x', 'user.name === "x"']) {
    const { mutants } = prepareBuiltinSwitches(
      [{ file: 'a.ts', input: Buffer.from(`if (${expression}) work();`), selected: () => true }],
      { dialect: 'ts', targeted: true, keep: targetedOrBoundary },
    );
    const equality = mutants.find(m => m.mutatorName === 'equality-constant/v1' && m.targeted?.form === 'true');
    assert.ok(equality);
    const gap = targetedGap({ ...equality, status: 'survived' }, { agreeing: 1, differing: [] });
    assert.ok(gap);
    assert.equal(gap.pureOperands === true, expression === 'a === b', expression);
  }
});
