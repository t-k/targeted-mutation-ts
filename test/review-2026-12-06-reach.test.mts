import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { analyze, baselineRunSymbol } from '../src/analysis.mjs';
import { renderBuiltinSwitches, targetedOrBoundary } from '../src/builtin-switches.mjs';
import { targetedRules } from '../src/builtin-mutations.mjs';
import { countExercisedMutants, reportRecordsReachability } from '../src/exercise-gate.mjs';
import { extractLoopCounterNonNegative, extractReachability } from '../src/reachability.mjs';
import { targetedGap } from '../src/targeted-gaps.mjs';

const cli = new URL('../bin/tmt.mjs', import.meta.url).pathname;

// A7: a run of plain source rewrites says whether the suite still passes, not whether it ran the edit.
async function unloadedFixture(callback) {
  const root = mkdtempSync(join(tmpdir(), 'tmt-reach-a7-'));
  try {
    mkdirSync(join(root, 'test'));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'reach-a7', type: 'module' }));
    writeFileSync(join(root, 'used.mjs'), 'export const yes = (n) => n >= 18;\n');
    writeFileSync(join(root, 'orphan.mjs'), 'export const other = (n) => n > 3 && n < 10;\n');
    writeFileSync(join(root, 'test/a.test.mjs'),
      "import {expect,it} from 'vitest'; import {yes} from '../used.mjs'; it('a', () => expect(yes(20)).toBe(true));\n");
    return await callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('A7: a source-rewrite analysis declares that it did not record reachability', () => unloadedFixture(async root => {
  const report = await analyze(root, ['orphan.mjs'], { audit: true, mutators: 'targeted' });
  assert.ok(report.mutants.some(mutant => mutant.status === 'survived'), JSON.stringify(report.mutants.map(m => m.status)));
  assert.equal(report.capabilities?.reachability, false);
  assert.equal(reportRecordsReachability(report), false);
  assert.equal(countExercisedMutants(report), 0);
}));

test('A7: the declared capabilities keep the recorded baseline run for the undo-changes phase', () => unloadedFixture(async root => {
  const report = await analyze(root, ['used.mjs'], { audit: true, mutators: 'targeted' });
  assert.equal(report.capabilities?.reachability, false);
  const baseline = report[baselineRunSymbol];
  assert.ok(baseline, 'the source-rewrite report lost its recorded baseline run');
  assert.equal(baseline.status, 'passed');
  assert.equal(baseline.plain, true);
  assert.ok(Array.isArray(baseline.tests) && baseline.tests.length > 0, JSON.stringify(baseline));
  assert.equal(Object.keys(report).includes(String(baselineRunSymbol)), false);
}));

