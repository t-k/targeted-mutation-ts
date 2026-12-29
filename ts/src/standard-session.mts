import { readExtrasReplyFile, writeAtomicJson, type RecordingOutcome } from './comparison-handoff.mjs';
import { followJsonl } from './progress-log.mjs';
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { createRequire, enableCompileCache } from 'node:module';
import { relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { failedTests, snapshotVitestRun, timeVitestRun } from './vitest-reporter.mjs';
import { compareReturns, returnDigest } from './return-effects.mjs';
import type { ReturnComparison, ReturnEffect, ReturnRecords } from './return-effects.mjs';
import { addWorkerDuration, chunkRetries, withWorkerGrant, changedReach, indexAgreement, indexCoverage, indexReach, laneLimits, reachOfRecords, assessTrial, cheapestFirst, fastestFirst, laneCount, openReasons, planInThread, reachedTestsMs, runAfterFailedTrialHookAsync, sampleSettled, settleInThread, takeLaneChunk, summarizeWorkerStops, timedRound, unanswered, withoutMutations, workerStarts, workerStopDetails } from './standard-plan.mjs';
import { capturePolicy, createHitLedger, groupPlansBySelection, resolveControlBatchLimit, withoutExplainedStops } from './trial-control.mjs';
import type { CapturePolicy, KnownHits } from './trial-control.mjs';
import { combinedTrialMs, createDeadlineGrant, createPlanningWaitGrant, planningWaitBudgetMs, freshRunGrantMs, furtherModulesGrantMs, inWorkerWatchdogLimit, plannedEditShareMs, workerWatchdogExpired } from './session-deadline.mjs';
import type { AgreementEntry, CoveragePlan, ReachedRun, StartedModule, TestIdentity, TrialRun, TrialVerdict, WorkerEvent, WorkerPlan, WorkerPlans } from './standard-plan.mjs';
import { classifyVitestSessionSupport, disableProjectFsModuleCache, inside, resolveVitestRunnerEntry, runnerPackage, selectExactVitestFiles, selectVitestSpecs, vitestDisableFsCachePlugin, vitestServerCacheOptions } from './vitest.mjs';
import type { ThresholdShift } from './value-threshold.mjs';

// Vitest and Vite are loaded on every run. Node keeps their compiled code between runs when it can.
try { enableCompileCache?.(); } catch { /* The cache is an optimisation only. */ }

interface SessionMutant {
  id: string;
  active?: string;
  shift?: ThresholdShift;
  // The position of a derived edit in the list the parent wrote.
  index?: number;
  effects?: unknown;
  returns?: string;
  sequenceIndex?: unknown;
  parametric?: { file: string; at: number };
  location?: { file?: string; line?: number };
}

// The JSON file the parent process writes for this session.
interface SessionInput {
  workspace: string;
  originalRoot?: string;
  config?: string;
  project?: string[];
  files: string[];
  selectedSpecs?: unknown[];
  mutants: SessionMutant[];
  setup: string;
  workerRunner: string;
  output: string;
  temporary: string;
  checkpointAck?: string;
  isolatedTrials?: boolean;
  concurrency?: number;
  workerEnv?: boolean;
  verifyTrials?: number;
  awaitsExtras?: boolean;
  recording?: { foreignMarker: string; runtimeComparisonKeys: string[]; runtimeSwitchFiles: string[]; sampledPriorCount: number; sampledPriorKeys: string[] };
  runTimeout?: number;
  baselineTimeout?: number;
  baselineWorkers?: number;
  progressIntervalMs?: number;
  afterFailedTrial?: string;
  deadlineExtensionFile?: string;
}

// The parts of Vitest's node API the session uses, which differ between the supported versions.
interface VitestProjectConfig {
  setupFiles: string[];
  globalSetup?: string | string[];
  fileParallelism?: boolean;
  maxWorkers?: number;
  isolate?: boolean;
  [key: string]: unknown;
}

interface VitestSpec {
  moduleId: string;
  project: VitestProject;
}

interface VitestProject {
  name: string;
  config: VitestProjectConfig;
  createSpecification: (moduleId: string, options: { testIds: string[] }) => VitestSpec;
}

interface VitestState {
  filesMap?: { clear?: () => void };
  idMap?: { clear?: () => void };
  taskFileMap?: { clear?: () => void };
  reportedTasksMap?: { clear?: () => void };
  clearErrors?: () => void;
}

interface VitestContext {
  config: VitestProjectConfig;
  projects: VitestProject[];
  state?: VitestState;
  provide: (key: string, value: unknown) => void;
  globTestSpecifications: (files: string[]) => Promise<VitestSpec[]>;
  runTestSpecifications: (specs: VitestSpec[]) => Promise<unknown>;
  cancelCurrentRun?: (reason: string) => unknown;
  close: () => Promise<void>;
}

interface ReportedModule extends StartedModule {
  errors: () => unknown[];
}

type SessionSnapshot = ReturnType<typeof snapshotVitestRun>;

// One line of the coverage file a run writes.
type SessionRecord = TrialRun['records'][number] & Parameters<typeof indexReach>[0][number] & {
  modules: Array<[project: string, file: string]>;
  observed?: Record<string, unknown> | null;
  returned?: ReturnRecords;
  loadedFiles?: unknown;
  comparisonFile?: string;
  valuesCapped?: boolean;
};

interface CompletedRun {
  snapshot: SessionSnapshot;
  records: SessionRecord[];
  timedOut?: undefined;
}

interface TimedOutRun {
  timedOut: true;
  disposed: boolean;
}

interface RunState {
  capture: CapturePolicy;
  phase: string;
  id?: string;
  active?: string;
  shift?: ThresholdShift;
  hitLimit?: number;
  staticActivation?: boolean;
}

interface PendingEntry {
  mutant: SessionMutant;
  plan: CoveragePlan;
}

interface ActiveMutant {
  id: string;
  file?: string;
  line?: number;
}

interface StartedTrial {
  controlBatch?: string[];
  id: string;
  at: number;
  control?: boolean;
  hook?: boolean;
}

// A threshold edit of the focused analysis, as the parent writes it.
interface DerivedEdit {
  file: string;
  line?: number;
  at: number;
  shift: ThresholdShift;
}

interface TrialEffects {
  now: Array<{ id: string; test?: string }>;
  gone: Array<{ id: string; test?: string }>;
  returned?: Extract<ReturnEffect, { status: 'same' }> | (Omit<Extract<ReturnEffect, { status: 'changed' }>, 'test'> & { test: { file: string; name: string } });
}

type SessionResult = TrialVerdict & { durationMs?: number; effects?: TrialEffects; fallback?: string };

interface SessionTotals {
  inWorker: number;
  isolated: number;
  sampled: number;
  mismatches: Array<{ id: string; worker: string; fresh: string }>;
  inWorkerUsed: boolean;
  fallbackReasons: Record<string, number>;
  workerStopReasons: Record<string, number>;
  stopEvents: WorkerEvent[];
  afterFailedTrialRuns?: number;
  afterFailedTrialFailures?: number;
}

const input: SessionInput = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const { workspace, originalRoot, config, files, selectedSpecs, mutants, setup, workerRunner, output, temporary, isolatedTrials, concurrency = 1, workerEnv = false, verifyTrials = 0, awaitsExtras = false, runTimeout = 60_000, baselineTimeout = runTimeout, baselineWorkers, progressIntervalMs, afterFailedTrial, deadlineExtensionFile } = input;
// Grants the supervisor more time for work its estimate leaves out: hooks, derived edits, verification re-runs and
// fresh runs after an in-worker attempt.
const grantDeadline = createDeadlineGrant(deadlineExtensionFile);
const destination = resolve(temporary, 'coverage.jsonl');
const record = (event: Record<string, unknown>): void => appendFileSync(output, JSON.stringify(event) + '\n');
// The parent owns the checkpoint. Do not start the next round on this lane until
// every verdict through this position in the shared session log is on disk.
let checkpointRound = 0;
async function waitForCheckpoint(): Promise<void> {
  if (!input.checkpointAck) return;
  const round = ++checkpointRound;
  record({ checkpointRound: round });
  while (!abortSession) {
    if (existsSync(input.checkpointAck) && Number(readFileSync(input.checkpointAck, 'utf8')) >= round) return;
    await new Promise(resolveAck => setTimeout(resolveAck, 10));
  }
}

interface SessionLane {
  id: string;
  snapshot: SessionSnapshot | null;
  events: string;
  serial: boolean;
  workerOverride: number | undefined;
  // The baseline lane of a project with `isolate: false` runs several test files in one worker. No other lane does.
  sharesWorkers?: boolean;
  // Set by `openLane` before the lane is handed out.
  context: VitestContext;
  specs?: VitestSpec[];
  timing?: ReturnType<typeof timeVitestRun>;
  starts?: Map<string, number>;
  unhandled?: number;
  failedModules?: string[];
}
const lanes: SessionLane[] = [];
let trialLaneSeq = 0;
let supportsIds: boolean;
let createContext: (lane: SessionLane) => Promise<VitestContext>;
let runnerEntry: string;
let trialSeq = 0;
let freshLaneSeq = 0;

const shiftSwitches = new Map<string, string>(mutants.filter((mutant) => mutant.parametric).map((mutant) => [`${mutant.parametric!.file}:${mutant.parametric!.at}`, mutant.id]));
const mutantSummaryById = new Map<string, ActiveMutant>(mutants.map((mutant) => [mutant.id, {
  id: mutant.id,
  ...(mutant.location?.file ? { file: mutant.location.file } : {}),
  ...(mutant.location?.line ? { line: mutant.location.line } : {}),
}]));
const activeInWorker = new Map<string, { id: string }>();
const activeFresh = new Map<number, { id: string }>();
const snapshotActiveMutants = () => {
  const seen = new Set();
  const list = [];
  for (const entry of [...activeFresh.values(), ...activeInWorker.values()]) {
    if (!entry?.id || seen.has(entry.id)) continue;
    seen.add(entry.id);
    list.push(mutantSummaryById.get(entry.id) ?? { id: entry.id });
  }
  return list;
};

let fatalHandled = false;
const handleFatalSessionError = (label: string, err: unknown): void => {
  if (fatalHandled) return;
  fatalHandled = true;
  const activeMutants = snapshotActiveMutants();
  const message = String((err as Error | null | undefined)?.message ?? err ?? label);
  try {
    record({
      error: `${label}: ${message}`,
      ...(activeMutants.length ? { activeMutants } : {}),
    });
  } catch {
    // Best-effort flush before exiting.
  }
  process.exit(1);
};
process.on('uncaughtException', err => handleFatalSessionError('Uncaught exception in Vitest session', err));
process.on('unhandledRejection', err => handleFatalSessionError('Unhandled rejection in Vitest session', err));

function publishRecording(baseline: CompletedRun, recording: NonNullable<SessionInput['recording']>) {
  const { foreignMarker, ...metadata } = recording;
  const reason = existsSync(foreignMarker) ? 'foreign-realm'
    : baseline.records.some(row => row.valuesCapped) ? 'values-capped'
    : baseline.records.some(row => !row.comparisonFile || !existsSync(row.comparisonFile)) ? 'payload-failed' : undefined;
  const outcome: RecordingOutcome = reason ? { version: 1, status: 'unavailable', reason } : {
    version: 1, status: 'recorded', tests: baseline.snapshot.tests,
    files: baseline.records.map(row => row.comparisonFile!), ...metadata,
  };
  writeAtomicJson(resolve(temporary, 'comparisons.json'), outcome);
  return outcome.status === 'recorded' ? 'recorded' : 'fallback';
}

async function extrasFromParent(mode: 'recorded' | 'fallback', waitMs?: number): Promise<DerivedEdit[] | null> {
  const path = resolve(temporary, 'extras.json');
  const deadline = Date.now() + (waitMs ?? planningWaitBudgetMs(mode, baselineTimeout));
  let delay = 2;
  while (Date.now() < deadline && !abortSession) {
    if (existsSync(path)) {
      const reply = readExtrasReplyFile(path);
      if (reply?.status === 'ready') return reply.extras as DerivedEdit[];
      throw new Error(reply?.reason ?? 'Missing extras reply');
    }
    await new Promise(resolveWait => setTimeout(resolveWait, Math.min(delay, deadline - Date.now())));
    delay = delay === 2 ? 5 : Math.min(20, delay * 2);
  }
  if (waitMs !== undefined) return null;
  throw new Error(abortSession ? 'Planning interrupted' : 'Planning timed out');
}

const laneTimes = { trialRunMs: 0, controlRunMs: 0, cleanProbeMs: 0, freshRunMs: 0 };

function filterSelectedSpecs(allSpecs: VitestSpec[]): VitestSpec[] {
  if (selectedSpecs?.length) return selectVitestSpecs(workspace, allSpecs, selectedSpecs);
  if (files.length) return selectExactVitestFiles(workspace, allSpecs, files);
  return allSpecs;
}

// A lane is one Vitest instance with its own worker. The first lane also runs the baseline and the isolated trials.
async function openLane(index: string | number, serial = false, workerOverride: number | undefined = undefined, sharesWorkers = false): Promise<SessionLane> {
  const lane: SessionLane = { id: String(index), snapshot: null, events: resolve(temporary, `trials-${index}.jsonl`), serial, workerOverride, sharesWorkers } as SessionLane;
  lane.context = await createContext(lane);
  lane.specs = filterSelectedSpecs(await lane.context.globTestSpecifications(files));
  return lane;
}

function clearLaneActive(lane: SessionLane | null | undefined): void {
  if (!lane) return;
  const prefix = JSON.stringify([lane.id, '']).slice(0, -3);
  for (const key of [...activeInWorker.keys()]) {
    if (key.startsWith(prefix)) activeInWorker.delete(key);
  }
}

function clearVitestState(lane: SessionLane): void {
  // Clear prior run state so Vitest 4.1 `onTestRunEnd(modules)` cannot carry over stale failed/dynamic
  // test modules from an earlier trial when `bail: 1` interrupts a subsequent run before every file runs.
  const vitestState = lane.context?.state;
  if (!vitestState) return;
  vitestState.filesMap?.clear?.();
  vitestState.idMap?.clear?.();
  vitestState.taskFileMap?.clear?.();
  vitestState.reportedTasksMap?.clear?.();
  vitestState.clearErrors?.();
}

// Vitest reads the limit of each project when a run starts, so an open instance can be given another one per run.
function limitWorkers(lane: SessionLane, workers: number): void {
  for (const project of lane.context.projects) project.config.maxWorkers = workers;
}

// Runs a lane's share of the planned mutations inside its workers, one Vitest run per round. A worker that stops
// answering is replaced, its mutation is a timeout, and the rest continue in the next round.
async function runInThread(lane: SessionLane, plans: WorkerPlans, workers: number, limit: number, known: Record<string, KnownHits>, soloModules: Set<string>, sharedProjects: Set<string>, deadline?: number, onEvent?: (event: WorkerEvent) => void, onTick?: () => void): Promise<WorkerEvent[]> {
  const events: WorkerEvent[] = [];
  let remaining: WorkerPlans = plans;
  let briefing = known;
  while (!abortSession && Object.keys(remaining).length) {
    rmSync(lane.events, { force: true });
    lane.snapshot = null;
    clearVitestState(lane);
    lane.context.provide('tmtSession', {
      phase: 'trials',
      plans: remaining,
      controlBatchMax: afterFailedTrial ? 1 : resolveControlBatchLimit(),
      soloModules: [...soloModules],
      initialBatchCaps: Object.fromEntries(Object.keys(remaining).map(module => [module, sharedProjects.has(JSON.parse(module)[0]) ? 1 : 4])),
      events: lane.events,
      runnerEntry,
      deadline,
      known: briefing,
      controlRules: new URL('./trial-control.mjs', import.meta.url).href,
      ...(afterFailedTrial ? { afterFailedTrial, originalRoot, workspace, runTimeout, hookRunner: new URL('./standard-plan.mjs', import.meta.url).href } : {}),
    });
    // A worker that replaces a stuck one goes on with the trials.
    briefing = Object.fromEntries(Object.entries(briefing).map(([module, { expectation, tests }]) => [module, { expectation, tests }]));
    const chosen = (lane.specs ?? []).filter((spec) => remaining[JSON.stringify([spec.project.name, spec.moduleId])]);
    if (!chosen.length) break;
    limitWorkers(lane, workers);
    const read = followJsonl<WorkerEvent & Partial<typeof laneTimes>>(lane.events);
    const started = new Map<string, StartedTrial>();
    const pending = new Map<string, Map<string, number>>();
    const rollback = (module: string, count: number) => {
      soloModules.add(module);
      grantDeadline((count * 2 + 1) * limit);
    };
    const round: WorkerEvent[] = [];
    let finished = false;
    let stuck: [string, StartedTrial] | undefined;
    const running = lane.context.runTestSpecifications(chosen).then(() => { finished = true; }, () => { finished = true; });
    while (!stuck) {
      const ended = finished;
      for (const event of read()) {
        laneTimes.trialRunMs += event.trialRunMs ?? 0;
        laneTimes.controlRunMs += event.controlRunMs ?? 0;
        laneTimes.cleanProbeMs += event.cleanProbeMs ?? 0;
        round.push(event);
        onEvent?.(event);
        const activeKey = JSON.stringify([lane.id, event.module]);
        if (event.trialEnd !== undefined) {
          const elapsed = pending.get(event.module) ?? new Map<string, number>();
          elapsed.set(event.trialEnd, event.trialRunMs ?? 0);
          pending.set(event.module, elapsed);
        }
        if (event.batchStop) rollback(event.module, event.batchStop.length);
        if (event.id !== undefined || event.stop !== undefined || event.batchStop) pending.delete(event.module);
        if (event.start !== undefined) {
          started.set(event.module, { id: event.start, at: Date.now() });
          activeInWorker.set(activeKey, { id: event.start });
        } else if (event.hook !== undefined) {
          // Losing a worker after its tests returned makes the control inconclusive.
          started.set(event.module, { id: event.hook, at: Date.now(), control: true, hook: true });
        } else if (event.control !== undefined) {
          started.set(event.module, { id: event.control, at: Date.now(), control: true, controlBatch: event.controlBatch });
          activeInWorker.set(activeKey, { id: event.control });
        } else {
          started.delete(event.module);
          activeInWorker.delete(activeKey);
        }
      }
      read.throwIfFailed();
      onTick?.();
      if (ended) break;
      stuck = [...started].find(([, entry]) => workerWatchdogExpired(entry, Date.now(), limit, runTimeout));
      if (!stuck) await Promise.race([running, new Promise(resolvePoll => setTimeout(resolvePoll, 50))]);
    }
    clearLaneActive(lane);
    const annotateStops = (list: WorkerEvent[]) => list.map((event) =>
      event.stop !== undefined && remaining[event.module]?.length
        ? { ...event, laneIds: remaining[event.module].map((plan) => plan.id) }
        : event);
    if (!stuck) {
      const committed = new Set(round.filter(event => event.id !== undefined).map(event => JSON.stringify([event.module, event.id])));
      const flagged = round.reduce((sum, event) => sum + (event.controlUnhandled ?? 0) + (event.trialEnd !== undefined
        ? committed.has(JSON.stringify([event.module, event.trialEnd])) ? 0 : event.trialUnhandled ?? 0
        : event.unhandled ?? 0), 0);
      // An unhandled error nobody attributed to a mutation leaves this round's verdicts without a clean environment.
      // A test file that fails outside its trials loses its own answers, unless it had already stopped: a worker
      // that a mutation changed can fail Vitest's own load of the file afterwards, and its earlier answers each
      // passed their control.
      const stopped = new Set(round.filter(event => event.stop !== undefined || event.batchStop).map(event => event.module));
      const distrusted = new Set((lane.failedModules ?? []).filter((module: string) => !stopped.has(module)));
      const trusted = lane.snapshot && (lane.unhandled ?? 0) <= flagged;
      if (trusted) events.push(...annotateStops(round.filter(event => !distrusted.has(event.module))));
      break;
    }
    // A worker that hangs in the control run says nothing about the mutation, which then gets a fresh run.
    const [module, entry] = stuck;
    const elapsed = pending.get(module) ?? new Map<string, number>();
    const midBatch = !entry.control && elapsed.size > 0;
    const retry = midBatch || (entry.controlBatch?.length ?? 0) >= 2;
    // The watchdog never saw a completed Vitest run. Keep stop information for scheduling,
    // but leave the controlled answers to be retried. Only the watchdog can decide a timeout.
    events.push(...annotateStops(round.filter(event => event.id === undefined)));
    if (retry) {
      if (midBatch) elapsed.set(entry.id, Date.now() - entry.at);
      rollback(module, elapsed.size);
      const stopped = { module, batchStop: entry.controlBatch ?? [...elapsed.keys()], batchElapsed: Object.fromEntries(elapsed), detail: midBatch ? 'mid-batch-hang' : 'batch-control-hang' };
      events.push(stopped);
      onEvent?.(stopped);
    } else {
      const timeout = { module, id: entry.id, elapsed: Date.now() - entry.at, ...(entry.control ? { stuckControl: true } : { stuck: true }) };
      events.push(timeout);
      onEvent?.(timeout);
    }
    const answered = new Set(round.filter(event => event.id !== undefined).map(event => JSON.stringify([event.module, event.id])));
    const stopped = new Set(round.filter(event => event.stop !== undefined || event.batchStop).map(event => event.module));
    remaining = Object.fromEntries(Object.entries(remaining).filter(([module]) => !stopped.has(module))
      .map(([module, list]) => [module, (list as WorkerPlan[]).filter((plan) => (retry || module !== stuck[0] || plan.id !== stuck[1].id) && !answered.has(JSON.stringify([module, plan.id])))])
      .filter(([, list]) => list.length));
    const closeStarted = Date.now();
    const closed = await closeContext(lane.context);
    if (!closed && closeMustFinish) throw teardownOverran();
    grantDeadline(Date.now() - closeStarted);
    if (abortSession) break;
    lane.context = await createContext(lane);
    if (abortSession) {
      await closeContext(lane.context);
      break;
    }
    lane.specs = filterSelectedSpecs(await lane.context.globTestSpecifications(files));
  }
  return events;
}

// How long a closing Vitest instance is waited for. A suite with shared resources (a `globalSetup` that holds a port,
// `--worker-env`) gets a whole run's time: its teardown must have released them before the next instance starts.
let closeWaitMs = 5_000;
// Set for a suite with shared resources: an instance that did not finish closing must not be followed by another.
let closeMustFinish = false;
const teardownOverran = () => {
  const err = new Error(`A Vitest instance did not finish closing within ${Math.round(closeWaitMs / 1000)} s, so the next one would start while its globalSetup teardown still holds the suite's resources. Shorten the teardown or raise --timeout.`) as Error & { teardownOverran?: boolean };
  err.teardownOverran = true;
  return err;
};

// Closes a Vitest instance that is being replaced. False when it did not finish in time.
async function closeContext(context: VitestContext | undefined): Promise<boolean> {
  let closed = false;
  let waiting: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.resolve().then(() => context?.close?.()).then(() => { closed = true; }, () => { closed = false; }),
    new Promise(resolveClose => { waiting = setTimeout(resolveClose, closeWaitMs); }),
  ]);
  clearTimeout(waiting);
  return closed;
}

