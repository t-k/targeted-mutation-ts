import { selectionKeyOf } from './trial-control.mjs';
import { inventoryReason } from './test-inventory.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { relative, resolve } from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { HOOK_ESCALATION_MS, HOOK_SUPERVISOR_GRACE_MS, hookTimeoutMs } from './timer-limit.mjs';
import type { ReturnRecord } from './return-effects.mjs';
import type { ThresholdShift } from './value-threshold.mjs';

type SwitchCounts = Record<string, number>;

// Read from the workers' JSON lines: `static` holds hits per switch, `perTest` the same per test.
interface CoverageCounts {
  static?: Record<string, unknown>;
  perTest?: Record<string, unknown>;
}

// What the probes recorded for one edit: per test, how often the edit agreed, differed, and could not be judged.
interface ObservedEdit {
  tests?: Record<string, [agreed: number, differed: number, unknown?: number]>;
  differ?: unknown;
  agree?: unknown;
  unsure?: unknown;
  typed?: boolean;
  realCopy?: boolean;
  nonArray?: boolean;
  nonPlain?: boolean;
  sequence?: boolean;
  nonSequence?: boolean;
  threw?: boolean;
  absorbed?: boolean;
  sameValueSkip?: boolean;
  valueDiffer?: boolean;
}

interface CoverageRecord {
  coverage?: CoverageCounts | null;
}

interface ObservationRecord {
  observed?: Record<string, unknown> | null;
}

// The [project name, absolute file] of a test file, as parsed from a worker's JSON line.
type ModuleIdentity = readonly string[];

interface ModuleRecord extends CoverageRecord {
  modules?: readonly ModuleIdentity[];
}

interface CoverageTally {
  hits: number;
  staticHits: number;
  unknown: boolean;
  perTestHits: Map<string, number>;
}

export interface CoveragePlan {
  hits: number;
  staticActivation: boolean;
  covered: Set<string>;
  perTestHits: Map<string, number>;
}

export interface AgreementEntry {
  agreeing: Set<string>;
  differing: Set<string>;
  unsure: Set<string>;
  outside: boolean;
  outsideUnsure: boolean;
  typed: boolean;
  realCopy: boolean;
  nonArray: boolean;
  nonPlain: boolean;
  sequence: boolean;
  nonSequence: boolean;
  threw: boolean;
  absorbed: boolean;
  sameValueSkip: boolean;
  valueDiffer: boolean;
  differ?: unknown;
  agree?: unknown;
  unknown?: unknown;
}

// What each test of one test file reached; the empty name stands for the loading of the file.
export interface ReachedRun {
  module: string | null;
  reached: Record<string, string[]>;
}

export interface TestIdentity {
  id: string;
  name: string;
  file: string;
  project: string;
}

interface TrialTest extends TestIdentity {
  status: string;
  timeout?: boolean;
}

export interface TrialRun {
  snapshot: { tests: TrialTest[]; errors: string[]; reason?: string; timeout?: boolean };
  records: Array<{ hits: number }>;
}

export interface TrialVerdict {
  status: string;
  statusReason?: string;
  killedBy?: string;
  tests?: TestIdentity[];
}

export interface PendingTrial {
  mutant: { id: string; active?: string; shift?: ThresholdShift; effects?: unknown; returns?: string };
  plan: { hits: number };
}

// One entry of a test file's list: an edit and the tests of that file that reach it.
export interface WorkerPlan {
  id: string;
  hits: number;
  hitLimit: number;
  static: boolean;
  cost: number;
  tests: string[];
  active?: string;
  shift?: ThresholdShift;
  effects?: boolean;
  // The function whose returned values are compared, as named by the switches of its file.
  returns?: string;
}

export type WorkerPlans = Record<string, WorkerPlan[]>;

// The parts of a plan entry that sharing and settling read. The entries themselves are handed on as they came.
type PlanEntry = Pick<WorkerPlan, 'id'> & Partial<Pick<WorkerPlan, 'cost'>>;
type JudgedEntry = Pick<WorkerPlan, 'id' | 'hitLimit'>;
type PlansOf<Entry> = Record<string, Entry[]>;

// A line that standard-runner.mts appends to its lane's log, or an entry the session adds for a hung worker.
export interface WorkerEvent {
  module: string;
  id?: string;
  start?: string;
  hook?: string;
  hookEnd?: string;
  hookMs?: number;
  failedHook?: boolean;
  control?: string;
  trialEnd?: string;
  trialUnhandled?: number;
  controlBatch?: string[];
  batchStop?: string[];
  controlUnhandled?: number;
  batchElapsed?: Record<string, number>;
  hitsChanged?: boolean;
  yielded?: boolean;
  stop?: string | null;
  reason?: string;
  detail?: string;
  error?: string;
  activeMutant?: string;
  failedTests?: string[];
  tests?: string[];
  expectedHits?: number;
  actualHits?: number;
  laneIds?: string[];
  stuck?: boolean;
  stuckControl?: boolean;
  expected?: number;
  passed?: number;
  failed?: string[];
  errors?: string[];
  timeout?: boolean;
  foreign?: number;
  missing?: number;
  unhandled?: number;
  hits?: number;
  elapsed?: number;
  reached?: Record<string, string[]>;
  // What the function around the edit returned in each test, with the edit and in the control run.
  returned?: Record<string, { trial?: ReturnRecord; control?: ReturnRecord }>;
  // A stop for a changed hit count: the control run's hits on the switch, per test.
  seen?: Record<string, number>;
  // A run of the whole file without a mutation in a new worker: its hits, and the stopped mutations it explains.
  cleanRun?: Record<string, Record<string, number>>;
  retried?: string[];
  // That run did not pass, so it says nothing about the hits.
  probeFailed?: boolean;
}

interface WorkerStopSource {
  detail: string;
  file: string;
  test?: string;
  sampleTests?: string[];
  testCount?: number;
}

interface WorkerStopBucket extends WorkerStopSource {
  count: number;
  mutants: string[];
  error?: string;
  expectedHits?: number;
  actualHits?: number;
}

const hookSupervisor = fileURLToPath(new URL('./hook-process.mjs', import.meta.url));

// The baseline time of the tests that each planned edit runs again, summed over the edits.
export function reachedTestsMs(plans: Iterable<{ covered: Iterable<string>; everyTest?: boolean }>, durations: ReadonlyMap<string, number>): number {
  const suite = [...durations.values()].reduce((sum, ms) => sum + ms, 0);
  let total = 0;
  for (const { covered, everyTest } of plans) {
    if (everyTest) total += suite;
    else for (const id of covered) total += durations.get(id) ?? 0;
  }
  return total;
}

