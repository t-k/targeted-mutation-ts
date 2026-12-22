import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { verdict } from '../src/analysis.mjs';
import { analyzeUndoneChanges, analyzeUndoneChangesAsync, planUndo } from '../src/change-undone.mjs';
import { runVitest, withCopy } from '../src/vitest.mjs';

async function repository(action) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-undo-p1-')));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { encoding: 'latin1', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    git('init', '-q');
    return await action(root, git);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const plan = (old, current, file = 'f.ts') => repository((root, git) => {
  writeFileSync(join(root, file), old);
  git('add', '.');
  git('commit', '-qm', 'old');
  writeFileSync(join(root, file), current);
  const patch = git('diff', '--text', '--no-color', '--unified=0', 'HEAD', '--', file);
  return planUndo(file, Buffer.from(old), Buffer.from(current), patch);
});

// O-1: the first failing test ends a trial. `later` and `other.test.ts` log each start outside the copy.
const bailFixture = (root, git, log) => {
  const note = name => `appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(name + '\n')});`;
  writeFileSync(join(root, 'subject.ts'), 'export const fee = () => 50;\n');
  // Vitest starts the larger file first when it has no earlier timings.
  writeFileSync(join(root, 'subject.test.ts'), `// ${'-'.repeat(2000)}
import { appendFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { fee } from './subject';
it('first', () => { expect(fee()).toBe(60); });
it('later', () => { ${note('later')} });
it.skip('skipped', () => {});
it('skips itself', context => { context.skip(); });
`);
  writeFileSync(join(root, 'other.test.ts'), `import { appendFileSync } from 'node:fs';
import { it } from 'vitest';
it('other', () => { ${note('other')} });
`);
  git('add', '.');
  git('commit', '-qm', 'base');
  writeFileSync(join(root, 'subject.ts'), 'export const fee = () => 60;\n');
};

for (const [name, selection] of [
  ['the Vitest CLI', {}],
  ['selected test files', { test: ['subject.test.ts', 'other.test.ts'] }],
  ['exact test specifications', { testSpecs: [{ project: '', file: 'subject.test.ts' }, { project: '', file: 'other.test.ts' }], test: ['subject.test.ts', 'other.test.ts'] }],
] as Array<[string, Record<string, unknown>]>) {
  test(`an undone change stops at its first failing test and is killed: ${name}`, () => repository(async (root, git) => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-undo-p1-log-')));
    const log = join(outside, 'log');
    try {
      bailFixture(root, git, log);
      const report = await analyzeUndoneChangesAsync(root, ['subject.ts'], { since: 'HEAD', ...selection });
      assert.deepEqual(report.mutants.map((mutant: any) => [mutant.status, mutant.tests?.map(entry => entry.name)]), [['killed', ['first']]]);
      assert.equal(report.evaluation, 'evaluated');
      // Only the baseline, which never stops early, got past the first test. Exact specifications run in the order
      // Vitest found them, so the other file can come before the failure.
      const started = readFileSync(log, 'utf8').trim().split('\n').sort();
      assert.deepEqual('testSpecs' in selection ? [...new Set(started)] : started, ['later', 'other']);
      assert.equal(started.filter(name => name === 'later').length, 1);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  }));
}

