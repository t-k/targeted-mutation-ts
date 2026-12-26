import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { collectMutations } from '../src/builtin-mutations.mjs';

test('only discarded results omit the right operand value edit', () => {
  let seed = 36;
  const next = (n: number) => (seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) % n;
  const rows = readFileSync(new URL('../verification/pict/discarded-value.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
  const contexts = ['statement', 'init', 'inc', 'comma', 'ret', 'assign', 'condition', 'arg', 'forTest', 'commaRight'];
  for (const source of ['const x = a && f();', 'return (a && f()) + 1;']) {
    assert.ok(collectMutations(`function check(a) { ${source} }`, 'a.ts', { targeted: true }).some(m => m.targeted?.form === 'right'));
  }
  for (let i = 0; i < 150; i++) rows.push([contexts[next(10)], ['and', 'or', 'nullish'][next(3)], next(6)].join('\t'));
  for (const row of rows) {
    const [context, op, depth] = row.split('\t');
    const expr = '('.repeat(+depth) + 'a ' + (op === 'and' ? '&&' : op === 'or' ? '||' : '??') + ' f()' + ')'.repeat(+depth);
    const bodies: Record<string, string> = {
      statement: expr + ';', init: `for (${expr};;) {}`, inc: `for (;;${expr}) {}`, comma: `return (${expr}, b);`,
      ret: `return ${expr};`, assign: `b = ${expr};`, condition: `if (${expr}) {}`, arg: `g(${expr});`,
      forTest: `for (;${expr};) {}`, commaRight: `return (b, ${expr});`,
    };
    const source = `function check(a,b) { ${bodies[context]} }`;
    const forms = collectMutations(source, 'a.ts', { targeted: true }).map(m => m.targeted?.form);
    assert.ok(forms.includes('left'), source);
    assert.equal(forms.includes('right'), !['statement', 'init', 'inc', 'comma'].includes(context), source);
  }
});

test('discard propagates through value forwarding parents only', () => {
  for (const [expected, sources] of [
    [false, ['void (a && f());', 'a && (b && f());', 'cond ? (a && f()) : (b && g());', '(b, a && f());']],
    [true, ['return b && (a && f());', 'x = cond ? (a && f()) : b;', 'g((b, a && f()));', '(a && f()) ? b : c;', '(a && f()) && b;']],
  ] as const) {
    for (const body of sources) {
      const edits = collectMutations(`function check() { ${body} }`, 'a.ts', { targeted: true });
      const count = edits.filter(m => m.targeted?.form === 'right').length;
      assert.equal(count, body.startsWith('return b &&') ? 2 : Number(expected), body);
    }
  }
});
