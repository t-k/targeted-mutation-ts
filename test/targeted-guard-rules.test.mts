import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { collectMutations, targetedRules } from '../src/builtin-mutations.mjs';
import { renderBuiltinSwitches, targetedOrBoundary } from '../src/builtin-switches.mjs';
import { targetedGap } from '../src/targeted-gaps.mjs';
import { createTypeContext } from '../src/type-equivalence.mjs';

const render = (source: string, file = 'p.mjs', profile = 'targeted') =>
  renderBuiltinSwitches(Buffer.from(source), file, () => true, { targeted: true, ...(profile === 'targeted' ? { keep: targetedOrBoundary } : {}) });
const edited = (source: string, mutant: any) => {
  const input = Buffer.from(source);
  return Buffer.concat([input.subarray(0, mutant.source.edit[0]), Buffer.from(mutant.source.replacement), input.subarray(mutant.source.edit[1])]).toString();
};
const session: any = Symbol.for('targeted-mutation-ts/session');
const count = (source: string, rule: string, file = 'a.mts') =>
  collectMutations(source, file, { targeted: true }).filter(mutation => mutation.name === rule).length;
const table = (name: string) => {
  const read = (suffix: string) => readFileSync(new URL(`../verification/pict/${name}${suffix}.tsv`, import.meta.url), 'utf8').trim().split('\n').slice(1);
  const rows = read('');
  for (const seed of read('.seed')) assert.ok(rows.includes(seed), `${name}: ${seed}`);
  return rows.map(row => row.split('\t'));
};

// Runs `f(input())` as test `t0` and returns how it ended and what it evaluated.
async function run(code: string, input: string, state: any = {}, recording = false): Promise<string> {
  const context: any = vm.createContext({ __stryker__: state, process, ...(recording ? { [session]: { phase: 'baseline' } } : {}) });
  if (recording) state.currentTestId = 't0';
  return vm.runInContext(`${code}
(async function () {
  let out;
  try { out = ['gave', await f(${input})]; } catch (error) { out = ['threw', error.name, error.message]; }
  return JSON.stringify([out, trace]);
})();`, context, { timeout: 2_000 });
}
const prelude = 'var trace = [];\nfunction see(name, value) { trace.push(name); return value; }\n';

// Switches off change nothing, each switch is its source edit, and the recording says whether the edit went another way.
async function checkRule(source: string, rule: string, input: string, expected: 'agree' | 'differ' | 'unsure', profile = 'targeted') {
  const { output, mutants } = render(source, 'p.mjs', profile);
  const mutant: any = mutants.find(candidate => candidate.mutatorName === rule);
  assert.ok(mutant, `${rule} is offered for ${source}`);
  const original = await run(source, input);
  const state: any = {};
  assert.equal(await run(output, input, state, true), original);
  const rewritten = await run(edited(source, mutant), input);
  assert.equal(await run(output, input, { activeMutant: mutant.id }), rewritten);
  const [agreed, differed, unsure] = state.observed[mutant.id].tests.t0;
  assert.equal(differed > 0 ? 'differ' : unsure > 0 ? 'unsure' : agreed > 0 ? 'agree' : 'nothing', expected);
  if (expected !== 'unsure') assert.equal(rewritten !== original, expected === 'differ');
  assert.ok(state.mutantCoverage.perTest.t0[mutant.id] > 0);
  return { mutant, mutants, output, state, original };
}

// Every edit of the full profile keeps its meaning beside the new switches.
async function checkFull(source: string, input: string) {
  const { output, mutants } = render(source, 'p.mjs', 'full');
  assert.equal(await run(output, input, {}, true), await run(source, input));
  for (const mutant of mutants as any[]) {
    if (mutant.parametric || mutant.status) continue;
    // `f` itself is replaced by some edits; how the call then fails names the variable and not the switch.
    const [bySwitch, byEdit] = [await run(output, input, { activeMutant: mutant.id }), await run(edited(source, mutant), input)];
    assert.equal(bySwitch, byEdit, `${mutant.mutatorName}: ${mutant.original} -> ${mutant.replacement}`);
  }
}