test('the synchronous analysis stops early too, and a passing trial still runs every test', () => repository(async (root, git) => {
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-undo-p1-log-')));
  const log = join(outside, 'log');
  try {
    bailFixture(root, git, log);
    // An unchanged line keeps the two changes apart.
    writeFileSync(join(root, 'subject.ts'), '// free\nexport const fee = () => 50;\n');
    git('commit', '-qam', 'comment');
    writeFileSync(join(root, 'subject.ts'), 'export const free = 0;\n// free\nexport const fee = () => 60;\n');
    const report = analyzeUndoneChanges(root, ['subject.ts'], { since: 'HEAD' });
    assert.deepEqual(report.mutants.map(mutant => mutant.status), ['survived', 'killed']);
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').sort(), ['later', 'later', 'other', 'other']);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
}));

test('only a run that was asked to end at its first failure is marked as bailed', () => repository(root => {
  writeFileSync(join(root, 'a.test.ts'), `import { expect, it } from 'vitest';
it('first', () => { expect(1).toBe(2); });
it('second', () => {});
`);
  const run = (bail?: boolean): any => withCopy(root, (workspace, temp) => runVitest(workspace, temp, { product: true, bail }));
  const names = result => result.tests.map(entry => [entry.name, entry.status]);
  const full = run();
  assert.deepEqual([full.status, full.bailed, names(full)], ['failed', undefined, [['first', 'failed'], ['second', 'passed']]]);
  const ended = run(true);
  assert.deepEqual([ended.status, ended.bailed, names(ended)], ['failed', true, [['first', 'failed']]]);
}));

// O-2 and O-3.
const passing = name => ({ id: name, project: '', file: 'a.test.ts', name, status: 'passed' });
const as = (name, status) => ({ ...passing(name), status });
const baseline = { tests: [passing('a'), passing('b'), passing('c'), as('skip', 'skipped')] };
for (const [name, run, expected] of [
  ['a bailed failure with tests missing', { status: 'failed', bailed: true, tests: [as('a', 'failed')] }, 'killed'],
  ['a bailed failure with tests not started', { status: 'failed', bailed: true, tests: [passing('a'), as('b', 'failed'), as('c', 'skipped'), as('skip', 'skipped')] }, 'killed'],
  ['a bailed failure with every test', { status: 'failed', bailed: true, tests: [passing('a'), passing('b'), as('c', 'failed'), as('skip', 'skipped')] }, 'killed'],
  ['a failure with every test', { status: 'failed', tests: [as('a', 'failed'), passing('b'), passing('c'), as('skip', 'skipped')] }, 'killed'],
  ['a failure that did not bail with tests missing', { status: 'failed', tests: [as('a', 'failed')] }, 'unstable'],
  ['a failure that did not bail with a test skipped', { status: 'failed', tests: [as('a', 'failed'), as('b', 'skipped'), passing('c'), as('skip', 'skipped')] }, 'unstable'],
  ['a bailed failure without a failed test', { status: 'failed', bailed: true, tests: [passing('a')] }, 'unstable'],
  ['a bailed failure with an unknown test', { status: 'failed', bailed: true, tests: [as('a', 'failed'), passing('new')] }, 'unstable'],
  ['a bailed failure of an unknown test', { status: 'failed', bailed: true, tests: [as('new', 'failed')] }, 'unstable'],
  ['a bailed failure with a renamed test', { status: 'failed', bailed: true, tests: [{ ...as('a', 'failed'), name: 'renamed' }] }, 'unstable'],
  ['a bailed failure with a test listed twice', { status: 'failed', bailed: true, tests: [as('a', 'failed'), as('a', 'failed')] }, 'unstable'],
  ['a bailed failure with a skipped test that now passes', { status: 'failed', bailed: true, tests: [as('a', 'failed'), as('skip', 'passed')] }, 'unstable'],
  ['a bailed failure of a test the baseline skipped', { status: 'failed', bailed: true, tests: [as('skip', 'failed')] }, 'unstable'],
  ['a pass with tests missing', { status: 'passed', tests: [passing('a')] }, 'unstable'],
  ['a pass marked as bailed with tests missing', { status: 'passed', bailed: true, tests: [passing('a')] }, 'unstable'],
  ['a pass marked as bailed with a test skipped', { status: 'passed', bailed: true, tests: [passing('a'), passing('b'), as('c', 'skipped'), as('skip', 'skipped')] }, 'unstable'],
  ['a pass with an unknown test', { status: 'passed', tests: [...baseline.tests, passing('new')] }, 'unstable'],
  ['a pass with every test', { status: 'passed', tests: baseline.tests }, 'survived'],
  ['a bailed timeout', { status: 'timeout', bailed: true, tests: [as('a', 'failed')] }, 'timeout'],
] as Array<[string, any, string]>) {
  test(`verdict of ${name}: ${expected}`, () => assert.equal(verdict(run, baseline), expected));
}

// O-4 to O-6: edits by what they do at runtime. Every name carries the slot, so an edit keeps its own hunk.
type EditPair = [name: string, old: (n: number) => string, current: (n: number) => string];
const typeEdits: EditPair[] = [
  ['type alias', n => `export type T${n} = 1;`, n => `export type T${n} = 1 | 2;`],
  ['added type alias', () => '', n => `export type T${n} = { a: string };`],
  ['interface', n => `interface I${n} { a: 1 }`, n => `interface I${n} { a: 1; b?: string }`],
  ['import type', () => '', n => `import type { A${n} } from './types${n}';`],
  ['inline type import', n => `import { v${n} } from './v${n}';`, n => `import { v${n}, type V${n} } from './v${n}';`],
  ['export type', () => '', n => `export type { B${n} } from './types${n}';`],
  ['export type star', () => '', n => `export type * from './types${n}';`],
  ['type annotation', n => `export let x${n} = f();`, n => `export let x${n}: number = f();`],
  ['parameter and return types', n => `function g${n}(a) { return a; }`, n => `function g${n}(this: void, a?: string): string | undefined { return a; }`],
  ['type arguments', n => `const m${n} = new Map();`, n => `const m${n} = new Map<string, number>();`],
  ['type parameters', n => `function h${n}(a) {}`, n => `function h${n}<T extends string>(a: T) {}`],
  ['as, satisfies and non-null', n => `const c${n} = q.r.s;`, n => `const c${n} = ((q as Q).r!.s) satisfies number;`],
  ['a cast that needs parentheses', n => `const w${n} = await f();\nconst z${n} = a + b;`, n => `const w${n} = (await f()) as T;\nconst z${n} = (a + b) as number;`],
  ['declare const', () => '', n => `declare const d${n}: number;`],
  ['declare function', () => '', n => `declare function df${n}(): void;`],
  ['declare class', () => '', n => `declare class DC${n} { a: 1 }`],
  ['declare enum', () => '', n => `declare enum DE${n} { A }`],
  ['declare global', () => '', n => `declare global { interface W${n} {} }`],
  ['type-only namespace', () => '', n => `namespace TN${n} { export type A = 1 }`],
  ['overload', n => `function o${n}(a) {}`, n => `function o${n}(a: string): void;\nfunction o${n}(a: any) {}`],
  ['declared class field', n => `class P${n} {\n}`, n => `class P${n} {\n  declare d: 1;\n  declare static s: 1;\n}`],
  ['abstract class field', n => `abstract class P${n} {\n}`, n => `abstract class P${n} {\n  abstract a: string;\n}`],
  ['annotation of a class field without initializer', n => `class P${n} { a; static s }`, n => `class P${n} { a?: string; static s: number }`],
  ['class property type', n => `class Q${n} { a: string; b: number = 1 }`, n => `class Q${n} { private readonly a!: number; protected b: 1 | 2 = 1 }`],
  ['implements and abstract', n => `class R${n} { m() {} }`, n => `abstract class R${n}<T> implements I { abstract z(): T; public m(): void {} }`],
];
const runtimeEdits: EditPair[] = [
  ['enum member', n => `export enum E${n} { A = 1 }`, n => `export enum E${n} { A = 2 }`],
  ['added enum', () => '', n => `enum E${n} { A }`],
  ['const enum', n => `const enum CE${n} { A = 1 }`, n => `const enum CE${n} { A = 2 }`],
  ['parameter property', n => `class A${n} { constructor(x: number) {} }`, n => `class A${n} { constructor(public x: number) {} }`],
  ['readonly parameter property', n => `class A${n} { constructor(x: number) {} }`, n => `class A${n} { constructor(readonly x: number) {} }`],
  ['class field initializer', n => `class F${n} { x: number }`, n => `class F${n} { x: number = 1 }`],
  // With `useDefineForClassFields` these define a property, and in a subclass they overwrite the inherited one.
  ['class field without initializer', n => `class A${n} { }`, n => `class A${n} { x: string; }`],
  ['static class field without initializer', n => `class A${n} { }`, n => `class A${n} { static x: number; }`],
  ['field that shadows an inherited one', n => `class B${n} extends A { }`, n => `class B${n} extends A { name: string; }`],
  ['declared field made a real one', n => `class B${n} extends A { declare name: string; }`, n => `class B${n} extends A { name: string; }`],
  ['class field value', n => `class F${n} { x = 1 }`, n => `class F${n} { x = 2 }`],
  ['static class field', n => `class F${n} { static x: number }`, n => `class F${n} { static x: number = 1 }`],
  ['field moved into the constructor', n => `class F${n} { x = 1; constructor() {} }`, n => `class F${n} { x: number; constructor() { this.x = 1; } }`],
  ['private name', n => `class F${n} { m(o) { return true } }`, n => `class F${n} { #x: number; m(o) { return true } }`],
  ['accessor field', n => `class F${n} { x: number }`, n => `class F${n} { accessor x: number }`],
  ['computed field key', n => `class F${n} { }`, n => `class F${n} { [key(${n})]: number }`],
  ['namespace value', n => `namespace N${n} { export const a = 1 }`, n => `namespace N${n} { export const a = 2 }`],
  ['value import', () => '', n => `import { w${n} } from './w${n}';`],
  ['import type made a value import', n => `import type { w${n} } from './w${n}';`, n => `import { w${n} } from './w${n}';`],
  ['side effect import', () => '', n => `import './side${n}';`],
  ['import equals', () => '', n => `import r${n} = require('./r${n}');`],
  ['value export', () => '', n => `export { w${n} } from './w${n}';`],
  ['star export', () => '', n => `export * from './w${n}';`],
  ['initializer', n => `export let x${n}: number = 1;`, n => `export let x${n}: number = 2;`],
  ['value beside a type', n => `const y${n} = 1;`, n => `const y${n}: number = 2;`],
  ['end of an optional chain', n => `const oc${n} = a?.b.c;`, n => `const oc${n} = (a?.b).c;`],
  ['order of operations', n => `const op${n} = a * b + c;`, n => `const op${n} = a * (b + c);`],
  ['name of an assigned function', n => `let fn${n}; fn${n} = () => 1;`, n => `let fn${n}; (fn${n}) = () => 1;`],
  ['directive', n => `function u${n}() { 'use strict'; }`, n => `function u${n}() { ('use strict'); }`],
  ['default parameter', n => `function p${n}(a?: number) {}`, n => `function p${n}(a: number = 1) {}`],
  ['decorator', n => `class D${n} { m() {} }`, n => `class D${n} { @log m() {} }`],
  ['decorator of a field', n => `class D${n} { m: string }`, n => `class D${n} { @log m: string }`],
  // `emitDecoratorMetadata` writes these types into the program.
  ['type under a decorator', n => `@inject class D${n} { constructor(a: Foo) {} }`, n => `@inject class D${n} { constructor(a: Bar) {} }`],
];
const between = n => `export const keep${n} = ${n};`;
const file = (slots: string[]) => [between(1000), ...slots.flatMap((slot, n) => [...(slot ? [slot] : []), between(n)])].join('\n') + '\n';

for (const [name, old, current] of typeEdits) {
  test(`a change of types only is not put back: ${name}`, async () => {
    assert.deepEqual(await plan(file([old(0)]), file([current(0)])), []);
    assert.deepEqual(await plan(file([current(0)]), file([old(0)])), []);
  });
}
for (const [name, old, current] of runtimeEdits) {
  test(`a change of the program is put back: ${name}`, async () => {
    assert.ok((await plan(file([old(0)]), file([current(0)]))).length >= 1);
    assert.ok((await plan(file([current(0)]), file([old(0)]))).length >= 1);
  });
}

test('type-only changes are left out of every TypeScript dialect and not of JavaScript', async () => {
  for (const name of ['f.ts', 'f.mts', 'f.cts', 'f.tsx']) {
    assert.deepEqual(await plan('export const a = 1;\n', 'export const a: number = 1;\n', name), [], name);
    assert.equal((await plan('export const a = 1;\n', 'export const a: number = 2;\n', name)).length, 1, name);
  }
  assert.deepEqual(await plan('export const a: 1;\n', 'export const a: 2;\n', 'f.d.ts'), []);
  assert.equal((await plan('const a = <b>x</b>;\n', 'const a: J = <b>y</b>;\n', 'f.tsx')).length, 1);
  assert.deepEqual(await plan('const a = <b>x</b>;\n', 'const a: J = <b>x</b>;\n', 'f.tsx'), []);
  // A field without an initializer defines a property in JavaScript.
  assert.equal((await plan('class A {\n}\n', 'class A {\n  a;\n}\n', 'f.js')).length, 1);
  // A file that becomes a module only through types.
  assert.deepEqual(await plan('const a = 1;\n', 'const a = 1;\nexport type A = 1;\n'), []);
});

test('a type changed in several hunks that do not parse alone is not tried, not even together', async () => {
  const old = 'type A = {\n  a: 1;\n  b: 2;\n};\nexport const c = 1;\n';
  const current = 'type A = Wrap<{\n  a: 1;\n  b: 2;\n}>;\nexport const c = 1;\n';
  assert.deepEqual(await plan(old, current), []);
  // With a change of the program beside it, the file is still tried as a whole.
  const both = await plan(old, current.replace('c = 1', 'c = 2').replace('export', '// c\nexport').replace('}>;\n', '}>;\n\n'));
  assert.ok(both.some(trial => trial.parses));
  assert.ok(both.some(trial => trial.together && trial.replacement.toString() === old));
  // Together also takes back a change of types that parses alone.
  const braces = 'function f(a) {\n  if (a) {\n    g(a);\n    g(1);\n  }\n}\nlet t: 1;\n';
  const planned = await plan(braces, 'function f(a) {\n  if (a)\n    g(a);\n    g(1);\n}\nlet t: 2;\n');
  assert.deepEqual(planned.map(trial => [trial.parses, trial.together === true]), [[false, false], [false, false], [true, true]]);
  assert.equal(planned.at(-1)!.replacement.toString(), braces);
});

// O-6: a seeded walk over files that mix both kinds; exactly the runtime edits are tried.
test('property: exactly the edits that change the program are put back', async () => {
  let state = 20261223;
  const random = (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * limit);
  };
  for (let round = 0; round < 60; round++) {
    const slots = Array.from({ length: 1 + random(5) }, (_, n) => {
      const runtime = random(2) === 1;
      const pool = runtime ? runtimeEdits : typeEdits;
      const [name, old, current] = pool[random(pool.length)];
      const texts = [old(n), current(n)];
      if (random(2)) texts.reverse();
      return { name, runtime, old: texts[0], current: texts[1] };
    });
    const oldText = file(slots.map(slot => slot.old));
    const currentText = file(slots.map(slot => slot.current));
    const hunks = (await plan(oldText, currentText)).filter(trial => !trial.subhunk && !trial.together);
    // The line that follows a slot tells which one a trial belongs to.
    const tried = new Set(hunks.map(trial => Number(/export const keep(\d+)/.exec(Buffer.from(currentText).subarray(trial.edit[1]).toString())?.[1])));
    const expected = slots.flatMap((slot, n) => (slot.runtime ? [n] : []));
    assert.deepEqual([...tried].sort(), expected, `round ${round}: ${slots.map(slot => slot.name).join(', ')}\n${oldText}---\n${currentText}`);
  }
});

