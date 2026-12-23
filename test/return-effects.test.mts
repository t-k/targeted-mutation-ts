import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { renderBuiltinSwitches, prepareBuiltinSwitches } from '../src/builtin-switches.mjs';
import { compareReturns, returnDigest, returnFinding } from '../src/return-effects.mjs';
import { returnSiteLookup } from '../src/return-sites.mjs';

const siteAt = (source: string, needle: string, file = 'a.js') => {
  const start = source.indexOf(needle);
  assert.notEqual(start, -1);
  return returnSiteLookup(file, source)(start, start + needle.length);
};

test('the function an edit answers to is the nearest one with a name', () => {
  assert.equal(siteAt('function f(a) { return a || 1; }', 'a || 1')?.name, 'f');
  assert.equal(siteAt('const f = (a) => a || 1;', 'a || 1')?.name, 'f');
  assert.equal(siteAt('class C { m(a) { return a || 1; } }', 'a || 1')?.name, 'm');
  assert.equal(siteAt('const o = { get: (a) => a || 1 };', 'a || 1')?.name, 'get');
  // What a callback returns goes to the code around it, not to a caller.
  assert.equal(siteAt('function f(xs) { return xs.map(x => x || 1); }', 'x || 1')?.name, 'f');
  assert.equal(siteAt('app.get("/", (a) => { return a || 1; });', 'a || 1')?.name, undefined);
  assert.notEqual(siteAt('app.get("/", (a) => { return a || 1; });', 'a || 1'), null);
});

test('functions whose returned value says nothing are left alone', () => {
  for (const source of [
    'const top = a || 1;',
    'function f(a) { log(a || 1); }',
    'function f(a) { if (a) return; log(a || 1); }',
    'function* f(a) { return a || 1; }',
    'class C { constructor(a) { return a || 1; } }',
    'class C { set v(a) { this.x = a || 1; } }',
  ]) assert.equal(siteAt(source, 'a || 1'), null, source);
});

test('only an exported top-level function with plain parameters it does not assign can be called again', () => {
  assert.deepEqual(siteAt('export function f(a, b) { return a || b; }', 'a || b')?.parameters, ['a', 'b']);
  assert.deepEqual(siteAt('export const f = async (a) => a || 1;', 'a || 1')?.parameters, ['a']);
  assert.equal(siteAt('export const f = async (a) => a || 1;', 'a || 1')?.async, true);
  for (const source of [
    'function f(a) { return a || 1; }',
    'export function f({ a }) { return a || 1; }',
    'export function f(...a) { return a || 1; }',
    'export function f(a) { a = a + 1; return a || 1; }',
    'export function f(a) { a++; return a || 1; }',
    'export function f(a) { ({ a } = g()); return a || 1; }',
    'export function f(a) { return this.x + (a || 1); }',
    'export function f(a) { { let a = 2; return a || 1; } }',
    'export function f() { return () => ({ get: (a) => a || 1 }); }',
  ]) assert.equal(siteAt(source, 'a || 1')?.parameters, undefined, source);
});

// Runs the rendered file the way the session does: a baseline, the edit, and a control run.
function record(source: string, call: string, choose: (rule: string) => boolean = () => true) {
  const { sources, mutants, returnSites } = prepareBuiltinSwitches([{ file: 'a.js', input: source }], { targeted: true, returns: true, keep: (m) => m.targeted !== undefined && choose(m.name) });
  const mutant = mutants.find(({ id, targeted }) => returnSites.has(id) && targeted?.form === 'nullish');
  assert.ok(mutant, 'an edit with a function');
  const key = returnSites.get(mutant.id)!.key;
  const run = (active?: string, rows = true) => {
    const context: any = vm.createContext({ process, console });
    vm.runInContext(`globalThis.__stryker__ = { activeMutant: ${JSON.stringify(active)}, currentTestId: 't', returned: {}, returnedRows: ${rows} };`, context);
    vm.runInContext(sources[0].output.replaceAll('export ', ''), context);
    let result, error;
    try { result = vm.runInContext(call, context); } catch (caught) { error = caught; }
    return { entry: JSON.parse(JSON.stringify(context.__stryker__.returned.t?.[key] ?? null)), result, error };
  };
  const original = run(), edited = run(mutant.id), baseline = run(undefined, false);
  return { original, edited, baseline, mutant, site: returnSites.get(mutant.id)!,
    effect: compareReturns([{ test: 't', trial: edited.entry, control: original.entry }], () => returnDigest(baseline.entry)) };
}
const logical = (rule: string) => rule.startsWith('ignored-operand') || rule.startsWith('nullish');