const catchBodies: Record<string, string> = {
  Fallback: "see('catch'); return 'fallback';",
  WithVar: "see('catch'); var note = 'noted'; return note;",
  WrapThrow: "see('catch'); throw new Error('wrapped');",
  RethrowOnly: 'throw error;',
};
const catchBindings: Record<string, string> = { None: '', Identifier: 'error', Pattern: "{ message = see('default', 'none') }" };

for (const [form, binding, body, last, host, outcome] of table('catch-path')) {
  test(`catch-path/v1: ${form} / ${binding} / ${body} / finally ${last} / ${host} / ${outcome}`, async () => {
    const work = "function work(fail) { see('work'); if (fail) throw new TypeError('boom'); return 'ok'; }\n";
    const parameter = catchBindings[binding];
    let source = prelude + work;
    if (form === 'TryStatement') {
      const call = host === 'Async' ? 'await work(fail)' : 'work(fail)';
      const statement = `try { ${host === 'Generator' ? 'yield' : 'return'} ${call}; } catch ${parameter && `(${parameter}) `}{ ${catchBodies[body]} }` +
        (last === 'Present' ? " finally { see('finally'); }" : '');
      source += host === 'Generator' ? `function* g(fail) { ${statement} }\nfunction f(fail) { const run = g(fail); const first = run.next(); return [first, run.next()]; }\n`
        : `${host === 'Async' ? 'async ' : ''}function f(fail) { ${statement} }\n`;
    } else {
      const handler = form === 'CatchFunction' ? `function (${parameter}) { ${catchBodies[body]} }` : `(${parameter}) => { ${catchBodies[body]} }`;
      source += form === 'CatchReference' ? `const recover = ${handler};\n` : '';
      source += `function f(fail) { return Promise.resolve(fail).then(work).catch(${form === 'CatchReference' ? 'recover' : handler}); }\n`;
    }
    const input = String(outcome === 'Fails');
    const { mutant } = await checkRule(source, targetedRules.catchPath, input, outcome === 'Fails' ? 'differ' : 'agree');
    assert.equal(mutant.targeted.form, body === 'RethrowOnly' ? 'swallow' : 'rethrow');
    await checkFull(source, input);
  });
}

test('catch-path/v1 leaves out catches that say nothing about a fallback', () => {
  for (const source of [
    'export function f() { try { g(); } catch {} }',
    'export function f() { try { g(); } catch { /* best effort */ } }',
    'export function f() { try { g(); } catch (error) { ; } }',
    'export function f() { try { } catch { h(); } }',
    'export function f() { try { g(); } finally { h(); } }',
    // Runs while the module loads, before any test: feature detection.
    'let ok = true; try { g(); } catch { ok = false; }',
    'export const f = (p) => p.catch(() => {});',
    'export const f = (p) => p.catch(() => undefined);',
    'export const f = (p) => p.catch(() => void 0);',
    'export const f = (p) => p.catch(function () {});',
    'export const f = (p) => p.catch(noop);',
    "export const f = (schema) => schema.catch('default');",
    'export const f = (p) => p.catch();',
    'export const f = (p, a, b) => p.catch(a, b);',
    'export const f = (p) => p?.catch(() => 1);',
  ]) assert.equal(count(source, targetedRules.catchPath), 0, source);
  for (const source of [
    'export function f() { try { g(); } catch { return null; } }',
    'export const f = (p) => p.catch(() => null);',
    'export const f = (p, o) => p.catch(o.recover);',
  ]) assert.equal(count(source, targetedRules.catchPath), 1, source);
});

test('catch-path/v1 names the kind of the error and keeps the test that started the call', async () => {
  const source = prelude + "function f(p) { return p.catch(() => 'fallback'); }\n";
  const { state, mutant } = await checkRule(source, targetedRules.catchPath, "Promise.reject(new RangeError('secret'))", 'differ');
  assert.deepEqual([...state.observed[mutant.id].differ], ['RangeError']);
  const { output, mutants } = render(source);
  const late: any = { currentTestId: 'first' };
  await vm.runInContext(`${output}\nconst p = f(Promise.reject(new Error('x'))); __stryker__.currentTestId = 'second'; p;`,
    vm.createContext({ __stryker__: late, process, [session]: { phase: 'baseline' } } as any));
  assert.deepEqual(Object.keys(late.observed[mutants.find(m => m.mutatorName === targetedRules.catchPath)!.id].tests), ['first']);
});