const loaded = [{ file: 'subject.test.ts', name: 'runs', status: 'passed' }];

test('a file whose types alone changed gives no UNTESTED CHANGE and no run', () => repository((root, git) => {
  writeFileSync(join(root, 'subject.ts'), file(typeEdits.map(([, old], n) => old(n))));
  git('add', '.');
  git('commit', '-qm', 'base');
  writeFileSync(join(root, 'subject.ts'), file(typeEdits.map(([, , current], n) => current(n))));
  let runs = 0;
  const survives = { sourceTrials: () => () => { runs++; return { status: 'passed', tests: loaded }; } };
  const report = analyzeUndoneChanges(root, ['subject.ts'], { since: 'HEAD' }, survives);
  assert.deepEqual([report.evaluation, report.diagnostics, runs], ['no_sites', [], 0]);
  writeFileSync(join(root, 'subject.ts'), file(typeEdits.map(([, , current], n) => current(n))).replace('keep3 = 3', 'keep3 = 4'));
  const mixed = analyzeUndoneChanges(root, ['subject.ts'], { since: 'HEAD' }, survives);
  assert.ok(mixed.diagnostics.length >= 1);
  assert.ok(mixed.diagnostics.every(entry => entry.kind === 'UNTESTED CHANGE'));
}));

// A helper that registers tests is their `file`; the file that `node:test` ran is their `testFile`.
test('a Node test file whose tests a helper registers is not put back, and the helper is', () => repository(async (root, git) => {
  const files = ['subject.mjs', 'checks.mjs', 'helper.mjs', 'plain.mjs'];
  for (const name of files) writeFileSync(join(root, name), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  for (const name of files) writeFileSync(join(root, name), 'export const a = 2;\n');
  const tests = [
    { id: '1', file: 'helper.mjs', testFile: 'checks.mjs', name: 'registered by the helper', status: 'passed' },
    { id: '2', file: 'plain.mjs', testFile: 'plain.mjs', name: 'registered directly', status: 'passed' },
  ];
  const answer = () => ({ status: 'passed', tests });
  const reports = [
    analyzeUndoneChanges(root, files, { since: 'HEAD', runner: 'node' }, { sourceTrials: () => answer }),
    await analyzeUndoneChangesAsync(root, files, { since: 'HEAD', runner: 'node' }, { sourceTrialsAsync: () => async () => answer() }),
  ];
  for (const report of reports) assert.deepEqual(report.mutants.map(mutant => mutant.location.file).sort(), ['helper.mjs', 'subject.mjs']);
}));

// O-7.
test('undone changes report their progress', () => repository(async (root, git) => {
  const old = 'const helper = 0;\n// 1\nexport const a = 1;\n// 2\nexport const b = 1;\n';
  writeFileSync(join(root, 'subject.ts'), old);
  git('add', '.');
  git('commit', '-qm', 'base');
  writeFileSync(join(root, 'subject.ts'), old.replaceAll('= 1', '= 2').replace('helper = 0', 'helper = 1'));
  const answer = settings => {
    if (!settings?.trial) return { status: 'passed', tests: loaded };
    // One change does not load alone, so the file is also tried as a whole.
    return settings.trial.replacement.startsWith('const helper') && !settings.trial.together
      ? { status: 'error', tests: [], errors: ['ReferenceError: x'], moduleErrors: ['ReferenceError: x'] } : { status: 'passed', tests: loaded };
  };
  const messages: string[] = [];
  const onProgress = (message: string) => messages.push(message.replace(/\d+\.\d+s elapsed/, 'Ns elapsed').replace(/ \(est\. [^)]*\)/, ''));
  const expected = [
    'Running baseline tests for undone changes...',
    'Undone changes: running 3 trial(s)...',
    'Undone changes: 1/3 completed (Ns elapsed)',
    'Undone changes: 2/3 completed (Ns elapsed)',
    'Undone changes: 3/3 completed (Ns elapsed)',
    'Undone changes (whole files): running 1 trial(s)...',
    'Undone changes (whole files): 1/1 completed (Ns elapsed)',
  ];
  analyzeUndoneChanges(root, ['subject.ts'], { since: 'HEAD', onProgress }, { sourceTrials: () => answer });
  assert.deepEqual(messages, expected);
  messages.length = 0;
  await analyzeUndoneChangesAsync(root, ['subject.ts'], { since: 'HEAD', onProgress, concurrency: 2 }, { sourceTrialsAsync: () => async settings => answer(settings) });
  assert.deepEqual(messages, expected);
  // A reused baseline is not announced.
  messages.length = 0;
  await analyzeUndoneChangesAsync(root, ['subject.ts'], { since: 'HEAD', onProgress, existingBaseline: { status: 'passed', plain: true, tests: loaded } },
    { sourceTrialsAsync: () => async settings => answer(settings) });
  assert.deepEqual(messages, expected.slice(1));
  // A trial a signal stopped is not counted as completed.
  messages.length = 0;
  const controller = new AbortController();
  await analyzeUndoneChangesAsync(root, ['subject.ts'], { since: 'HEAD', onProgress, concurrency: 1, signal: controller.signal }, { sourceTrialsAsync: () => async (settings: any) => {
    if (!settings?.trial) return answer(settings);
    if (settings.trial.site.location.line === 3) controller.abort('SIGINT');
    return controller.signal.aborted ? { status: 'error', tests: [], output: 'aborted' } : answer(settings);
  } });
  assert.deepEqual(messages.filter(message => message.includes('completed')), ['Undone changes: 1/3 completed (Ns elapsed)']);
}));

