import { spawnSync } from 'node:child_process';
import { binaryPath } from './runtime-binaries.mjs';
import type { ThresholdGapResult } from './threshold.mjs';

interface ReplayRequest {
  original?: string;
  replacement?: unknown;
  observations?: unknown;
  [key: string]: unknown;
}

let executable: string | undefined;
const boundaryFlips = new Map([['<', '<='], ['<=', '<'], ['>', '>='], ['>=', '>']]);

export function hasDecisionBinary(): boolean {
  executable ??= binaryPath('tmt-decide') ?? '';
  return Boolean(executable);
}

export function runDecisionBatch(requests: unknown[], args: ['thresholds' | 'margins']): (ThresholdGapResult | null)[] | null;
export function runDecisionBatch(requests: unknown[], args?: string[]): unknown[] | null;
export function runDecisionBatch(requests: unknown[], args: string[] = []): unknown[] | null {
  if (!requests.length) return null;
  executable ??= binaryPath('tmt-decide') ?? '';
  if (!executable) return null;
  const result = spawnSync(executable, args, {
    encoding: 'utf8', input: JSON.stringify(requests), timeout: 15_000, maxBuffer: 4 * 1024 * 1024,
  });
  if (result.status !== 0) return null;
  try {
    const answers = JSON.parse(result.stdout);
    return Array.isArray(answers) && answers.length === requests.length ? answers : null;
  } catch {
    return null;
  }
}

export function checkReplay(requests: (ReplayRequest | null | undefined)[]): unknown[] | null {
  return runDecisionBatch(requests.map(request => {
    if (request != null && Object.hasOwn(request, 'boundarySummary')) return null;
    if (!Array.isArray(request?.observations) || !boundaryFlips.has(request.original!) ||
        boundaryFlips.get(request.original!) !== request.replacement) return request;
    const { observations, ...header } = request;
    let safeAndUnequal = true;
    for (const pair of observations) {
      if (!Array.isArray(pair) || pair.length !== 2 || !Number.isSafeInteger(pair[0]) ||
          !Number.isSafeInteger(pair[1]) || pair[0] === pair[1]) {
        safeAndUnequal = false;
        break;
      }
    }
    return { ...header, boundarySummary: { count: observations.length, safeAndUnequal } };
  }));
}