test('a changed return value is told with the arguments it was returned for', () => {
  const { effect } = record('export function f(a, b) { return a || b; }', 'f(0, 7)', logical);
  assert.equal(effect?.status, 'changed');
  assert.deepEqual([effect?.original, effect?.edited, effect?.arguments], ['7', '0', ['0', '7']]);
});

test('an edit whose difference disappears inside the function returns the same', () => {
  const { effect } = record('function f(a) { const n = a || 1; return n >= 0 ? "ok" : "bad"; }', 'f(0)', logical);
  assert.equal(effect?.status, 'same');
});

test('objects are compared by content, and what cannot be read without running code is unknown', () => {
  const source = (value: string) => `function f(a) { const n = a || 7; return ${value}; }`;
  const changed = record(source('{ n, list: [n, "x"] }'), 'f(0)', logical).effect;
  assert.equal(changed?.status, 'changed');
  assert.deepEqual([changed.original, changed.edited], ['{ n: 7, list: [7, "x"] }', '{ n: 0, list: [0, "x"] }']);
  for (const value of ['Promise.resolve(n)', '() => n', '({ get n() { return n; } })', 'new Proxy({}, {})', 'new (class A {})()', 'Symbol("a")', '({ ["__proto__"]: n })']) {
    assert.equal(record(source(value), 'f(0)', logical).effect, null, value);
  }
});

test('a getter or a trap of a returned object never runs', () => {
  const { original } = record('let ran = 0; function f(a) { const n = a || 7; return n ? { get x() { ran++; return 1; } } : null; }', 'f(0); ran', logical);
  assert.equal(original.result, 0);
});

test('a thrown error is told by its name, without its message', () => {
  const { effect } = record('function f(a) { const n = a || 7; if (!n) throw new RangeError("token-123"); return n; }',
    'try { f(0) } catch {}', logical);
  assert.equal(effect?.status, 'changed');
  assert.deepEqual([effect.original, effect.edited], ['7', 'throws RangeError']);
  assert.ok(!JSON.stringify(effect).includes('token'));
});

test('rendering keeps results, early returns, implicit ends and names', () => {
  const source = `export function f(a) {
  if (a === 1) return;
  if (a === 2) { return [3]
  }
  for (const x of [a || 5]) { if (x > 9) return x; } // note
}
f.g = (a) => ({ v: a ?? 2 });`;
  const { output } = renderBuiltinSwitches(source, 'a.js', () => true, { targeted: true, returns: true });
  const plain: any = vm.createContext({}), switched: any = vm.createContext({ process });
  for (const [context, text] of [[plain, source], [switched, output]] as const) vm.runInContext(text.replace('export ', ''), context);
  for (const call of ['f(1)', 'f(2)', 'f(3)', 'f(10)', 'f(0)', 'f.g(null)', 'f.name', 'f.g.name', 'f.length']) {
    assert.equal(JSON.stringify(vm.runInContext(call, switched)), JSON.stringify(vm.runInContext(call, plain)), call);
  }
});

const entry = (texts: (string | null)[], more = {}) => ({ n: texts.length, hash: texts.join('|'), value: texts.some(text => text !== 'undefined'),
  ...(texts.includes(null) ? { opaque: true } : {}), rows: texts.map(text => [text, null] as [string | null, null]), ...more });
const compare = (trial: any, control: any, baseline: any = control) => compareReturns([{ test: 't', trial, control }], () => returnDigest(baseline));

test('nothing is said where runs without the edit differ, counts differ or values are missing', () => {
  assert.equal(compare(entry(['1']), entry(['2']))?.status, 'changed');
  assert.equal(compare(entry(['1']), entry(['1']))?.status, 'same');
  // A clock or a random number: the run without the edit does not repeat the baseline.
  assert.equal(compare(entry(['1']), entry(['2']), entry(['3'])), null);
  assert.equal(compare(entry(['1']), entry(['1']), entry(['3'])), null);
  // One call less shifts every value that follows it.
  assert.equal(compare(entry(['2']), entry(['1', '2'])), null);
  assert.equal(compare(entry([null]), entry(['1'])), null);
  // A function that returns nothing works through its side effects.
  assert.equal(compare(entry(['undefined']), entry(['undefined'])), null);
  assert.equal(compare(null, null), null);
  assert.equal(compare(entry(['1']), null), null);
  assert.equal(compare(entry(['1'], { over: true }), entry(['1'], { over: true })), null);
});

