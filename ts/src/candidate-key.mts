import type { CandidateLike } from './types.mjs';

export function candidateKey(candidate: CandidateLike): string {
  const file = String(candidate.location?.file ?? '');
  const start = candidate.location?.start ?? candidate.edit?.[0] ?? 0;
  const end = candidate.location?.end ?? candidate.edit?.[1] ?? 0;
  const rule = String(candidate.rule ?? candidate.mutatorName ?? '');
  const replacement = String(candidate.replacement ?? '');
  return `${file}:${start}:${end}:${rule}:${replacement}`;
}
