import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { constantThresholdLookup } from '../src/constant-threshold.mjs';
import {
  compareValues, displayInterval, displayValue, isComputedValue, isInInterval, recordOf, thresholdInterval,
  valueLiteral, valueOfRecord, valueThresholdGap, type OrderedValue, type RecordedValue, type ValueInterval,
} from '../src/value-threshold.mjs';

const operators = ['<', '<=', '>', '>='];
type Kind = RecordedValue[0];
const table = (name: string) => {
  const read = (suffix: string) => readFileSync(new URL(`../verification/pict/${name}${suffix}.tsv`, import.meta.url), 'utf8').trim().split('\n').slice(1);
  const rows = read('');
  for (const seed of read('.seed')) assert.ok(rows.includes(seed), `${name}: ${seed}`);
  return rows.map(row => row.split('\t'));
};

// Repeatable: a failing case is found again by its number.
function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}
const results = (operator: string, threshold: OrderedValue, inputs: OrderedValue[]) => inputs.map(input => compareValues(operator, input, threshold)).join();

// Values on both sides of every end of the interval, as near to it as the kind allows.
function around(value: OrderedValue): OrderedValue[] {
  if (typeof value === 'bigint') return [value - 1n, value, value + 1n];
  if (typeof value === 'string') return [value.slice(0, -1), value, value + '\u0000', value + 'a'];
  const step = Math.max(Math.abs(value) * 2 ** -52, Number.MIN_VALUE);
  return [value - step, value - 0.01, value, value + step, value + 0.01];
}

function checkInterval(operator: string, threshold: OrderedValue, inputs: OrderedValue[], interval: ValueInterval, candidates: OrderedValue[], label: string) {
  const expected = results(operator, threshold, inputs);
  assert.ok(isInInterval(threshold, interval), `${label}: the threshold itself`);
  for (const candidate of candidates) {
    assert.equal(results(operator, candidate, inputs) === expected, isInInterval(candidate, interval), `${label}: ${String(candidate)} in ${displayInterval(interval, 'number')}`);
  }
}

const pools: Record<string, (next: () => number) => OrderedValue> = {
  number: next => Math.round(next() * 40) / 20 - 1,
  bigint: next => BigInt(Math.floor(next() * 12)) - 6n + 2n ** 70n,
  string: next => ['', 'a', 'ab', 'b', 'B', '1.0.0', '1.10.0', '1.9.0', 'é', '\u{1f600}'][Math.floor(next() * 10)],
  Date: next => Date.UTC(2026, 0, 1 + Math.floor(next() * 12)),
};

for (const kind of Object.keys(pools) as Kind[]) {
  test(`${kind}: every threshold in the reported interval keeps the results, and every other one changes them`, () => {
    const next = random(kind.length * 7919);
    for (let run = 0; run < 1500; run++) {
      const operator = operators[run % 4];
      const threshold = pools[kind](next);
      const inputs = Array.from({ length: 1 + Math.floor(next() * 5) }, () => pools[kind](next));
      if (kind === 'number' && next() < 0.2) inputs.push(NaN);
      const candidates = [...inputs, threshold, ...Array.from({ length: 6 }, () => pools[kind](next))]
        .filter(value => value === value).flatMap(around);
      const label = `run ${run}: x ${operator} ${String(threshold)} with ${inputs.map(String).join(' ')}`;
      checkInterval(operator, threshold, inputs, thresholdInterval(operator, threshold, inputs), candidates, label);
      const gap = valueThresholdGap(operator, threshold, inputs, kind);
      if (!gap) continue;
      // The edit is not the original, no recorded result shows it, and an input the report asks for does.
      const expected = results(operator, threshold, inputs);
      assert.notEqual(gap.alternate, threshold, label);
      assert.equal(results(operator, gap.alternate, inputs), expected, label);
      for (const candidate of candidates) {
        if (!isInInterval(candidate, gap.inputs)) continue;
        assert.ok(!inputs.includes(candidate), `${label}: ${String(candidate)} was recorded`);
        assert.equal(results(operator, candidate, inputs), expected, `${label}: a threshold at ${String(candidate)}`);
        // Nothing sorts before the empty text, so there no threshold can be moved past it.
        if (candidate === '' && gap.alternate === '') continue;
        assert.notEqual(compareValues(operator, candidate, threshold), compareValues(operator, candidate, gap.alternate), `${label}: input ${String(candidate)}`);
      }
      if (gap.witness !== undefined) assert.ok(isInInterval(gap.witness, gap.inputs), label);
    }
  });
}

