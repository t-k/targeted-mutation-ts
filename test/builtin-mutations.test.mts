import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { Instrumenter } from '@stryker-mutator/instrumenter';
import { collectMutations } from '../src/builtin-mutations.mjs';
import { renderBuiltinSwitches } from '../src/builtin-switches.mjs';
import { byteOffsets } from '../src/source-text.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, isDebugEnabled: () => false };
async function referenceMutants(file, input) {
  const content = input.toString();
  const starts = [0];
  for (const newline of content.matchAll(/\r\n|[\n\r\u2028\u2029]/g)) starts.push(newline.index + newline[0].length);
  const bytes = byteOffsets(content);
  const instrumented = await new Instrumenter(quietLogger as any).instrument([{ name: file, content, mutate: true }], {
    excludedMutations: [], ignorers: [], plugins: null,
  });
  return instrumented.mutants.map(mutant => {
    const { start, end } = mutant.location;
    const edit = [bytes[starts[start.line] + start.column], bytes[starts[end.line] + end.column]];
    return {
      mutatorName: mutant.mutatorName,
      location: { file: mutant.fileName, start: edit[0], end: edit[1] },
      replacement: mutant.replacement,
      ...(mutant.status === 'Ignored' ? { status: 'ignored', statusReason: mutant.statusReason } : {}),
    };
  });
}

// The StrykerJS instrumenter (a development dependency) is the reference for the mutation set.
const normalize = text => text
  .replace(/Stryker was here!?/g, 'tmt-mutated')
  .replace(/\s+/g, '')
  .replace(/[()]/g, '')
  .replace(/['`]/g, '"')
  .replace(/[;,]+(?=[\]}]|$)/g, '');
const key = mutant => [mutant.mutatorName, mutant.location.start, mutant.location.end,
  mutant.location.end - mutant.location.start > 40 && !['true', 'false'].includes(mutant.replacement) ? '' : normalize(mutant.replacement)].join('|');
function tally(mutants) {
  const counts = new Map();
  for (const mutant of mutants) counts.set(key(mutant), (counts.get(key(mutant)) ?? 0) + 1);
  return counts;
}
async function compare(file) {
  const input = readFileSync(file);
  const all = await referenceMutants(file, input);
  // A file that uses `// Stryker disable` comments is compared with its ignored mutations and their reasons.
  const directives = input.includes('Stryker disable');
  const state = mutant => directives ? { ...mutant, mutatorName: `${mutant.mutatorName}/${mutant.status ?? 'live'}/${mutant.statusReason ?? ''}` } : mutant;
  const reference = (directives ? all : all.filter(mutant => mutant.status === undefined)).map(state);
  const builtIn = renderBuiltinSwitches(input, file).mutants.map(state);
  const [expected, actual] = [tally(reference), tally(builtIn)];
  return { reference: reference.length,
    missing: [...expected].filter(([entry, count]) => (actual.get(entry) ?? 0) < count).map(([entry]) => entry),
    extra: [...actual].filter(([entry, count]) => (expected.get(entry) ?? 0) < count).map(([entry]) => entry) };
}

const corpus = [
  ...readdirSync('fixtures/mutations').filter(name => /\.(?:ts|tsx|js)$/.test(name)).map(name => `fixtures/mutations/${name}`),
  ...readdirSync('src').filter(name => name.endsWith('.mjs')).map(name => `src/${name}`),
  'fixtures/shipping/src/shipping.ts', 'fixtures/eligibility/src/eligibility.ts', 'fixtures/playwright/src/save.tsx',
];

test('the built-in mutation set equals the StrykerJS set on TypeScript, TSX and JavaScript sources', async () => {
  let total = 0;
  for (const file of corpus) {
    const { reference, missing, extra } = await compare(file);
    total += reference;
    assert.deepEqual({ file, missing, extra }, { file, missing: [], extra: [] });
  }
  assert.ok(total > 12_000, `compared ${total} mutations`);
});