export function indexCoverage(records: readonly CoverageRecord[], tests: ReadonlyMap<string, unknown>) {
  const plans = new Map<string, CoverageTally | CoveragePlan>();
  function entry(id: string) {
    let plan = plans.get(id) as CoverageTally | undefined;
    if (!plan) {
      plan = { hits: 0, staticHits: 0, unknown: false, perTestHits: new Map<string, number>() };
      plans.set(id, plan);
    }
    return plan;
  }
  for (const { coverage } of records) {
    if (!coverage) continue;
    for (const [id, hits] of Object.entries(coverage.static ?? {}) as [string, number][]) {
      if (hits) entry(id).staticHits += hits;
    }
    for (const [testId, mutations] of Object.entries(coverage.perTest ?? {}) as [string, SwitchCounts][]) {
      const unknown = !tests.has(testId);
      for (const [id, hits] of Object.entries(mutations)) {
        if (!hits) continue;
        const plan = entry(id);
        plan.hits += hits;
        plan.unknown ||= unknown;
        plan.perTestHits.set(testId, (plan.perTestHits.get(testId) ?? 0) + hits);
      }
    }
  }
  for (const [id, { hits, staticHits, unknown, perTestHits }] of plans as Map<string, CoverageTally>) {
    plans.set(id, { hits: hits + staticHits, staticActivation: staticHits > 0 || unknown,
      covered: new Set(perTestHits.keys()), perTestHits });
  }
  return (id: string | number): CoveragePlan => (plans.get(String(id)) as CoveragePlan | undefined) ?? { hits: 0, staticActivation: false, covered: new Set<string>(), perTestHits: new Map<string, number>() };
}

// What the probes of the targeted rules recorded, per edit: the passing tests in which the edit would have given
// the same as the original every time, those in which it would not, those in which that is not known, and
// whether it would not, or that is not known, outside any of them (while a file loads, in a hook, in a test
// that did not pass).
export function indexAgreement(records: readonly ObservationRecord[], tests: ReadonlyMap<string, unknown>): Map<string, AgreementEntry> {
  const merged = new Map<string, AgreementEntry>();
  for (const { observed } of records) {
    for (const [id, entry] of Object.entries(observed ?? {}) as [string, ObservedEdit][]) {
      if (!merged.has(id)) merged.set(id, { agreeing: new Set<string>(), differing: new Set<string>(), unsure: new Set<string>(), outside: false, outsideUnsure: false, typed: false, realCopy: false, nonArray: false, nonPlain: false, sequence: false, nonSequence: false, threw: false, absorbed: false, sameValueSkip: false, valueDiffer: false });
      const into = merged.get(id)!;
      for (const [test, [, differed, unknown = 0]] of Object.entries(entry.tests ?? {})) {
        if (!tests.has(test)) (into.outside ||= differed > 0, into.outsideUnsure ||= unknown > 0);
        else if (differed > 0) into.differing.add(test);
        else if (unknown > 0) into.unsure.add(test);
        else into.agreeing.add(test);
      }
      into.differ ??= entry.differ;
      into.agree ??= entry.agree;
      into.unknown ??= entry.unsure;
      into.typed ||= entry.typed === true;
      into.realCopy ||= entry.realCopy === true;
      into.nonArray ||= entry.nonArray === true;
      into.nonPlain ||= entry.nonPlain === true;
      into.sequence ||= entry.sequence === true;
      into.nonSequence ||= entry.nonSequence === true;
      into.threw ||= entry.threw === true;
      into.absorbed ||= entry.absorbed === true;
      into.sameValueSkip ||= entry.sameValueSkip === true;
      into.valueDiffer ||= entry.valueDiffer === true;
    }
  }
  // A test belongs to the strongest of what it saw, over all the files that recorded it.
  for (const into of merged.values()) {
    for (const test of into.differing) (into.unsure.delete(test), into.agreeing.delete(test));
    for (const test of into.unsure) into.agreeing.delete(test);
  }
  return merged;
}

// Which switches each passing test reached in the baseline, and which each test file reached while it loaded.
export function indexReach(records: readonly ModuleRecord[]) {
  const byTest = new Map<string, Set<string>>();
  const whileLoading = new Map<string, Set<string>>();
  for (const { modules = [], coverage } of records) {
    const loaded = Object.entries(coverage?.static ?? {}).filter(([, hits]) => hits).map(([id]) => id);
    for (const module of modules) whileLoading.set(JSON.stringify(module), new Set(loaded));
    for (const [test, counts] of Object.entries(coverage?.perTest ?? {}) as [string, SwitchCounts][]) {
      if (!byTest.has(test)) byTest.set(test, new Set());
      for (const [id, hits] of Object.entries(counts)) if (hits) byTest.get(test)!.add(id);
    }
  }
  return { byTest, whileLoading };
}

// What a surviving edit changed in the code its tests run: per test, the switches it reaches only with the edit
// and those it reached only without it. `runs` holds, per test file, what each test reached with the edit
// (under an empty name: while the file loaded).
export function changedReach({ byTest, whileLoading }: { byTest: Map<string, Set<string>>; whileLoading: Map<string, Set<string>> }, runs: readonly ReachedRun[], limit = 8) {
  const now: { test: string; id: string }[] = [];
  const gone: { test: string; id: string }[] = [];
  for (const { module, reached } of runs) {
    for (const [test, ids] of Object.entries(reached)) {
      const before = (test === '' ? whileLoading.get(module!) : byTest.get(test)) ?? new Set<string>();
      const after = new Set<string>(ids);
      for (const id of after) if (!before.has(id)) now.push({ test, id });
      // A trial runs only the tests that reach the edit, so the hooks of the others do not run: what is missing
      // outside the tests says nothing about the edit.
      if (test !== '') for (const id of before) if (!after.has(id)) gone.push({ test, id });
    }
  }
  return { now: now.slice(0, limit), gone: gone.slice(0, limit) };
}

// The same from the records of a fresh run of the given tests: per test file, what each test reached.
export function reachOfRecords(records: readonly ModuleRecord[], tests: Iterable<string>): ReachedRun[] {
  const runs = records.flatMap(({ modules = [], coverage }) => modules.map((module): ReachedRun => ({ module: JSON.stringify(module), reached: {
    ...Object.fromEntries((Object.entries(coverage?.perTest ?? {}) as [string, SwitchCounts][]).map(([test, counts]) => [test, Object.keys(counts).filter(id => counts[id])])),
    '': Object.keys(coverage?.static ?? {}).filter(id => coverage!.static![id]) } })));
  const seen = new Set(runs.flatMap(({ reached }) => Object.keys(reached)));
  // A test that ran and reached no switch at all is listed with none.
  return [...runs, { module: null, reached: Object.fromEntries([...tests].filter(test => !seen.has(test)).map(test => [test, []])) }];
}

export function coveredTests(id: string | number, records: readonly CoverageRecord[], tests: ReadonlyMap<string, unknown>) {
  return indexCoverage(records, tests)(id);
}

export function agreesWithCoverage(rows: ReadonlyArray<readonly [test: string, ...unknown[]]> | null | undefined, plan: CoveragePlan): boolean {
  if (!rows || plan.staticActivation || rows.length !== plan.hits) return false;
  const rowCounts = new Map<string, number>();
  for (const [id] of rows) rowCounts.set(id, (rowCounts.get(id) ?? 0) + 1);
  return rowCounts.size === plan.covered.size &&
    [...rowCounts].every(([id, hits]) => plan.perTestHits.get(id) === hits);
}

const TRIAL_ENVIRONMENT_ERROR_RE = /heap limit|out of memory|ENOMEM|ERR_WORKER|SIG(?:KILL|TERM|ABRT|SEGV)|allocation failed|worker (?:exited|terminated)/i;

