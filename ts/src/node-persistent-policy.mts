import { verdict } from './analysis.mjs';
import { addHits, type HitCounts, type WorkerReply } from './node-persistent-protocol.mjs';
import { alignNodeTrial, classifyNodeTestEvents, type NodeTestCaseOutcome, type NodeTestEvent, type NodeTestOutcome } from './node-test.mjs';

// What the answers of a `--runner node` worker that stays alive are worth. Only two of them count: every test passed,
// or an assertion failed. Whatever else happens is left to a run in processes of its own.

interface HitRecord {
  file?: string;
  isChildProcess?: boolean;
  childSpawned?: boolean;
  untrackedChildSpawned?: boolean;
  foreignContext?: boolean;
  coverage?: { static?: Record<string, unknown>; perTest?: Record<string, unknown> };
}

export interface JudgedRun {
  status?: 'killed' | 'survived';
  problem?: string;
  run?: NodeTestOutcome;
}

// Failures that a test body or its subtests caused.
const PLAIN_FAILURES = new Set(['testCodeFailure', 'subtestsFailed']);

const isCounted = (event: NodeTestEvent): boolean => event.type === 'test:fail' && event.todo === undefined && event.skip === undefined;

export function judgeRun(
  reply: WorkerReply,
  files: string[],
  baseline: { tests?: unknown[] },
  allowedExitListeners: (file: string) => number = () => 0,
): JudgedRun {
  for (const { file, events, problems, exitListeners } of reply.files) {
    if (problems.length) return { problem: problems[0] };
    if (exitListeners > allowedExitListeners(file)) return { problem: 'exit-listener' };
    if (events.some(event => isCounted(event) && !PLAIN_FAILURES.has(event.error?.failureType ?? ''))) return { problem: 'runtime-failure' };
  }
  const success = reply.files.every(file => !file.failed);
  const run = classifyNodeTestEvents({
    events: reply.files.flatMap(({ file, events, failed, durationMs }) => [...events, { type: 'test:file-summary', file, success: !failed, durationMs }]),
    summary: { success },
    notRun: files.slice(reply.files.length),
  }, success ? 0 : 1, files, { trial: true });
  const { tests, baselineTests } = alignNodeTrial(run, baseline);
  const status = verdict({ ...run, tests }, { tests: baselineTests });
  if (status !== 'killed' && status !== 'survived') return { problem: status === 'unstable' ? 'tests-differ' : 'runtime-failure' };
  return { status, run: { ...run, tests: tests as NodeTestCaseOutcome[] } };
}

// How often each switch was hit while the baseline ran a test file, in a process of its own.
export function baselineHits(observations: HitRecord[]): Map<string, HitCounts> {
  const hits = new Map<string, HitCounts>();
  for (const { file, isChildProcess, coverage } of observations) {
    if (isChildProcess || !file) continue;
    const total = hits.get(file) ?? {};
    hits.set(file, total);
    for (const counts of [coverage?.static, ...Object.values(coverage?.perTest ?? {})]) addHits(total, counts as Record<string, unknown> | undefined);
  }
  return hits;
}

export function driftedSwitches(hits: HitCounts, reference: HitCounts | undefined): string[] {
  const expected = reference ?? {};
  return [...new Set([...Object.keys(hits), ...Object.keys(expected)])].filter(id => (hits[id] ?? 0) !== (expected[id] ?? 0));
}

// Test files that never run in a shared process. A child process or `Worker` does not see the switch that is on, and
// neither does code in a `vm` context.
export function needsOwnProcess(observations: HitRecord[]): Set<string> {
  return new Set(observations.filter(record => record.childSpawned || record.untrackedChildSpawned || record.foreignContext).map(record => record.file ?? ''));
}

interface SwitchedTrial {
  site: { rule?: string };
  rule?: string;
  adjustment?: number;
}

// The switch that makes the edit of a trial, and how far it moves a comparison. `sharedWith` names the switches that
// answer for the edit of another one.
export function switchOf(trial: SwitchedTrial, switchId: string | undefined, sharedWith: Map<string, string>): { active: string; shift: number } | undefined {
  if (switchId === undefined) return undefined;
  const active = sharedWith.get(switchId) ?? switchId;
  if (trial.rule === trial.site.rule) return { active, shift: 0 };
  const shift = trial.adjustment;
  return Number.isSafeInteger(shift) && shift !== 0 ? { active, shift: shift! } : undefined;
}