test('every StrykerJS mutator is represented in the fixtures', () => {
  const names = new Set(['sample.ts', 'component.tsx', 'runtime.js'].flatMap(name =>
    collectMutations(readFileSync(`fixtures/mutations/${name}`, 'utf8'), name).map(mutation => mutation.name)));
  assert.deepEqual([...names].sort(), ['ArithmeticOperator', 'ArrayDeclaration', 'ArrowFunction', 'AssignmentOperator', 'BlockStatement',
    'BooleanLiteral', 'CallExpression', 'ConditionalExpression', 'EqualityOperator', 'LogicalOperator', 'MethodExpression',
    'ObjectLiteral', 'OptionalChaining', 'Regex', 'StringLiteral', 'UnaryOperator', 'UpdateOperator']);
});

test('types, imports, enums, declarations, directives and property names are never mutated', () => {
  const source = readFileSync('fixtures/mutations/sample.ts', 'utf8');
  const mutations = collectMutations(source, 'sample.ts');
  const touched = snippet => {
    const at = source.indexOf(snippet);
    assert.ok(at >= 0, snippet);
    return mutations.filter(mutation => mutation.start < at + snippet.length && mutation.end > at && mutation.start >= at - 1).length;
  };
  for (const untouched of ["'./helper'", "declare const ambient: string;", "'circle' | 'square'", 'enum Level { Low = 1 + 1, High = Low * 2 }',
    "'quoted key'", '(limits as { extra?: number }).extra', '[head, ...rest]', '[swapA, swapB] =', '{ min: swapA } =']) {
    assert.equal(touched(untouched), 0, untouched);
  }
  assert.equal(mutations.filter(mutation => mutation.start === 0).length, 0);
  assert.equal(source.slice(...mutations.find(mutation => mutation.name === 'StringLiteral' && mutation.replacement === '"tmt-mutated"').placement), "''");
});

test('a block removal requires all lines of the block', () => {
  const source = 'export function f(a, b) {\n  if (a > b) {\n    return a - b;\n  }\n  return a + b;\n}\n';
  const all = collectMutations(source, 'f.js');
  const lineThree = collectMutations(source, 'f.js', { selected: line => line === 3 });
  assert.deepEqual(lineThree.map(mutation => [mutation.name, source.slice(mutation.start, mutation.end)]), [['ArithmeticOperator', 'a - b']]);
  const inner = collectMutations(source, 'f.js', { selected: line => line >= 2 && line <= 4 });
  assert.deepEqual(inner.map(mutation => mutation.name).sort(), ['ArithmeticOperator', 'BlockStatement', 'ConditionalExpression',
    'ConditionalExpression', 'EqualityOperator', 'EqualityOperator']);
  assert.ok(all.length > inner.length);
});

test('disable and restore comments ignore the mutations StrykerJS ignores, with the same reasons', async () => {
  const file = 'fixtures/mutations/directives.ts';
  const { reference, missing, extra } = await compare(file);
  assert.deepEqual({ missing, extra }, { missing: [], extra: [] });
  assert.ok(reference > 100, `compared ${reference} mutations`);
  const { mutants, output } = renderBuiltinSwitches(readFileSync(file), file);
  const ignored = mutants.filter(mutant => mutant.status === 'ignored');
  assert.ok(ignored.length > 30 && ignored.length < mutants.length - 30, `${ignored.length} of ${mutants.length}`);
  const reasons = {};
  for (const mutant of ignored) reasons[mutant.statusReason] = (reasons[mutant.statusReason] ?? 0) + 1;
  // The comment before a closing brace leads no node, so its reason never appears.
  assert.deepEqual(reasons, { 'Ignored using a comment': 38, 'boundary is covered by the property test': 9, 'display only': 4,
    'sizes are checked elsewhere': 4, 'not a real mutator name list follows': 2 });
  // An ignored mutation gets no switch: its id never reaches the rewritten source.
  for (const mutant of ignored) assert.ok(!output.includes(JSON.stringify(mutant.id)), mutant.replacement);
  for (const mutant of mutants.filter(mutant => mutant.status === undefined)) assert.ok(output.includes(JSON.stringify(mutant.id)));
});