export function assessTrial(trial: TrialRun, expectedTests: ReadonlyMap<string, TestIdentity>, hitLimit: number, baselineTests = expectedTests): TrialVerdict {
  const { errors, reason } = trial.snapshot;
  const moduleKey = (test: Pick<TestIdentity, 'project' | 'file'>) => JSON.stringify([test.project, test.file]);
  const failed = trial.snapshot.tests.filter(test => test.status === 'failed');
  const actualPassed = new Set(trial.snapshot.tests.filter(test => test.status === 'passed').map(test => test.id));
  const registered = new Set(trial.snapshot.tests.map(test => test.id));
  const collectedModules = new Set(trial.snapshot.tests.map(moduleKey));
  const hitCount = trial.records.reduce((sum, row) => sum + row.hits, 0);
  if (hitCount > hitLimit || (hitCount > 0 && trial.snapshot.timeout) || failed.some(test => test.timeout)) {
    return { status: 'timeout', statusReason: hitCount > hitLimit ? 'Mutation hit limit reached' : 'Vitest test timeout' };
  }
  if (errors.length) {
    if (hitCount > 0 && failed.length && failed.every(test => expectedTests.has(test.id))) {
      return { status: 'killed', tests: failed.map(({ id, name, file, project }) => ({ id, name, file, project })) };
    }
    if (hitCount > 0 && !errors.some(err => TRIAL_ENVIRONMENT_ERROR_RE.test(String(err)))) {
      const killerTests = failed.length
        ? failed.map(({ id, name, file, project }) => ({ id, name, file, project }))
        : [...expectedTests.values()].map(({ id, name, file, project }) => ({ id, name, file, project }));
      return { status: 'killed', killedBy: 'unhandled-error', tests: killerTests, statusReason: errors.join('\n') };
    }
    return { status: 'error', statusReason: errors.join('\n') };
  }
  if (hitCount > 0 && ['failed', 'interrupted'].includes(reason!) && failed.length &&
      failed.every(test => expectedTests.has(test.id)) && [...expectedTests].every(([id, test]) =>
        registered.has(id) || !collectedModules.has(moduleKey(test)))) {
    return { status: 'killed', tests: failed.map(({ id, name, file, project }) => ({ id, name, file, project })) };
  }
  if (hitCount > 0 && reason === 'passed' && !failed.length && [...expectedTests.keys()].every(id => actualPassed.has(id))) {
    return { status: 'survived' };
  }
  const detail = hitCount === 0
    ? 'Vitest did not reach this mutation when re-run in isolation (non-deterministic branch or leaked test state)'
    : 'Vitest ran a different set of tests than in the baseline run (test inventory mismatch)';
  return { status: 'unstable', statusReason: inventoryReason(expectedTests.values(), trial.snapshot.tests, undefined, detail, { isolatedBaseline: baselineTests }) };
}

// Splits each pending mutation over the test files that reach it. A test file runs its share inside one worker.
// Returns null when the baseline did not report exactly one record per test file.
export function planInThread(records: readonly ModuleRecord[], tests: ReadonlyMap<string, Pick<TestIdentity, 'project' | 'file'>>, pending: readonly PendingTrial[], workspace: string, timing: { tests: Record<string, number>; collection: Record<string, number> } = { tests: {}, collection: {} }): WorkerPlans | null {
  const modules = new Map<string, { coverage: ReturnType<typeof indexCoverage>; own: string[] }>();
  for (const record of records) {
    if (record.modules?.length !== 1) return null;
    const [project, file] = record.modules[0];
    const key = JSON.stringify([project, file]);
    if (modules.has(key)) return null;
    const own = new Map([...tests].filter(([, test]) => test.project === project && resolve(workspace, test.file) === file));
    modules.set(key, { coverage: indexCoverage([record], own), own: [...own.keys()] });
  }
  const plans: WorkerPlans = {};
  for (const { mutant, plan } of pending) {
    for (const [key, { coverage, own }] of modules) {
      // An extra trial has its own id and runs a switch that another entry may also use.
      const local = coverage(mutant.active ?? mutant.id);
      if (!local.hits) continue;
      // One run of this entry: loading the test file, then the tests it selects.
      const cost = (timing.collection[key] ?? 0) + (local.staticActivation ? own : [...local.covered])
        .reduce((sum, test) => sum + (timing.tests[test] ?? 0), 0);
      // A mutation that is active while the file loads runs every test of the file.
      (plans[key] ??= []).push({ id: mutant.id, hits: local.hits, hitLimit: plan.hits * 100, static: local.staticActivation, cost,
        tests: local.staticActivation ? own : [...local.covered],
        ...(mutant.active === undefined ? {} : { active: mutant.active, shift: mutant.shift }), ...(mutant.effects ? { effects: true } : {}),
        ...(mutant.returns ? { returns: mutant.returns } : {}) });
    }
  }
  return plans;
}

function classify(plan: JudgedEntry, event: WorkerEvent | undefined): string {
  if (!event) return 'open';
  if (event.stuck) return 'timeout';
  if (event.stuckControl) return 'open';
  if (event.unhandled || event.errors?.length || event.foreign || event.missing) return 'open';
  if (event.hits! > plan.hitLimit || (event.hits! > 0 && event.timeout)) return 'timeout';
  if (event.hits! > 0 && event.failed!.length) return 'killed';
  if (event.hits! > 0 && event.passed === event.expected) return 'survived';
  return 'open';
}

// A mutation is settled when one test file killed it, or when every test file that reaches it answered.
// The others are left for an isolated run.
export function settleInThread(plans: PlansOf<JudgedEntry>, events: readonly WorkerEvent[], tests: ReadonlyMap<string, TestIdentity>): Map<string, TrialVerdict> {
  const answers = new Map(events.filter(event => event.id !== undefined).map(event => [JSON.stringify([event.module, event.id]), event]));
  const parts = new Map<string, Array<{ verdict: string; event: WorkerEvent | undefined }>>();
  for (const [module, list] of Object.entries(plans)) {
    for (const plan of list) {
      const event = answers.get(JSON.stringify([module, plan.id]));
      if (!parts.has(plan.id)) parts.set(plan.id, []);
      parts.get(plan.id)!.push({ verdict: classify(plan, event), event });
    }
  }
  const settled = new Map<string, TrialVerdict>();
  for (const [id, list] of parts) {
    const killers = list.filter(part => part.verdict === 'killed').flatMap(part => part.event!.failed!);
    if (killers.length) {
      settled.set(id, { status: 'killed', tests: (killers.map(test => tests.get(test)).filter(Boolean) as TestIdentity[])
        .map(({ id: test, name, file, project }) => ({ id: test, name, file, project })) });
    } else if (list.some(part => part.verdict === 'timeout')) {
      settled.set(id, { status: 'timeout', statusReason: list.some(part => part.event?.stuck) ? 'The worker stopped answering'
        : list.some(part => part.event?.timeout) ? 'Vitest test timeout' : 'Mutation hit limit reached' });
    } else if (list.some(part => part.verdict === 'open')) continue;
    else settled.set(id, { status: 'survived' });
  }
  return settled;
}