async function disposeLane(lane: SessionLane | null | undefined): Promise<boolean> {
  if (!lane) return true;
  clearLaneActive(lane);
  const idx = lanes.indexOf(lane);
  if (idx !== -1) lanes.splice(idx, 1);
  // Trigger cancellation without blocking on an unsettled cancel promise; enforce one shared deadline across close().
  Promise.resolve().then(() => lane.context?.cancelCurrentRun?.('timeout')).catch(() => {});
  return closeContext(lane.context);
}

async function run(specs: VitestSpec[], state: RunState, lane: SessionLane = lanes[0], timeoutMs = runTimeout): Promise<CompletedRun | TimedOutRun> {
  lane.snapshot = null;
  const runDestination = state.id === undefined
    ? destination
    : resolve(temporary, `coverage-${++trialSeq}.jsonl`);
  rmSync(runDestination, { force: true });
  clearVitestState(lane);
  lane.context.provide('tmtSession', { ...state, destination: runDestination });
  if (state.id === undefined) {
    const timeout = setTimeout(() => {
      record({ baseline: { status: 'timeout', timeoutSeconds: Math.round(timeoutMs / 1000) } });
      process.exit(124);
    }, timeoutMs);
    try {
      await lane.context.runTestSpecifications(specs);
      if (!lane.snapshot) throw new Error('Vitest did not report a completed run');
      const records = existsSync(runDestination)
        ? readFileSync(runDestination, 'utf8').trim().split('\n').filter(Boolean).map(row => JSON.parse(row)) : [];
      return { snapshot: lane.snapshot, records };
    } finally {
      clearTimeout(timeout);
    }
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const deadlinePromise = new Promise(resolveTimeout => {
    timeout = setTimeout(() => {
      timedOut = true;
      resolveTimeout('timeout');
    }, timeoutMs);
  });
  try {
    const outcome = await Promise.race([
      lane.context.runTestSpecifications(specs).then(() => 'done'),
      deadlinePromise,
    ]);
    if (timedOut || outcome === 'timeout') {
      const disposed = await disposeLane(lane);
      return { timedOut: true, disposed };
    }
    if (!lane.snapshot) throw new Error('Vitest did not report a completed run');
    const records = existsSync(runDestination)
      ? readFileSync(runDestination, 'utf8').trim().split('\n').filter(Boolean).map(row => JSON.parse(row)) : [];
    return { snapshot: lane.snapshot, records };
  } finally {
    clearTimeout(timeout);
    if (!timedOut) rmSync(runDestination, { force: true });
  }
}

function subjectKey(project: string, file: string): string {
  return JSON.stringify([project, file]);
}

function fileOfSpec(spec: VitestSpec): string {
  return subjectKey(spec.project.name, relative(workspace, spec.moduleId));
}

const DEPENDENT_TESTS = 'A test file that reaches this mutation does not pass without it in a worker of its own (the project sets isolate: false, and the file needs state that another test file leaves behind)';

function chooseTests(specs: VitestSpec[], tests: Map<string, TestIdentity>, plan: CoveragePlan): VitestSpec[] {
  if (plan.staticActivation || !supportsIds) return specs;
  const byModule = new Map<string, string[]>();
  for (const id of plan.covered) {
    const { file, project } = tests.get(id)!;
    const key = subjectKey(project, file);
    if (!byModule.has(key)) byModule.set(key, []);
    byModule.get(key)!.push(id);
  }
  return specs.flatMap((spec) => {
    const ids = byModule.get(fileOfSpec(spec));
    return ids ? [spec.project.createSpecification(spec.moduleId, { testIds: ids })] : [];
  });
}

let exitStatus = 1;
const sessionStarted = performance.now();
let extrasWaitMs = 0;
let abortSession = false;
try {
  const vitestPkgPath = runnerPackage(workspace, 'vitest', config);
  process.env.TMT_VITEST_MANIFEST = vitestPkgPath;
  const require = createRequire(vitestPkgPath);
  const { createVitest } = await import(pathToFileURL(require.resolve('vitest/node')).href);
  const version = require('vitest/package.json').version;
  const versionSupport = classifyVitestSessionSupport(version);
  if (!versionSupport.supported) {
    const unsupportedReason = versionSupport.reason ?? 'Unsupported Vitest version';
    record({ unsupportedSession: true, unsupportedReason });
    throw new Error(unsupportedReason);
  }
  const fsModuleCacheDir = resolve(temporary, 'vitest-fs-cache');
  supportsIds = versionSupport.supportsIds;
  runnerEntry = resolveVitestRunnerEntry(vitestPkgPath);
  // Test files run beside each other when the project allows it: each has its own worker, and its coverage and
  // its mutations are kept per file.
  const oneByOne = { maxWorkers: 1, fileParallelism: false };
  const beside = concurrency === 1 || isolatedTrials ? oneByOne : { maxWorkers: concurrency };
  const resolveWorkers = (lane: SessionLane) => {
    if (lane.workerOverride !== undefined) {
      return lane.workerOverride === 1 ? oneByOne : { maxWorkers: lane.workerOverride };
    }
    return lane.serial ? oneByOne : beside;
  };
  // Projects that ask for `isolate: false` keep it in the baseline: starting a worker and its environment for each
  // test file can take longer than the tests.
  const sharedProjects = new Set<string>();
  let userSerialProjects = false;
  createContext = async (lane: SessionLane) => {
    const workers = resolveWorkers(lane);
    const created: VitestContext = await createVitest('test', {
      ...(input.project?.length ? { project: input.project } : {}),
      root: workspace, config, watch: false, api: false, ui: false,
      ...vitestServerCacheOptions(version, fsModuleCacheDir),
      pool: 'threads', ...(lane.sharesWorkers ? {} : { isolate: true }), maxConcurrency: 1, maxWorkers: workers.maxWorkers,
      coverage: { enabled: false }, onConsoleLog: () => false, bail: 1,
      reporters: [{ onTestRunEnd(modules: ReportedModule[], errors: unknown[], reason: string) {
        lane.snapshot = snapshotVitestRun(workspace, modules, errors, reason);
        lane.timing = timeVitestRun(modules);
        lane.starts = workerStarts(modules, sharedProjects);
        lane.unhandled = errors.length;
        lane.failedModules = modules.filter((module) => module.errors().length).map((module) => JSON.stringify([module.project.name, module.moduleId]));
      } }],
    }, { plugins: [vitestDisableFsCachePlugin(version, fsModuleCacheDir)] });
    disableProjectFsModuleCache(version, null, created);
    const configSupport = classifyVitestSessionSupport(version, created.projects.map((project) => project.config));
    if (!configSupport.supported) {
      const unsupportedReason = configSupport.reason ?? 'Unsupported Vitest configuration';
      record({ unsupportedSession: true, unsupportedReason });
      await created.close();
      throw new Error(unsupportedReason);
    }
    if (lane.sharesWorkers) {
      userSerialProjects = created.config?.fileParallelism === false ||
        created.projects.some((project) => project.config?.fileParallelism === false);
    }
    for (const project of created.projects) {
      Object.assign(project.config, { setupFiles: [setup, ...project.config.setupFiles],
        runner: workerRunner, pool: 'threads', isolate: !(lane.sharesWorkers && project.config.isolate === false), maxConcurrency: 1, ...workers, bail: 1 });
      disableProjectFsModuleCache(version, project.config, created);
    }
    return created;
  };
  const trialWorkers = concurrency === 1 || isolatedTrials ? 1 : concurrency;
  const distinctBaselineLane = baselineWorkers !== undefined && baselineWorkers !== trialWorkers;
  const baselineLane = await openLane('baseline', false, distinctBaselineLane ? baselineWorkers : undefined, true);
  lanes.push(baselineLane);
  // The root config of a workspace runs its globalSetup once for all projects, whether or not they have their own.
  const hasGlobalSetup = (config: VitestProjectConfig | undefined) => (Array.isArray(config?.globalSetup) ? config.globalSetup.length > 0 : Boolean(config?.globalSetup));
  const projectHasSharedStateConfig = hasGlobalSetup(baselineLane.context.config) || userSerialProjects || baselineLane.context.projects.some((project) =>
    hasGlobalSetup(project.config));
  const limits = laneLimits({ concurrency, isolatedTrials, sharedResources: projectHasSharedStateConfig || workerEnv });
  if (limits.oneInstanceAtATime) {
    closeWaitMs = Math.max(closeWaitMs, runTimeout);
    closeMustFinish = true;
  }
  const freshLanePool: SessionLane[] = [];
  const specs = baselineLane.specs ?? [];
  const discovered = new Set(specs.map((spec) => inside(workspace, spec.moduleId)));
  if (files.length && (files.some((file: string) => !discovered.has(file)) || discovered.size !== files.length)) {
    throw new Error('Vitest test selection mismatch');
  }
  for (const { name, config } of baselineLane.context.projects) if (config.isolate === false) sharedProjects.add(name);
  const sessionStartMs = performance.now() - sessionStarted;
  const baselineState = { phase: 'baseline', foreignMarker: input.recording?.foreignMarker, runnerEntry, capture: capturePolicy('baseline') };
  const baselineStarted = Date.now();
  const baseline = await run(specs, baselineState, baselineLane, baselineTimeout) as CompletedRun;
  const baselineTiming = baselineLane.timing;
  const starts = baselineLane.starts;
  const startMs = (module: string): number => starts?.get(module) ?? 0;
  const baselineTime = Date.now() - baselineStarted;
  const passed = baseline.snapshot.tests.filter((test) => test.status === 'passed');
  const tests = new Map<string, TestIdentity>(passed.map((test) => [test.id, test]));
  const coveredModules = new Set(baseline.records.flatMap((record) => record.modules.map(([project, file]) =>
    subjectKey(project, relative(workspace, file)))));
  if (!passed.length || tests.size !== passed.length || passed.some((test) => !coveredModules.has(subjectKey(test.project, test.file))) ||
      baseline.snapshot.errors.length || baseline.snapshot.reason !== 'passed') {
    const failed = failedTests(baseline.snapshot);
    const errors = [...(baseline.snapshot.errors ?? [])];
    if (!passed.length && !failed.length && !errors.length) {
      const skippedCount = baseline.snapshot.tests.filter((test) => ['skipped', 'skip', 'todo', 'pending'].includes(test.status)).length;
      if (skippedCount > 0) {
        errors.push(`No runnable tests were executed (0 passed, ${skippedCount} skipped).`);
      } else if (baseline.snapshot.tests.length === 0) {
        errors.push('No tests were collected.');
      }
    }
    record({
      failedTestCount: baseline.snapshot.tests.filter(test => test.status === 'failed').length,
      baseline: {
        status: 'error',
        ...(baseline.snapshot.modules?.length ? { files: baseline.snapshot.modules } : {}),
        ...(baseline.snapshot.fileErrors?.length ? { fileErrors: baseline.snapshot.fileErrors } : {}),
        errors,
        output: baseline.snapshot.tests.flatMap((test) => test.failures).join('\n'),
        failedTests: failed,
      },
    });
  } else {
    record({ baselinePassedAt: Date.now(), baseline: { status: 'passed', tests: baseline.snapshot.tests.length, elapsedMs: baselineTime } });
    const planningMode = input.recording ? publishRecording(baseline, input.recording) : 'fallback';
    // The baseline is on record before its lane is replaced: a teardown that overruns then ends the session as an
    // error after a passing baseline, not as a baseline that never ran.
    if (distinctBaselineLane) {
      const closeStarted = Date.now();
      const closed = await disposeLane(baselineLane);
      if (!closed && closeMustFinish) throw teardownOverran();
      // The time a teardown takes is not the trials'.
      grantDeadline(Date.now() - closeStarted);
      lanes.length = 0;
      lanes.push(await openLane(++trialLaneSeq));
    }
    // Trials change the worker they run in, so from here on every test file has its own, as with `isolate: true`.
    for (const lane of lanes) {
      lane.sharesWorkers = false;
      for (const project of lane.context.projects) project.config.isolate = true;
    }
    // Per selection of tests: the files that fail without a mutation outside the shared workers of the baseline.
    const dependentFiles = new Map<string, Set<string> | null>();
    const hitLedger = createHitLedger({ records: baseline.records, tests, workspace, sharedProjects });
    const loadedFiles = [...new Set(baseline.records.flatMap((r) => Array.isArray(r.loadedFiles) ? r.loadedFiles : []))];
    if (loadedFiles.length) record({ loadedFiles });
    const baselineCoverage = indexCoverage(baseline.records, tests);
    const agreement: Map<string, AgreementEntry> = indexAgreement(baseline.records, tests);
    const reach = indexReach(baseline.records);
    const returnedBefore = new Map(baseline.records.flatMap(({ returned }) => Object.entries(returned ?? {})));
    // What a surviving edit changed in the values the function around it returns, over the tests that reach it.
    const returnEffectOf = ({ returns }: SessionMutant, runs: ReturnComparison[]): Pick<TrialEffects, 'returned'> => {
      const effect = returns ? compareReturns(runs, test => returnDigest(returnedBefore.get(test)?.[returns])) : null;
      if (effect?.status !== 'changed') return effect ? { returned: effect } : {};
      const { name, file } = tests.get(effect.test)!;
      return { returned: { ...effect, test: { file, name } } };
    };
    const comparisonsOf = (event: WorkerEvent): ReturnComparison[] =>
      Object.entries(event.returned ?? {}).map(([test, { trial, control }]) => ({ test, trial, control }));
    if (agreement.size) {
      const named = (ids: Iterable<string>) => [...ids].map(id => tests.get(id)!).map(({ id, project, file, name }) => ({ id, project, file, name }));
      record({ observed: Object.fromEntries([...agreement].map(([id, seen]) => [id, { agreeing: seen.agreeing.size,
        differing: named(seen.differing), unsure: named(seen.unsure), outside: seen.outside, outsideUnsure: seen.outsideUnsure, differ: seen.differ, agree: seen.agree,
        unknown: seen.unknown, ...(seen.realCopy ? { realCopy: true } : {}), ...(seen.nonArray ? { nonArray: true } : {}), ...(seen.nonPlain ? { nonPlain: true } : {}), ...(seen.absorbed ? { absorbed: true } : {}), ...(seen.sameValueSkip ? { sameValueSkip: true } : {}), ...(seen.valueDiffer ? { valueDiffer: true } : {}) }])) });
    }
    // The baseline time holds one start per test file, except where files shared a worker: the trials start one for each.
    const unsharedStartsMs = (entries: PendingEntry[]): number => {
      const everyTest = entries.some(({ plan }) => plan.staticActivation);
      const reached = everyTest ? tests.keys() : new Set(entries.flatMap(({ plan }) => [...plan.covered]));
      const modules = new Set([...reached].map(id => tests.get(id)).filter((test) => test !== undefined && sharedProjects.has(test.project))
        .map((test) => JSON.stringify([test!.project, resolve(workspace, test!.file)])));
      return [...modules].reduce((sum, module) => sum + startMs(module), 0);
    };
    const pending: PendingEntry[] = [];
    let settledBeforeDecide = 0;
    for (const mutant of mutants.filter((candidate) => !candidate.parametric)) {
      const { id } = mutant;
      const plan = baselineCoverage(id);
      if (!plan.hits) {
        record({ id, status: 'unreached' });
        settledBeforeDecide++;
        continue;
      }
      const seen = agreement.get(id);
      // `expr[0]` on a plain map or `arguments` object is not a sequence: mutating to `.at(-1)` would only raise
      // a TypeError noise kill. Never skip if any baseline evaluation threw (exception behavior is unverified).
      if (mutant.sequenceIndex && seen && !seen.sequence && seen.nonSequence && !seen.threw && !seen.differing.size && !seen.outside) {
        record({ id, status: 'ignored', statusReason: 'No test passes a sequence (array, string, or typed array) to this index expression' });
        settledBeforeDecide++;
        continue;
      }
      pending.push({ mutant, plan });
    }
    // For the parent's estimate. An isolated trial starts Vitest again, which these durations leave out.
    const reachedMs = isolatedTrials || !baselineTiming ? undefined : reachedTestsMs(
      pending.map(({ plan }) => ({ covered: plan.covered, everyTest: plan.staticActivation })),
      new Map(Object.entries(baselineTiming.tests))) + unsharedStartsMs(pending);
    record({ plan: { baselineSettled: settledBeforeDecide, pendingTrials: pending.length, ...(reachedMs === undefined ? {} : { reachedMs }) } });
    let hadRunnerError = false;
    let hadTeardownOverrun = false;
    let lastRunnerError: string | null = null;
    const failedMutants: ActiveMutant[] = [];
    const recordFailedMutant = (id: string | undefined) => {
      if (!id || failedMutants.some(m => m.id === id)) return;
      failedMutants.push(mutantSummaryById.get(id) ?? { id });
    };

    const totals: SessionTotals = { inWorker: 0, isolated: 0, sampled: 0, mismatches: [], inWorkerUsed: false, fallbackReasons: Object.create(null), workerStopReasons: Object.create(null), stopEvents: [] };
    // Decides a list of reached trials: inside workers where that holds, in fresh runs for the rest.
    // What a surviving edit changed in the code its tests run, with the tests by name.
    const effectsOf = (runs: ReachedRun[]): TrialEffects => {
      const named = (list: Array<{ test: string; id: string }>) => list.map(({ test, id }) => ({ id, ...(tests.has(test) ? { test: tests.get(test)!.name } : {}) }));
      const { now, gone } = changedReach(reach, runs);
      return { now: named(now), gone: named(gone) };
    };
    let observedElapsed = 0;
    let observedPaid = 0;
    const controlBatchMax = afterFailedTrial ? 1 : resolveControlBatchLimit();
    const currentRate = () => observedPaid > 0 ? Math.max(0.1, observedElapsed / observedPaid) : (controlBatchMax > 1 ? 1.2 : 2);
    const decide = async (pending: PendingEntry[], report: (mutant: SessionMutant, result: SessionResult) => void, trackProgress = false) => {
      const soloModules = new Set<string>();
      const plans: WorkerPlans | null = isolatedTrials ? null : planInThread(baseline.records, tests, pending, workspace, baselineTiming);
      const streamedIds = new Set<string>();
      const durations = new Map<string, number>();
      let settled = new Map<string, TrialVerdict>();
      let reasons = new Map<string, string>();
      let stopDetails = new Map<string, string>();
      const effects = new Map<string, TrialEffects>();
      // A sample of the workers' verdicts is run again in fresh runs when asked for. A difference is reported and
      // the fresh run's verdict is the one kept.
      const sampled = new Set<string>();
      // Edits that were attempted inside a worker; a fresh run of one of them is a second run of that edit.
      const inWorkerPlanned = new Set<string>();
      if (plans) {
        const limit = inWorkerWatchdogLimit(baselineTime, runTimeout);
        let onTrialEvent: ((event: WorkerEvent) => void) | null = null;
        let onProgressTick: (() => void) | null = null;
        const mutantById = new Map<string, SessionMutant>(pending.map(({ mutant }) => [mutant.id, mutant]));
        const plansById = new Map<string, WorkerPlans>();
        for (const [module, list] of Object.entries(plans)) {
          for (const plan of list) {
            inWorkerPlanned.add(plan.id);
            let entry = plansById.get(plan.id);
            if (!entry) plansById.set(plan.id, entry = {});
            (entry[module] ??= []).push(plan);
          }
        }
        // The estimate counted one test module per edit; the plans say how many reach each.
        grantDeadline([...plansById.values()].reduce((sum, entry) => sum + furtherModulesGrantMs(Object.keys(entry).length, limit), 0));
        const liveEventsById = new Map<string, WorkerEvent[]>();
        const tryStreamSettled = (event: WorkerEvent) => {
          addWorkerDuration(durations, streamedIds, event);
          if (event.id === undefined || streamedIds.has(event.id)) return;
          if (verifyTrials) return;
          const singlePlans = plansById.get(event.id);
          const mutant = mutantById.get(event.id);
          if (!singlePlans || !mutant) return;
          let list = liveEventsById.get(event.id);
          if (!list) liveEventsById.set(event.id, list = []);
          list.push(event);
          const verdict = settleInThread(singlePlans, list, tests).get(event.id);
          if (!verdict) return;
          // Do not stream a provisional `timeout` while sibling test modules for this mutant are still
          // running, because a later `killed` answer from another module must win regardless of arrival order.
          if (verdict.status === 'timeout') {
            const answeredModules = new Set(list.map(ev => ev.module));
            if (answeredModules.size < Object.keys(singlePlans).length) return;
          }
          streamedIds.add(event.id);
          let effectObj;
          if (verdict.status === 'survived') {
            const reachedList = list.filter(ev => ev.reached).map(ev => ({ module: ev.module, reached: ev.reached! }));
            if (reachedList.length) effectObj = { ...effectsOf(reachedList), ...returnEffectOf(mutant, list.flatMap(comparisonsOf)) };
          }
          report(mutant, { ...verdict, durationMs: durations.get(event.id), ...(effectObj ? { effects: effectObj } : {}) });
        };
        if (trackProgress) {
          const remainingFiles = new Map<string, number>();
          for (const list of Object.values(plans)) {
            for (const plan of list) {
              remainingFiles.set(plan.id, (remainingFiles.get(plan.id) ?? 0) + 1);
            }
          }
          const completedInWorker = new Set<string>();
          const seenModuleAnswer = new Set<string>();
          const maxProvisional = Math.max(0, pending.length - 1);
          const emitIntervalMs = Math.min(2_000, Math.max(50, Math.floor((progressIntervalMs ?? 5_000) / 2)));
          let lastEmitted = 0;
          let lastEmitAt = Date.now();
          const flushProgress = () => {
            const reportedCount = Math.min(completedInWorker.size, maxProvisional);
            const now = Date.now();
            if (reportedCount > lastEmitted && now - lastEmitAt >= emitIntervalMs) {
              lastEmitted = reportedCount;
              lastEmitAt = now;
              record({ progress: { completed: settledBeforeDecide + reportedCount, stage: 'in-worker' } });
            }
          };
          onProgressTick = flushProgress;
          onTrialEvent = (event: WorkerEvent) => {
            if (event.id === undefined || !remainingFiles.has(event.id)) return;
            const cleanAnswer = event.elapsed !== undefined && event.hits! > 0 && !event.unhandled &&
              !(event.errors?.length) && !event.foreign && !event.missing;
            const isKilled = cleanAnswer && Array.isArray(event.failed) && event.failed.length > 0;
            if (isKilled) {
              completedInWorker.add(event.id);
            } else if (cleanAnswer) {
              const key = JSON.stringify([event.module, event.id]);
              if (!seenModuleAnswer.has(key)) {
                seenModuleAnswer.add(key);
                const left = (remainingFiles.get(event.id) ?? 0) - 1;
                remainingFiles.set(event.id, left);
                if (left <= 0) completedInWorker.add(event.id);
              }
            }
            flushProgress();
          };
        }
        // Count resets at completion, even if the round loses its verdicts or needs a fresh run.
        const onWorkerEvent = (event: WorkerEvent) => {
          if (event.hookEnd !== undefined) {
            grantDeadline(event.hookMs!);
            totals.afterFailedTrialRuns = (totals.afterFailedTrialRuns ?? 0) + 1;
            if (event.failedHook) totals.afterFailedTrialFailures = (totals.afterFailedTrialFailures ?? 0) + 1;
          }
          onTrialEvent?.(event);
        };
        // Mutations that some test file has killed. No other file has to run them again.
        const killed = new Set<string>();
        const inLanes = async (inputPlans: WorkerPlans) => {
          if (abortSession) return [];
          const step = Object.fromEntries(Object.entries(inputPlans).map(([module, list]) => [module, groupPlansBySelection(list)]));
          if (!Object.keys(step).length) return [];
          if (!lanes.length) lanes.push(await openLane(++trialLaneSeq));
          const events: WorkerEvent[] = [];
          const restarts = new Map<string, number>();
          const runChunk = async (lane: SessionLane, chunk: WorkerPlans, workers: number, deadline?: number) => {
            const { known, probes } = hitLedger.brief([chunk]);
            for (const { probe } of Object.values(known[0])) {
              if (probe) probe.stops = probe.stops.filter(({ plan }) => !killed.has(plan.id));
            }
            grantDeadline(probes * limit);
            const answered = await runInThread(lane, chunk, workers, limit, known[0], soloModules, sharedProjects, deadline, onWorkerEvent, onProgressTick ?? undefined);
            // Only the answers retained after Vitest's module and unhandled-error checks can
            // reach the session log, the partial report or the parent's checkpoint.
            const before = streamedIds.size;
            for (const event of answered) tryStreamSettled(event);
            events.push(...answered);
            hitLedger.note(answered, plans);
            // A clean probe can bring back a stopped edit from an earlier chunk.
            const judged = probes ? plans : chunk;
            for (const [id, { status }] of settleInThread(judged, answered, tests)) if (status === 'killed') killed.add(id);
            for (const event of answered) {
              if (event.cleanRun && event.retried?.length) {
                restarts.set(event.module, Math.max(0, (restarts.get(event.module) ?? 0) - event.retried.length));
              }
              if (event.id !== undefined && event.elapsed !== undefined && !event.stuck && !event.stuckControl) {
                observedElapsed += event.elapsed;
                observedPaid += (plansById.get(event.id)?.[event.module]?.[0]?.cost ?? 0) + 1;
              }
            }
            if (streamedIds.size > before) await waitForCheckpoint();
            return answered;
          };
          // Start with the runner's initial four-edit control window. Amortize worker
          // startup on subsequent rounds without giving one worker the entire campaign.
          const checkpointLimit = () => input.checkpointAck ? (observedPaid === 0 ? 4 : 32) : undefined;
          let remaining: WorkerPlans = step;
          if (!baselineTiming && observedPaid === 0 && lanes.length <= 1) {
            const timed = timedRound(step, { sliceMs: 2_000, workers: concurrency, startMs });
            const initial = input.checkpointAck ? Object.fromEntries(Object.entries(timed.plans).slice(0, concurrency)
              .map(([module, list]) => [module, list.slice(0, checkpointLimit())])) : timed.plans;
            const answered = await runChunk(lanes[0], initial, concurrency, Date.now() + timed.durationMs);
            for (const event of withoutExplainedStops(answered)) if (event.stop !== undefined) restarts.set(event.module, 1);
            remaining = withoutMutations(unanswered(step, withoutExplainedStops(answered), 8), killed);
          }
          if (!Object.keys(remaining).length) return events;
          const wanted = limits.oneInstanceAtATime ? 1 : laneCount(Object.entries(remaining).map(([module, list]) => ({
            work: list.reduce((sum, plan) => sum + (plan.cost + 1) * currentRate(), 0), entries: list.length, startMs: startMs(module) })),
          { maxLanes: limits.trialLanes, workers: concurrency, openLanes: lanes.length, openLaneMs: Math.max(1_000, sessionStartMs) });

          let freeWorkers = concurrency;
          const waiters: { wanted: number; min: number; grant: (count: number) => void }[] = [];
          const releaseWorkers = (count: number) => {
            freeWorkers += count;
            while (waiters.length && freeWorkers >= waiters[0].min) {
              const next = waiters.shift()!;
              const granted = Math.min(next.wanted, freeWorkers);
              freeWorkers -= granted;
              next.grant(granted);
            }
          };
          const acquireWorkers = (wanted: number, min: number) => new Promise<number>(grant => {
            waiters.push({ wanted, min, grant });
            releaseWorkers(0);
          });
          let activeLanes = 0;
          const sleeping = new Set<() => void>();
          const wake = () => {
            for (const resume of sleeping) resume();
            sleeping.clear();
          };
          let failure: { error: unknown } | undefined;
          const abort = (error: unknown) => {
            failure ??= { error };
            abortSession = true;
            wake();
          };
          const pull = async (lane: SessionLane) => {
            while (!abortSession) {
              const files = Object.keys(remaining).length;
              if (!files) {
                if (!activeLanes) return;
                await new Promise<void>(wake => sleeping.add(wake));
                continue;
              }
              const desired = wanted === 1 ? Math.min(concurrency, files)
                : Math.max(1, Math.min(files, Math.ceil(concurrency / Math.max(1, Math.min(wanted, lanes.length)))));
              activeLanes++;
              try {
                await withWorkerGrant(acquireWorkers(lane.serial ? 1 : desired, 1), () => abortSession, releaseWorkers, async (granted, retain) => {
                  const { chunk, workers } = takeLaneChunk(remaining, killed, {
                    rate: currentRate(), startMs, minBatchSize: controlBatchMax, maxEntries: checkpointLimit(),
                  }, wanted, granted);
                  if (!workers) return;
                  retain(workers);
                  const answered = await runChunk(lane, chunk, workers);
                  const clean = withoutExplainedStops(answered);
                  const retry = chunkRetries(chunk, clean, plans);
                  const stopped = new Set(clean.filter(event => event.stop !== undefined).map(event => event.module));
                  const rolledBack = new Set(clean.filter(event => event.batchStop && event.detail !== 'runner-error').map(event => event.module));
                  for (const module of Object.keys(chunk)) {
                    // Runner exceptions can recur even with solo controls, so count them against the restart limit.
                    if (stopped.has(module) || (retry[module] && !rolledBack.has(module))) {
                      restarts.set(module, (restarts.get(module) ?? 0) + 1);
                    }
                    if ((restarts.get(module) ?? 0) > 8) delete remaining[module];
                    else if (retry[module]) remaining[module] = retry[module].concat(remaining[module] ?? []);
                  }
                }, abort);
              } finally {
                activeLanes--;
                wake();
              }
            }
          };
          const ready = lanes.slice(0, wanted);
          const opening = Array.from({ length: wanted - ready.length }, async () => {
            const lane = await openLane(++trialLaneSeq).catch(() => null);
            if (lane) {
              if (abortSession) {
                await disposeLane(lane);
                return;
              }
              lanes.push(lane);
              await pull(lane);
            }
          });
          const results = await Promise.allSettled([...ready.map(pull), ...opening]);
          if (failure) throw failure.error;
          for (const result of results) if (result.status === 'rejected') throw result.reason;
          return events;
        };
        // Each mutation first runs in the test file where it is cheapest, then in the others, the slow ones last.
        const { first, rest } = cheapestFirst(plans);
        const answers: WorkerEvent[] = [];
        for (const step of [first, ...fastestFirst(rest)]) answers.push(...await inLanes(withoutMutations(step, killed)));
        hitLedger.settleStops();
        // A killed mutation is settled by its killers alone. The others need every test file's answer.
        const allEvents = withoutExplainedStops(answers);
        settled = settleInThread(plans, allEvents, tests);
        reasons = openReasons(plans, allEvents);
        stopDetails = workerStopDetails(plans, allEvents);
        for (const event of allEvents) {
          if (event.stop === undefined) continue;
          totals.stopEvents.push({
            module: event.module,
            stop: event.stop,
            ...(event.activeMutant !== undefined ? { activeMutant: event.activeMutant } : {}),
            reason: event.reason,
            detail: event.detail,
            ...(event.error ? { error: event.error } : {}),
            ...(event.failedTests ? { failedTests: event.failedTests } : {}),
            ...(event.tests ? { tests: event.tests } : {}),
            ...(event.expectedHits !== undefined ? { expectedHits: event.expectedHits } : {}),
            ...(event.actualHits !== undefined ? { actualHits: event.actualHits } : {}),
          });
        }
        // What each surviving edit of the targeted rules changed in the code its tests run.
        const runs = new Map<string, ReachedRun[]>();
        for (const event of answers) {
          if (!event.reached || settled.get(event.id!)?.status !== 'survived') continue;
          if (!runs.has(event.id!)) runs.set(event.id!, []);
          runs.get(event.id!)!.push({ module: event.module, reached: event.reached });
        }
        for (const [id, list] of runs) {
          effects.set(id, { ...effectsOf(list), ...returnEffectOf(mutantById.get(id)!, answers.filter(event => event.id === id).flatMap(comparisonsOf)) });
        }
      }
      for (const id of sampleSettled(pending.map(({ mutant }) => mutant.id).filter(id => settled.has(id)), Math.max(0, verifyTrials - totals.sampled))) sampled.add(id);
      // A verification re-run is a fresh trial on top of the in-worker one the estimate counted.
      if (sampled.size) grantDeadline((runTimeout + 10_000) * sampled.size);
      let persistedWarm = 0;
      const freshQueue: PendingEntry[] = [];
      // Persist all completed warm verdicts before starting any isolated/fresh fallback trial so a later
      // timeout or crash never loses already-decided in-worker results.
      for (const entry of pending) {
        const { mutant } = entry;
        const { id } = mutant;
        if (streamedIds.has(id)) {
          persistedWarm++;
        } else if (settled.has(id) && !sampled.has(id)) {
          report(mutant, { ...settled.get(id)!, durationMs: durations.get(id), ...(effects.has(id) ? { effects: effects.get(id) } : {}) });
          persistedWarm++;
        } else {
          freshQueue.push(entry);
        }
      }
      if (persistedWarm > streamedIds.size && freshQueue.length) await waitForCheckpoint();
      const trialTimeoutSeconds = Math.max(1, Math.round(runTimeout / 1000));
      let freshDone = 0;
      let nextFreshIndex = 0;
      // Preserve strictly serial execution when `--isolated-trials` is requested (stateful suites)
      // or when the suite holds shared resources (see laneLimits); otherwise parallelize
      // isolated fallback trials across reusable serial fresh lanes up to `concurrency`.
      const freshWorkers = Math.max(1, Math.min(limits.freshLanes, freshQueue.length));
      const acquireFreshLane = async (workerSlot: number): Promise<SessionLane> => {
        if (freshLanePool.length) return freshLanePool.pop()!;
        if (workerSlot === 0 && beside === oneByOne && lanes[0]) return lanes[0];
        // A suite with shared resources never has two instances open: the in-worker lanes, whose globalSetup
        // still holds its ports, close before the serial fresh lane opens.
        if (limits.oneInstanceAtATime) {
          for (const lane of lanes.filter(lane => !lane.serial)) {
            const closeStarted = Date.now();
            if (!(await disposeLane(lane))) {
              abortSession = true;
              throw teardownOverran();
            }
            grantDeadline(Date.now() - closeStarted);
          }
        }
        const opened = await openLane(`fresh-${++freshLaneSeq}`, true);
        lanes.push(opened);
        return opened;
      };
      // Tests that passed beside other test files in one worker may need what those left behind. In a worker of its
      // own their file then fails whatever the mutation does, so a selection of tests runs once without a mutation,
      // and the files that fail are left out until the rest passes. Null when no usable rest was found.
      const withoutDependentFiles = async (selected: VitestSpec[], expected: ReadonlyMap<string, TestIdentity>, lane: SessionLane, id: string): Promise<{ dependent: Set<string> | null; lane: SessionLane | null }> => {
        if (!selected.some((spec) => sharedProjects.has(spec.project.name))) return { dependent: new Set(), lane };
        const key = JSON.stringify([...expected.keys()].sort());
        const known = dependentFiles.get(key);
        if (known !== undefined) return { dependent: known, lane };
        const dependent = new Set<string>();
        const settle = (found: Set<string> | null, open: SessionLane | null) => {
          dependentFiles.set(key, found);
          return { dependent: found, lane: open };
        };
        for (;;) {
          const rest = selected.filter((spec) => !dependent.has(fileOfSpec(spec)));
          if (!rest.length) return settle(null, lane);
          grantDeadline(runTimeout + 10_000);
          const controlStarted = performance.now();
          const control = await run(rest, { id, phase: 'control', capture: capturePolicy('dependents') }, lane);
          laneTimes.controlRunMs += performance.now() - controlStarted;
          if (control.timedOut) {
            if (!control.disposed) throw teardownOverran();
            return settle(null, null);
          }
          const { tests: ran, errors, reason } = control.snapshot;
          const passedNow = new Set(ran.filter(({ status }) => status === 'passed').map((test) => test.id));
          if (reason === 'passed' && !errors.length && [...expected].every(([test, { project, file }]) => passedNow.has(test) || dependent.has(subjectKey(project, file)))) return settle(dependent, lane);
          const failing = [...ran.filter(({ status }) => status === 'failed').map(({ project, file }) => subjectKey(project, file)),
            // A file that fails while it loads, or in a hook, has no failed test.
            ...rest.filter((spec) => lane.failedModules?.includes(JSON.stringify([spec.project.name, spec.moduleId]))).map(fileOfSpec)];
          const before = dependent.size;
          for (const file of failing) dependent.add(file);
          if (dependent.size === before) return settle(null, lane);
        }
      };
      const runFreshWorker = async (workerSlot: number) => {
        let workerLane: SessionLane | null = null;
        try {
          while (!abortSession) {
            const idx = nextFreshIndex++;
            if (idx >= freshQueue.length) break;
            const { mutant, plan } = freshQueue[idx];
            const { id } = mutant;
            const expected = plan.staticActivation || !supportsIds ? tests : new Map([...plan.covered].map(testId => [testId, tests.get(testId)!]));
            const fallbackReason = sampled.has(id)
              ? undefined
              : (reasons.get(id) ?? (isolatedTrials ? 'isolated-trials' : (plans === null ? 'baseline-records-unmatched' : 'not-answered')));
            if (!sampled.has(id)) {
              totals.isolated++;
              if (fallbackReason) {
                totals.fallbackReasons[fallbackReason] = (totals.fallbackReasons[fallbackReason] ?? 0) + 1;
                if (fallbackReason === 'worker-stopped') {
                  const detail = stopDetails.get(id) ?? 'unknown';
                  totals.workerStopReasons[detail] = (totals.workerStopReasons[detail] ?? 0) + 1;
                }
              }
            }
            if (trackProgress) {
              record({
                progress: {
                  completed: settledBeforeDecide + persistedWarm + freshDone,
                  stage: 'isolated',
                  trialTimeoutSeconds,
                  ...(fallbackReason ? { reason: fallbackReason } : {}),
                },
              });
            }
            grantDeadline(freshRunGrantMs({ runTimeoutMs: runTimeout, inWorkerAttempted: inWorkerPlanned.has(id), sampled: sampled.has(id) }));
            let assessed: TrialVerdict;
            let changed: { effects?: TrialEffects } = {};
            const freshStarted = performance.now();
            activeFresh.set(workerSlot, { id });
            try {
              workerLane ??= await acquireFreshLane(workerSlot);
              const selected = chooseTests(workerLane.specs ?? [], tests, plan);
              const { dependent, lane: openAfterControl } = await withoutDependentFiles(selected, expected, workerLane, id);
              workerLane = openAfterControl;
              const usable = dependent?.size ? selected.filter((spec) => !dependent.has(fileOfSpec(spec))) : selected;
              const judged = dependent?.size ? new Map([...expected].filter(([, { project, file }]) => !dependent.has(subjectKey(project, file)))) : expected;
              const remainingCovered = plan.staticActivation || [...plan.covered].some((testId) => {
                const test = tests.get(testId);
                return Boolean(test && !dependent?.has(subjectKey(test.project, test.file)));
              });
              const hitLimit = plan.hits * 100;
              const runStarted = performance.now();
              const trial = dependent && workerLane && usable.length > 0 && judged.size > 0 && remainingCovered
                ? await run(usable, { id, phase: 'trial', capture: capturePolicy('trial', { effects: Boolean(mutant.effects), returns: mutant.returns }), active: mutant.active ?? id, shift: mutant.shift, hitLimit,
                  staticActivation: plan.staticActivation }, workerLane)
                : null;
              if (trial) laneTimes.freshRunMs += performance.now() - runStarted;
              if (!trial) {
                assessed = { status: 'unstable', statusReason: DEPENDENT_TESTS };
              } else if (trial.timedOut) {
                workerLane = null;
                assessed = { status: 'timeout', statusReason: 'Vitest did not finish before its deadline' };
                if (!trial.disposed) {
                  hadRunnerError = true;
                  hadTeardownOverrun = true;
                  lastRunnerError = 'Timed-out Vitest lane did not close cleanly before recovery';
                  recordFailedMutant(id);
                  abortSession = true;
                }
              } else {
                assessed = assessTrial(trial as TrialRun, judged, hitLimit, tests);
                // The files left out might have failed or been the only ones reaching this mutation.
                if (dependent?.size && (assessed.status === 'survived' || (assessed.status === 'unstable' && trial.records.reduce((n, r) => n + r.hits, 0) === 0))) {
                  assessed = { status: 'unstable', statusReason: DEPENDENT_TESTS };
                }
                if (assessed.status === 'error') {
                  hadRunnerError = true;
                  lastRunnerError ??= assessed.statusReason ?? 'Vitest fresh trial error';
                  recordFailedMutant(id);
                }
                if (mutant.effects && assessed.status === 'survived') {
                  // No run without the edit follows here, so only values that repeat the baseline are told.
                  const returned = new Map(trial.records.flatMap(record => Object.entries(record.returned ?? {})));
                  const compared = mutant.returns ? [...plan.covered].filter(test => judged.has(test)).map(test => ({ test,
                    trial: returned.get(test)?.[mutant.returns!], control: returnedBefore.get(test)?.[mutant.returns!] })) : [];
                  changed = { effects: { ...effectsOf(reachOfRecords(trial.records, judged.keys())), ...returnEffectOf(mutant, compared) } };
                }
              }
            } catch (trialError) {
              const disposed = await disposeLane(workerLane);
              workerLane = null;
              hadRunnerError = true;
              if ((trialError as { teardownOverran?: boolean } | null | undefined)?.teardownOverran || !disposed) hadTeardownOverrun = true;
              lastRunnerError = String((trialError as Error | null | undefined)?.message ?? trialError);
              recordFailedMutant(id);
              assessed = { status: 'error', statusReason: lastRunnerError };
              if (!disposed) abortSession = true;
            } finally {
              activeFresh.delete(workerSlot);
            }
            if (afterFailedTrial && assessed?.status && assessed.status !== 'survived') {
              const hookStartedAt = Date.now();
              const hookRes = await runAfterFailedTrialHookAsync(afterFailedTrial, {
                cwd: originalRoot || workspace,
                reason: assessed.status,
                mutantId: id,
                workspace,
                originalRoot: originalRoot ?? '',
                timeoutMs: runTimeout,
              });
              if (hookRes.ran) {
                totals.afterFailedTrialRuns = (totals.afterFailedTrialRuns ?? 0) + 1;
                if (hookRes.status !== 0 || hookRes.error) {
                  totals.afterFailedTrialFailures = (totals.afterFailedTrialFailures ?? 0) + 1;
                }
              }
              grantDeadline(Date.now() - hookStartedAt);
            }
            if (sampled.has(id) && assessed.status !== settled.get(id)!.status) totals.mismatches.push({ id, worker: settled.get(id)!.status, fresh: assessed.status });
            const durationMs = combinedTrialMs(durations.get(id), performance.now() - freshStarted);
            report(mutant, { ...assessed, durationMs, ...changed, ...(fallbackReason ? { fallback: fallbackReason } : {}) });
            freshDone++;
          }
        } finally {
          if (workerLane && lanes.includes(workerLane) && !freshLanePool.includes(workerLane)) {
            freshLanePool.push(workerLane);
          }
        }
      };
      if (freshQueue.length) {
        await Promise.all(Array.from({ length: freshWorkers }, (_, slot) => runFreshWorker(slot)));
      }
      totals.inWorker += settled.size;
      totals.sampled += sampled.size;
      totals.inWorkerUsed ||= plans !== null;
    };
    const trialsStarted = Date.now();
    record({ trialsStartedAt: trialsStarted });
    const grantPlanning = createPlanningWaitGrant(grantDeadline, baselineTimeout);
    const readExtras = async (waitMs?: number) => {
      // Threshold edits of the focused analysis: each names a comparison and how far its right side moves.
      const extras: PendingEntry[] = [];
      const extrasWaitStartedAt = Date.now();
      grantPlanning(planningMode);
      const derived = await extrasFromParent(planningMode, waitMs);
      extrasWaitMs += Date.now() - extrasWaitStartedAt;
      if (derived === null) return null;
      for (const [index, extra] of derived.entries()) {
        const active = shiftSwitches.get(`${extra.file}:${extra.at}`);
        const plan = active === undefined ? null : baselineCoverage(active);
        if (!plan) record({ extra: index, status: 'unsupported' });
        else if (!plan.hits) record({ extra: index, status: 'unreached' });
        else {
          const extraId = `extra:${index}`;
          mutantSummaryById.set(extraId, {
            id: extraId,
            ...(extra.file ? { file: extra.file } : {}),
            ...(extra.line ? { line: extra.line } : {}),
          });
          extras.push({ mutant: { id: extraId, index, active, shift: extra.shift }, plan });
        }
      }
      // Derived edits arrive after the estimate was made; each gets the same share as a planned edit.
      grantDeadline(plannedEditShareMs(runTimeout) * extras.length);
      return extras;
    };
    const report = (mutant: SessionMutant, result: SessionResult) => mutant.index !== undefined
      ? record({ extra: mutant.index, ...result }) : record({ id: mutant.id, ...result });
    let early: PendingEntry[] | null = null;
    let earlyExtrasError: { error: unknown } | undefined;
    if (awaitsExtras && planningMode === 'recorded' && !abortSession) {
      try {
        early = await readExtras(300);
      } catch (error) {
        earlyExtrasError = { error };
      }
    }
    await decide(early === null ? pending : pending.concat(early), report, true);
    if (earlyExtrasError) throw earlyExtrasError.error;
    if (awaitsExtras && early === null && !abortSession) await decide((await readExtras())!, report);
    const fallbackReasons = Object.keys(totals.fallbackReasons).length ? { ...totals.fallbackReasons } : undefined;
    const workerStopReasons = Object.keys(totals.workerStopReasons).length ? { ...totals.workerStopReasons } : undefined;
    const workerStops = summarizeWorkerStops(totals.stopEvents, tests, workspace);
    record({ sessionTimings: { sessionStartMs, extrasWaitMs, ...laneTimes }, trialsMs: Date.now() - trialsStarted, trials: { workers: totals.inWorkerUsed ? Math.max(1, lanes.filter(lane => !lane.serial).length) : 1, inWorker: totals.inWorker,
      isolated: totals.isolated,
      ...(fallbackReasons ? { fallbackReasons } : {}),
      ...(workerStopReasons ? { workerStopReasons } : {}),
      ...(workerStops.length ? { workerStops } : {}),
      ...(totals.afterFailedTrialRuns ? { afterFailedTrialRuns: totals.afterFailedTrialRuns } : {}),
      ...(totals.afterFailedTrialFailures ? { afterFailedTrialFailures: totals.afterFailedTrialFailures } : {}),
      ...(verifyTrials ? { verified: { sampled: totals.sampled, mismatches: totals.mismatches } } : {}) } });
    if (closeMustFinish && !hadTeardownOverrun) {
      for (const lane of lanes.splice(0)) {
        const closed = await disposeLane(lane);
        if (!closed) {
          hadRunnerError = true;
          hadTeardownOverrun = true;
          lastRunnerError ??= teardownOverran().message;
        }
      }
    }
    if (hadRunnerError) {
      const activeMutants = [...failedMutants, ...snapshotActiveMutants().filter(m => !failedMutants.some(f => f.id === m.id))];
      record({
        error: lastRunnerError ?? 'Vitest fresh trial runner error',
        ...(hadTeardownOverrun ? { teardownOverran: true } : {}),
        ...(activeMutants.length ? { activeMutants } : {}),
      });
    } else {
      record({ complete: true });
    }
  }
  exitStatus = 0;
} catch (error) {
  const activeMutants = snapshotActiveMutants();
  record({ error: (error as Error).message, ...((error as { teardownOverran?: boolean } | null | undefined)?.teardownOverran ? { teardownOverran: true } : {}), ...(activeMutants.length ? { activeMutants } : {}) });
} finally {
  await Promise.race([Promise.all(lanes.map(lane => Promise.resolve().then(() => lane.context?.close?.()).catch(() => {}))), new Promise(resolveClose => setTimeout(resolveClose, 5_000))]);
  // Vitest sets the exit code of a run with failures, and a worker caught in an endless loop outlives its
  // Vitest instance, so the session ends itself with its own status.
  process.exit(exitStatus);
}
