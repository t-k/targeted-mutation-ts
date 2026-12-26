import assert from 'node:assert/strict';
import { it } from 'node:test';
import { targetedGap } from '../src/targeted-gaps.mjs';
import { collectMutations } from '../src/builtin-mutations.mjs';

it('checks targeted-gaps across pairwise cases and seeded samples', () => {
  const cases = [
    ['no', 'absent', 'one', 'or', 'no'],
    ['yes', 'absent', 'many', 'nullish', 'yes'],
    ['yes', 'zero', 'many', 'nullish', 'no'],
    ['no', 'zero', 'empty', 'or', 'yes'],
    ['yes', 'zero', 'one', 'nullish', 'yes'],
    ['no', 'absent', 'empty', 'nullish', 'no'],
    ['no', 'zero', 'many', 'or', 'no'],
    ['yes', 'absent', 'empty', 'or', 'yes'],
  ];
  let seed = 3501;
  const pick = (...values: string[]) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return values[Math.floor(seed / 2 ** 32 * values.length)];
  };
  for (let i = 0; i < 150; i++) cases.push([pick('yes', 'no'), pick('zero', 'absent'), pick('one', 'many', 'empty'), pick('or', 'nullish'), pick('yes', 'no')]);
  for (const [pure, literal, values, form, context] of cases) {
    const possibleFalsy = values === 'one' ? ['false'] : values === 'many' ? ['0', 'false'] : [];
    const targeted = { form, boolean: context === 'yes', left: 'flag', pureRight: pure === 'yes', rightFalsy: literal === 'zero' ? '0' : undefined, possibleFalsy };
    const gap = targetedGap({ status: 'survived', mutatorName: 'nullish-fallback/v1', targeted }, { agreeing: 1, differing: [] });
    const expected = values === 'empty' ? `${literal === 'zero' ? '' : '0, '}0n, '', false or NaN`
      : values === 'many' && literal === 'absent' ? '0 or false' : 'false';
    assert.equal(gap.missing, `a test in which \`flag\` is ${expected}${literal === 'absent' ? context === 'yes' ? ' and the right side is truthy' : " and not the right side's value" : ''}`);
    assert.doesNotMatch(gap.missing, /\p{Cc}/u);
  }
});

it('kills the fallback mutation when false differs from the compound right operand', () => {
  const source = "flag ?? (typeof x !== 'object' || x === null)";
  const edit = collectMutations(source, 'a.ts', { targeted: true, typeEquivalence: { possibleNullishFallbackFalsy: () => ['false'] } })
    .find(m => m.name === 'nullish-fallback/v1');
  assert.equal(edit.targeted.rightFalsy, undefined);
  const gap = targetedGap({ status: 'survived', mutatorName: edit.name, targeted: edit.targeted }, { agreeing: 1, differing: [] });
  assert.equal(gap.missing, "a test in which `flag` is false and not the right side's value");
  const evaluate = (expr: string) => Function('flag', 'x', 'return ' + expr);
  const original = evaluate(source);
  const mutated = evaluate(edit.replacement);
  assert.equal(original(false, {}), mutated(false, {}));
  assert.equal(original(false, null), false);
  assert.equal(mutated(false, null), true);
});

it('reserves right operand metadata for ignored right operands', () => {
  for (const [mutatorName, form] of [['ignored-operand/v1', 'left'], ['other/v1', 'right']]) {
    const targeted = { form, operator: '||', left: 'a', rightSpan: [5, 6] };
    const gap = targetedGap({ status: 'survived', mutatorName, targeted }, { agreeing: 1, differing: [] });
    assert.equal(gap.operandForm, undefined);
    assert.equal(gap.rightSpan, undefined);
  }
});

it('distinguishes branch changes from fallback value changes', () => {
  for (const source of ['if (flag ?? y) work();', 'v = flag ?? y']) {
    const edit = collectMutations(source, 'a.ts', { targeted: true }).find(m => m.name === 'nullish-fallback/v1');
    const gap = targetedGap({ status: 'survived', mutatorName: edit.name, targeted: edit.targeted }, { agreeing: 1, differing: [] });
    assert.ok(gap.missing.endsWith(source.startsWith('if') ? 'and the right side is truthy' : "and not the right side's value"));
  }
});
