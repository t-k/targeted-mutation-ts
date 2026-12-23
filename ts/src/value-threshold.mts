// Thresholds of comparisons whose operands are not all safe integers: fractions, BigInts, strings and Dates.
// Integer thresholds stay with `threshold.mts`, whose arithmetic (the next value is one away) does not hold here.

// An operand as the recording keeps it. JSON has no BigInt, NaN or Infinity, so the value is text.
export type RecordedValue = ['number' | 'bigint' | 'string' | 'Date', string];
export type OrderedValue = number | bigint | string;
export type RelationalOperator = '<' | '<=' | '>' | '>=';

// How a trial moves the right side of a comparison: by an integer, or to another value.
export type ThresholdShift = number | { to: RecordedValue };

export const shiftText = (shift: ThresholdShift): string => typeof shift === 'number' ? String(shift) : shift.to.join(':');

export interface ValueInterval {
  // Without a value the interval is open-ended on that side.
  low?: OrderedValue;
  high?: OrderedValue;
  lowClosed: boolean;
  highClosed: boolean;
}

export interface ValueThresholdGap {
  // Every threshold in here gives each recorded evaluation the result it had, and every other one changes a result.
  thresholds: ValueInterval;
  // The inputs no test has. A threshold moved to any of them passes.
  inputs: ValueInterval;
  // The threshold to try: the farthest one that keeps every recorded result.
  alternate: OrderedValue;
  // An input that tells the two thresholds apart, where one can be named.
  witness?: OrderedValue;
}

export interface JsonInterval {
  low?: number | string;
  high?: number | string;
  lowClosed: boolean;
  highClosed: boolean;
}

export const VALUE_THRESHOLD_RULE = 'comparison-value-threshold/v1';

const kinds = new Set(['number', 'bigint', 'string', 'Date']);
const MAX_DATE = 8.64e15;
// No text without this character sorts after it.
const LAST_TEXT = '\uffff';

export const isRecordedValue = (value: unknown): value is RecordedValue =>
  Array.isArray(value) && value.length === 2 && kinds.has(value[0]) && typeof value[1] === 'string';

export function valueOfRecord([kind, text]: RecordedValue): OrderedValue {
  return kind === 'string' ? text : kind === 'bigint' ? BigInt(text) : Number(text);
}

export function recordOf(value: OrderedValue, kind: RecordedValue[0]): RecordedValue {
  if (typeof value === 'string') return ['string', value];
  if (typeof value === 'bigint') return ['bigint', String(value)];
  return [kind === 'Date' ? 'Date' : 'number', String(value)];
}

export function compareValues(operator: string, left: OrderedValue, right: OrderedValue): boolean {
  switch (operator) {
    case '<': return left < right;
    case '<=': return left <= right;
    case '>': return left > right;
    default: return left >= right;
  }
}

// Text beside a number is converted before it is compared, which this ordering does not describe.
export const isComparablePair = (left: OrderedValue, right: OrderedValue): boolean =>
  (typeof left === 'string') === (typeof right === 'string');

export const isNaNValue = (value: OrderedValue): boolean => typeof value === 'number' && Number.isNaN(value);

export function isInInterval(value: OrderedValue, { low, high, lowClosed, highClosed }: ValueInterval): boolean {
  if (isNaNValue(value)) return false;
  return (low === undefined || (lowClosed ? value >= low : value > low)) &&
    (high === undefined || (highClosed ? value <= high : value < high));
}

// `0.1 + 0.2` beside 0.3: a distance that comes from rounding and that no test was meant to have.
function isRoundingNoise(value: OrderedValue | undefined, threshold: OrderedValue): boolean {
  if (typeof value !== 'number' || typeof threshold !== 'number' || value === threshold) return false;
  return Math.abs(value - threshold) <= 4 * Number.EPSILON * Math.max(Math.abs(value), Math.abs(threshold));
}

// The thresholds that keep every recorded result. `x >= t` and `x < t` split the inputs into those below t and
// the others, `x > t` and `x <= t` into those up to t and the others; a threshold keeps the results exactly when
// it splits the recorded inputs at the same place.
export function thresholdInterval(operator: string, threshold: OrderedValue, observed: readonly OrderedValue[]): ValueInterval {
  const splitsBelow = operator === '>=' || operator === '<';
  let low: OrderedValue | undefined;
  let high: OrderedValue | undefined;
  for (const value of observed) {
    // No threshold changes a comparison with NaN.
    if (isNaNValue(value)) continue;
    if (splitsBelow ? value < threshold : value <= threshold) {
      if (low === undefined || value > low) low = value;
    } else if (high === undefined || value < high) high = value;
  }
  return {
    ...(low === undefined ? {} : { low }), ...(high === undefined ? {} : { high }),
    lowClosed: !splitsBelow && low !== undefined, highClosed: splitsBelow && high !== undefined,
  };
}