test('catch-path/v1 avoids a name the file already uses', async () => {
  const source = prelude + "const tmtError = 'mine';\nfunction f(fail) { try { if (fail) throw new TypeError(tmtError); return 1; } catch { return tmtError; } }\n";
  const { mutant } = await checkRule(source, targetedRules.catchPath, 'true', 'differ');
  assert.equal(mutant.replacement, 'catch (tmtError_) { throw tmtError_; }');
});

const guardConditions: Record<string, [string, string, string]> = {
  Name: ['v', '1', '0'], Call: ["see('test', v)", '1', '0'], NotCall: ["!see('test', v)", '0', '1'], Member: ['v.on', '{ on: 1 }', '{ on: 0 }'],
  InstanceOf: ['v instanceof Date', 'new Date(0)', '{}'], Awaited: ["await see('test', v)", '1', '0'],
};

for (const [exit, shape, condition, value, profile] of table('guard-outcome')) {
  test(`guard-outcome/v1: ${exit} / ${shape} / ${condition} / ${value} / ${profile}`, async () => {
    const [text, truthy, falsy] = guardConditions[condition];
    const leave = ({ Return: 'return;', ReturnValue: "return 'early';", Throw: "throw new Error('early');", Continue: 'continue;' } as Record<string, string>)[exit];
    const then = shape === 'Bare' ? leave : shape === 'Block' ? `{ ${leave} }` : `{ see('leaving'); ${leave} }`;
    const guard = `if (${text}) ${then}\n see('rest');`;
    const source = `${prelude}async function f(v) { ${exit === 'Continue' ? `for (const turn of [1, 2]) { ${guard} }` : guard} return 'end'; }\n`;
    const input = value === 'Truthy' ? truthy : falsy;
    const { mutant, mutants } = await checkRule(source, targetedRules.guardOutcome, input, value === 'Truthy' ? 'differ' : 'agree', profile);
    assert.equal(mutant.replacement, `(${text}, false)`);
    const same = mutants.filter(m => m.mutatorName === 'ConditionalExpression' && m.original === mutant.original && m.replacement === 'false');
    if (profile === 'full') {
      assert.equal(same.length, 1);
      await checkFull(source, input);
    } else assert.equal(same.length, 0);
  });
}

test('guard-outcome/v1 is offered once per early exit and leaves other rules their conditions', () => {
  for (const condition of ['a === b', 'a < b', '!(a === b)', 'a && b', '!(a || b)', 'a ?? b', 'true',
    '__DEV__', '!process.env.DEBUG', 'process.stdout.isTTY', 'import.meta.env.DEV', 'isServer', '!isBrowser()', 'globalThis.document', 'window.foo', 'Deno']) {
    assert.equal(count(`export function f(a, b, g) { let m; if (${condition}) return 1; return m; }`, targetedRules.guardOutcome), 0, condition);
  }
  for (const source of [
    'export function f(a) { if (a) { g(); } return 1; }',
    'export function f(a) { if (a) return 1; else return 2; }',
    'export function f(a) { for (;;) { if (a) break; } }',
    // Exhaustiveness checks.
    'export function f(a) { if (!isB(a)) { const rest: never = a; throw new Error(rest); } return 1; }',
    'export function f(a) { if (!isB(a)) { a satisfies never; return 0; } return 1; }',
    'export function f(a) { if (!isB(a)) return assertNever(a); return 1; }',
  ]) assert.equal(count(source, targetedRules.guardOutcome), 0, source);
  assert.equal(count('export function f(a, window) { if (window.closed) return 1; if (!check(a)) { throw a; } if (a) return 2; let m; if (!(m = g(a))) return m; return 3; }', targetedRules.guardOutcome), 4);
});