// How many Vitest instances ("lanes") a session may use. Every instance runs the project's globalSetup and keeps
// it until it closes, numbers its workers from VITEST_POOL_ID=1, and shares the copy's TMT_WORKER_INDEX and
// --worker-env values with the others. A suite that holds shared resources (globalSetup, fileParallelism: false,
// or --worker-env given) therefore gets one instance at a time: test files still run beside each other inside it.
export function laneLimits({ concurrency = 1, isolatedTrials = false, sharedResources = false }: { concurrency?: number; isolatedTrials?: boolean; sharedResources?: boolean } = {}) {
  return {
    trialLanes: sharedResources ? 1 : concurrency,
    freshLanes: !sharedResources && !isolatedTrials && concurrency > 1 ? concurrency : 1,
    oneInstanceAtATime: sharedResources,
  };
}

const weightOf = (plan: PlanEntry): number => (plan.cost ?? 0) + 1;
const listWeight = (list: readonly PlanEntry[]): number => list.reduce((sum, plan) => sum + weightOf(plan), 0);

// Into how many parts a test file's list is cut for `lanes` lanes: enough for no part to outlast those of the longest
// list. A cut beyond that only starts another worker for the file.
function partsFor(work: number, entries: number, longest: number, lanes: number): number {
  return Math.max(1, Math.min(lanes, entries, Math.ceil(work * lanes / longest)));
}

// Cuts the test files' lists into parts of near-equal estimated cost and hands them to the lanes. A lane runs its test
// files beside each other, so only a list that is long beside the longest one is cut.
export function sharePlans<Entry extends PlanEntry>(plans: PlansOf<Entry>, count: number): PlansOf<Entry>[] {
  const shares: PlansOf<Entry>[] = [];
  const longest = Math.max(...Object.values(plans).map(listWeight));
  for (const [module, list] of Object.entries(plans)) {
    const total = listWeight(list);
    const lanes = partsFor(total, list.length, longest, count);
    let spent = 0;
    for (const plan of list) {
      // An entry belongs to the lane in which its midpoint falls.
      const lane = Math.min(lanes - 1, Math.floor((spent + weightOf(plan) / 2) * lanes / total));
      spent += weightOf(plan);
      ((shares[lane] ??= {})[module] ??= []).push(plan);
    }
  }
  return [...shares].filter(Boolean);
}

// What one lane has to run: the time it takes on a single worker, and the most workers it can use at a time, one per
// test file.
export interface LaneLoad {
  load: number;
  files: number;
}

// How many workers each lane may start, so that together they start no more than `workers`. Each lane gets one, and
// each further worker goes to the lane whose workers would otherwise have the most to run.
export function staffLanes(lanes: readonly LaneLoad[], workers: number): number[] {
  if (lanes.length > workers) throw new Error(`${lanes.length} lanes cannot share ${workers} worker${workers === 1 ? '' : 's'}`);
  const staff = lanes.map(() => 1);
  for (let free = workers - lanes.length; free > 0; free--) {
    let busiest = -1;
    for (const [lane, { load, files }] of lanes.entries()) {
      if (staff[lane] >= files) continue;
      if (busiest === -1 || load / staff[lane] > lanes[busiest].load / staff[busiest]) busiest = lane;
    }
    if (busiest === -1) break;
    staff[busiest]++;
  }
  return staff;
}

// What is left to run in one test file, in milliseconds: its trials with their control runs, and the start of a worker
// with its environment, which comes on top once per worker that takes a part of the file.
export interface FileLoad {
  work: number;
  entries: number;
  startMs: number;
}

// How many lanes finish the given test files soonest. A lane already runs its files beside each other, so another one
// only shortens the longest file, and it starts another worker for every file that is cut. All lanes together get
// through `workers` files at a time: where the files and their starts fill those workers, more lanes only add starts.
export function laneCount(files: readonly FileLoad[], { maxLanes, workers, openLanes = 1, openLaneMs = 500 }: { maxLanes: number; workers: number; openLanes?: number; openLaneMs?: number }): number {
  const longest = Math.max(0, ...files.map(({ work }) => work));
  const elapsed = (count: number): number => {
    let slowest = 0;
    // As `sharePlans` cuts them: the first part of every file is in the first lane, the second in the second.
    const lanes: LaneLoad[] = Array.from({ length: count }, () => ({ load: 0, files: 0 }));
    for (const { work, entries, startMs } of files) {
      const parts = partsFor(work, entries, longest, count);
      const part = startMs + work / parts;
      slowest = Math.max(slowest, part);
      for (const lane of lanes.slice(0, parts)) {
        lane.load += part;
        lane.files++;
      }
    }
    const staff = staffLanes(lanes, workers);
    const overhead = count > openLanes ? Math.max(0, openLaneMs) : 0;
    return overhead + Math.max(slowest, ...lanes.map(({ load }, lane) => load / staff[lane]));
  };
  const totalEntries = files.reduce((sum, file) => sum + file.entries, 0);
  let best = 1;
  let fastest = elapsed(best);
  for (let lanes = 2; lanes <= Math.min(maxLanes, workers, totalEntries); lanes++) {
    const duration = elapsed(lanes);
    if (duration < fastest) {
      best = lanes;
      fastest = duration;
    }
  }
  return best;
}

// The caller owns the queue. A pull removes its entries synchronously before another lane can take them.
export function takeLaneChunk(remaining: WorkerPlans, killed: ReadonlySet<string>,
  options: Pick<Parameters<typeof takeNextChunk>[2], 'rate' | 'startMs' | 'minBatchSize' | 'maxEntries'>, wanted: number, granted: number) {
  const { chunk, files } = takeNextChunk(remaining, killed, {
    ...options, targetChunkMs: wanted === 1 ? Infinity : 750, maxFiles: wanted === 1 && options.maxEntries === undefined ? Infinity : granted,
  });
  return { chunk, workers: Math.min(files, granted) };
}

export function takeNextChunk(remaining: WorkerPlans, killed: ReadonlySet<string>, { rate, startMs, targetChunkMs, minBatchSize, maxFiles, maxEntries = Infinity }: {
  rate: number; startMs: (module: string) => number; targetChunkMs: number; minBatchSize: number; maxFiles: number; maxEntries?: number;
}): { chunk: WorkerPlans; files: number } {
  const loads = [];
  for (const [module, entries] of Object.entries(remaining)) {
    const list = killed.size ? entries.filter(plan => !killed.has(plan.id)) : entries;
    if (!list.length) delete remaining[module];
    else {
      remaining[module] = list;
      loads.push({ module, work: listWeight(list) * rate });
    }
  }
  const chosen = loads.sort((a, b) => b.work - a.work).slice(0, maxFiles);
  const chunk: WorkerPlans = {};
  for (const { module, work } of chosen) {
    const list = remaining[module];
    const target = Math.max(targetChunkMs, 3 * startMs(module));
    let count = list.length;
    if (work > target) {
      let sum = 0;
      count = 0;
      do { sum += weightOf(list[count++]) * rate; } while (sum < target && count < list.length);
      count = Math.ceil(count / minBatchSize) * minBatchSize;
      // Finish a short selection group if the next batch boundary coincides with its end.
      if (count < list.length && selectionKeyOf(list[count - 1]) === selectionKeyOf(list[count])) {
        const end = count + minBatchSize;
        if (end <= list.length && selectionKeyOf(list[end - 1]) === selectionKeyOf(list[count]) &&
            (end === list.length || selectionKeyOf(list[end]) !== selectionKeyOf(list[count]))) count = end;
      }
    }
    chunk[module] = list.splice(0, Math.min(count, maxEntries));
    if (!list.length) delete remaining[module];
  }
  return { chunk, files: chosen.length };
}