const lowest = (kind: RecordedValue[0]): OrderedValue => kind === 'string' ? '' : kind === 'Date' ? -MAX_DATE : -Infinity;
const highest = (kind: RecordedValue[0]): OrderedValue => kind === 'string' ? LAST_TEXT : kind === 'Date' ? MAX_DATE : Infinity;

const equalOrdered = (a: OrderedValue | undefined, b: OrderedValue): boolean =>
  a !== undefined && !isNaNValue(a) && !isNaNValue(b) && !(a < b) && !(a > b);

// What the recorded inputs leave open around a constant threshold, or null when they pin it: the threshold itself
// was compared, and so was an input on its other side. A fraction has no next value, so more cannot be asked for.
export function valueThresholdGap(operator: string, threshold: OrderedValue, observed: readonly OrderedValue[], kind: RecordedValue[0]): ValueThresholdGap | null {
  if (isNaNValue(threshold) || !observed.some(value => !isNaNValue(value))) return null;
  const thresholds = thresholdInterval(operator, threshold, observed);
  const splitsBelow = operator === '>=' || operator === '<';
  // The side the threshold itself belongs to, and the nearest recorded input there.
  const nearest = splitsBelow ? thresholds.high : thresholds.low;
  if (!equalOrdered(nearest, threshold) && !isRoundingNoise(nearest, threshold)) {
    const alternate = nearest ?? (splitsBelow ? highest(kind) : lowest(kind));
    if (equalOrdered(alternate, threshold)) return null;
    if (compareValues(operator, threshold, threshold) === compareValues(operator, threshold, alternate)) return null;
    return {
      thresholds, alternate, witness: threshold,
      inputs: splitsBelow
        ? { low: threshold, lowClosed: true, ...(nearest === undefined ? {} : { high: nearest }), highClosed: false }
        : { ...(nearest === undefined ? {} : { low: nearest }), lowClosed: false, high: threshold, highClosed: true },
    };
  }
  // The threshold was compared. If nothing on its other side was, the comparison gave one result all along.
  if ((splitsBelow ? thresholds.low : thresholds.high) !== undefined) return null;
  const alternate = splitsBelow ? lowest(kind) : highest(kind);
  if (equalOrdered(alternate, threshold)) return null;
  return {
    thresholds, alternate,
    inputs: splitsBelow ? { lowClosed: false, high: threshold, highClosed: false } : { low: threshold, lowClosed: false, highClosed: false },
  };
}

// A value as a source expression. Text that would break a line or not survive an editor is escaped.
export function valueLiteral(value: OrderedValue, kind: RecordedValue[0]): string {
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'string') {
    return JSON.stringify(value).replace(/[\u007f-\u009f\u2028\u2029\ufff0-\uffff]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
  }
  if (kind === 'Date' && Math.abs(value) <= MAX_DATE) return `new Date(${JSON.stringify(new Date(value).toISOString())})`;
  return String(value);
}

// A value in a diagnostic: a Date as its ISO text, long text cut.
export function displayValue(value: OrderedValue, kind: RecordedValue[0]): string {
  if (typeof value === 'number' && kind === 'Date' && Math.abs(value) <= MAX_DATE) return new Date(value).toISOString();
  const literal = valueLiteral(value, kind);
  return literal.length > 60 ? `${literal.slice(0, 57)}...` : literal;
}

export function displayInterval(interval: ValueInterval, kind: RecordedValue[0]): string {
  const { low, high, lowClosed, highClosed } = interval;
  return `${lowClosed ? '[' : '('}${low === undefined ? '-∞' : displayValue(low, kind)}, ${high === undefined ? '∞' : displayValue(high, kind)}${highClosed ? ']' : ')'}`;
}

// Finite numbers stay numbers in the report; the other values are their source text.
export const jsonValue = (value: OrderedValue, kind: RecordedValue[0]): number | string =>
  typeof value === 'number' && Number.isFinite(value) && kind !== 'Date' ? value : typeof value === 'string' ? value : displayValue(value, kind);

export function jsonInterval({ low, high, lowClosed, highClosed }: ValueInterval, kind: RecordedValue[0]): JsonInterval {
  return {
    ...(low === undefined ? {} : { low: jsonValue(low, kind) }), lowClosed,
    ...(high === undefined ? {} : { high: jsonValue(high, kind) }), highClosed,
  };
}

// The values come from arithmetic, rounding or a clock, so a test may not be able to hit an exact one.
export function isComputedValue(leftText: string, observed: readonly OrderedValue[]): boolean {
  if (!observed.some(value => typeof value === 'number' && !Number.isInteger(value))) return isClockText(leftText);
  return isClockText(leftText) || /[*/%]|\w\s*[-+]\s*\w|\bMath\s*\./.test(leftText) ||
    observed.some(value => typeof value === 'number' && Number.isFinite(value) && String(value).replace(/^-?0*\.?0*|\.|e.*$/g, '').length >= 15);
}

const isClockText = (text: string): boolean => /\bDate\s*\.\s*now\b|\bperformance\s*\.\s*now\b|\bnew\s+Date\s*\(\s*\)|\bhrtime\b|\bMath\s*\.\s*random\b/.test(text);
