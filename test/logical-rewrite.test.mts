import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { renderBuiltinSwitches } from '../src/builtin-switches.mjs';

const rows = readFileSync(new URL('../verification/pict/logical-rewrite.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
const values = [null, undefined, 0, -1, 2];
const swap = op => op === '&&' ? '||' : '&&';
for (const row of rows) {
  const [operator, shape, trivia] = row.split('\t');
  test(`nested logical rewrite: ${row.replaceAll('\t', ' ')}`, () => {
    const op = { Nullish: '??', And: '&&', Or: '||' }[operator];
    const sep = { Space: ' ', Line: '\n', Comment: ' /* π */ ' }[trivia];
    const right = shape === 'RightGroup' || (shape === 'Mixed' && op === 'Or');
    const inner = shape === 'Mixed' ? '&&' : op;
    const outer = shape === 'Mixed' ? '||' : op;
    const grouped = shape.endsWith('Group');
    const join = (a, op, b) => a + sep + op + sep + b;
    const expression = (op1, op2, wrap) => {
      const child = right ? join('b', op1, 'c') : join('a', op1, 'b');
      const part = wrap ? '(' + child + ')' : child;
      return right ? join('a', op2, part) : join(part, op2, 'c');
    };
    const input = Buffer.from('/* π */ ' + expression(inner, outer, grouped));
    const edits = renderBuiltinSwitches(input, 'nested.js').mutants.filter(m => m.mutatorName === 'LogicalOperator');
    assert.equal(edits.length, 2);
    const evaluate = expr => Function('a', 'b', 'c', 'return (' + expr + ');');
    for (const mutant of edits) {
      const parent = mutant.original.includes('a') && mutant.original.includes('c');
      const expected = evaluate(parent ? expression(inner, swap(outer), true) : expression(swap(inner), outer, true));
      for (const { edit: [start, end], replacement } of [mutant, mutant.source]) {
        const actual = evaluate(input.subarray(0, start) + replacement + input.subarray(end));
        for (const a of values) for (const b of values) for (const c of values) {
          assert.equal(actual(a, b, c), expected(a, b, c));
        }
      }
    }
  });
}