const receivers: Record<string, string> = {
  Plain: '{ k: 1, z: 0 }', NullProto: "Object.assign(Object.create(null), { k: 1, z: 0 })", Inheriting: 'Object.create({ up: 1 }, { k: { value: 1 }, z: { value: 0 } })',
  Array: '[1, 0]', ProxyObject: 'new Proxy({ k: 1, z: 0 }, {})', Map: "new Map([['k', 1], ['z', 0]])",
  MapSubclass: "new (class extends Map {})([['k', 1], ['z', 0]])", MapLike: "{ get: (k) => ({ k: 1, z: 0 })[k], has: (k) => k === 'k' || k === 'z' }",
};

for (const [form, receiver, entry] of table('own-key')) {
  test(`own-key/v1: ${form} / ${receiver} / ${entry}`, async () => {
    const isMap = form.startsWith('Map');
    const body = ({ In: "see('k', k) in o", NotIn: "!(see('k', k) in o)", MapIf: "o.get(see('k', k)) ? 'yes' : 'no'",
      MapNot: "!o.get(see('k', k))", MapAnd: "o.get(see('k', k)) && 1 ? 'yes' : 'no'" } as Record<string, string>)[form];
    const source = `${prelude}function f([o, k]) { return ${body}; }\n`;
    const key = receiver === 'Array' ? ({ Own: '0', OwnFalsy: '1', Inherited: "'map'", Absent: '9' } as Record<string, string>)[entry]
      : ({ Own: "'k'", OwnFalsy: "'z'", Inherited: receiver === 'Inheriting' ? "'up'" : "'constructor'", Absent: "'none'" } as Record<string, string>)[entry];
    const differs = isMap ? entry === 'OwnFalsy' : entry === 'Inherited';
    const unsure = ['ProxyObject', 'MapSubclass', 'MapLike'].includes(receiver);
    const { mutant, state } = await checkRule(source, targetedRules.ownKey, `[${receivers[receiver]}, ${key}]`, unsure ? 'unsure' : differs ? 'differ' : 'agree');
    // Without a prototype, by index, or on something that is not a Map the edit has nothing to say.
    const inapplicable = receiver === 'NullProto' || receiver === 'MapLike' || (receiver === 'Array' && entry !== 'Inherited');
    const seen = state.observed[mutant.id];
    assert.equal(seen.nonSequence === true && !seen.sequence, inapplicable);
    await checkFull(source, `[${receivers[receiver]}, ${key}]`);
  });
}

test('own-key/v1 leaves out keys and uses that cannot differ', () => {
  for (const source of [
    "export const f = (o) => 'kind' in o;",
    'export const f = (o) => 0 in o;',
    'export const f = (o) => Symbol.iterator in o;',
    "const KIND = 'kind'; export const f = (o) => KIND in o;",
    'const table = Object.create(null); export const f = (k) => k in table;',
    'export class A { #x = 1; static is(o: object) { return #x in o; } }',
    'const Object = { hasOwn() {} }; export const f = (k, o) => k in o;',
    'export const f = (m, k) => m.get(k);',
    'export const f = (m, k) => (m.get(k) ?? 1) + 1;',
    'export const f = (m, k) => m?.get(k) ? 1 : 2;',
    'export const f = (m, k, d) => m.get(k, d) ? 1 : 2;',
    'export const f = (m) => m.get() ? 1 : 2;',
    "export function f(o) { for (const k in o) g(k); }",
  ]) assert.equal(count(source, targetedRules.ownKey), 0, source);
  const inEdit = collectMutations('export const f = (k, o) => k in o.table;', 'a.mjs', { targeted: true }).find(m => m.name === targetedRules.ownKey)!;
  assert.equal(inEdit.replacement, 'Object.hasOwn(o.table, k)');
  const orderedInEdit = collectMutations('export const f = (keys, objs, i) => keys[i++] in objs[i];', 'a.mjs', { targeted: true }).find(m => m.name === targetedRules.ownKey)!;
  assert.equal(orderedInEdit.replacement, '((__tmt_k, __tmt_o) => Object.hasOwn(__tmt_o, __tmt_k))(keys[i++], objs[i])');
  const findEdit = collectMutations('export const f = (xs: number[]) => xs.find(x => x !== 0) === -1;', 'a.ts', { targeted: true }).find(m => m.name === targetedRules.ends);
  assert.ok(findEdit, 'find(...) === -1 must not be excluded by indexOf match-only check');
  const getEdit = collectMutations('export const f = (m, k) => { if (m.get(k)) g(); };', 'a.mjs', { targeted: true }).find(m => m.name === targetedRules.ownKey)!;
  assert.equal(getEdit.replacement, 'm.has(k)');
});

