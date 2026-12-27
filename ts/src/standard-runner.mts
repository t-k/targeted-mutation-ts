import { randomUUID } from 'node:crypto';
import { appendFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import * as vitestApi from 'vitest';
import type { ReturnRecord, ReturnRecords } from './return-effects.mjs';
import type { CapturePolicy, HitExpectation, KnownHits } from './trial-control.mjs';
import type { ThresholdShift } from './value-threshold.mjs';

type SwitchCounts = Record<string, number>;

// What the switches of the instrumented sources read and write.
interface SwitchNamespace {
  activeMutant?: string;
  currentTestId?: string;
  comparisonTest?: () => string | undefined;
  comparisons?: unknown;
  loadedComparisons?: string[];
  valuesCapped?: boolean;
  hitCount?: number;
  hitLimit?: number;
  shift?: ThresholdShift;
  mutantCoverage?: { static?: SwitchCounts; perTest?: Record<string, SwitchCounts> };
  observed?: unknown;
  returned?: ReturnRecords;
  loadedFiles?: unknown;
}

interface RunnerGlobals {
  __stryker__?: SwitchNamespace;
  [key: symbol]: unknown;
}

interface TaskError {
  message?: string;
}

interface RunnerTask {
  type: string;
  id: string;
  mode: string;
  result?: { state?: string; errors?: TaskError[] };
}

interface RunnerSuite extends RunnerTask {
  tasks: Array<RunnerTask | RunnerSuite>;
  suite?: RunnerSuite;
  file: RunnerFile;
}

interface RunnerFile extends RunnerSuite {
  filepath: string;
  projectName?: string;
}

interface EvaluatedModule {
  promise?: unknown;
  exports?: unknown;
  evaluated: boolean;
  importers: Set<string>;
}

// The parts of Vitest's test runner that are used here, in Vitest 4 and 5.
interface VitestRunner {
  config: { root?: string; name?: string; isolate?: boolean; [key: string]: unknown };
  cancelRun: boolean;
  moduleRunner: { mocker?: { reset(): void } };
  workerState: { evaluatedModules: { idToModuleMap: Map<string, EvaluatedModule> }; current?: unknown };
  snapshotClient: { finish(path: string): Promise<unknown> };
  injectValue(key: string): unknown;
  importFile(filepath: string, source: string): Promise<unknown>;
  onCollectStart(file: RunnerFile): unknown;
  onCollected?(files: RunnerFile[]): unknown;
  onAfterRunTask(test: RunnerTask): unknown;
  onAfterRunFiles(files?: RunnerFile[]): unknown;
}

interface VitestRunnerConstructor {
  new (...args: unknown[]): VitestRunner;
  readonly prototype: VitestRunner;
  getCurrentTest?: RunnerModuleApi['getCurrentTest'];
  getCurrentSuite?: RunnerModuleApi['getCurrentSuite'];
  getSuiteHooks?: RunnerModuleApi['getHooks'];
}

type StartTests = (paths: string[], runner: VitestRunner) => Promise<RunnerFile[]>;
type HookName = 'beforeAll' | 'afterAll' | 'beforeEach' | 'afterEach' | 'aroundAll' | 'aroundEach';
type SuiteHooks = Partial<Record<HookName, unknown[]>>;
interface SuiteCollector {
  on?: (name: HookName, ...fn: unknown[]) => unknown;
}
interface RunnerModuleApi {
  startTests: StartTests;
  getCurrentTest?: () => { id: string } | undefined;
  getCurrentSuite?: () => SuiteCollector | undefined;
  getHooks?: (suite: RunnerSuite) => SuiteHooks | undefined;
}
interface PersistentHookState {
  byCallsite: Map<string, Array<{ name: HookName; fn: unknown; index: number }>>;
  reEvaluated: Set<string>;
}

interface TrialState {
  capture?: CapturePolicy;
  phase: string;
  active?: string;
  shift?: ThresholdShift;
  hitLimit?: number;
  staticActivation?: boolean;
}

interface TrialPlan {
  id: string;
  hits: number;
  hitLimit: number;
  static: boolean;
  tests: string[];
  active?: string;
  shift?: ThresholdShift;
  effects?: boolean;
  returns?: string;
}

// The value the session provides as `tmtSession` while the planned trials run.
interface TrialsSession {
  phase: 'trials';
  plans: Record<string, TrialPlan[]>;
  events: string;
  runnerEntry: string;
  deadline?: number;
  afterFailedTrial?: string;
  originalRoot?: string;
  workspace?: string;
  runTimeout?: number;
  hookRunner: string;
  // What earlier rounds learned about the hits of a test file, and the module that compares them.
  known?: Record<string, KnownHits>;
  controlRules?: string;
  controlBatchMax?: number;
  soloModules?: string[];
  initialBatchCaps?: Record<string, number>;
}

interface RunSummary {
  passed: number;
  failed: string[];
  errors: string[];
  failureMessages?: string[];
  timeout: boolean;
  foreign: number;
  missing: number;
}

const { vi } = vitestApi;
const globals = globalThis as RunnerGlobals;
function canonicalRunnerPath(path: string): string {
  const resolved = realpathSync(path);
  if (process.platform !== 'win32') return resolved;
  try {
    const native = realpathSync.native(resolved);
    return !resolved.startsWith('\\\\') && native.startsWith('\\\\') ? resolved : native;
  } catch {
    return resolved;
  }
}
const VitestTestRunner: VitestRunnerConstructor = ((vitestApi as Record<string, unknown>).TestRunner as VitestRunnerConstructor | undefined) ?? (await import(
  /* @vite-ignore */ pathToFileURL(canonicalRunnerPath(createRequire(import.meta.url).resolve('vitest/runners'))).href
)).VitestTestRunner;
const vitestRunnerApiPromise: Promise<Partial<RunnerModuleApi>> = (async () => {
  try {
    const req = createRequire(import.meta.url);
    const entry = canonicalRunnerPath(req.resolve('@vitest/runner'));
    return await import(/* @vite-ignore */ pathToFileURL(entry).href) as Partial<RunnerModuleApi>;
  } catch {
    return {};
  }
})();

const sessionKey = Symbol.for('targeted-mutation-ts/session');
const trialKey = Symbol.for('targeted-mutation-ts/trial');
const unhandledKey = Symbol.for('targeted-mutation-ts/unhandled');
const persistentHooksKey = Symbol.for('targeted-mutation-ts/persistent-hooks');
const immediate = setImmediate;
const base = VitestTestRunner.prototype;
const runs = (task: RunnerTask): boolean => task.mode === 'run' || task.mode === 'queued';
const timeoutMessage = /^(?:(?:Hook|Test) timed out in \d+ms(?: while waiting for [^\n]+)?\.|The (?:setup|teardown) phase of "around(?:Each|All)" hook timed out after \d+ms\.)/;
const vitestModule = /\/vitest\/dist\/|vitest-virtual-\w+\/dist|@vitest\/dist/;
const timedOut = (error: TaskError): boolean => typeof error?.message === 'string' && timeoutMessage.test(error.message);
const HOOK_NAMES: readonly HookName[] = ['beforeAll', 'afterAll', 'beforeEach', 'afterEach', 'aroundAll', 'aroundEach'];
const selfFile = (() => {
  try {
    return fileURLToPath(import.meta.url).replaceAll('\\', '/');
  } catch {
    return '';
  }
})();

function firstErrorLine(value: unknown): string | undefined {
  if (value == null) return undefined;
  let text: string;
  try {
    const message = (value as { message?: unknown }).message;
    text = typeof value === 'string' ? value : typeof message === 'string' ? message : String(value);
  } catch {
    try { text = JSON.stringify(value); } catch { return undefined; }
  }
  if (!text) return undefined;
  const line = stripVTControlCharacters(text)
    .split(/\r\n|[\n\r\u2028\u2029]/)
    .map(part => part.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?').trim())
    .find(Boolean);
  return line ? line.slice(0, 240) : undefined;
}

function hookCallsite(stack: string | undefined, runner: VitestRunner): string | null {
  if (!stack) return null;
  const root = runner.config.root?.replaceAll('\\', '/').replace(/\/$/, '');
  let key: string | undefined;
  for (const rawLine of stack.split('\n').slice(1)) {
    const line = rawLine.trim();
    if (!line.startsWith('at ')) continue;
    const loc = /\((.+:\d+:\d+)\)$/.exec(line)?.[1] ?? line.slice(3).trim();
    if (!loc || loc.startsWith('node:') || loc.includes('standard-runner') ||
        loc.includes('@vitest/runner') || loc.includes('@vitest\\runner') ||
        loc.includes('/vitest/dist/') || loc.includes('\\vitest\\dist\\')) continue;
    const match = /^(.+?):(\d+):(\d+)$/.exec(loc);
    const rawFile = match ? match[1] : loc;
    let file = rawFile.split('?')[0];
    if (file.startsWith('file://')) {
      try { file = fileURLToPath(file); } catch { /* keep raw */ }
    }
    const normalizedFile = file.replaceAll('\\', '/');
    if (selfFile && normalizedFile === selfFile) continue;
    // A helper called by a re-evaluated test or setup file can register conditionally.
    if (root && normalizedFile.startsWith(root + '/') && !normalizedFile.slice(root.length).includes('/node_modules/')) return null;
    if (isResettableModule(file, runner.workerState.evaluatedModules.idToModuleMap)) return null;
    key ??= loc;
  }
  return key ?? null;
}

function isResettableModule(file: string, modules: Map<string, EvaluatedModule>): boolean {
  const normalized = file.replaceAll('\\', '/');
  if (normalized.includes('/node_modules/')) return false;
  if (modules.has(file) && !vitestModule.test(file)) return true;
  for (const id of modules.keys()) {
    if (vitestModule.test(id)) continue;
    if (id.replaceAll('\\', '/').split('?')[0] === normalized) return true;
  }
  return false;
}

function watchUnhandled(): { count: number } {
  if (globals[unhandledKey]) return globals[unhandledKey] as { count: number };
  const counter = globals[unhandledKey] = { count: 0 };
  process.on('unhandledRejection', () => { counter.count++; });
  process.on('uncaughtException', () => { counter.count++; });
  return counter;
}

// The parts of fast-check that set the parameters every property of a worker starts from.
interface FastCheck {
  configureGlobal(parameters: Record<string, unknown>): void;
  readConfigureGlobal(): Record<string, unknown> | undefined;
}

const isFastCheck = (value: unknown): value is FastCheck =>
  typeof (value as FastCheck | null | undefined)?.configureGlobal === 'function' && typeof (value as FastCheck).readConfigureGlobal === 'function';

// fast-check keeps its global parameters in the module, so they are set on each copy the test file has loaded, itself
// or as the `fc` of @fast-check/vitest. A project that does not use it loads nothing for this.
function loadedFastChecks(modules: Map<string, EvaluatedModule>): FastCheck[] {
  const found = new Set<FastCheck>();
  for (const [id, { exports }] of modules) {
    if (!id.includes('fast-check') || !exports) continue;
    const { default: byDefault, fc } = exports as { default?: unknown; fc?: unknown };
    for (const candidate of [exports, byDefault, fc]) if (isFastCheck(candidate)) found.add(candidate);
  }
  return [...found];
}

const fastCheckSeed = process.env.TMT_FAST_CHECK_SEED ? { seed: Number(process.env.TMT_FAST_CHECK_SEED) } : {};
const keepShrinking = ['1', 'true'].includes(process.env.TMT_FAST_CHECK_SHRINK ?? '');

// A trial only needs to know that a property fails. Shrinking its counterexample runs the property many times more.
// The number of runs stays as it is, and whatever the project sets itself wins.
function configureFastCheck(modules: Map<string, EvaluatedModule>, { endOnFailure }: { endOnFailure: boolean }): void {
  const wanted = { ...fastCheckSeed, ...(endOnFailure && !keepShrinking ? { endOnFailure } : {}) };
  if (!Object.keys(wanted).length) return;
  for (const fastCheck of loadedFastChecks(modules)) fastCheck.configureGlobal({ ...wanted, ...fastCheck.readConfigureGlobal() });
}

// Leaves only the chosen tests runnable. A suite with nothing left to run is skipped, so its hooks stay quiet.
function choose(suite: RunnerSuite, selected: Set<string>): boolean {
  let any = false;
  for (const task of suite.tasks) {
    if (task.type !== 'test') any = choose(task as RunnerSuite, selected) || any;
    else if (runs(task)) {
      if (selected.has(task.id)) any = true;
      else task.mode = 'skip';
    }
  }
  if (!any && runs(suite)) suite.mode = 'skip';
  return any;
}

// `expected` holds the tests the baseline ran for this entry. A test outside it that ran, or one of them that is
// no longer registered, means the file now holds different tests, which only a fresh run can judge.
function summarize(suite: RunnerSuite, summary: RunSummary, expected: Set<string>) {
  for (const error of suite.result?.errors ?? []) {
    if (timedOut(error)) summary.timeout = true;
    else summary.errors.push(firstErrorLine(error) ?? 'Unknown suite error');
  }
  for (const task of suite.tasks) {
    if (task.type !== 'test') summarize(task as RunnerSuite, summary, expected);
    else if (expected.has(task.id)) summary.missing--;
    if (task.type === 'test' && (task.result?.state === 'pass' || task.result?.state === 'fail')) {
      if (!expected.has(task.id)) summary.foreign++;
      if (task.result.state === 'pass') summary.passed++;
      else {
        summary.failed.push(task.id);
        summary.timeout ||= (task.result.errors ?? []).some(timedOut);
        if (summary.failureMessages) for (const error of task.result.errors ?? []) {
          const line = firstErrorLine(error);
          if (line) summary.failureMessages.push(line);
        }
      }
    }
  }
  return summary;
}

function clearComparisons(namespace: SwitchNamespace) {
  namespace.comparisonTest = undefined;
  namespace.comparisons = undefined;
  namespace.loadedComparisons = undefined;
  namespace.valuesCapped = false;
}

function switchNamespace(): SwitchNamespace {
  const namespace = globals.__stryker__ ??= {};
  return namespace;
}

// Each file starts with fresh modules, mocks, timers and observations.
function resetWorker(runner: VitestRunner): SwitchNamespace {
  const namespace = switchNamespace();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetConfig();
  runner.moduleRunner.mocker?.reset();
  for (const [id, node] of runner.workerState.evaluatedModules.idToModuleMap) {
    if (vitestModule.test(id)) continue;
    node.promise = undefined;
    node.exports = undefined;
    node.evaluated = false;
    node.importers.clear();
  }
  clearComparisons(namespace);
  return Object.assign(namespace, { activeMutant: undefined, currentTestId: undefined, hitCount: 0, hitLimit: undefined, shift: 0,
    captureCoverage: undefined, captureReturns: undefined, returned: undefined, mutantCoverage: { static: {}, perTest: {} } });
}

// What the function around an edit returned in each test, with the edit and without. Of the values themselves only
// the first pair that differs is kept.
function returnedIn({ returns, tests, static: everyTest }: TrialPlan, edited: ReturnRecords | undefined, original: ReturnRecords | undefined) {
  const returned: Record<string, { trial?: ReturnRecord; control?: ReturnRecord }> = {};
  for (const test of tests) {
    const trial = edited?.[test]?.[returns!], control = original?.[test]?.[returns!];
    // An edit made while the file loads runs with every test, and most of them need not call the function.
    if (everyTest && !trial && !control) continue;
    const at = trial && control ? (control.rows ?? []).findIndex(([text], index) => text !== trial.rows?.[index]?.[0]) : -1;
    const only = (record: ReturnRecord) => ({ ...record, rows: at === -1 ? [] : (record.rows ?? []).slice(at, at + 1) });
    returned[test] = { ...(trial ? { trial: only(trial) } : {}), ...(control ? { control: only(control) } : {}) };
  }
  return returned;
}

const isClean = (run: RunSummary & { unhandled: number }, expected: number): boolean =>
  !run.timeout && !run.unhandled && !run.errors.length && !run.failed.length && !run.foreign && !run.missing && run.passed === expected;

export default class StandardMutationRunner extends VitestTestRunner {
  #baselineSuitePatch?: { suite: SuiteCollector; originalOn: (name: HookName, ...fn: unknown[]) => unknown };
  #baselineSeen = new Set<string>();
  #baselineHookCounts = new Map<HookName, number>();
  #baselineRunnerApi?: Partial<RunnerModuleApi>;

  #restoreBaselineSuiteOn() {
    if (this.#baselineSuitePatch) {
      this.#baselineSuitePatch.suite.on = this.#baselineSuitePatch.originalOn;
      this.#baselineSuitePatch = undefined;
    }
  }

  #hookBaselineSuite() {
    const getCurrentSuite = VitestTestRunner.getCurrentSuite ?? this.#baselineRunnerApi?.getCurrentSuite;
    if (!getCurrentSuite) return;
    let current: SuiteCollector | undefined;
    try { current = getCurrentSuite(); } catch { return; }
    if (!current || typeof current.on !== 'function' || this.#baselineSuitePatch?.suite === current) return;
    this.#restoreBaselineSuiteOn();
    this.#baselineHookCounts = new Map();
    const origOn = current.on;
    this.#baselineSuitePatch = { suite: current, originalOn: origOn };
    const persistentHooks = (globals[persistentHooksKey] ??= { byCallsite: new Map(), reEvaluated: new Set() }) as PersistentHookState;
    current.on = (name: HookName, ...fns: unknown[]) => {
      if (HOOK_NAMES.includes(name) && fns.length) {
        const startIndex = this.#baselineHookCounts.get(name) ?? 0;
        this.#baselineHookCounts.set(name, startIndex + fns.length);
        const site = hookCallsite(new Error().stack, this);
        if (site && !persistentHooks.reEvaluated.has(site)) {
          if (persistentHooks.byCallsite.has(site) && !this.#baselineSeen.has(site)) {
            persistentHooks.byCallsite.delete(site);
            persistentHooks.reEvaluated.add(site);
          } else {
            let list = persistentHooks.byCallsite.get(site);
            if (!list) {
              list = [];
              persistentHooks.byCallsite.set(site, list);
            }
            for (let i = 0; i < fns.length; i++) list.push({ name, fn: fns[i], index: startIndex + i });
          }
          this.#baselineSeen.add(site);
        }
      }
      return origOn.call(current, name, ...fns);
    };
  }

  async importFile(filepath: string, source: string) {
    this.#hookBaselineSuite();
    return base.importFile.call(this, filepath, source);
  }

  // Every mutation planned for this test file runs here, in the worker that would otherwise run the file once.
  // A failed shared control leaves the entire batch unanswered for individual retries in a new worker.
  async onBeforeCollect(paths: string[]) {
    const state = this.injectValue('tmtSession') as TrialsSession | { phase: 'baseline'; foreignMarker?: string; runnerEntry?: string } | undefined;
    if (state?.phase !== 'trials') {
      this.#baselineRunnerApi = await vitestRunnerApiPromise;
      this.#baselineSeen = new Set();
      // A project with `isolate: false` runs several test files in this worker. Each has its own record of what it
      // reaches, which would lack every module an earlier file had already loaded.
      if (this.config.isolate === false) Object.assign(resetWorker(this), { observed: undefined, loadedFiles: undefined });
      if (state?.phase === 'baseline' && state.foreignMarker) {
        let current = VitestTestRunner.getCurrentTest ?? this.#baselineRunnerApi.getCurrentTest;
        if (!current && state.runnerEntry) {
          const runnerApi = await import(/* @vite-ignore */ state.runnerEntry) as RunnerModuleApi;
          current = runnerApi.getCurrentTest;
        }
        const namespace = switchNamespace();
        if (current) namespace.comparisonTest = () => current()?.id;
      }
      return;
    }
    // Vitest's own run of these files has nothing left to decide. Its tests are skipped, so a worker that the
    // mutations changed cannot fail it and end the run for the other test files.
    this.cancelRun = true;
    const persistentHooks = (globals[persistentHooksKey] ??= { byCallsite: new Map(), reEvaluated: new Set() }) as PersistentHookState;
    for (const path of paths) {
      const module = JSON.stringify([this.config.name ?? '', path]);
      const plans = state.plans[module] ?? [];
      const emit = (event: Record<string, unknown>) => appendFileSync(state.events, JSON.stringify({ module, ...event }) + '\n');
      if (!plans.length) continue;
      let currentMutant: string | null = null;
      let pendingBatch: { plan: TrialPlan; trialElapsedMs: number }[] = [];
      try {
        const runnerApi = await import(state.runnerEntry) as RunnerModuleApi;
        const fallback = await vitestRunnerApiPromise;
        const inner = this.#engine({
          startTests: runnerApi.startTests,
          getCurrentSuite: VitestTestRunner.getCurrentSuite ?? runnerApi.getCurrentSuite ?? fallback.getCurrentSuite,
          getHooks: VitestTestRunner.getSuiteHooks ?? runnerApi.getHooks ?? fallback.getHooks,
        }, path, persistentHooks);
        const known = state.known?.[module];
        const rules = state.controlRules ? await import(/* @vite-ignore */ state.controlRules) as typeof import('./trial-control.mjs') : null;
        let expectation: HitExpectation | undefined = known?.expectation;
        const queue = [...plans];
        if (known?.probe) {
          // Nothing has run in this worker yet: hits that differ from the baseline now differ without any mutation.
          currentMutant = known.probe.stops[0]?.plan.id ?? plans[0].id;
          emit({ control: currentMutant });
          const probeStarted = performance.now();
          const probe = await inner({ phase: 'control', capture: rules?.capturePolicy('probe') }, undefined, known.tests);
          const cleanProbeMs = performance.now() - probeStarted;
          if (rules && isClean(probe, known.tests.length)) {
            const cleanRun = rules.runHits(globals.__stryker__!.mutantCoverage);
            const learned = expectation = rules.learnCleanRun(known.expectation, cleanRun, known.tests, known.probe.rebase);
            const retried = known.probe.stops.filter(({ plan, seen }) => rules.controlMatches(plan, learned, seen)).map(({ plan }) => plan);
            emit({ cleanProbeMs, cleanRun, retried: retried.map(({ id }) => id) });
            queue.unshift(...retried);
          } else emit({ cleanProbeMs, probeFailed: true });
        }
        interface PendingBatchEntry {
          plan: TrialPlan;
          trial: Awaited<ReturnType<typeof inner>>;
          hits: number;
          reached?: Record<string, string[]>;
          returnedWithEdit?: ReturnRecords;
          trialRunMs: number;
          trialElapsedMs: number;
          selectionKey: string;
        }
        const maxCap = !rules || state.afterFailedTrial || state.soloModules?.includes(module) ? 1 : state.controlBatchMax ?? rules.DEFAULT_CONTROL_BATCH_MAX;
        let cap = Math.min(maxCap, state.initialBatchCaps?.[module] ?? 4);
        const pending: PendingBatchEntry[] = [];
        pendingBatch = pending;
        const flushBatch = async (): Promise<boolean> => {
          if (!pending.length) return true;
          const batch = pending;
          const { plan } = batch[0];
          const expected = plan.tests.length;
          const ids = batch.map(entry => entry.plan.id);
          emit({ control: plan.id, ...(batch.length > 1 ? { controlBatch: ids } : {}) });
          const controlBegan = Date.now();
          const returnIds = batch.flatMap(entry => entry.reached && entry.plan.returns ? [entry.plan.returns] : []);
          const capture = rules?.batchControlPolicy(batch.map(entry => entry.plan), returnIds);
          const controlStarted = performance.now();
          const control = await inner({ phase: 'control', capture }, plan.static ? undefined : plan.tests, plan.tests);
          const controlRunMs = performance.now() - controlStarted;
          const coverage = globals.__stryker__!.mutantCoverage;
          const checks = batch.map(({ plan: candidate }) => {
            const active = candidate.active ?? candidate.id;
            const outside = coverage?.static?.[active] ?? 0;
            const seen: Record<string, number> = { ...(outside ? { '': outside } : {}),
              ...Object.fromEntries(Object.entries(coverage?.perTest ?? {}).filter(([, counts]) => counts[active]).map(([test, counts]) => [test, counts[active]])) };
            const controlHits = Object.values(seen).reduce((sum, count) => sum + count, 0);
            const matches = expectation && rules ? rules.controlMatches(candidate, expectation, seen) : controlHits === candidate.hits;
            return { matches, seen, controlHits };
          });
          const share = (Date.now() - controlBegan) / batch.length;
          const elapsedFor = (entry: PendingBatchEntry, index: number) =>
            entry.trialElapsedMs + Math.round((index + 1) * share) - Math.round(index * share);
          if (!isClean(control, expected) || checks.some(check => !check.matches)) {
            const { seen, controlHits } = checks[0];
            const detail = control.timeout ? 'control-timeout'
              : control.unhandled ? 'control-unhandled'
                : control.errors.length ? 'control-errors'
                  : control.failed.length ? 'control-failed'
                    : (control.foreign || control.missing || control.passed !== expected) ? 'control-tests-changed'
                      : 'control-hits-changed';
            const error = firstErrorLine(control.errors[0] ?? control.failureMessages?.[0]);
            emit({
              ...(batch.length > 1 ? { batchStop: ids, batchElapsed: Object.fromEntries(batch.map((entry, index) => [entry.plan.id, elapsedFor(entry, index)])), ...(detail === 'control-hits-changed' ? { hitsChanged: true } : {}) } : { stop: plan.id }),
              controlRunMs,
              ...(control.unhandled ? { controlUnhandled: control.unhandled } : {}),
              reason: 'control',
              detail,
              elapsed: batch[0].trialElapsedMs + Date.now() - controlBegan,
              ...(error ? { error } : {}),
              ...(control.failed.length ? { failedTests: control.failed } : {}),
              ...(plan.tests?.length ? { tests: plan.tests } : {}),
              ...(batch.length === 1 && detail === 'control-hits-changed' ? { expectedHits: plan.hits, actualHits: controlHits, seen } : {}),
            });
            pending.length = 0;
            return false;
          }
          cap = cap === 1 ? Math.min(4, maxCap) : maxCap;
          for (const [index, entry] of batch.entries()) {
            const { plan: edit, trial, hits, reached, returnedWithEdit } = entry;
            const returned = reached && edit.returns ? returnedIn(edit, returnedWithEdit, globals.__stryker__!.returned) : undefined;
            const elapsed = elapsedFor(entry, index);
            emit({ id: edit.id, ...(index === 0 ? { controlRunMs } : {}), expected, ...trial, hits, elapsed,
              ...(reached ? { reached } : {}), ...(returned ? { returned } : {}) });
          }
          pending.length = 0;
          currentMutant = null;
          return true;
        };
        for (const plan of queue) {
          const selectionKey = rules?.selectionKeyOf(plan) ?? plan.id;
          if (pending.length && pending[0].selectionKey !== selectionKey && !await flushBatch()) break;
          // Past the deadline the session takes the rest back and decides how many workers it is worth.
          if (state.deadline !== undefined && Date.now() > state.deadline) {
            if (await flushBatch()) emit({ yielded: true });
            break;
          }
          currentMutant = plan.id;
          const began = Date.now();
          emit({ start: plan.id });
          const selected = plan.static ? undefined : plan.tests;
          const active = plan.active ?? plan.id;
          const trialStarted = performance.now();
          const trial = await inner({ phase: 'trial', capture: rules?.capturePolicy('trial', plan), active, shift: plan.shift, hitLimit: plan.hitLimit, staticActivation: plan.static }, selected, plan.tests);
          const trialRunMs = performance.now() - trialStarted;
          emit({ trialEnd: plan.id, trialRunMs, ...(trial.unhandled ? { trialUnhandled: trial.unhandled } : {}) });
          const hits = globals.__stryker__!.hitCount ?? 0;
          // For an edit whose tests all passed, the switches each test reached say what the edit changed on the way.
          const reachedIds = (counts: SwitchCounts | undefined) => Object.entries(counts ?? {}).filter(([, count]) => count).map(([id]) => id);
          const coverage = globals.__stryker__!.mutantCoverage;
          // A test that ran and reached no switch at all is listed with none.
          const reached = plan.effects && !trial.failed.length ? { ...Object.fromEntries(plan.tests.map(test => [test, []])),
            ...Object.fromEntries(Object.entries(coverage?.perTest ?? {}).map(([test, counts]) => [test, reachedIds(counts)])),
            '': reachedIds(coverage?.static) } : undefined;
          const returnedWithEdit = globals.__stryker__!.returned;
          // From here on a silent worker is a failed control, not a mutation that never returns.
          const needsHook = state.afterFailedTrial && (trial.failed.length || trial.timeout || trial.unhandled || trial.errors.length);
          if (needsHook) {
            const hookReason = trial.timeout ? 'timeout' : trial.failed.length ? 'failed' : 'error';
            emit({ hook: plan.id });
            const started = performance.now();
            // This runner is copied to the project. The helper and its supervisor stay in tmt's package.
            const { runAfterFailedTrialHookAsync } = await import(/* @vite-ignore */ state.hookRunner);
            const result = await runAfterFailedTrialHookAsync(state.afterFailedTrial, {
              cwd: state.originalRoot || state.workspace,
              timeoutMs: state.runTimeout,
              reason: hookReason,
              mutantId: plan.id,
              workspace: state.workspace,
              originalRoot: state.originalRoot,
            });
            const failed = result.status !== 0 || Boolean(result.error);
            emit({ hookEnd: plan.id, hookMs: performance.now() - started, failedHook: failed });
            if (failed) {
              emit({
                stop: plan.id,
                reason: 'control',
                detail: 'after-failed-trial-error',
                elapsed: Date.now() - began,
                ...(plan.tests?.length ? { tests: plan.tests } : {}),
              });
              break;
            }
          }
          pending.push({ plan, trial, hits, reached, returnedWithEdit, trialRunMs, trialElapsedMs: Date.now() - began, selectionKey });
          // A delayed failure may belong to any earlier trial and leave the shared control clean.
          if (pending.length > 1 && (trial.unhandled > 0 || trial.errors.length > 0)) {
            emit({
              batchStop: pending.map(entry => entry.plan.id),
              batchElapsed: Object.fromEntries(pending.map(entry => [entry.plan.id, entry.trialElapsedMs])),
              reason: 'control',
              detail: trial.unhandled ? 'batch-unhandled' : 'batch-errors',
            });
            pending.length = 0;
            break;
          }
          const abnormal = trial.timeout || trial.unhandled || trial.errors.length || trial.foreign || trial.missing || hits > plan.hitLimit || hits === 0;
          if ((pending.length >= cap || abnormal) && !await flushBatch()) break;
        }
        await flushBatch();
        currentMutant = null;
        await inner.reset();
      } catch (error) {
        const rollbackIds = pendingBatch.map(entry => entry.plan.id);
        if (currentMutant && !rollbackIds.includes(currentMutant)) rollbackIds.push(currentMutant);
        emit({
          ...(rollbackIds.length >= 2 ? {
            batchStop: rollbackIds,
            batchElapsed: Object.fromEntries(pendingBatch.map(entry => [entry.plan.id, entry.trialElapsedMs])),
          } : { stop: null }),
          reason: String((error as Error | null | undefined)?.message ?? error),
          detail: 'runner-error',
          ...(currentMutant ? { activeMutant: currentMutant } : {}),
        });
      } finally {
        delete globals[trialKey];
      }
    }
  }

  onCollected(files: RunnerFile[]) {
    this.#restoreBaselineSuiteOn();
    configureFastCheck(this.workerState.evaluatedModules.idToModuleMap, { endOnFailure: false });
    return super.onCollected?.(files);
  }

  #engine({ startTests, getCurrentSuite, getHooks }: RunnerModuleApi, path: string, persistentHooks: PersistentHookState) {
    const unhandled = watchUnhandled();
    const quiet = Object.create(this) as VitestRunner;
    let selected: Set<string> | undefined;
    let seenThisRun = new Set<string>();
    const hookCounts = new Map<HookName, number>();
    let patchedSuite: SuiteCollector | undefined;
    let originalOn: ((name: HookName, ...fn: unknown[]) => unknown) | undefined;
    const restoreSuiteOn = () => {
      if (patchedSuite && originalOn) {
        patchedSuite.on = originalOn;
      }
      patchedSuite = undefined;
      originalOn = undefined;
    };
    const hookDefaultSuite = () => {
      if (!getCurrentSuite || !getHooks) return;
      let current: SuiteCollector | undefined;
      try { current = getCurrentSuite(); } catch { return; }
      if (!current || typeof current.on !== 'function' || patchedSuite === current) return;
      restoreSuiteOn();
      const origOn = current.on;
      patchedSuite = current;
      originalOn = origOn;
      current.on = (name: HookName, ...fns: unknown[]) => {
        if (HOOK_NAMES.includes(name) && fns.length) {
          const startIndex = hookCounts.get(name) ?? 0;
          hookCounts.set(name, startIndex + fns.length);
          const site = hookCallsite(new Error().stack, this);
          if (site && !persistentHooks.reEvaluated.has(site)) {
            if (persistentHooks.byCallsite.has(site) && !seenThisRun.has(site)) {
              // This callsite ran again in a later startTests, so its module re-evaluates on its own.
              persistentHooks.byCallsite.delete(site);
              persistentHooks.reEvaluated.add(site);
            } else {
              let list = persistentHooks.byCallsite.get(site);
              if (!list) {
                list = [];
                persistentHooks.byCallsite.set(site, list);
              }
              for (let i = 0; i < fns.length; i++) list.push({ name, fn: fns[i], index: startIndex + i });
            }
            seenThisRun.add(site);
          }
        }
        return origOn.call(current, name, ...fns);
      };
    };
    // The worker reports nothing of these runs to Vitest.
    Object.assign(quiet, {
      config: { ...this.config, bail: 0 },
      onTaskUpdate: async () => {},
      onTestAnnotate: async (_test: unknown, annotation: unknown) => annotation,
      onTestArtifactRecord: async (_test: unknown, artifact: unknown) => artifact,
      onCollectStart: (file: RunnerFile) => base.onCollectStart.call(quiet, file),
      importFile: (filepath: string, source: string) => {
        hookDefaultSuite();
        return base.importFile.call(quiet, filepath, source);
      },
      onCollected: (files: RunnerFile[]) => {
        restoreSuiteOn();
        // Re-attach hooks registered once by external modules (such as @testing-library/* auto-cleanup)
        // that Node's module cache does not re-evaluate on subsequent warm runs, preserving original order.
        if (getHooks && persistentHooks.byCallsite.size > 0) {
          for (const file of files) {
            const fileHooks = getHooks(file);
            if (!fileHooks) continue;
            const missingByName = new Map<HookName, Array<{ fn: unknown; index: number }>>();
            for (const [callsite, entries] of persistentHooks.byCallsite) {
              if (seenThisRun.has(callsite) || persistentHooks.reEvaluated.has(callsite)) continue;
              for (const { name, fn, index } of entries) {
                let bucket = missingByName.get(name);
                if (!bucket) {
                  bucket = [];
                  missingByName.set(name, bucket);
                }
                bucket.push({ fn, index });
              }
            }
            for (const [name, entries] of missingByName) {
              const target = fileHooks[name];
              if (!Array.isArray(target)) continue;
              entries.sort((a, b) => a.index - b.index);
              for (const { fn, index } of entries) {
                target.splice(Math.min(index, target.length), 0, fn);
              }
            }
          }
        }
        // The control run after a trial has the same parameters. A test that passes only with a shrunk counterexample
        // fails there, and its mutations go to fresh runs, which shrink as the project does.
        configureFastCheck(this.workerState.evaluatedModules.idToModuleMap, { endOnFailure: true });
        if (selected) for (const file of files) choose(file, selected);
      },
      onBeforeCollect: () => {},
      onAfterRunFiles: () => base.onAfterRunFiles.call(quiet),
      onAfterRunTask: (test: RunnerTask) => {
        if (test.result?.state === 'fail') quiet.cancelRun = true;
        return base.onAfterRunTask.call(quiet, test);
      },
      onAfterRunSuite: async (suite: RunnerSuite) => {
        if (suite.mode !== 'skip' && 'filepath' in suite) await quiet.snapshotClient.finish(suite.file.filepath);
        quiet.workerState.current = suite.suite || suite.file;
      },
    });
    const reset = async (trial?: TrialState) => {
      resetWorker(this);
      if (trial) globals[trialKey] = trial;
      else delete globals[trialKey];
    };
    const inner = async (trial: TrialState, tests: string[] | undefined, baselineTests: string[]) => {
      await reset(trial);
      selected = tests ? new Set(tests) : undefined;
      seenThisRun = new Set();
      hookCounts.clear();
      const expected = new Set(baselineTests);
      quiet.cancelRun = false;
      const before = unhandled.count;
      try {
        const files = await startTests([path], quiet);
        await new Promise(resolve => immediate(resolve));
        const summary: RunSummary = { passed: 0, failed: [], errors: [], ...(trial.phase === 'control' ? { failureMessages: [] } : {}), timeout: false, foreign: 0, missing: expected.size };
        for (const file of files) summarize(file, summary, expected);
        return { ...summary, unhandled: unhandled.count - before };
      } finally {
        restoreSuiteOn();
      }
    };
    inner.reset = () => {
      restoreSuiteOn();
      return reset();
    };
    return inner;
  }

  onAfterRunFiles(files: RunnerFile[]) {
    super.onAfterRunFiles(files);
    const state = globals[sessionKey] as { phase?: string; destination: string; foreignMarker?: string } | undefined;
    if (!state || state.phase === 'trials') return;
    const { mutantCoverage, hitCount, observed, loadedFiles, returned } = globals.__stryker__!;
    const namespace = switchNamespace();
    let comparisonFile: string | undefined;
    const recording = state.phase === 'baseline' && !!state.foreignMarker;
    const valuesCapped = !!namespace.valuesCapped;
    if (recording) {
      const path = `${state.destination}.${randomUUID()}.json`;
      try {
        writeFileSync(path, JSON.stringify({
          comparisons: namespace.comparisons ?? {}, loadedComparisons: namespace.loadedComparisons ?? [], loadedFiles: loadedFiles ?? [],
        }), { flag: 'wx' });
        comparisonFile = path;
      } catch {
        // A missing file tells the coordinator to use the independent recording.
      } finally {
        clearComparisons(namespace);
      }
    }
    appendFileSync(state.destination, JSON.stringify({
      ...(recording ? { comparisonFile, valuesCapped } : {}),
      modules: files.map(file => [file.projectName ?? '', file.filepath]),
      coverage: mutantCoverage, hits: hitCount, observed, returned,
      ...(Array.isArray(loadedFiles) && loadedFiles.length ? { loadedFiles } : {}),
    }) + '\n');
  }
}
