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

const session: any = Symbol.for('targeted-mutation-ts/session');
const table = (name: string) => {
  const read = (suffix: string) => readFileSync(new URL(`../verification/pict/${name}${suffix}.tsv`, import.meta.url), 'utf8').trim().split('\n').slice(1);
  const rows = read('');
  for (const seed of read('.seed')) assert.ok(rows.includes(seed), `${name}: ${seed}`);
  return rows.map(row => row.split('\t'));
};
const types: any = { optionalProperties: (_start: number, _end: number, names: string[]) => names.filter(name => ['secure', 'on-close'].includes(name)) };
const render = (source: string, profile: string) => renderBuiltinSwitches(Buffer.from(source), 'p.mjs', () => true,
  { targeted: true, typeEquivalence: types, ...(profile === 'Targeted' ? { keep: targetedOrBoundary } : {}) });
const prelude = `var trace = [];
function see(name, value) { trace.push(name); return value; }
function use(options) { return Object.keys(options).map(key => key + '=' + (typeof options[key] === 'function' ? options[key]() : options[key])).join(); }
const api = { use };
class Client { constructor(options) { this.text = use(options); } }
`;
async function run(code: string, state: any, recording = false): Promise<string> {
  const context: any = vm.createContext({ __stryker__: state, process, ...(recording ? { [session]: { phase: 'baseline' } } : {}) });
  if (recording) state.currentTestId = 't0';
  return vm.runInContext(`${prelude}${code}\n(async () => JSON.stringify([await f(), trace]))();`, context, { timeout: 2_000 });
}
const values: Record<string, string> = { Boolean: 'true', Text: "'token'", Undefined: 'nothing', SideEffect: "see('value', 1)" };

for (const [call, shape, value, others, profile] of table('option-drop')) {
  test(`option-drop/v1: ${call} / ${shape} / ${value} / others ${others} / ${profile}`, async () => {
    const key = shape === 'StringKey' ? 'on-close' : 'secure';
    const property = shape === 'Shorthand' ? key : shape === 'Method' ? `${key}() { return see('method', 'closed'); }` : `${shape === 'StringKey' ? `'${key}'` : key}: ${values[value]}`;
    const literal = `{ ${[['Before', 'Both'].includes(others) ? "a: see('a', 1)" : '', property, ['After', 'Both'].includes(others) ? "z: see('z', 2)" : ''].filter(Boolean).join(', ')} }`;
    const expression = ({ Function: `use(${literal})`, Method: `api.use(${literal})`, New: `new Client(${literal}).text`,
      Awaited: `use(${literal.replace('{ ', '{ first: await 0, ')})`, Nested: `use({ outer: use(${literal}) })` } as Record<string, string>)[call];
    const source = `var nothing;\nasync function f() { ${shape === 'Shorthand' ? `const secure = ${values[value]}; ` : ''}return ${expression}; }\n`;
    const { output, mutants } = render(source, profile);
    const mutant: any = mutants.find(candidate => candidate.mutatorName === targetedRules.optionDrop);
    assert.ok(mutant);
    assert.equal(mutant.targeted.key, key);
    const original = await run(source, {});
    const state: any = {};
    assert.equal(await run(output, state, true), original, 'with every switch off');
    const [agreed, differed, unsure] = state.observed[mutant.id].tests.t0;
    assert.deepEqual([agreed, differed, unsure], value === 'Undefined' ? [1, 0, 0] : [0, 1, 0]);
    // The text of an option is not recorded.
    assert.deepEqual([...state.observed[mutant.id].differ ?? []], value === 'Undefined' ? [] : [shape === 'Method' ? 'function' : value === 'Text' ? 'string' : value === 'Boolean' ? 'true' : '1']);
    for (const edit of mutants as any[]) {
      if (edit.parametric || edit.status) continue;
      const input = Buffer.from(source);
      const rewritten = Buffer.concat([input.subarray(0, edit.source.edit[0]), Buffer.from(edit.source.replacement), input.subarray(edit.source.edit[1])]).toString();
      const outcome = (code: string, active: any) => run(code, active).catch((error: Error) => error.name);
      assert.equal(await outcome(output, { activeMutant: edit.id }), await outcome(rewritten, {}), `${edit.mutatorName}: ${edit.replacement}`);
    }
    assert.ok(!(await run(output, { activeMutant: mutant.id })).includes(`${key}=`));
  });
}

