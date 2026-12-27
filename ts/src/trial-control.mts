import { relative } from 'node:path';
import type { WorkerEvent, WorkerPlan, WorkerPlans } from './standard-plan.mjs';

type SingleScope = 'all' | 'none' | { only: string };
export type CaptureScope = SingleScope | { ids: Record<string, true> };

export const DEFAULT_CONTROL_BATCH_MAX = 8;

export function resolveControlBatchLimit(env: NodeJS.ProcessEnv = process.env): number {
  const value = env.TMT_CONTROL_BATCH;
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value)) return DEFAULT_CONTROL_BATCH_MAX;
  const limit = Number(value);
  return limit > 0 ? Math.min(64, limit) : DEFAULT_CONTROL_BATCH_MAX;
}

type Selection = Pick<WorkerPlan, 'static' | 'tests'>;

export function selectionKeyOf(plan: Selection): string {
  return plan.static ? 'static' : JSON.stringify([...plan.tests].sort());
}

export function groupPlansBySelection<Entry extends Selection>(plans: readonly Entry[]): Entry[] {
  const groups = new Map<string, Entry[]>();
  for (const plan of plans) {
    const key = selectionKeyOf(plan);
    const group = groups.get(key);
    if (group) group.push(plan);
    else groups.set(key, [plan]);
  }
  return [...groups.values()].flat();
}

function captureIds(values: readonly string[]): CaptureScope {
  const ids = [...new Set(values)];
  if (!ids.length) return 'none';
  if (ids.length === 1) return { only: ids[0] };
  return { ids: Object.fromEntries(ids.map(id => [id, true])) };
}

export function batchControlPolicy(plans: ReadonlyArray<{ id?: string; active?: string; returns?: string }>, returnIds: readonly string[]): CapturePolicy {
  return { coverage: captureIds(plans.map(plan => plan.active ?? plan.id).filter(id => id !== undefined)), returns: captureIds(returnIds) };
}

export interface CapturePolicy { coverage: CaptureScope; returns: CaptureScope }
export type CaptureRun = 'baseline' | 'trial' | 'control' | 'probe' | 'dependents';

export function capturePolicy(
  run: CaptureRun,
  plan?: { id?: string; active?: string; effects?: boolean; returns?: string },
  compared?: boolean,
): Record<keyof CapturePolicy, SingleScope> {
  if (run === 'baseline') return { coverage: 'all', returns: 'all' };
  if (run === 'probe') return { coverage: 'all', returns: 'none' };
  if (run === 'control') {
    const id = plan?.active ?? plan?.id;
    return { coverage: id === undefined ? 'none' : { only: id }, returns: compared && plan?.returns ? { only: plan.returns } : 'none' };
  }
  if (run === 'trial' && plan?.effects === true) {
    return { coverage: 'all', returns: plan.returns ? { only: plan.returns } : 'none' };
  }
  return { coverage: 'none', returns: 'none' };
}

// What the control run after an in-worker trial must reproduce. Its tests have to reach the switch as often as in the
// baseline, or an earlier trial changed the worker. A property test that draws a new number of inputs in every run
// fails that comparison in a clean worker too. Such a test is only told apart from a changed worker by runs that no
// trial can have influenced: the baseline, and a run without a mutation that is the first thing a new worker does.

// How often each switch was reached in one run of a test file: per test, and under the empty name outside the tests.
export type RunHits = Record<string, Record<string, number>>;

export interface HitExpectation {
  reference: RunHits;
  // Per test, the switches whose hits differed between two clean runs, and whether one of those runs did not reach
  // the switch. The other switches of the same test still have to repeat their count.
  varying: Record<string, Record<string, boolean>>;
}

type ControlledPlan = Pick<WorkerPlan, 'id' | 'active' | 'static' | 'tests'>;

// A stop for a changed hit count, with the hits the control run counted for the plan's switch.
export interface HitsStop {
  plan: WorkerPlan;
  seen: Record<string, number>;
}

// What a worker is told about a test file before it takes the file's trials.
export interface KnownHits {
  expectation: HitExpectation;
  tests: string[];
  // Set when the worker has to run the file once without a mutation first.
  probe?: { rebase: boolean; stops: HitsStop[] };
}

const OUTSIDE = '';
// A file whose clean runs keep agreeing with the baseline really does change its workers.
const MAX_FRUITLESS_PROBES = 3;

const switchOf = (plan: ControlledPlan): string => plan.active ?? plan.id;

export function runHits(coverage: { static?: Record<string, unknown>; perTest?: Record<string, unknown> } | null | undefined): RunHits {
  return { ...(coverage?.perTest ?? {}), [OUTSIDE]: coverage?.static ?? {} } as RunHits;
}

// Whether a control run reached the plan's switch as a clean worker would. A test has to repeat its count,
// unless clean runs showed that this count varies. Then it has to reach the switch at all, if every clean run did.
export function controlMatches(plan: ControlledPlan, expectation: HitExpectation, seen: Record<string, number>): boolean {
  const id = switchOf(plan);
  // The switch is off while the file loads, so a load that reaches it is a case only a fresh run can judge.
  if (!plan.static && expectation.reference[OUTSIDE]?.[id]) return false;
  return [OUTSIDE, ...plan.tests].every((test) => {
    const expected = expectation.reference[test]?.[id] ?? 0;
    const actual = seen[test] ?? 0;
    const missed = expectation.varying[test]?.[id];
    return missed === undefined ? actual === expected : actual > 0 || missed;
  });
}