test('one changed test is enough, but every test has to agree that nothing changed', () => {
  const same = { trial: entry(['1']), control: entry(['1']) }, changed = { trial: entry(['3']), control: entry(['1']) };
  const unknown = { trial: entry([null]), control: entry(['1']) };
  const of = (...list: any[]) => compareReturns(list.map((item, i) => ({ test: `t${i}`, ...item })), () => returnDigest(entry(['1'])));
  assert.equal(of(same, same)?.status, 'same');
  assert.equal(of(same, unknown), null);
  const mixed = of(same, changed);
  assert.equal(mixed?.status, 'changed');
  assert.equal(mixed.test, 't1');
});

test('every combination of runs, values and tests gives the expected answer (PICT)', () => {
  const read = (suffix: string) => readFileSync(new URL(`../verification/pict/return-effects${suffix}.tsv`, import.meta.url), 'utf8').trim().split('\n').slice(1);
  const rows = read('');
  for (const seed of read('.seed')) assert.ok(rows.includes(seed), seed);
  for (const row of rows) {
    const [baseline, edited, value, kept, second, order] = row.split('\t');
    const text = { nothing: 'undefined', primitive: '1', object: '{ a: 1 }' }[value]!;
    const control = entry([text]);
    const trial = { same: entry([text]), changed: entry(['2']), fewer: entry([]), unreadable: entry([null]), missing: undefined }[edited];
    if (kept === 'dropped') { control.rows = []; if (trial) trial.rows = []; }
    const recorded = { repeats: control, differs: entry(['9']), missing: undefined }[baseline];
    const other = { none: [], same: ['1', '1'], changed: ['3', '1'], unknown: [null, '1'] }[second]!;
    const runs = [{ test: 'one', trial, control }, ...(other.length ? [{ test: 'two', trial: entry([other[0]]), control: entry([other[1]]) }] : [])];
    if (order === 'last') runs.reverse();
    const effect = compareReturns(runs as any, name => returnDigest((name === 'one' ? recorded : entry(['1'])) as any));

    const one = baseline !== 'repeats' ? 'unknown' : edited === 'changed' ? (kept === 'kept' ? 'changed' : 'unknown') : edited === 'same' ? 'same' : 'unknown';
    const answers = [['one', one], ...(second === 'none' ? [] : [['two', second]])];
    if (order === 'last') answers.reverse();
    const changed = answers.find(([, answer]) => answer === 'changed');
    const expected = changed ? ['changed', changed[0]]
      : answers.every(([, answer]) => answer === 'same') && (value !== 'nothing' || second === 'same') ? ['same', undefined] : [undefined, undefined];
    assert.deepEqual([effect?.status, (effect as any)?.test], expected, row);
  }
});

test('a call is written only with the arguments the caller gave', () => {
  const site = { name: 'f', async: false, parameters: ['a', 'b'] };
  const changed = (args?: string[]) => ({ status: 'changed' as const, test: 't', original: '1', edited: '2', ...(args ? { arguments: args } : {}) });
  assert.equal((returnFinding(changed(['1', 'undefined']), site) as any).call, 'f(1)');
  assert.equal((returnFinding(changed(['undefined', '"x"']), site) as any).call, 'f(undefined, "x")');
  assert.equal((returnFinding(changed(['1']), { ...site, async: true }) as any).call, 'await f(1)');
  assert.equal((returnFinding(changed(), site) as any).call, undefined);
  assert.equal((returnFinding(changed(['1']), { name: 'f', async: false }) as any).call, undefined);
  assert.deepEqual(returnFinding({ status: 'same' }, { async: false }), { status: 'same' });
});

test('a function is named by what holds it', () => {
  for (const [source, name] of [
    ['export default function (a) { return a || 1; }', 'default'],
    ['export default (a) => a || 1;', 'default'],
    ['const f = ((a) => a || 1);', 'f'],
    ['const f = ((a) => a || 1) as (a: number) => number;', 'f'],
    ['const f = ((a) => a || 1) satisfies unknown;', 'f'],
    ['class C { f = (a) => a || 1; }', 'f'],
    ['class C { get f() { return a || 1; } }', 'f'],
    ['module.exports.f = (a) => a || 1;', 'module.exports.f'],
    ['x += ((a) => a || 1);', undefined],
  ] as const) assert.equal(siteAt(source, 'a || 1', 'a.ts')?.name, name, source);
  // A constructor is the function of its edits, although nothing it returns is compared.
  assert.equal(siteAt('function make() { return new (class { constructor(a) { this.a = a || 1; } })(); }', 'a || 1'), null);
  assert.equal(siteAt('function f(a) { return a || 1; } }', 'a || 1'), null, 'a file that does not parse');
  assert.equal(siteAt('function f(a = 0 || 1) { return a; }', '0 || 1')?.name, 'f');
});

