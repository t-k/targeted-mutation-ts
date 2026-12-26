import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { renderBuiltinSwitches, targetedOrBoundary } from '../src/builtin-switches.mjs';
import { targetedGap } from '../src/targeted-gaps.mjs';
import { confidenceOf } from '../src/gap-confidence.mjs';

const edits = (code: string, rule: string) => renderBuiltinSwitches(Buffer.from(code), 'sample.mjs', () => true,
  { targeted: true, keep: targetedOrBoundary }).mutants.filter(m => m.mutatorName === rule);
const globalRule = 'replace-multiplicity/v1';

test('global replace selection and flag preservation', () => {
  for (const method of ['replace', 'replaceAll']) for (const flags of ['g', 'gi', 'gy', 'i', 'ig']) {
    for (const pattern of ['a', '^a$', 'g\\$']) {
      const found = edits(`s => s.${method}(/${pattern}/${flags}, 'b')`, globalRule);
      const eligible = method === 'replace' && ['g', 'gi', 'ig'].includes(flags) && pattern !== '^a$';
      assert.equal(found.length, Number(eligible), [method, flags, pattern].join(' '));
      if (eligible) assert.equal(found[0].replacement, `/${pattern}/${flags === 'g' ? '' : 'i'}`);
    }
  }
});

test('one backslash survives, two kill the edit (fixed seed)', () => {
  const code = String.raw`s => s.replace(/\\/g, '/')`;
  const [m] = edits(code, globalRule);
  assert.ok(m);
  assert.equal(m.targeted?.form, 'dropGlobal');
  const [start, end] = m.source.edit;
  const edited = runInNewContext(code.slice(0, start) + m.source.replacement + code.slice(end));
  const original = runInNewContext(code);
  let seed = 129;
  for (let n = 1; n <= 32; n++) {
    seed = (seed * 16807) % 2147483647;
    const input = ('a'.repeat(seed % 9) + '\\').repeat(n);
    assert.equal(edited(input) === original(input), n === 1);
  }
  const gap = targetedGap({ ...m, status: 'survived' }, null);
  assert.equal(gap?.kind, 'INPUT GAP');
  assert.equal(gap?.uncertain, true);
  assert.match(gap?.advice ?? '', /or assert/);
  assert.match(gap?.advice ?? '', /at least twice/);
});

test('only adjacent, uninterrupted length and truth guards give hints', () => {
  for (const [expr, expected] of [
    ['xs.length === 1 && xs[0] === 42', true], ['xs.length === 2 && xs[0]', false],
    ['other.length === 1 && xs[0]', false], ['xs.length == 1 && xs[0]', false],
    ['{ const alias = xs; return xs.length === 1 && xs[0]; }', false],
    ['xs.length === 1 && xs[0]', true], ['xs[0]', false], ['xs.length === 1 || xs[0]', false],
    ['xs.length === 1 && (xs = other, xs[0])', false], ['xs.length === 1 && xs.push(2) && xs[0]', false],
    ['xs.length === 1 && (alias = xs, xs[0])', false],
  ] as const) {
    const [m] = edits('xs => ' + expr, 'sequence-end/v1');
    assert.equal(m.targeted?.equivalenceHint, expected ? 'likely-equivalent' : undefined, expr);
  }
  for (const expr of ["'' === h", "h === 'x'", "other === ''", "h == ''", "h !== ''", "h === 0"]) {
    const m = edits(`function f(h){ if (!h) return; return ${expr}; }`, 'equality-constant/v1').find(m => m.targeted?.form === 'false');
    assert.ok(m);
    assert.equal(m.targeted?.equivalenceHint, expr === "'' === h" ? 'likely-equivalent' : undefined, expr);
  }
  for (const prefix of ['', 'if (!h) return;', 'if (!h) return; h = "";', 'if (!h) return; const a = h;', 'if (h) return;', 'if (!other) return;', 'if (!h) use(h);', 'if (!h) return; else use(h);']) {
    const ms = edits(`function f(h){ ${prefix} return h === ""; }`, 'equality-constant/v1');
    assert.equal(ms.length, 2);
    for (const m of ms) {
      const expected = prefix === 'if (!h) return;' && m.targeted?.form === 'false';
      assert.equal(m.targeted?.equivalenceHint, expected ? 'likely-equivalent' : undefined, prefix);
    }
  }
});

test('only logical OR with a collection fallback lowers input confidence', () => {
  for (const expr of ['x || {}', 'x || []', 'x || 1', 'x ?? {}', 'x || ({a: 1})', 'x || [1]', 'x || ([] as string[])', 'x || ({} as Foo)']) {
    const [m] = edits('x => ' + expr, 'nullish-fallback/v1');
    const gap = targetedGap({ ...m, status: 'survived' }, { differing: [], agreeing: 1 });
    assert.ok(gap);
    const result = confidenceOf(gap);
    const low = !['x || 1', 'x ?? {}'].includes(expr);
    assert.equal(gap.collectionFallback, low ? true : undefined, expr);
    assert.equal(result.confidence, low ? 'low' : 'medium', expr);
    if (low) assert.match(result.confidenceReason, /caller contract/);
  }
});

test('global replacement handles trim alternatives and multiline anchors', () => {
  for (const regex of [String.raw`/^\s+|\s+$/g`, '/^a|b$/g', '/^a$/gm', '/^a/gm']) {
    const [m] = edits(`s => s.replace(${regex}, '')`, globalRule);
    assert.equal(m?.replacement, regex.replace('g', ''), regex);
  }
});

test('small regex grammar preserves global edits exactly for repeatable patterns', () => {
  for (const body of ['a', 'a|b', '(?:a|b)', '[a|b]', 'a\\|b', '(?:[|]|b)', 'a\\$']) {
    for (const start of ['', '^']) for (const end of ['', '$']) for (const flags of ['g', 'gm']) {
      const pattern = start + body + end;
      const regex = new RegExp(pattern, flags);
      const repeatable = ['aa', 'ab', 'a|ba|b', 'a$a$', '||', 'a\na', 'b\nb', 'a|b\na|b', 'a$\na$']
        .some(input => (input.match(regex)?.length ?? 0) >= 2);
      const found = edits(`s => s.replace(${regex}, '')`, globalRule);
      assert.equal(found.length, Number(repeatable), String(regex));
    }
  }
});
