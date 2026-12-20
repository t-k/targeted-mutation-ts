import { runDecisionBatch } from './lean-replay.mjs';

export interface ThresholdGapResult {
  interval: [number, number];
  alternate: number;
  witness: number;
  expected: boolean | undefined;
  mutant: boolean | undefined;
}

export interface ThresholdRequest {
  threshold: number;
  observations: number[];
  min?: number;
  max?: number;
  operator?: string;
}

export interface MarginRequest {
  pairs: [number, number][];
  operator?: string;
  min?: number;
  max?: number;
}

function evaluate(operator: string, lhs: number, rhs: number): boolean | undefined {
  switch (operator) {
    case '<': return lhs < rhs;
    case '<=': return lhs <= rhs;
    case '>': return lhs > rhs;
    case '>=': return lhs >= rhs;
  }
}

const upperInclusive = (operator: string): boolean => operator === '>' || operator === '<=';

export function thresholdGap(threshold: number, observations: number[], min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER, operator = '>='): ThresholdGapResult | null {
  if (!['<', '<=', '>', '>='].includes(operator) ||
      ![threshold, min, max].every(Number.isSafeInteger) || threshold < min || threshold > max || !observations.length) {
    return null;
  }
  const upper = upperInclusive(operator);
  let lowerBound = min;
  let upperBound = max;
  for (const input of observations) {
    if (!Number.isSafeInteger(input) || input < min || input > max) return null;
    if (upper) {
      if (input <= threshold) lowerBound = Math.max(lowerBound, input);
      else upperBound = Math.min(upperBound, input - 1);
    } else {
      if (input < threshold) lowerBound = Math.max(lowerBound, input + 1);
      else upperBound = Math.min(upperBound, input);
    }
  }

  let alternate = null;
  let witness = null;
  if (upper) {
    if (threshold < upperBound) {
      alternate = threshold + 1;
      witness = threshold + 1;
    } else if (lowerBound < threshold) {
      alternate = threshold - 1;
      witness = threshold;
    }
  } else {
    if (lowerBound < threshold) {
      alternate = threshold - 1;
      witness = threshold - 1;
    } else if (threshold < upperBound) {
      alternate = threshold + 1;
      witness = threshold;
    }
  }
  if (alternate === null || witness === null) return null;
  return {
    interval: [lowerBound, upperBound],
    alternate,
    witness,
    expected: evaluate(operator, witness, threshold),
    mutant: evaluate(operator, witness, alternate),
  };
}

function extremalObservations(threshold: number, observations: number[], min: number, max: number, operator = '>='): number[] {
  if (!Array.isArray(observations)) return observations;
  const upper = upperInclusive(operator);
  let below: number | undefined;
  let above: number | undefined;
  for (const value of observations) {
    if (!Number.isSafeInteger(value) || value < min || value > max) return [];
    if (upper ? value <= threshold : value < threshold) below = Math.max(below ?? value, value);
    else above = Math.min(above ?? value, value);
  }
  const evidence: number[] = [];
  if (below !== undefined) evidence.push(below);
  if (above !== undefined) evidence.push(above);
  return evidence;
}

export function checkedThresholdGaps(requests: ThresholdRequest[]): (ThresholdGapResult | null)[] | null {
  const batch = requests.map(({ threshold, observations, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER, operator = '>=' }) =>
    ({ threshold, observations: extremalObservations(threshold, observations, min, max, operator), min, max, ...(operator === '>=' ? {} : { operator }) }));
  const answers = runDecisionBatch(batch, ['thresholds']);
  return answers?.every(gap => gap === null || Array.isArray(gap?.interval)) ? answers : null;
}

export function thresholdGaps(requests: ThresholdRequest[]): (ThresholdGapResult | null)[] {
  return checkedThresholdGaps(requests) ?? requests.map(({ threshold, observations, min, max, operator = '>=' }) =>
    thresholdGap(threshold, observations, min, max, operator));
}