test('the CLI prints the progress of undone changes, and every Vitest project ends early', () => repository((root, git) => {
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-undo-p1-log-')));
  try {
    const log = join(outside, 'log');
    bailFixture(root, git, log);
    writeFileSync(join(root, 'vitest.config.ts'), `import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { projects: [
  { test: { name: 'one', include: ['subject.test.ts'] } },
  { test: { name: 'two', include: ['other.test.ts'] } },
] } });
`);
    const run = spawnSync(process.execPath, ['bin/tmt.mjs', 'analyze', root, 'subject.ts', '--since', 'HEAD', '--undo-changes', '--progress', '--format', 'json'],
      { encoding: 'utf8', timeout: 120_000 });
    assert.equal(run.status, 0, run.stderr);
    const undone = JSON.parse(run.stdout).mutants.filter(mutant => mutant.rule === 'change-undone/v1');
    assert.deepEqual(undone.map(mutant => [mutant.status, mutant.tests.map(entry => [entry.project, entry.name])]), [['killed', [['one', 'first']]]]);
    assert.match(run.stderr, /\[tmt\] Undone changes: running 1 trial\(s\).*\n(?:.*\n)*\[tmt\] Undone changes: 1\/1 completed \(\d+\.\ds elapsed\)/);
    assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').sort(), ['later', 'other']);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
}));

test('nothing is announced when there is nothing to put back', () => repository((root, git) => {
  writeFileSync(join(root, 'subject.ts'), 'export const a = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  writeFileSync(join(root, 'subject.ts'), 'export const a: number = 1;\n');
  const messages: string[] = [];
  analyzeUndoneChanges(root, ['subject.ts'], { since: 'HEAD', onProgress: message => messages.push(message) }, { sourceTrials: () => () => ({ status: 'passed', tests: loaded }) });
  assert.deepEqual(messages, []);
}));