test('every place that leaves the function is noted, and only those', () => {
  const places = (body: string) => siteAt(`function f(a) { ${body} }`, 'a || 1')!.places.map(place => place.kind === 'nothing' ? (place.bare ? 'bare' : 'end') : place.kind);
  assert.deepEqual(places('return a || 1;'), ['value']);
  assert.deepEqual(places('if (a) return; return a || 1;'), ['bare', 'value']);
  assert.deepEqual(places('if (a) { return a || 1; }'), ['value', 'end']);
  assert.deepEqual(places('if (a) { return a || 1; } throw new E();'), ['value', 'throw']);
  assert.deepEqual(places('try { throw new E(); } catch { return a || 1; }'), ['value', 'end']);
  assert.deepEqual(places('try { return a || 1; } catch (e) { throw e; } finally { done(); }'), ['value', 'throw', 'end']);
  assert.deepEqual(places('try { throw new E(); } finally { done(); } return a || 1;'), ['throw', 'value']);
  assert.deepEqual(places('const g = () => { return 1; }; class B { m() { return 2; } } return a || 1;'), ['value']);
  // There is no room for a note after these, so nothing is said about the function.
  assert.equal(siteAt('function f(a) { if (a) return\n return a || 1; }', 'a || 1'), null);
  assert.equal(siteAt('function f(a) { if (a) { return a || 1; }}', 'a || 1'), null);
  assert.notEqual(siteAt('function f(a) { if (a) { return a || 1; } }', 'a || 1'), null);
});

test('any write to a parameter, or a second binding of its name, rules a call out', () => {
  const parameters = (body: string, head = 'export function f(a, b)') => siteAt(`${head} { ${body} return a || 1; }`, 'a || 1')!.parameters;
  for (const body of ['--b;', 'b ??= 2;', 'b = 2;', '[b] = g();', '({ x: b } = g());', '({ b = 1 } = g());', '({ x: [b] } = g());', 'for (b of g()) h();', 'for (b in g()) h();',
    'for ([b] of g()) h();', 'for ({ b } of g()) h();', 'g(arguments);', 'g(this);', 'const h = (b) => b;', 'try { g(); } catch (b) { h(); }']) {
    assert.equal(parameters(body), undefined, body);
  }
  for (const body of ['', 'g({ b });', 'g([b]);', 'g({ b: 1 });', 'g(x.b);', 'x = b;', 'x[b] = 1;', 'g(-b, !b);', 'if (b === 2) g();', 'for (const x of b) g(x);']) {
    assert.deepEqual(parameters(body), ['a', 'b'], body);
  }
  assert.equal(parameters('', 'export default function f(a, b)'), undefined);
  assert.equal(parameters('', 'export function f(this, a)'), undefined);
  assert.equal(siteAt('export const [f] = [(a) => a || 1];', 'a || 1')?.parameters, undefined);
  assert.equal(siteAt('const f = (a) => a || 1;', 'a || 1')?.parameters, undefined);
  assert.equal(siteAt('export const o = { f: (a) => a || 1 };', 'a || 1')?.parameters, undefined);
});

test('the pair that differs is found behind equal ones, and an unnamed function has no name to show', () => {
  const effect = compare(entry(['1', '2', '4', '9']), entry(['1', '2', '3', '5']));
  assert.deepEqual([effect?.status, (effect as any).original, (effect as any).edited], ['changed', '3', '4']);
  assert.equal(compareReturns([], () => null), null);
  assert.deepEqual(returnFinding({ status: 'same' }, { name: 'f', async: false }), { status: 'same', function: 'f' });
});

test('return and throw without following space stay valid syntax, and overriding finally blocks are skipped', () => {
  const { output } = renderBuiltinSwitches('export function f(x) { return(x || 1); }', 'a.js', () => true, { targeted: true, returns: true });
  assert.doesNotMatch(output, /\breturn__tmt/);
  const ctx: any = vm.createContext({ process });
  vm.runInContext(output.replace('export ', ''), ctx);
  assert.equal(vm.runInContext('f(0)', ctx), 1);
  assert.equal(siteAt('export function g(x) { try { return x || 1; } finally { return 9; } }', 'x || 1'), null);
});