// The part of the plan that a first, timed round runs, and when that round ends. A file whose worker starts after the
// end answers nothing, so only as many files take part as the workers can start in time, the longest ones first: they
// decide how many lanes the rest is worth. The time to start a worker is not taken from the trials' time.
export function timedRound<Entry extends PlanEntry>(plans: PlansOf<Entry>, { sliceMs, workers, startMs }: { sliceMs: number; workers: number; startMs: (module: string) => number }): { plans: PlansOf<Entry>; durationMs: number } {
  // An entry takes its baseline cost at least twice: a trial and a control run.
  const files = Object.entries(plans).map(([module, list]) => ({ module, list, work: 2 * listWeight(list), start: startMs(module) }))
    .sort((a, b) => b.work - a.work);
  const durationMs = sliceMs + Math.max(0, ...files.map(({ start }) => start));
  const chosen: PlansOf<Entry> = {};
  let busy = 0;
  for (const { module, list, work, start } of files) {
    if (busy >= durationMs * workers) break;
    chosen[module] = list;
    busy += start + Math.min(work, sliceMs);
  }
  return { plans: chosen, durationMs };
}

// A test file of which one run costs this many times another's waits for the answers of the faster one.
const SLOWER_STEP = 4;
// Differences below this cost are noise, and too small to be worth a step.
const FAST_RUN_MS = 50;

// Splits a plan into steps of test files, fastest first, by what one run costs in each. A mutation killed in one step
// is left out of the next, so a slow file only runs what every faster one let pass. Files of similar cost share a step:
// they run beside each other, and each step has to wait for its last file.
export function fastestFirst<Entry extends PlanEntry>(plans: PlansOf<Entry>): PlansOf<Entry>[] {
  const files = Object.entries(plans).filter(([, list]) => list.length)
    .map(([module, list]) => ({ module, list, cost: list.reduce((sum, plan) => sum + (plan.cost ?? 0), 0) / list.length }))
    .sort((a, b) => a.cost - b.cost);
  const steps: PlansOf<Entry>[] = [];
  let limit = -Infinity;
  for (const { module, list, cost } of files) {
    if (cost > limit) {
      steps.push({});
      limit = SLOWER_STEP * Math.max(cost, FAST_RUN_MS);
    }
    steps.at(-1)![module] = list;
  }
  return steps;
}

// What Vitest reports for a finished test file about the start of its worker.
export interface StartedModule {
  moduleId: string;
  project: { name: string };
  diagnostic?(): { environmentSetupDuration?: number; prepareDuration?: number; setupDuration?: number } | undefined;
}

// Starting the thread itself, which Vitest does not report.
const THREAD_START_MS = 50;

// How long each test file's worker takes until it can load the file. In a project whose baseline shared its workers
// only the first file of a worker shows that, and in the trials every file starts one.
export function workerStarts(modules: Iterable<StartedModule>, sharedProjects: ReadonlySet<string>): Map<string, number> {
  const starts = new Map<string, number>();
  const slowest = new Map<string, number>();
  const shared: Array<{ key: string; project: string }> = [];
  for (const module of modules) {
    const project = module.project.name;
    const key = JSON.stringify([project, module.moduleId]);
    const { environmentSetupDuration = 0, prepareDuration = 0, setupDuration = 0 } = module.diagnostic?.() ?? {};
    const start = THREAD_START_MS + environmentSetupDuration + prepareDuration + setupDuration;
    starts.set(key, start);
    if (!sharedProjects.has(project)) continue;
    shared.push({ key, project });
    slowest.set(project, Math.max(slowest.get(project) ?? 0, start));
  }
  for (const { key, project } of shared) starts.set(key, slowest.get(project)!);
  return starts;
}

// The first step runs each mutation only in the test file where it is cheapest. Most mutations are killed there,
// and the other test files then run only what is left.
export function cheapestFirst<Entry extends PlanEntry>(plans: PlansOf<Entry>): { first: PlansOf<Entry>; rest: PlansOf<Entry> } {
  const cheapest = new Map<string, { module: string; plan: Entry }>();
  for (const [module, list] of Object.entries(plans)) {
    for (const plan of list) {
      const best = cheapest.get(plan.id);
      if (!best || (plan.cost ?? 0) < (best.plan.cost ?? 0)) cheapest.set(plan.id, { module, plan });
    }
  }
  const first: PlansOf<Entry> = {};
  const rest: PlansOf<Entry> = {};
  for (const [module, list] of Object.entries(plans)) {
    for (const plan of list) ((cheapest.get(plan.id)!.module === module ? first : rest)[module] ??= []).push(plan);
  }
  return { first, rest };
}

// The plan without the entries of the given mutations.
export function withoutMutations<Entry extends PlanEntry>(plans: PlansOf<Entry>, ids: ReadonlySet<string>): PlansOf<Entry> {
  return Object.fromEntries(Object.entries(plans).map(([module, list]) => [module, list.filter(plan => !ids.has(plan.id))])
    .filter(([, list]) => list.length));
}

// What the runs so far left for another one: entries without an answer. A test file whose control run differed
// starts again in a new worker without the mutation it stopped at, up to `restarts` times; after that its
// unanswered entries wait for fresh runs. A worker that hung has its mutation settled.
export function unanswered<Entry extends PlanEntry>(plans: PlansOf<Entry>, events: readonly WorkerEvent[], restarts = 0): PlansOf<Entry> {
  const stops = new Map<string, Set<string | null>>();
  for (const event of events) {
    if (event.stop === undefined) continue;
    if (!stops.has(event.module)) stops.set(event.module, new Set());
    stops.get(event.module)!.add(event.stop);
  }
  const done = new Set(events.filter(event => event.id !== undefined).map(event => JSON.stringify([event.module, event.id])));
  return Object.fromEntries(Object.entries(plans).filter(([module]) => (stops.get(module)?.size ?? 0) <= restarts)
    .map(([module, list]) => [module, list.filter(plan => !done.has(JSON.stringify([module, plan.id])) && !stops.get(module)?.has(plan.id))])
    .filter(([, list]) => list.length));
}

export function chunkRetries(chunk: WorkerPlans, events: WorkerEvent[], plans: WorkerPlans): WorkerPlans {
  const progress = new Set<string>();
  const candidates: WorkerPlans = { ...chunk };
  for (const event of events) {
    const module = event.module;
    if (event.id !== undefined || event.stop !== undefined || event.batchStop !== undefined || event.yielded) progress.add(module);
    if (event.cleanRun && event.retried?.length) {
      const ids = new Set(event.retried);
      for (const plan of candidates[module]) ids.delete(plan.id);
      candidates[module] = plans[module].filter(plan => ids.has(plan.id)).concat(candidates[module]);
    }
  }
  for (const module of Object.keys(chunk)) if (!progress.has(module)) delete candidates[module];
  return unanswered(candidates, events, 8);
}