test('option-drop/v1 takes the options the type lets the caller leave out, the telling ones first', () => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-option-types-'));
  try {
    writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, target: 'es2022', lib: ['es2022'], module: 'esnext', moduleResolution: 'bundler', types: [] } }));
    const source = `interface Cookie { path?: string; label?: string; httpOnly?: boolean; secure?: boolean; sameSite?: 'lax'; name: string }
declare function cookie(name: string, options?: Cookie): void;
declare function generic<T extends { retries?: number; id: string }>(options: T): void;
declare function either(options: { kind: 'a'; size?: number } | { kind: 'b'; size: number }): void;
declare function union(options: string | { deep?: boolean } | null): void;
declare function open(options: Record<string, number>): void;
declare function anything(options: any): void;
declare class Agent { constructor(options: { keepAlive?: boolean }) }
declare const base: Cookie;
export const required = () => cookie('a', { name: 'n' });
export const telling = () => cookie('a', { name: 'n', label: 'l', path: '/', secure: true, httpOnly: true });
export const inOrder = () => cookie('a', { label: 'l', name: 'n' });
export const constrained = () => generic({ id: 'x', retries: 3 });
export const requiredInOne = () => either({ kind: 'a', size: 1 });
export const oneMember = () => union({ deep: true });
export const record = () => open({ n: 1 });
export const untyped = () => anything({ httpOnly: true });
export const constructed = () => new Agent({ keepAlive: true });
export const nothing = () => union({ deep: undefined });
export const spread = () => cookie('a', { ...base, secure: true });
export const spreadLast = () => cookie('a', { secure: true, ...base });
export const twice = () => anything([{ deep: true }]);
export const parenthesized = () => union(({ deep: true }));
export const notAnArgument: Cookie = { name: 'n', secure: true };
`;
    writeFileSync(join(root, 'subject.ts'), source);
    const typeEquivalence = createTypeContext(root, ['subject.ts']).forFile('subject.ts');
    const found: Record<string, string[]> = {};
    for (const m of collectMutations(source, 'subject.ts', { targeted: true, typeEquivalence })) {
      if (m.name !== targetedRules.optionDrop) continue;
      (found[/const (\w+)/.exec(source.split('\n')[source.slice(0, m.start).split('\n').length - 1])![1]] ??= []).push(m.replacement);
    }
    assert.deepEqual(found, {
      telling: ["{ name: 'n', label: 'l', path: '/', secure: true }", "{ name: 'n', label: 'l', path: '/', httpOnly: true }"],
      inOrder: ["{ name: 'n' }"], constrained: ["{ id: 'x' }"], oneMember: ['{}'], constructed: ['{}'], parenthesized: ['{}'],
    });
    // Without types nothing says which options can go.
    assert.equal(collectMutations(source, 'subject.ts', { targeted: true }).filter(m => m.name === targetedRules.optionDrop).length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('option-drop/v1 says which test passes without which option', () => {
  const source = "export const login = (res) => res.cookie('sid', id, { secure: true });";
  const mutant: any = { ...render(source, 'Targeted').mutants.find(m => m.mutatorName === targetedRules.optionDrop), status: 'survived' };
  const gap = (names: string[], agreeing = 0) => targetedGap(mutant, { agreeing, differing: names.map(name => ({ name })), unsure: [] })!;
  assert.deepEqual([gap(['sets a session cookie']).kind, gap(['sets a session cookie']).advice],
    ['ASSERTION GAP', '"sets a session cookie" passes without `secure: true`: assert on what `res.cookie` does with it']);
  assert.match(gap(['one', 'two', 'three']).advice!, /^"one" and 2 more pass without/);
  assert.deepEqual([gap([], 1).kind, gap([], 1).missing], ['INPUT GAP', 'a test in which the option `secure` of `res.cookie` is not undefined']);
});

const ruleCount = (expression: string, rule: string) => collectMutations(`export const f = (s, x) => ${expression};`, 'a.mjs', { targeted: true }).filter(m => m.name === rule);

test('a search that matches every text has no fallback to ask for', () => {
  const forms = (expression: string) => [...ruleCount(expression, targetedRules.ignored), ...ruleCount(expression, targetedRules.fallback)].map(m => m.targeted!.form);
  for (const search of ['s.match(/\\w*/)', 's.match(/a|/g)', 's.match(/^\\s*/)', 's.match(/[$^]?/)', '/x*/.exec(s)', '/(?:\\$)?/i.exec(s)', '(s.match(/(?<n>a?)/))']) {
    assert.deepEqual(forms(`${search} || []`), ['left'], search);
    assert.deepEqual(forms(`${search} ?? []`), ['left'], search);
    assert.deepEqual(forms(`${search} && x`), ['right'], search);
  }
  for (const search of ['s.match(/\\w+/)', 's.match(/x*$/)', 's.match(/\\b|a/)', 's.match(/\\B/)', 's.match(/(?=a)|b/)', 's.match(/(?!a)/)', 's.match(/(?<!a)/)', 's?.match(/x*/)', 's.match(x)', 's.search(/x*/)', "s.match('')"]) {
    assert.ok(forms(`${search} || []`).includes('right'), search);
    assert.ok(forms(`${search} && x`).includes('left'), search);
  }
  const guards = (test: string) => collectMutations(`export function f(s) { if (${test}) return 1; return 2; }`, 'a.mjs', { targeted: true }).filter(m => m.name === targetedRules.guardOutcome).length;
  assert.equal(guards('!/x*/.test(s)'), 0);
  assert.equal(guards('!/x+/.test(s)'), 1);
});

test('every excluded search does match every text', () => {
  const texts = ['', 'a', '$', '\n', 'xyz', ' \t', '\u{1f600}', 'ab\ncd'];
  for (const pattern of ['\\w*', 'a|', '^\\s*', '[$^]?', '(?:\\$)?', '(a*)\\1', '(?:a|b)*?', '\\s*(?<n>a?)', '[\\]$]*', 'a{0,2}', '.*', '^', '(?:^a)?']) {
    assert.equal(ruleCount(`s.match(/${pattern}/) || []`, targetedRules.ignored).length, 1, pattern);
    for (const text of texts) assert.ok(text.match(new RegExp(pattern)), `${pattern} on ${JSON.stringify(text)}`);
  }
});

test('false for a written empty value is no missing assertion', () => {
  const survivor = (expression: string, differing: any[]) => {
    const [mutant] = renderBuiltinSwitches(Buffer.from(`export const f = (s) => ${expression};`), 'a.mjs', () => true, { targeted: true, keep: targetedOrBoundary }).mutants
      .filter(m => m.mutatorName === targetedRules.ignored && (m.targeted as any).form === 'right');
    return targetedGap({ ...mutant, status: 'survived' } as any, { agreeing: 1, differing, unsure: [] })!;
  };
  for (const expression of ["s || ''", 's || 0', 's || null', "s ?? ''", 's ?? null', 's ?? false', 's || undefined']) {
    assert.match(survivor(expression, [{ name: 't' }]).inapplicable!, /Only the type/, expression);
    // That no test needs the fallback is still said.
    assert.equal(survivor(expression, []).inapplicable, undefined, expression);
    assert.match(survivor(expression, []).missing!, /a test in which `s` is/, expression);
  }
  for (const expression of ["s || 'guest'", 's || 3000', 's || false', 's ?? undefined', 's && null', 's ?? 1', "(s || '') ? 1 : 2"]) {
    assert.equal(survivor(expression, [{ name: 't' }]).inapplicable, undefined, expression);
  }
});
