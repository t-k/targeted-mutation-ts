import type { DiagnosticRecord } from './types.mjs';

export type Confidence = 'high' | 'medium' | 'low';

interface JudgedGap {
  kind?: unknown;
  collectionFallback?: boolean;
  equivalenceHint?: unknown;
  note?: unknown;
  ignoreSelector?: unknown;
  uncertain?: unknown;
  witness?: unknown;
  untestedInputs?: unknown;
  strengthens?: unknown;
  returnValue?: { status?: unknown };
}

// How likely it is that a test is missing here, from what the run itself showed. A `low` finding is not an
// equivalent edit: side effects are not compared.
export function confidenceOf(gap: JudgedGap): { confidence: Confidence; confidenceReason: string } {
  const judged = (confidence: Confidence, confidenceReason: string) => ({ confidence, confidenceReason });
  if (gap.returnValue?.status === 'changed') return judged('high', 'the function returns another value with the edit, and every test passes');
  if (gap.strengthens) return judged('high', 'a value the test can see changes with the edit, and the test passes');
  if (gap.equivalenceHint || (gap.note && gap.ignoreSelector)) return judged('low', 'the edit may change nothing a test can see');
  if (gap.returnValue?.status === 'same') return judged('low', 'the difference disappears inside the function: it returns the same with the edit (side effects are not compared)');
  if (gap.kind === 'INPUT GAP' && gap.collectionFallback) return judged('low', 'fallback is an object or array literal and primitive falsy inputs may be outside the caller contract');
  if (gap.uncertain) return judged('low', 'the recording cannot tell whether a test already has the input');
  if (gap.kind === 'INPUT GAP' && (gap.witness || gap.untestedInputs)) return judged('high', 'every evaluation was recorded, and none has the named input');
  return judged('medium', gap.kind === 'INPUT GAP' ? 'no recorded evaluation tells the edit from the original'
    : 'the edit survives, and what it changes outside the expression is not known');
}

// Only adds fields: what a finding said before stays as it is.
export function addConfidence(diagnostics: readonly DiagnosticRecord[]): void {
  for (const gap of diagnostics) Object.assign(gap, confidenceOf(gap));
}