export async function withWorkerGrant(grant: Promise<number>, aborted: () => boolean, release: (count: number) => void,
  run: (granted: number, retain: (taken: number) => void) => Promise<void>, onError?: (error: unknown) => void): Promise<void> {
  let held = await grant;
  try {
    if (aborted()) return;
    await run(held, taken => {
      if (taken > 0 && taken < held) {
        release(held - taken);
        held = taken;
      }
    });
  } catch (error) {
    onError?.(error);
    throw error;
  } finally {
    release(held);
  }
}

export function addWorkerDuration(durations: Map<string, number>, streamed: ReadonlySet<string>, event: WorkerEvent) {
  const add = (id: string, ms: number) => {
    if (!streamed.has(id)) durations.set(id, (durations.get(id) ?? 0) + Math.max(0, Math.round(ms)));
  };
  if (event.batchElapsed) for (const [id, ms] of Object.entries(event.batchElapsed)) add(id, ms);
  const id = event.id ?? event.stop;
  if (typeof id === 'string' && typeof event.elapsed === 'number') add(id, event.elapsed);
}

// Why a worker left a mutation for a fresh run, for the report. The first reason found among its test files is given.
export function openReasons(plans: PlansOf<JudgedEntry>, events: readonly WorkerEvent[]): Map<string, string> {
  const answers = new Map(events.filter(event => event.id !== undefined).map(event => [JSON.stringify([event.module, event.id]), event]));
  const stops = new Map<string, Set<string | null>>();
  for (const event of events) {
    if (event.stop !== undefined) stops.set(event.module, (stops.get(event.module) ?? new Set()).add(event.stop));
  }
  const reasons = new Map<string, string>();
  for (const [module, list] of Object.entries(plans)) {
    for (const plan of list) {
      if (reasons.has(plan.id)) continue;
      const event = answers.get(JSON.stringify([module, plan.id]));
      const reason = !event ? (stops.get(module)?.has(plan.id) ? 'control-differs' : stops.has(module) ? 'worker-stopped' : 'not-answered')
        : event.stuckControl ? 'control-hung'
          : event.stuck ? null
            : event.unhandled ? 'unhandled-error'
              : event.errors?.length ? 'error-outside-tests'
                : event.foreign || event.missing ? 'tests-changed'
                  : classify(plan, event) === 'open' ? 'inconclusive' : null;
      if (reason) reasons.set(plan.id, reason);
    }
  }
  return reasons;
}

// Specific sub-reason why a module's worker stopped (e.g., `control-failed`, `control-timeout`, `runner-error`),
// keyed by mutation id for entries whose openReason is `worker-stopped`.
export function workerStopDetails(plans: PlansOf<PlanEntry>, events: readonly WorkerEvent[]): Map<string, string> {
  const answers = new Map(events.filter(event => event.id !== undefined).map(event => [JSON.stringify([event.module, event.id]), event]));
  const stops = new Map<string, Set<string | null>>();
  const detailById = new Map<string, string>();
  const lastStopDetail = new Map<string, string>();
  for (const event of events) {
    if (event.stop === undefined) continue;
    stops.set(event.module, (stops.get(event.module) ?? new Set()).add(event.stop));
    const detail = event.detail ?? (event.reason === 'control' ? 'control-differs' : 'runner-error');
    lastStopDetail.set(event.module, detail);
    if (Array.isArray(event.laneIds)) {
      for (const id of event.laneIds) {
        if (id !== event.stop) detailById.set(id, detail);
      }
    }
  }
  const details = new Map<string, string>();
  for (const [module, list] of Object.entries(plans)) {
    const moduleStops = stops.get(module);
    if (!moduleStops) continue;
    const fallbackDetail = lastStopDetail.get(module) ?? 'unknown';
    for (const plan of list) {
      if (details.has(plan.id)) continue;
      if (!answers.has(JSON.stringify([module, plan.id])) && !moduleStops.has(plan.id)) {
        details.set(plan.id, detailById.get(plan.id) ?? fallbackDetail);
      }
    }
  }
  return details;
}

function moduleFileOf(moduleKey: unknown, workspace: string): string {
  if (typeof moduleKey !== 'string') return '';
  try {
    const parsed = JSON.parse(moduleKey);
    const raw = Array.isArray(parsed) ? parsed[1] : moduleKey;
    if (typeof raw !== 'string') return '';
    return workspace ? relative(workspace, raw).replaceAll('\\', '/') : raw.replaceAll('\\', '/');
  } catch {
    return moduleKey.replaceAll('\\', '/');
  }
}