test('sequence-end/v1 marks guarded length === 1 accesses as likely-equivalent (PICT matrix)', () => {
  // PICT table: docs.local/coverage-ledger/sequence-end-length-one-guard.tsv (25 rows, 87 pairs, 10 seeds)
  const cases = [
    ['ifNotEq1Throw', 'idx0', 'none', 'sameBlockAfterGuard'],
    ['ifNotEq1Return', 'atMinus1', 'none', 'sameBlockAfterGuard'],
    ['ifNotEq1Throw', 'at0', 'none', 'sameBlockAfterGuard'],
    ['ifNotEq1Throw', 'idxLast', 'none', 'sameBlockAfterGuard'],
    ['ifEq1Branch', 'idx0', 'none', 'insideThenBranch'],
    ['ifNotEq1Throw', 'idx0', 'reassign', 'sameBlockAfterGuard'],
    ['ifNotEq1Throw', 'idx0', 'methodMutate', 'sameBlockAfterGuard'],
    ['ifNotEq1Throw', 'idx0', 'elementAssign', 'sameBlockAfterGuard'],
    ['ifLengthNeq2', 'idx0', 'none', 'sameBlockAfterGuard'],
    ['none', 'idx0', 'none', 'sameBlockAfterGuard'],
    ['ifNotEq1Return', 'idxLast', 'methodMutate', 'outerScope'],
    ['ifEq1Branch', 'atMinus1', 'methodMutate', 'insideThenBranch'],
    ['ifNotEq1Return', 'idx0', 'elementAssign', 'outerScope'],
    ['ifNotEq1Throw', 'atMinus1', 'reassign', 'outerScope'],
    ['none', 'idxLast', 'reassign', 'sameBlockAfterGuard'],
    ['none', 'at0', 'elementAssign', 'sameBlockAfterGuard'],
    ['ifNotEq1Return', 'at0', 'reassign', 'outerScope'],
    ['none', 'atMinus1', 'elementAssign', 'sameBlockAfterGuard'],
    ['none', 'at0', 'methodMutate', 'sameBlockAfterGuard'],
    ['ifEq1Branch', 'idxLast', 'elementAssign', 'insideThenBranch'],
    ['ifLengthNeq2', 'at0', 'methodMutate', 'sameBlockAfterGuard'],
    ['ifLengthNeq2', 'atMinus1', 'reassign', 'sameBlockAfterGuard'],
    ['ifEq1Branch', 'at0', 'reassign', 'insideThenBranch'],
    ['ifNotEq1Throw', 'idxLast', 'none', 'outerScope'],
    ['ifLengthNeq2', 'idxLast', 'elementAssign', 'sameBlockAfterGuard'],
  ];
  const accessExpr = {
    idx0: 'arr[0]',
    idxLast: 'arr[arr.length - 1]',
    at0: 'arr.at(0)',
    atMinus1: 'arr.at(-1)',
  };
  const mutationStmt = {
    none: '',
    reassign: 'arr = other;\n',
    methodMutate: 'arr.push(99);\n',
    elementAssign: 'arr[1] = 99;\n',
  };
  for (const [guardShape, accessKind, mutationBetween, scopeRelation] of cases) {
    const expr = accessExpr[accessKind];
    const mut = mutationStmt[mutationBetween];
    let body;
    if (guardShape === 'none') {
      body = `${mut}return ${expr};`;
    } else if (guardShape === 'ifLengthNeq2') {
      body = `if (arr.length !== 2) throw new Error('bad');\n${mut}return ${expr};`;
    } else if (guardShape === 'ifEq1Branch') {
      body = `if (arr.length === 1) {\n  ${mut}return ${expr};\n}\nreturn null;`;
    } else {
      const exit = guardShape === 'ifNotEq1Throw' ? "throw new Error('bad');" : 'return null;';
      if (scopeRelation === 'outerScope') {
        body = `if (arr.length !== 1) ${exit}\n${mut}if (flag) {\n  return ${expr};\n}\nreturn null;`;
      } else {
        body = `if (arr.length !== 1) ${exit}\n${mut}return ${expr};`;
      }
    }
    const source = `export function pick(arr, other, flag) {\n${body}\n}\n`;
    const ends = collectMutations(source, 'pick.js', { targeted: true })
      .filter(m => m.name === 'sequence-end/v1');
    assert.equal(ends.length, 1, `expected 1 sequence-end/v1 mutant for ${guardShape}/${accessKind}/${mutationBetween}/${scopeRelation}`);
    const expectHint = ['ifNotEq1Throw', 'ifNotEq1Return', 'ifEq1Branch'].includes(guardShape) && mutationBetween === 'none';
    assert.equal(
      ends[0].targeted?.equivalenceHint,
      expectHint ? 'likely-equivalent' : undefined,
      `equivalenceHint mismatch for ${guardShape}/${accessKind}/${mutationBetween}/${scopeRelation}`,
    );
  }
});