export function marginGap(pairs: [number, number][], operator = '>=', min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): ThresholdGapResult | null {
  if (!['<', '<=', '>', '>='].includes(operator) ||
      ![min, max].every(Number.isSafeInteger) || min > 0 || max < 0 || !Array.isArray(pairs) || !pairs.length) {
    return null;
  }
  const diffs = [];
  let safeLo = min;
  let safeHi = max;
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    const [lhs, rhs] = pair;
    if (!Number.isSafeInteger(lhs) || !Number.isSafeInteger(rhs)) return null;
    const diff = lhs - rhs;
    if (!Number.isSafeInteger(diff) || diff < min || diff > max) return null;
    diffs.push(diff);
    // Restrict shift domain to shifts where `rhs + shift` remains a safe integer for every observed rhs.
    const loForRhs = rhs < 0 ? Number.MIN_SAFE_INTEGER - rhs : Number.MIN_SAFE_INTEGER;
    const hiForRhs = rhs > 0 ? Number.MAX_SAFE_INTEGER - rhs : Number.MAX_SAFE_INTEGER;
    safeLo = Math.max(safeLo, loForRhs);
    safeHi = Math.min(safeHi, hiForRhs);
  }
  // Compute bounds over full integer diffs, then intersect with [safeLo, safeHi] before choosing the nearest safe shift.
  const upper = upperInclusive(operator);
  let lowerBound = safeLo;
  let upperBound = safeHi;
  for (const d of diffs) {
    if (upper) {
      if (d <= 0) lowerBound = Math.max(lowerBound, d);
      else upperBound = Math.min(upperBound, d - 1);
    } else {
      if (d < 0) lowerBound = Math.max(lowerBound, d + 1);
      else upperBound = Math.min(upperBound, d);
    }
  }
  let alternate: number | null = null;
  let witness: number | null = null;
  if (upper) {
    if (0 < upperBound) (alternate = 1, witness = 1);
    else if (lowerBound < 0) (alternate = -1, witness = 0);
  } else {
    if (lowerBound < 0) (alternate = -1, witness = -1);
    else if (0 < upperBound) (alternate = 1, witness = 0);
  }
  if (alternate === null || witness === null) return null;
  if (pairs.some(([, rhs]) => !Number.isSafeInteger(rhs + alternate))) return null;
  return {
    interval: [lowerBound, upperBound],
    alternate,
    witness,
    expected: evaluate(operator, witness, 0),
    mutant: evaluate(operator, witness, alternate),
  };
}

function extremalMarginPairs(pairs: [number, number][], min: number, max: number, operator = '>='): [number, number][] {
  if (!Array.isArray(pairs) || !pairs.length) return [];
  const upper = upperInclusive(operator);
  let below: [number, number] | undefined;
  let above: [number, number] | undefined;
  let minRhs: [number, number] | undefined;
  let maxRhs: [number, number] | undefined;
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2) return [];
    const [lhs, rhs] = pair;
    if (!Number.isSafeInteger(lhs) || !Number.isSafeInteger(rhs)) return [];
    const diff = lhs - rhs;
    if (!Number.isSafeInteger(diff) || diff < min || diff > max) return [];
    if (upper ? diff <= 0 : diff < 0) {
      if (!below || diff > below[0] - below[1]) below = pair;
    } else if (!above || diff < above[0] - above[1]) {
      above = pair;
    }
    if (!minRhs || rhs < minRhs[1]) minRhs = pair;
    if (!maxRhs || rhs > maxRhs[1]) maxRhs = pair;
  }
  const seen = new Set<string>();
  const evidence: [number, number][] = [];
  for (const pair of [below, above, minRhs, maxRhs]) {
    if (!pair) continue;
    const key = `${pair[0]}:${pair[1]}`;
    if (!seen.has(key)) (seen.add(key), evidence.push(pair));
  }
  return evidence;
}

export function checkedMarginGaps(requests: MarginRequest[]): (ThresholdGapResult | null)[] | null {
  const batch = requests.map(({ pairs, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER, operator = '>=' }) =>
    ({ pairs: extremalMarginPairs(pairs, min, max, operator), min, max, ...(operator === '>=' ? {} : { operator }) }));
  const answers = runDecisionBatch(batch, ['margins']);
  return answers?.every(gap => gap === null || Array.isArray(gap?.interval)) ? answers : null;
}

export function marginGaps(requests: MarginRequest[]): (ThresholdGapResult | null)[] {
  return checkedMarginGaps(requests) ?? requests.map(({ pairs, operator = '>=', min, max }) =>
    marginGap(pairs, operator, min, max));
}