function sanitizeWorkerStopError(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const line = stripVTControlCharacters(value)
    .split(/\r\n|[\n\r\u2028\u2029]/)
    .map(part => part.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?').trim())
    .find(Boolean);
  return line ? line.slice(0, 240) : undefined;
}

// Summarizes worker stop events by sub-reason, test location, and hit-count signature, ordered by
// descending frequency (capped at `maxEntries`, default 10), so users can pinpoint which test leaked
// state or changed hit counts during control checks.
export function summarizeWorkerStops(events: readonly WorkerEvent[], tests: ReadonlyMap<string, Partial<TestIdentity>> = new Map(), workspace = '', maxEntries = 10) {
  const buckets = new Map<string, WorkerStopBucket>();
  const touch = (key: string, init: WorkerStopSource, mutantId: string | null, hits: { expected: number; actual: number } | null, error?: string) => {
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { ...init, count: 0, mutants: [] };
      buckets.set(key, bucket);
    }
    bucket.count++;
    if (mutantId && !bucket.mutants.includes(mutantId) && bucket.mutants.length < 5) {
      bucket.mutants.push(mutantId);
    }
    if (error && bucket.error === undefined) {
      bucket.error = error;
    }
    if (hits && bucket.expectedHits === undefined) {
      bucket.expectedHits = hits.expected;
      bucket.actualHits = hits.actual;
    }
    return bucket;
  };
  for (const event of events) {
    if (event.stop === undefined) continue;
    const detail = event.detail ?? (event.reason === 'control' ? 'control-differs' : 'runner-error');
    const moduleKey = typeof event.module === 'string' ? event.module : '';
    const moduleFile = moduleFileOf(event.module, workspace);
    const mutantId = typeof event.stop === 'string' && event.stop.length
      ? event.stop
      : (typeof event.activeMutant === 'string' && event.activeMutant.length ? event.activeMutant : null);
    const error = sanitizeWorkerStopError(event.error);
    const hits = detail === 'control-hits-changed' && Number.isFinite(event.expectedHits) && Number.isFinite(event.actualHits)
      ? { expected: event.expectedHits!, actual: event.actualHits! }
      : null;
    const hitsKey = hits ? `${hits.expected}->${hits.actual}` : '';
    if (Array.isArray(event.failedTests) && event.failedTests.length > 0) {
      for (const testId of event.failedTests) {
        const info = tests?.get?.(testId);
        const file = info?.file ?? moduleFile;
        const test = info?.name ?? testId;
        touch(JSON.stringify([detail, moduleKey, 'single', testId, hitsKey]), { detail, file, test }, mutantId, hits, error);
      }
    } else if (Array.isArray(event.tests) && event.tests.length === 1) {
      const testId = event.tests[0];
      const info = tests?.get?.(testId);
      const file = info?.file ?? moduleFile;
      const test = info?.name ?? testId;
      touch(JSON.stringify([detail, moduleKey, 'single', testId, hitsKey]), { detail, file, test }, mutantId, hits, error);
    } else if (Array.isArray(event.tests) && event.tests.length > 1) {
      const firstInfo = tests?.get?.(event.tests[0]);
      const file = firstInfo?.file ?? moduleFile;
      const uniqueIds = [...new Set(event.tests)];
      const subsetKey = [...uniqueIds].sort().join('\0');
      const sampleTests = uniqueIds.slice(0, 3).map(testId => tests?.get?.(testId)?.name ?? testId);
      touch(
        JSON.stringify([detail, moduleKey, 'multi', subsetKey, hitsKey]),
        { detail, file, sampleTests, testCount: uniqueIds.length },
        mutantId,
        hits,
        error,
      );
    } else {
      touch(JSON.stringify([detail, moduleKey, 'file', hitsKey]), { detail, file: moduleFile }, mutantId, hits, error);
    }
  }
  return [...buckets.values()]
    .sort((a, b) => b.count - a.count || a.detail.localeCompare(b.detail) || a.file.localeCompare(b.file) || (a.test ?? '').localeCompare(b.test ?? '') || (a.sampleTests?.[0] ?? '').localeCompare(b.sampleTests?.[0] ?? '') || (a.expectedHits ?? -1) - (b.expectedHits ?? -1) || (a.actualHits ?? -1) - (b.actualHits ?? -1))
    .slice(0, maxEntries)
    .map(bucket => ({
      detail: bucket.detail,
      file: bucket.file,
      ...(bucket.test !== undefined ? { test: bucket.test } : {}),
      ...(bucket.sampleTests?.length ? { tests: bucket.sampleTests, testCount: bucket.testCount } : {}),
      count: bucket.count,
      ...(bucket.mutants.length ? { mutants: bucket.mutants } : {}),
      ...(bucket.error !== undefined ? { error: bucket.error } : {}),
      ...(bucket.expectedHits !== undefined ? { expectedHits: bucket.expectedHits, actualHits: bucket.actualHits } : {}),
    }));
}

// Evenly spaced picks from the mutations a worker settled, for checking them against fresh runs.
export function sampleSettled<T>(ids: T[], count: number): T[] {
  if (!(count > 0) || !ids.length) return [];
  const step = Math.max(1, Math.floor(ids.length / count));
  return ids.filter((_, index) => index % step === 0).slice(0, count);
}

// Run a user-configured cleanup command after a failed/timed-out/errored trial (e.g. to reset external DB state).
// Once the run is aborted no hook starts: there is no next trial for it to prepare.
// `env`: the per-copy variables of the trial when tmt itself (not a session inside the copy's process) runs the hook.
export interface AfterFailedTrialHookSettings {
  cwd?: string;
  reason?: string;
  mutantId?: string;
  workspace?: string;
  originalRoot?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
}

interface HookSpawnOptions {
  cwd: string;
  stdio: Array<'ignore' | 'pipe'>;
  env: NodeJS.ProcessEnv;
  shell?: boolean;
}

// How a hook is started, or why it is not.
interface SkippedHook {
  skip: AfterFailedTrialHookResult;
}

interface RunnableHook {
  file: string;
  args: string[];
  options: HookSpawnOptions;
  effectiveTimeout?: number;
  deadline: number;
}

// Only a skipped hook has the `skip` key, so `in` tells the two apart with and without strictNullChecks.
type HookTask = SkippedHook | RunnableHook;

interface HookProcessResult {
  status: number | null;
  error?: Error;
  stderr?: string | null;
  output?: Readonly<Record<number, string | null | undefined>> | null;
}

// What hook-process.mjs writes to file descriptor 3.
interface HookSupervisorOutcome {
  status?: number | null;
  signal?: string | null;
  error?: string;
  timedOut?: boolean;
  interrupted?: string;
  killRefused?: string;
}

export interface AfterFailedTrialHookResult {
  ran: boolean;
  skipped?: string;
  status?: number | null;
  error?: string;
  stderr?: string;
  interrupted?: string;
  timedOut?: boolean;
  killRefused?: string;
}

function hookCommand(command: unknown, { cwd, reason = 'failed', mutantId = '', workspace = '', originalRoot = '', timeoutMs = 60_000, signal, env = {} }: AfterFailedTrialHookSettings = {}): HookTask {
  if (typeof command !== 'string' || !command.trim()) return { skip: { ran: false } };
  if (signal?.aborted) return { skip: { ran: false, skipped: 'aborted' } };
  const effectiveTimeout = hookTimeoutMs(timeoutMs);
  const options: HookSpawnOptions = {
    cwd: cwd || originalRoot || workspace || process.cwd(),
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      ...env,
      TMT_FAILED_TRIAL_REASON: String(reason),
      TMT_MUTANT_ID: String(mutantId),
      TMT_WORKSPACE: String(workspace),
      TMT_ORIGINAL: String(originalRoot),
    },
  };
  if (process.platform === 'win32') {
    return { file: command, args: [], options: { ...options, shell: true }, deadline: effectiveTimeout };
  }
  // The supervisor owns the POSIX hook group. Only the supervisor writes the outcome to fd 3.
  return {
    file: process.execPath, args: [hookSupervisor, String(effectiveTimeout), command],
    options: { ...options, stdio: [...options.stdio, 'pipe'] }, effectiveTimeout, deadline: effectiveTimeout + HOOK_SUPERVISOR_GRACE_MS,
  };
}

function hookOutcome({ options, effectiveTimeout }: { options: HookSpawnOptions; effectiveTimeout?: number }, res: HookProcessResult): AfterFailedTrialHookResult {
  if (options.shell) return { ran: true, status: res.status, error: res.error?.message, stderr: res.stderr ?? '' };
  let outcome: HookSupervisorOutcome = {};
  try {
    outcome = JSON.parse(res.output?.[3] || '{}');
  } catch {
    // Reported below as a supervisor without an outcome.
  }
  const error = outcome.timedOut ? `ETIMEDOUT: the hook did not finish in ${effectiveTimeout} ms`
    : outcome.interrupted ? `The hook was stopped (${outcome.interrupted})`
    : outcome.error ?? res.error?.message ?? (outcome.signal ? `The hook was killed by ${outcome.signal}` : undefined)
    ?? (Number.isInteger(outcome.status) || outcome.status === null ? undefined : 'The hook supervisor reported no outcome');
  return {
    ran: true,
    status: Number.isInteger(outcome.status) ? outcome.status! : null,
    error,
    stderr: res.stderr ?? '',
    // How the hook ended, for a report of a hook that outlived its stop (see hook-process.mjs).
    ...(outcome.interrupted ? { interrupted: outcome.interrupted } : {}),
    ...(outcome.timedOut ? { timedOut: true } : {}),
    ...(outcome.killRefused ? { killRefused: outcome.killRefused } : {}),
  };
}