test('sequence-end/v1 marks scripts/release-manifests.mts main[0] reads after main.length !== 1 guard as likely-equivalent', () => {
  const source = readFileSync('scripts/release-manifests.mts', 'utf8');
  const ends = collectMutations(source, 'scripts/release-manifests.mts', { targeted: true })
    .filter(m => m.name === 'sequence-end/v1' && source.slice(m.start, m.end) === 'main[0]');
  assert.equal(ends.length, 6);
  for (const mutant of ends) {
    assert.equal(mutant.targeted?.equivalenceHint, 'likely-equivalent');
    assert.match((mutant.targeted?.equivalenceReason as any) ?? '', /main\.length === 1/);
  }
});

test('sequence-end/v1 does not mark likely-equivalent when guard condition mutates, bracket-calls, or aliases the array', async () => {
  const { targetedGap } = await import('../src/targeted-gaps.mjs');
  const unsafeSources = [
    'export function f(a) { if (a.length === 1 && a.push(2)) return a[0]; return null; }\n',
    'export function f(a) { if (a.length !== 1 || a.push(2)) throw new Error("x"); return a[0]; }\n',
    'export function f(a) { if (a.length === 1) { a["push"](2); return a[0]; } return null; }\n',
    'export function f(a) { if (a.length === 1) { const b = a; return a[0]; } return null; }\n',
    'export function f(a) { const alias = a; if (a.length === 1) { alias.push(2); return a.at(0); } return null; }\n',
    'export function f(a, grow) { if (a.length === 1 && grow()) return a[0]; return null; }\n',
    'export async function f(a, p) { if (a.length !== 1) throw new Error("x"); await p; return a[0]; }\n',
    'export function f(a, alias = a) { if (a.length !== 1) return null; alias.push(2); return a.at(0); }\n',
    'export function f(a) { const holder = { a }; if (a.length !== 1) return null; holder.a.push(2); return a[0]; }\n',
  ];
  for (const source of unsafeSources) {
    const ends = collectMutations(source, 'unsafe.js', { targeted: true })
      .filter(m => m.name === 'sequence-end/v1');
    assert.equal(ends.length, 1, source);
    assert.equal(ends[0].targeted?.equivalenceHint, undefined, source);
  }
  // Observed value difference (including outside-test observations with string-array `differ`) overrides static hints.
  for (const seen of [
    { agreeing: 0, differing: [{ id: 't1', file: 'a.test.js', name: 'differs' }], differ: ['[1, 2]'], agree: [] },
    { agreeing: 0, differing: [], outside: true, differ: ['[1, 2]'], agree: [] },
  ]) {
    const gap = targetedGap({
      id: 'm1',
      mutatorName: 'sequence-end/v1',
      original: 'a[0]',
      replacement: 'a.at(-1)',
      edit: [0, 4],
      location: { file: 'a.js', line: 1, column: 1 },
      status: 'survived',
      evidence: 'reexecuted',
      targeted: {
        operator: 'idx0',
        form: 'at-1',
        left: 'a',
        equivalenceHint: 'likely-equivalent',
        equivalenceReason: 'static guess',
      },
    }, seen);
    assert.equal(gap?.kind, 'ASSERTION GAP');
    assert.equal(gap?.equivalenceHint, undefined);
    assert.equal(gap?.ignoreSelector, undefined);
  }
});