test('A7: --audit --require-exercised fails on a file no test loads', () => unloadedFixture(root => {
  const result = spawnSync(process.execPath, [cli, 'analyze', root, 'orphan.mjs', '--audit', '--require-exercised', '--format', 'json'],
    { encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /--require-exercised failed: this run did not record reachability/);
  assert.equal(JSON.parse(result.stdout).capabilities.reachability, false);
}));

// C10: dropping the lower bound of a clamp shows only for a value below that bound.
test('C10: clamp-bound advice names the direction that tells the edit apart', () => {
  const gap = boundKind => targetedGap({
    id: 's', location: { file: 'a.ts', line: 1, column: 1 }, mutatorName: targetedRules.clampBound, status: 'survived',
    original: 'Math.min(Math.max(x, 0), 10)', replacement: 'Math.max(x, 0)', edit: [0, 1], targeted: { boundKind },
  }, { differing: [], agreeing: [{ file: 't', name: 'n' }] });
  assert.match(gap('lower').missing, /a test in which the value falls below the lower clamp bound/);
  assert.match(gap('upper').missing, /a test in which the value exceeds the upper clamp bound/);
});

// C12: a length, size or byteLength is non-negative only on a value known to be built in.
const receivers = {
  Identifier: 'items', MemberChain: 'this.items', CustomCall: 'load()', ArrayLiteral: '[a, b]', StringLiteral: "'abc'",
  Template: '`${a}b`', NewCollection: 'new Set(xs)', NewBuffer: 'new ArrayBuffer(n)', NewTypedArray: 'new Uint8Array(n)',
  ObjectKeys: 'Object.keys(o)', ArrayFrom: 'Array.from(xs)',
};
const builtIn = {
  ArrayLiteral: ['length'], StringLiteral: ['length'], Template: ['length'], ObjectKeys: ['length'], ArrayFrom: ['length'],
  NewCollection: ['size'], NewBuffer: ['byteLength'], NewTypedArray: ['length', 'byteLength'],
};
const lengthRows = readFileSync(new URL('../verification/pict/reach-length.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1).map(line => line.split('\t'));

test('C12: the PICT table holds every mandatory case', () => {
  const table = new Set(lengthRows.map(row => row.join('\t')));
  const seeds = readFileSync(new URL('../verification/pict/reach-length.seed.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
  for (const seed of seeds) assert.ok(table.has(seed), seed);
});

for (const [receiver, property, form] of lengthRows) {
  test(`C12 PICT: ${receiver}.${property} as ${form}`, () => {
    const known = builtIn[receiver]?.includes(property) ?? false;
    const text = `${receivers[receiver]}.${property}`;
    if (form === 'Plain') {
      assert.deepEqual(extractReachability(text), known ? { kind: 'nonNegative', min: 0 } : null);
    } else {
      assert.deepEqual(extractReachability(`${text} % 4`), { kind: 'remainder', divisor: 4, min: known ? 0 : -3, max: 3 });
    }
  });
}

// C13: a declaration of the same name anywhere in a scope around the site hides the loop counter.
const site = (source, marker = 'i < 0') => [source, source.indexOf(marker)];
test('C13: a loop counter hidden by another declaration around the site gives no constraint', () => {
  const hidden = {
    'preceding let': 'for (let i = 0; i < n; i++) { let i = -5; if (i < 0) x(); }',
    'preceding const': 'for (let i = 0; i < n; i++) { const i = -5; if (i < 0) x(); }',
    'preceding destructured let': 'for (let i = 0; i < n; i++) { let { i } = o; if (i < 0) x(); }',
    'nested block let': 'for (let i = 0; i < n; i++) { if (c) { let i = -1; { if (i < 0) x(); } } }',
    'function declaration': 'for (let i = 0; i < n; i++) { if (i < 0) x(); function i() {} }',
    'class declaration': 'for (let i = 0; i < n; i++) { class i {} if (i < 0) x(); }',
    'catch binding': 'for (let i = 0; i < n; i++) { try { y(); } catch (i) { if (i < 0) x(); } }',
    'inner for let': 'for (let i = 0; i < n; i++) { for (let i = -3; i < 2; i++) { if (i < 0) x(); } }',
    'inner for-of': 'for (let i = 0; i < n; i++) { for (const i of xs) { if (i < 0) x(); } }',
    'arrow parameter': 'for (let i = 0; i < n; i++) { xs.map(i => i < 0); }',
    'function var': 'for (let i = 0; i < n; i++) { xs.map(function () { var i = -1; return i < 0; }); }',
    'case clause let': 'for (let i = 0; i < n; i++) { switch (k) { case 1: let i = -1; if (i < 0) x(); } }',
  };
  for (const [name, source] of Object.entries(hidden)) {
    assert.equal((extractLoopCounterNonNegative as any)(...site(source), 'i'), null, name);
  }
  const visible = {
    'plain body': 'for (let i = 0; i < n; i++) { if (i < 0) x(); }',
    'sibling in another block': 'for (let i = 0; i < n; i++) { { let i = -1; } if (i < 0) x(); }',
    'other name': 'for (let i = 0; i < n; i++) { let j = -1; if (i < 0) x(); }',
    'arrow with another parameter': 'for (let i = 0; i < n; i++) { xs.map(j => i < 0); }',
  };
  for (const [name, source] of Object.entries(visible)) {
    assert.deepEqual((extractLoopCounterNonNegative as any)(...site(source), 'i'), { kind: 'nonNegative', min: 0 }, name);
  }
});

// C14: the two ends of a search agree on one element only for the built-in searches of a plain array.
const render = source => renderBuiltinSwitches(Buffer.from(source), 'p.js', () => true, { targeted: true, keep: targetedOrBoundary });
const session = Symbol.for('targeted-mutation-ts/session');
function observe(source, prepare = '', detector = true) {
  const { output, mutants } = render(source);
  const mutant = mutants.find(candidate => candidate.mutatorName === targetedRules.ends && candidate.original.includes('.find'));
  assert.ok(mutant, source);
  const runIn = (code, state, recording) => {
    const context = vm.createContext({ __stryker__: state });
    if (detector) context.process = { getBuiltinModule: name => process.getBuiltinModule(name) };
    if (recording) (context as any)[session] = { phase: 'baseline' };
    vm.runInContext(prepare, context);
    vm.runInContext(code, context);
    context.__stryker__.currentTestId = 't0';
    return JSON.stringify(vm.runInContext('f()', context));
  };
  const state = {};
  const original = runIn(source, {}, false);
  assert.equal(runIn(output, state, true), original);
  const edited = runIn(output, { activeMutant: mutant.id }, false);
  return { original, edited, recorded: [...(state as any).observed[mutant.id].tests.t0] };
}

const searchCases = readFileSync(new URL('../verification/pict/array-search-identity.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
for (const row of searchCases) {
  const [detector, receiver, op] = row.split('\t');
  test(`array search identity: ${detector} / ${receiver} / ${op}`, () => {
    const alternate = { find: 'findLast', findLast: 'find', findIndex: 'findLastIndex', findLastIndex: 'findIndex' }[op];
    const list = receiver === 'Proxy' ? `new Proxy([1], { get(a, key) { return key === '${alternate}' ? () => 9 : a[key]; } })`
      : receiver === 'Empty' ? '[]' : '[1]';
    const source = `function f() { let calls = 0; const value = ${list}.${op}(() => { calls++; return true; }); return [value, calls]; }\n`;
    const { original, edited, recorded } = observe(source, '', detector === 'Present');
    assert.equal(JSON.parse(original)[1], receiver === 'Empty' ? 0 : 1);
    assert.equal(original === edited, receiver !== 'Proxy');
    assert.deepEqual(recorded, detector === 'Present' && receiver !== 'Proxy' ? [1, 0, 0] : [0, 0, 1]);
  });
}

test('C14: a find over at most one element of a plain array is recorded as the same', () => {
  for (const list of ['', '5', ', ']) {
    const result = observe(`function f() { return [${list}].find(function (n) { return n > 1; }) ?? null; }\n`);
    assert.equal(result.edited, result.original);
    assert.deepEqual(result.recorded, [1, 0, 0], list);
  }
});

test('C14: a find whose other end is overridden is not worked out', () => {
  const result = observe(`class Bag extends Array { findLast() { return 'other'; } }
function f() { return Bag.from([5]).find(function (n) { return n > 1; }); }\n`);
  assert.notEqual(result.edited, result.original);
  assert.deepEqual(result.recorded, [0, 0, 1]);
});

test('C14: a find whose callback shortens the array is judged on its length before the call', () => {
  const result = observe(`function f() { var a = [1, 2]; return a.find(function (n, i) { if (i === 0) a.length = 1; return i === 1; }) ?? null; }\n`);
  assert.notEqual(result.edited, result.original);
  assert.deepEqual(result.recorded, [0, 0, 1]);
});

test('C14: a find after the built-in other end was replaced is not worked out', () => {
  const result = observe('function f() { return [5].find(function (n) { return n > 1; }); }\n',
    'Array.prototype.findLast = function () { return "patched"; };');
  assert.notEqual(result.edited, result.original);
  assert.deepEqual(result.recorded, [0, 0, 1]);
});