// Keep the synchronous adapter for direct callers. CLI paths await the supervisor so that a signal sent
// only to the CLI can interrupt a reset while it is running.
export function runAfterFailedTrialHook(command: unknown, settings?: AfterFailedTrialHookSettings): AfterFailedTrialHookResult {
  const task = hookCommand(command, settings);
  if ('skip' in task) return task.skip;
  const result = spawnSync(task.file, task.args, { ...task.options, encoding: 'utf8', timeout: task.deadline });
  return hookOutcome(task, result);
}

export async function runAfterFailedTrialHookAsync(command: unknown, settings?: AfterFailedTrialHookSettings): Promise<AfterFailedTrialHookResult> {
  const task = hookCommand(command, settings);
  if ('skip' in task) return task.skip;
  const signal = settings?.signal;
  const result = await new Promise<HookProcessResult>(resolve => {
    const child = spawn(task.file, task.args, task.options);
    let error: Error | undefined;
    let stderr = Buffer.alloc(0);
    let outcome = '';
    let stopped = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      child.kill(signal?.reason === 'SIGINT' ? 'SIGINT' : 'SIGTERM');
      // The POSIX supervisor retries its group cleanup for up to five seconds.
      escalation = setTimeout(() => child.kill('SIGKILL'), HOOK_ESCALATION_MS);
    };
    const deadline = setTimeout(() => {
      error = new Error('The hook supervisor did not finish in time');
      stop();
    }, task.deadline);
    child.stderr!.on('data', (chunk: Buffer) => {
      if (stderr.length < 65_536) stderr = Buffer.concat([stderr, chunk.subarray(0, 65_536 - stderr.length)]);
    });
    (child.stdio[3] as NodeJS.ReadableStream | null | undefined)?.setEncoding('utf8').on('data', (data: string) => { outcome += data; });
    child.once('error', (failure: Error) => { error = failure; });
    // On Windows only the shell is supervised. Its background jobs may still own the output pipe.
    if (task.options.shell) child.once('exit', () => child.stderr!.destroy());
    child.once('close', (status: number | null) => {
      clearTimeout(deadline);
      clearTimeout(escalation);
      signal?.removeEventListener('abort', stop);
      resolve({ status, error, stderr: stderr.toString(), output: { 3: outcome } });
    });
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();
  });
  return hookOutcome(task, result);
}

const afterFailedTrialTrackerSymbol = Symbol.for('targeted-mutation-ts/after-failed-trial-tracker');

interface AfterFailedTrialTracker {
  runs: number;
  failures: number;
  warned: boolean;
}

// Any options object can carry the tracker under its symbol.
interface TrackedOptions {
  [afterFailedTrialTrackerSymbol]?: AfterFailedTrialTracker;
  onHookWarning?: unknown;
}

export interface HookTrialTotals {
  afterFailedTrialRuns?: number;
  afterFailedTrialFailures?: number;
  [key: string]: unknown;
}

interface ReportWithTrials {
  trials?: HookTrialTotals;
}

export function ensureAfterFailedTrialTracker(options: object | null | undefined): AfterFailedTrialTracker | null {
  if (!options || typeof options !== 'object') return null;
  if (!(options as TrackedOptions)[afterFailedTrialTrackerSymbol]) {
    Object.defineProperty(options, afterFailedTrialTrackerSymbol, {
      value: { runs: 0, failures: 0, warned: false },
      enumerable: false,
      configurable: true,
    });
  }
  return (options as TrackedOptions)[afterFailedTrialTrackerSymbol]!;
}

export function shareAfterFailedTrialTracker<T>(source: object | null | undefined, target: T): T {
  const tracker = (source as TrackedOptions | null | undefined)?.[afterFailedTrialTrackerSymbol];
  if (tracker && target && typeof target === 'object') {
    Object.defineProperty(target, afterFailedTrialTrackerSymbol, {
      value: tracker,
      enumerable: false,
      configurable: true,
    });
  }
  return target;
}

export function warnAfterFailedTrialFailureOnce(options: object | null | undefined, detail: string): void {
  const tracker = ensureAfterFailedTrialTracker(options);
  if (!tracker || tracker.warned) return;
  tracker.warned = true;
  const message = `Warning: --after-failed-trial hook failed (${detail}); subsequent trials may run against dirty external state.`;
  if (typeof (options as TrackedOptions).onHookWarning === 'function') ((options as TrackedOptions).onHookWarning as (message: string) => void)(message);
  else process.stderr.write(`${message}\n`);
}

export function recordAfterFailedTrialResult(options: object | null | undefined, hookRes: AfterFailedTrialHookResult | null | undefined): void {
  if (!hookRes?.ran) return;
  const tracker = ensureAfterFailedTrialTracker(options);
  if (!tracker) return;
  tracker.runs += 1;
  const failed = hookRes.status !== 0 || Boolean(hookRes.error);
  if (!failed) return;
  tracker.failures += 1;
  const detail = hookRes.error
    ?? (Number.isInteger(hookRes.status) ? `exit ${hookRes.status}` : 'unknown error');
  warnAfterFailedTrialFailureOnce(options, detail);
}

export function applyAfterFailedTrialTotals<T>(report: T, options: object | null | undefined): T {
  const tracker = (options as TrackedOptions | null | undefined)?.[afterFailedTrialTrackerSymbol];
  if (!report || !tracker || (tracker.runs === 0 && tracker.failures === 0)) return report;
  const runs = tracker.runs;
  const failures = tracker.failures;
  tracker.runs = 0;
  tracker.failures = 0;
  const prev: HookTrialTotals = (report as ReportWithTrials).trials && typeof (report as ReportWithTrials).trials === 'object' ? (report as ReportWithTrials).trials! : {};
  const nextRuns = (prev.afterFailedTrialRuns ?? 0) + runs;
  const nextFailures = (prev.afterFailedTrialFailures ?? 0) + failures;
  (report as ReportWithTrials).trials = {
    ...prev,
    ...(nextRuns > 0 ? { afterFailedTrialRuns: nextRuns } : {}),
    ...(nextFailures > 0 ? { afterFailedTrialFailures: nextFailures } : {}),
  };
  return report;
}

export function mergeHookTrials(primary: unknown, secondary: unknown): HookTrialTotals | undefined {
  if (!primary && !secondary) return undefined;
  const a: HookTrialTotals = primary && typeof primary === 'object' ? primary as HookTrialTotals : {};
  const b: HookTrialTotals = secondary && typeof secondary === 'object' ? secondary as HookTrialTotals : {};
  const runs = (a.afterFailedTrialRuns ?? 0) + (b.afterFailedTrialRuns ?? 0);
  const failures = (a.afterFailedTrialFailures ?? 0) + (b.afterFailedTrialFailures ?? 0);
  const merged = {
    ...a,
    ...(runs > 0 ? { afterFailedTrialRuns: runs } : {}),
    ...(failures > 0 ? { afterFailedTrialFailures: failures } : {}),
  };
  return Object.keys(merged).length ? merged : undefined;
}