test('multiline edits include the reported line and interior lines', () => {
  for (const [source, name] of [
    ['const x = {\n ...a,\n ...b\n};', 'merge-precedence/v1'],
    ['const x = a &&\n b &&\n c ? d : e;', 'ConditionalExpression'],
    ['a.push(\n flag ? b\n : c);', 'CallExpression'],
  ]) {
    for (const selectedLine of [1, 2, 5]) {
      const edits = collectMutations(source, 'f.ts', { targeted: true, selected: line => line === selectedLine });
      assert.equal(edits.some(edit => edit.name === name), selectedLine !== 5, name + ' line ' + selectedLine);
    }
  }
});

for (const source of [
  'log(\n  foo,\n  a > b,\n);',
  'throw new Err(\n  foo,\n  a > b,\n);',
  'Math.min(\n  Math.max(v,\n    0),\n  100)',
]) {
  test('partial selections only return full-scan edits for ' + source.split('\n')[0], () => {
    const full = collectMutations(source, 'f.ts', { targeted: true });
    assert.ok(full.length);
    for (let mask = 1; mask < 15; mask++) {
      const edits = collectMutations(source, 'f.ts', { targeted: true, selected: line => Boolean(mask & (1 << (line - 1))) });
      for (const edit of edits) assert.partialDeepStrictEqual(full, [edit], 'mask ' + mask);
    }
  });
}

test('only active full equality constants replace built-in condition edits', () => {
  const source = 'if (a === b) work();';
  const full = { targeted: true };
  const edits = (options, text = source) => collectMutations(text, 'a.ts', options);
  const conditions = mutations => mutations.filter(m => m.name === 'ConditionalExpression').map(m => m.replacement);
  assert.deepEqual(conditions(edits({ targeted: false })), ['true', 'false']);
  assert.deepEqual(conditions(edits({ ...full, excludeRules: ['equality-constant/v1'] })), ['true', 'false']);
  const ignored = edits(full, source + ' // tmt:ignore[equality-constant] intentional');
  assert.equal(ignored.filter(m => m.name === 'equality-constant/v1' && m.ignored !== undefined).length, 2);
  assert.deepEqual(conditions(ignored), ['true', 'false']);
  for (const form of ['true', 'false']) {
    assert.deepEqual(conditions(edits(full, source + ` // tmt:ignore[equality-constant:${form}] intentional`)), [form]);
  }
  const active = edits(full);
  assert.deepEqual(active.filter(m => m.name === 'equality-constant/v1').map(m => m.targeted.form), ['true', 'false']);
  assert.deepEqual(conditions(active), []);
});

test('full only deduplicates equality conditions with pure operands', () => {
  for (const [pure, expressions] of [
    [true, ['a === b', 'a === 1', '(this) === null', 'true === false', '(-1) === +2', '(-1n) === 0n', "typeof x === 'string'", "typeof (x) === 'object'", "typeof this === 'object'"]],
    [false, ['next() === 1', 'q.shift() === x', 'user.name === "x"', 'a === (next())', 'a === +1n', 'a === -x', 'a === -(-1)', "typeof f() === 'string'", "typeof a.b === 'string'", "typeof a[0] === 'string'", "typeof +x === 'number'"]],
  ] as const) for (const expression of expressions) {
    const edits = collectMutations(`if (${expression}) work();`, 'a.ts', { targeted: true });
    assert.deepEqual(edits.filter(m => m.name === 'equality-constant/v1').map(m => m.targeted?.pureOperands === true),
      [pure, pure], expression);
    assert.deepEqual(edits.filter(m => m.name === 'ConditionalExpression').map(m => m.replacement),
      pure ? [] : ['true', 'false'], expression);
  }
});

test('deduplicated conditions still count against statement removal', () => {
  const removals = (targeted: boolean) => collectMutations('// Stryker disable EqualityOperator\nfoo(a === b);', 'a.ts', { targeted })
    .filter(m => m.name === 'CallExpression').map(m => m.replacement);
  assert.deepEqual(removals(false), []);
  assert.deepEqual(removals(true), removals(false));
});