test('types leave out literal keys, maps without falsy values, exhaustive guards and regular expressions', () => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-guard-types-'));
  try {
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, target: 'es2022', lib: ['es2022'], module: 'esnext', moduleResolution: 'bundler', types: [] } }));
    writeFileSync(join(root, 'rules.ts'), 'export const GLOBAL = /x/g; export const ONCE = /x/; export const TEXT: string = "x";');
    const source = `import { GLOBAL, ONCE, TEXT } from './rules';
interface Box { on: boolean }
export const literalKey = (k: 'a' | 'b', o: object) => k in o;
export const indexKey = (k: number, o: object) => k in o;
export const anyKey = (k: string, o: object) => k in o;
export const objects = (m: Map<string, Box>, k: string) => m.get(k) ? 1 : 2;
export const counts = (m: Map<string, number>, k: string) => m.get(k) ? 1 : 2;
export const headers = (m: { get(k: string): string; has(k: string): boolean }, k: string) => m.get(k) ? 1 : 2;
export const untyped = (m: any, k: string) => m.get(k) ? 1 : 2;
export function exhaustive(v: 'a' | 'b') { if (isA(v)) return 1; if (!isB(v)) throw new Error('unexpected ' + v); return 2; }
export function checked(v: string) { if (!isB(v)) throw new Error('unexpected ' + v); return 2; }
export const isA = (v: string): v is 'a' => v === 'a';
export const isB = (v: string): v is 'b' => v === 'b';
export const byGlobal = (s: string) => s.replace(GLOBAL, '');
export const byOnce = (s: string) => s.replace(ONCE, '');
export const byText = (s: string) => s.replace(TEXT, '');
`;
    writeFileSync(join(root, 'subject.ts'), source);
    const typeEquivalence = createTypeContext(root, ['subject.ts']).forFile('subject.ts');
    assert.ok(typeEquivalence);
    const found = collectMutations(source, 'subject.ts', { targeted: true, typeEquivalence });
    const originals = (rule: string, live = true) => found.filter(m => m.name === rule && (m.ignored === undefined) === live).map(m => {
      const line = source.slice(0, m.start).split('\n').length - 1;
      return /(?:const|function) (\w+)/.exec(source.split('\n')[line])![1];
    });
    assert.deepEqual(originals(targetedRules.ownKey), ['anyKey', 'counts', 'untyped']);
    assert.deepEqual(originals(targetedRules.guardOutcome), ['exhaustive', 'checked']);
    assert.deepEqual(originals(targetedRules.replaceMultiplicity), ['byText']);
    assert.deepEqual(originals(targetedRules.replaceMultiplicity, false), ['byGlobal', 'byOnce']);
    assert.match(found.find(m => m.ignored)!.ignored!, /regular expression/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('replace-multiplicity/v1 records whether any search was for text', () => {
  const source = 'function f(s, a) { return s.replace(a, "-"); }';
  const { output, mutants } = render(source);
  const flags = (...searches: string[]) => {
    const state: any = {};
    vm.runInContext(`${output}\n${searches.map(search => `f('a-a', ${search});`).join('\n')}`,
      vm.createContext({ __stryker__: state, process, [session]: { phase: 'baseline' } } as any));
    const seen = state.observed[mutants[0].id];
    return [seen.sequence === true, seen.nonSequence === true];
  };
  assert.deepEqual(flags('/a/g'), [false, true]);
  assert.deepEqual(flags('/a/'), [false, true]);
  assert.deepEqual(flags('new RegExp("a", "g")', '/b/'), [false, true]);
  assert.deepEqual(flags("'a'"), [true, false]);
  assert.deepEqual(flags('/a/g', "'a'"), [true, true]);
});

test('sequence-end/v1 leaves out searches that only ask whether there is a match', () => {
  const ends = (expression: string) => count(`export const f = (a, x) => ${expression};`, targetedRules.ends);
  for (const search of ['a.indexOf(x)', 'a.lastIndexOf(x)', 'a.findIndex(x)', 'a.findLastIndex(x)', '(a.indexOf(x))']) {
    for (const use of ['# === -1', '# !== -1', '# == -1', '# != -1', '# < 0', '# >= 0', '# > -1', '# <= -1', '-1 === #', '-1 !== #', '0 > #', '0 <= #', '-1 < #', '-1 >= #',
      '~# ? 1 : 2', '!~#']) {
      assert.equal(ends(use.replace('#', search)), 0, use.replace('#', search));
    }
    for (const use of ['#', '# === 0', '# > 0', '# <= 0', '# + 1', '# === x.n', 'a.slice(#)', '# < 1', '~#', '0 < #', '0 >= #', '[#, -1]']) {
      assert.equal(ends(use.replace('#', search)), 1, use.replace('#', search));
    }
  }
});

test('literal-set-prune/v1 offers one representative per expression', () => {
  const pruned = (expression: string) => collectMutations(`export const f = (x) => ${expression};`, 'a.mjs', { targeted: true })
    .filter(m => m.name === targetedRules.literalSetPrune).map(m => m.targeted!.pruned);
  assert.deepEqual(pruned("['a', 'b', 'c', 'd'].includes(x)"), ["'d'"]);
  assert.deepEqual(pruned('[1, 2, 2].includes(x)'), ['1']);
  assert.deepEqual(pruned("['a', 'b'].includes(x) || ['c', 'd'].includes(x)"), ["'b'", "'d'"]);
});

test('the new rules name the missing input', () => {
  const missing = (source: string, rule: string) => {
    const mutant: any = render(source).mutants.find(m => m.mutatorName === rule);
    return targetedGap({ ...mutant, status: 'survived' }, { agreeing: 1, differing: [], unsure: [] });
  };
  const guard = missing('function f(sig) { if (!verify(sig)) return null; return sig; }', targetedRules.guardOutcome);
  assert.equal(guard?.kind, 'INPUT GAP');
  assert.equal(guard?.missing, 'a test in which `!verify(sig)` is truthy, so the early return runs');
  assert.equal(missing('function f(raw) { try { return JSON.parse(raw); } catch { return {}; } }', targetedRules.catchPath)?.missing,
    'a test in which `return JSON.parse(raw);` throws, so the catch block runs');
  assert.equal(missing('const f = (p) => p.catch(() => []);', targetedRules.catchPath)?.missing, 'a test in which `p` rejects, so the `.catch()` handler runs');
  assert.equal(missing('const f = (k, o) => k in o;', targetedRules.ownKey)?.missing,
    'a test in which `k` names a property that `o` only inherits (such as "constructor")');
  assert.equal(missing('const f = (m, k) => m.get(k) ? 1 : 2;', targetedRules.ownKey)?.missing,
    'a test in which `m.get(k)` finds an entry whose value is falsy (undefined, null, false, 0 or \'\')');
});

test('guard-outcome/v1 keeps the guards that only resemble what it leaves out', () => {
  const guards = (body: string) => count(`export function f(a, b) { ${body} return 0; }`, targetedRules.guardOutcome);
  for (const [body, expected] of [
    ['if (a) return neverMind(a);', 1], ['if (a) return reassertNever(a);', 1], ['if (a) return isNever(a);', 0], ['if (a) return unreachable();', 0],
    ['if (!(a < b)) return 1;', 0], ['if (~(a < b)) return 1;', 1], ['if (a + b) return 1;', 1], ['if (!!(a && b)) return 1;', 0],
    ['if (isNode()) return 1;', 0], ['if (isNode(a)) return 1;', 1], ['if (isNode) return 1;', 0], ['if (g(isNode)) return 1;', 0], ['if (isNodeList) return 1;', 1],
    ['if (window.closed) return 1;', 0], ['if (a.window) return 1;', 1], ['if (a.isNode) return 1;', 1],
    ['const window = g(a); if (window.closed) return 1;', 1], ['const other = g(a); if (window.closed) return 1;', 0],
    ['if (a) {}', 0], ['if (a) { g(); return 1; }', 1], ['if (a) { return 1; g(); }', 0],
  ] as const) assert.equal(guards(body), expected, body);
  assert.equal(count('export const f = (window) => { if (window.closed) return 1; return 0; };', targetedRules.guardOutcome), 1);
});

test('own-key/v1 keeps the objects and keys that only resemble what it leaves out', () => {
  for (const [source, expected] of [
    ['export const f = (k) => k in Object.create(null);', 0],
    ['const table = Object.create(base); export const f = (k) => k in table;', 1],
    ['const table = Object.create(null, own); export const f = (k) => k in table;', 1],
    ['const table = Object.freeze(null); export const f = (k) => k in table;', 1],
    ['const table = null; export const f = (k) => k in table;', 1],
    ['export const f = (o) => names.first in o;', 1],
    ['export const f = (o) => g().iterator in o;', 1],
    ['const KIND = kindOf(); export const f = (o) => KIND in o;', 1],
  ] as const) assert.equal(count(source, targetedRules.ownKey), expected, source);
});

test('catch-path/v1 swallows only a catch that does nothing but throw its own error', () => {
  const edit = (source: string): any => collectMutations(`export const f = (p, g) => { ${source} };`, 'a.mjs', { targeted: true }).find(m => m.name === targetedRules.catchPath);
  for (const [clause, form] of [
    ['(e) { throw e; }', 'swallow'], ['(e) { throw (e); }', 'swallow'], ['(e) { g(e); throw e; }', 'rethrow'], ['(e) { throw e; g(); }', 'rethrow'],
    ['(e) { throw g; }', 'rethrow'], ['(e) { throw g(e); }', 'rethrow'], ['(e) { g(e); }', 'rethrow'], ['{ throw g; }', 'rethrow'], ['({ cause }) { throw cause; }', 'rethrow'],
  ]) assert.equal(edit(`try { g(); } catch ${clause}`).targeted.form, form, clause);
  for (const [handler, form] of [
    ['(e) => { throw e; }', 'swallow'], ['function (e) { throw e; }', 'swallow'], ['(e, other) => { throw e; }', 'swallow'], ['(e, other) => { throw other; }', 'rethrow'],
    ['() => { throw g; }', 'rethrow'], ['() => null', 'rethrow'], ['g', 'rethrow'], ['noopLog', 'rethrow'], ['myNoop', 'rethrow'], ['g.fallback', 'rethrow'],
    ['noop', undefined], ['_noop', undefined], ['g.noop', undefined], ['noop.log', 'rethrow'], ['() => void 0', undefined], ['g()', undefined],
  ]) assert.equal(edit(`p.catch(${handler});`)?.targeted.form, form, handler);
  // One statement is named in the finding, and several are the `try` block.
  assert.equal(edit('try { g(); } catch { p(); }').targeted.left, 'g();');
  assert.equal(edit('try { g(); p(); } catch { p(); }').targeted.left, 'try');
  // Only a `var` of the block itself has to stay declared.
  for (const [block, stays] of [['var x = 1; g(x);', true], ['if (p) { var x = 1; }', true], ['for (var x of p) g(x);', true],
    ['let x = 1; g(x);', false], ['const x = 1; g(x);', false], ['g(() => { var x = 1; return x; });', false], ['g(p);', false]] as const) {
    assert.equal(edit(`try { g(); } catch (e) { ${block} }`).replacement, `catch (e) { throw e;${stays ? ` { ${block} }` : ''} }`, block);
  }
});