const samples: Record<string, { kind: Kind; at: OrderedValue; below: [OrderedValue, OrderedValue]; above: [OrderedValue, OrderedValue] }> = {
  Fraction: { kind: 'number', at: 0.25, below: [0.2, -3], above: [0.4, 9] },
  BigInt: { kind: 'bigint', at: 10n, below: [9n, -(2n ** 80n)], above: [11n, 2n ** 80n] },
  Text: { kind: 'string', at: 'm', below: ['l', ''], above: ['ma', 'z'] },
  Date: { kind: 'Date', at: Date.UTC(2026, 0, 2), below: [Date.UTC(2026, 0, 1), 0], above: [Date.UTC(2026, 0, 3), Date.UTC(2100, 0, 1)] },
};
const operatorOf: Record<string, string> = { Less: '<', LessOrEqual: '<=', Greater: '>', GreaterOrEqual: '>=' };

for (const [kindName, operatorName, at, below, above, nan] of table('value-threshold')) {
  test(`value threshold: ${kindName} ${operatorName} / at ${at} / below ${below} / above ${above} / NaN ${nan}`, () => {
    const { kind, at: threshold, below: lows, above: highs } = samples[kindName];
    const pick = (side: string, values: OrderedValue[]) => side === 'None' ? [] : [values[side === 'Near' ? 0 : 1]];
    const low = pick(below, lows);
    const high = pick(above, highs);
    const inputs = [...low, ...(at === 'Seen' ? [threshold] : []), ...high, ...(nan === 'Present' ? [NaN] : [])];
    const operator = operatorOf[operatorName];
    const gap = valueThresholdGap(operator, threshold, inputs, kind);
    const splitsBelow = operator === '>=' || operator === '<';
    const opposite = splitsBelow ? low : high;
    if (inputs.every(value => value !== value)) return assert.equal(gap, null);
    if (at === 'Seen' && opposite.length) return assert.equal(gap, null);
    assert.ok(gap);
    if (at === 'Seen') {
      assert.equal(gap.witness, undefined);
      assert.ok(splitsBelow ? gap.alternate < threshold : gap.alternate > threshold);
    } else {
      assert.equal(gap.witness, threshold);
      const near = splitsBelow ? high : low;
      if (near.length) assert.equal(gap.alternate, near[0]);
      else assert.ok(splitsBelow ? gap.alternate > threshold : gap.alternate < threshold);
    }
    assert.equal(results(operator, gap.alternate, inputs), results(operator, threshold, inputs));
    // The edit is written into the source and read back as the same value.
    assert.equal(+(compareValues('>=', evaluated(valueLiteral(gap.alternate, kind)), gap.alternate) && compareValues('<=', evaluated(valueLiteral(gap.alternate, kind)), gap.alternate)), 1);
    assert.equal(valueOfRecord(JSON.parse(JSON.stringify(recordOf(gap.alternate, kind)))), gap.alternate);
  });
}
function evaluated(literal: string): OrderedValue {
  const value = new Function(`return (${literal});`)();
  return value instanceof Date ? value.getTime() : value;
}

test('the interval in the diagnostic', () => {
  const gap = valueThresholdGap('>=', 0.25, [0.1, 0.4], 'number')!;
  assert.equal(displayInterval(gap.inputs, 'number'), '[0.25, 0.4)');
  assert.equal(displayInterval(gap.thresholds, 'number'), '(0.1, 0.4]');
  assert.equal(displayInterval(valueThresholdGap('>', 0.25, [0.1, 0.4], 'number')!.inputs, 'number'), '(0.1, 0.25]');
  assert.equal(displayInterval(valueThresholdGap('<', 5n, [1n], 'bigint')!.inputs, 'bigint'), '[5n, ∞)');
  assert.equal(displayInterval(valueThresholdGap('<', 0, [Date.UTC(2026, 0, 1)], 'Date')!.inputs, 'Date'), '[1970-01-01T00:00:00.000Z, 2026-01-01T00:00:00.000Z)');
});

test('rounding noise beside the threshold leaves nothing open', () => {
  assert.equal(valueThresholdGap('>=', 0.3, [0.1 + 0.2, 0.1], 'number'), null);
  assert.ok(valueThresholdGap('>=', 0.3, [0.300001, 0.1], 'number'));
});