// Adds one clean run of the whole file. With `rebase` the reference came from workers that other test files had used,
// so the first clean run replaces it instead of counting as a difference between two clean runs.
export function learnCleanRun(expectation: HitExpectation, hits: RunHits, tests: readonly string[], rebase: boolean): HitExpectation {
  if (rebase) return { reference: hits, varying: {} };
  const varying = { ...expectation.varying };
  for (const test of [OUTSIDE, ...tests]) {
    const before = expectation.reference[test] ?? {};
    const now = hits[test] ?? {};
    const differing = [...new Set([...Object.keys(before), ...Object.keys(now)])].filter(id => (before[id] ?? 0) !== (now[id] ?? 0));
    if (!differing.length) continue;
    varying[test] = { ...varying[test], ...Object.fromEntries(differing.map(id => [id, varying[test]?.[id] === true || !before[id] || !now[id]])) };
  }
  return { reference: expectation.reference, varying };
}

// The events without the stops that a later clean run explained: those mutations went back to a worker.
export function withoutExplainedStops(events: readonly WorkerEvent[]): WorkerEvent[] {
  const explained = new Set<string>();
  const kept: WorkerEvent[] = [];
  for (const event of [...events].reverse()) {
    for (const id of event.retried ?? []) explained.add(JSON.stringify([event.module, id]));
    if (event.stop !== undefined && explained.delete(JSON.stringify([event.module, event.stop]))) continue;
    kept.push(event);
  }
  return kept.reverse();
}

interface FileKnowledge {
  expectation: HitExpectation;
  tests: string[];
  rebase: boolean;
  stops: HitsStop[];
  probeDue: boolean;
  fruitless: number;
}

interface LedgerInput {
  records: ReadonlyArray<{ modules: ReadonlyArray<readonly string[]>; coverage?: Parameters<typeof runHits>[0] }>;
  tests: ReadonlyMap<string, { project: string; file: string }>;
  workspace: string;
  // The projects whose baseline ran several test files in one worker.
  sharedProjects: ReadonlySet<string>;
}

// Keeps what the session has learned about each test file's hits, from the first stop for a changed count on.
export function createHitLedger({ records, tests, workspace, sharedProjects }: LedgerInput) {
  const files = new Map<string, FileKnowledge>();

  function knowledgeOf(module: string): FileKnowledge | null {
    const known = files.get(module);
    if (known) return known;
    const record = records.find(({ modules }) => modules.length === 1 && JSON.stringify(modules[0]) === module);
    if (!record) return null;
    const [project, path] = record.modules[0];
    const file = relative(workspace, path);
    const created: FileKnowledge = {
      expectation: { reference: runHits(record.coverage), varying: {} },
      tests: [...tests].filter(([, test]) => test.project === project && test.file === file).map(([id]) => id),
      rebase: sharedProjects.has(project), stops: [], probeDue: false, fruitless: 0,
    };
    files.set(module, created);
    return created;
  }

  return {
    // Takes in what a round of workers reported.
    note(events: readonly WorkerEvent[], plans: WorkerPlans): void {
      for (const event of events) {
        if (event.cleanRun) {
          const file = knowledgeOf(event.module);
          if (!file) continue;
          const before = JSON.stringify(file.expectation.varying);
          file.expectation = learnCleanRun(file.expectation, event.cleanRun, file.tests, file.rebase);
          file.fruitless = file.rebase || JSON.stringify(file.expectation.varying) !== before ? 0 : file.fruitless + 1;
          file.rebase = false;
        } else if (event.probeFailed) {
          const file = knowledgeOf(event.module);
          if (file) file.fruitless++;
        } else if (event.batchStop && event.hitsChanged) {
          const file = knowledgeOf(event.module);
          if (file && file.fruitless < MAX_FRUITLESS_PROBES) file.probeDue = true;
        } else if (event.stop && event.detail === 'control-hits-changed' && event.seen) {
          const file = knowledgeOf(event.module);
          const plan = plans[event.module]?.find(({ id }) => id === event.stop);
          if (!file || file.fruitless >= MAX_FRUITLESS_PROBES) continue;
          file.probeDue = true;
          if (plan) file.stops.push({ plan, seen: event.seen });
        }
      }
    },
    // What each lane's workers are told. Every lane that takes a file with an open question runs the file cleanly
    // first; only the first one takes the stopped mutations back.
    brief(shares: readonly WorkerPlans[]): { known: Array<Record<string, KnownHits>>; probes: number } {
      let probes = 0;
      const known = shares.map(share => Object.fromEntries(Object.keys(share).flatMap((module) => {
        const file = files.get(module);
        if (!file) return [];
        const stops = file.stops.splice(0);
        if (file.probeDue) probes++;
        return [[module, { expectation: file.expectation, tests: file.tests,
          ...(file.probeDue ? { probe: { rebase: file.rebase, stops } } : {}) }]];
      })));
      for (const share of shares) for (const module of Object.keys(share)) {
        const file = files.get(module);
        if (file) file.probeDue = false;
      }
      return { known, probes };
    },
    // Stopped mutations that no later round took back have fresh runs by now.
    settleStops(): void {
      for (const file of files.values()) file.stops.length = 0;
    },
  };
}