test('computed and clock values are told from written ones', () => {
  for (const [text, values] of [['price * 1.1', [0.55]], ['Date.now() - start', [12]], ['performance.now() - t0', [3]], ['total', [0.1 + 0.2]], ['Math.sqrt(x)', [1.5]]] as Array<[string, number[]]>) {
    assert.equal(isComputedValue(text, values), true, text);
  }
  for (const [text, values] of [['ratio', [0.25, 0.4]], ['item.price', [19.99]], ['count - 1', [3]], ['ratio', [NaN, 0.5]]] as Array<[string, number[]]>) {
    assert.equal(isComputedValue(text, values), false, text);
  }
});

test('only a threshold that is constant by its text is moved', () => {
  const constant = (source: string, right: string, file = 'a.ts') => {
    const start = source.lastIndexOf(right);
    return constantThresholdLookup(file, source)(start, start + right.length);
  };
  for (const [source, right] of [
    ['f(x >= 0.25)', '0.25'], ['f(x >= -0.25)', '-0.25'], ['f(x > 10n)', '10n'], ["f(v < '2.0.0')", "'2.0.0'"],
    ['const LIMIT = 0.25; f(x >= LIMIT)', 'LIMIT'], ['const limit = 1 / 4; function g(x) { return x >= limit; }', 'limit'],
    ["import { MAX_RATIO } from './c'; f(x >= MAX_RATIO)", 'MAX_RATIO'], ['f(x >= config.MAX_RATIO)', 'config.MAX_RATIO'],
    ["f(d < new Date('2026-01-01'))", "new Date('2026-01-01')"], ["const CUTOFF = new Date('2026-01-01'); f(d < CUTOFF)", 'CUTOFF'],
    ['f(x < Date.UTC(2026, 0, 1))', 'Date.UTC(2026, 0, 1)'], ["f(n > BigInt('5'))", "BigInt('5')"], ['f(x >= (0.5 as number))', '(0.5 as number)'],
  ]) assert.equal(constant(source, right), true, source);
  for (const [source, right] of [
    ['function g(x, limit) { return x >= limit; }', 'limit'], ['let limit = 0.5; f(x >= limit)', 'limit'], ['f(d < new Date())', 'new Date()'],
    ['f(x < Date.now())', 'Date.now()'], ['f(a.price < b.price)', 'b.price'], ['f(x > getLimit())', 'getLimit()'], ['const start = performance.now(); f(x > start)', 'start'],
    ["import { limit } from './c'; f(x >= limit)", 'limit'], ['function g(LIMIT) { return x >= LIMIT; }', 'LIMIT'],
    ["class Date {} f(d < new Date('2026-01-01'))", "new Date('2026-01-01')"],
  ]) assert.equal(constant(source, right), false, source);
});

test('the ends of what a date, a text and a fraction can be shown as', () => {
  const last = 8_640_000_000_000_000;
  assert.equal(displayValue(last, 'Date'), '+275760-09-13T00:00:00.000Z');
  assert.equal(displayValue(-last, 'Date'), '-271821-04-20T00:00:00.000Z');
  assert.equal(valueLiteral(last, 'Date'), 'new Date("+275760-09-13T00:00:00.000Z")');
  assert.equal(displayValue(last, 'number'), '8640000000000000');
  // Past the last date there is no ISO text.
  assert.equal(displayValue(Infinity, 'Date'), 'Infinity');
  assert.equal(displayValue(last + 1, 'Date'), String(last + 1));
  assert.equal(displayValue('x'.repeat(58), 'string'), `"${'x'.repeat(58)}"`);
  assert.equal(displayValue('x'.repeat(59), 'string'), `"${'x'.repeat(56)}...`);
  // 0.1 + 0.2 has 17 digits; 14 are still what someone would write.
  assert.equal(isComputedValue('x', [0.12345678901234]), false);
  assert.equal(isComputedValue('x', [0.123456789012345]), true);
  assert.equal(isComputedValue('x', ['0.123456789012345']), false);
  assert.equal(isComputedValue('x', [Infinity, 0.5]), false);
  assert.equal(isComputedValue('x * y', [1, 2]), false);
  assert.equal(isComputedValue('x * y', [1, 2.5]), true);
});

test('mixed BigInt and number values at the same threshold produce no empty gap', () => {
  assert.equal(valueThresholdGap('>', 0, [0n, 5n], 'number'), null);
  assert.equal(valueThresholdGap('>=', 10n, [10, 5], 'bigint'), null);
  assert.equal(valueThresholdGap('<', 0, [0n, -1n], 'number'), null);
  assert.equal(valueThresholdGap('<=', 10n, [10, 20], 'bigint'), null);
});
