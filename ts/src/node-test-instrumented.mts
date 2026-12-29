import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { analyzeNodeAsync, collectComparisons, nodeBaselineError, baselineRunSymbol, completeAnalysis, focusedCheckpointOutcome, cutBySignal, defaultNodeConcurrency, prepareAnalysisFromTrace, sourceTrialsAsync, trialReason, verdict, type AnalysisOptions } from './analysis.mjs';
import { matchPriorKilled, priorKilledKeysForMutant, priorProvenance, selectSampledPriorIds } from './baseline.mjs';
import { prepareBuiltinSwitches, targetedOrBoundary } from './builtin-switches.mjs';
import { checkpointKeyForTrial, checkpointRestoredSymbol } from './checkpoint.mjs';
import { formatTrialDetail, createRemainingEta, formatBaselineElapsed, formatInitialEta } from './cli-output.mjs';
import { suppressEnclosingDiagnostics } from './enclosing-suppression.mjs';
import { extract } from './extract.mjs';
import { inParallel } from './in-parallel.mjs';
import { needsOwnProcess, switchOf } from './node-persistent-policy.mjs';
import { canStayAlive, openPersistentLane } from './node-persistent-process.mjs';
import { createPersistentSession } from './node-persistent-session.mjs';
import { alignNodeTrial, runNodeTestAsync, type NodeTestOutcome } from './node-test.mjs';
import { comparisonRecordsToTrace } from './playwright-bridge.mjs';
import { selectScope } from './scope.mjs';
import { candidateKey } from './shard.mjs';
import { applyAfterFailedTrialTotals, indexAgreement, indexCoverage, recordAfterFailedTrialResult, runAfterFailedTrialHookAsync } from './standard-plan.mjs';
import { fullBuiltinGap, targetedGap } from './targeted-gaps.mjs';
import { createTypeContext } from './type-equivalence.mjs';
import type { ByteSpan, DiagnosticRecord, ExtractionRecord, MutantRecord, PriorKilledEntry, ScopeSubject, SourceLocation, TestCaseResult, TrialRunResult } from './types.mjs';
import { canonicalPath, inside, lastCopyEnvironment, RewriteLane, withCopy, workerEnvGiven } from './vitest.mjs';

interface NodeTestCase extends TestCaseResult {
  id: string;
  project?: string;
  file?: string;
  name?: string;
}

interface NodeMutant extends MutantRecord {
  mutatorName?: string;
  operatorSwap?: [number, string];
  parametric?: { file: string; at: number };
  sharedWith?: string;
  targeted?: unknown;
  fullDiagnostic?: DiagnosticRecord;
  auditIgnoreReason?: string;
  auditStatus?: string;
  auditTests?: Array<{ id?: string; project?: string; file?: string; name?: string }>;
  source?: unknown;
  _cachedDiagnostic?: DiagnosticRecord;
  [checkpointRestoredSymbol]?: boolean;
}

interface NodeTrialLike {
  site: {
    id?: string;
    location: SourceLocation;
    rule?: string;
    operator?: string;
    original?: string;
    operatorEdit?: ByteSpan;
    edit?: ByteSpan;
  };
  edit: ByteSpan;
  rule: string;
  adjustment?: number;
  replacement: string;
  ignored?: unknown;
  observation?: { rows?: unknown[] };
}

interface NodeCoverageInfo {
  hits: number;
  covered: Iterable<string>;
}

interface NodeAgreementEntry {
  agreeing: Set<string>;
  differing: Set<string>;
  unsure: Set<string>;
  outside: unknown;
  outsideUnsure: unknown;
  differ: unknown;
  agree: unknown;
  unknown: unknown;
  realCopy?: unknown;
  nonArray?: unknown;
  nonPlain?: unknown;
  sameValueSkip?: unknown;
  valueDiffer?: unknown;
  absorbed?: unknown;
}

interface NodeObservationRecord {
  isChildProcess?: boolean;
  untrackedChildSpawned?: boolean;
  childSpawned?: boolean;
  foreignContext?: boolean;
  file?: string;
  coverage?: { static: Record<string, unknown>; perTest: Record<string, unknown> };
  observed?: Record<string, unknown>;
  comparisons?: Record<string, unknown>;
  loadedComparisons?: unknown[];
  loadedFiles?: string[];
}

interface NodeInstrumentedOptions {
  deterministic?: boolean;
  audit?: boolean;
  mutators?: string;
  mode?: string;
  dialect?: string;
  'type-check'?: boolean | 'auto';
  tsconfig?: string;
  onTypeCheckWarning?: (message: string) => void;
  'exclude-rule'?: string[];
  'audit-ignores'?: boolean;
  'baseline-timeout'?: number;
  timeout?: number;
  test?: string[];
  'copy-exclude'?: string[];
  'copy-include'?: string[];
  exclude?: string[];
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  skipKilledMap?: Map<string, PriorKilledEntry>;
  'sample-prior-killed'?: number;
  checkpointStore?: {
    get: (key: string) => (Record<string, unknown> & { status?: string; evidence?: string; diagnostic?: DiagnosticRecord }) | undefined;
    record: (key: string, outcome: Record<string, unknown>, diagnostic?: DiagnosticRecord) => boolean;
  };
  shardKeys?: Set<string>;
  shardBoundaryKeys?: Set<string>;
  derivedShardKeys?: Set<string>;
  concurrency?: number;
  'after-failed-trial'?: string;
  'isolated-trials'?: boolean;
  [key: string]: unknown;
}

type PriorHit = PriorKilledEntry;

const order = (a: { location: SourceLocation }, b: { location: SourceLocation }): number =>
  a.location.file.localeCompare(b.location.file) || a.location.start - b.location.start || b.location.end - a.location.end;

const testcase = ({ id, project, file, name }: TestCaseResult & { project?: string }) => ({ id, project, file, name });

export function hasCompleteNodeObservations(baselineFiles: unknown, observations: unknown): boolean {
  if (!Array.isArray(baselineFiles) || !baselineFiles.length) return false;
  if (!Array.isArray(observations) || !observations.length) return false;
  const recordedFiles = new Set(
    (observations as NodeObservationRecord[]).filter((r) => !r?.isChildProcess).map((r) => r?.file).filter(Boolean),
  );
  return baselineFiles.every(file => recordedFiles.has(file));
}

interface ReachBaseline {
  files?: string[];
  tests?: Array<{ testFile?: string }>;
  fileDurations?: Record<string, number>;
}

// The test files whose run can tell an edit apart, fastest first, by the ID of its switch: those that hit it, and
// those that started a child process or Worker, whose own hits can be missing. `undefined` where the records do not
// settle it, and the trial then runs every test file.
export function indexReachingTestFiles(observations: NodeObservationRecord[], baseline: ReachBaseline): (id: string) => string[] | undefined {
  const known = new Set(baseline.files ?? []);
  const testRecords = observations.filter(record => !record.isChildProcess);
  const incomplete = observations.some(record => record.untrackedChildSpawned) ||
    testRecords.some(record => !known.has(record.file ?? '')) ||
    (baseline.tests ?? []).some(test => !known.has(test.testFile ?? ''));
  if (incomplete) return () => undefined;

  const direct = new Map<string, Set<string>>();
  const throughChild = new Set<string>();
  for (const { file, isChildProcess, coverage } of observations) {
    for (const counts of [coverage?.static ?? {}, ...Object.values(coverage?.perTest ?? {})]) {
      for (const [id, hits] of Object.entries(counts as Record<string, unknown>)) {
        if (!hits) continue;
        if (isChildProcess) throughChild.add(id);
        else direct.set(id, (direct.get(id) ?? new Set()).add(file!));
      }
    }
  }
  const parents = testRecords.filter(record => record.childSpawned).map(record => record.file!);
  const duration = (file: string) => baseline.fileDurations?.[file] ?? Number.POSITIVE_INFINITY;
  return id => {
    if (!direct.has(id) && !throughChild.has(id)) return undefined;
    if (throughChild.has(id) && !parents.length) return undefined;
    return [...new Set([...(direct.get(id) ?? []), ...parents])]
      .sort((a, b) => (duration(a) === duration(b) ? a.localeCompare(b) : duration(a) - duration(b)));
  };
}

interface NodeSuiteCost {
  files: string[];
  fileDurations?: Record<string, number>;
  suiteMs: number;
  copyMs: number;
}

// The time the trials take one after another: each copies the project and runs the test files that reach its edit, or
// all of them where that is unknown (`undefined`). What the suite took beyond its files' own time went into starting
// processes: one for each file, the runner and its supervisor.
export function reachedTrialsMs(plans: Array<string[] | undefined>, { files, fileDurations = {}, suiteMs, copyMs }: NodeSuiteCost): number {
  const own = files.reduce((sum, file) => sum + (fileDurations[file] ?? 0), 0);
  const startMs = Math.max(0, suiteMs - own) / (files.length + 2);
  return plans.reduce((total, reaching) => {
    const runMs = reaching?.reduce((sum, file) => sum + startMs + (fileDurations[file] ?? 0), 2 * startMs) ?? suiteMs;
    return total + copyMs + Math.min(runMs, suiteMs);
  }, 0);
}

// The time of trials in processes that stay alive: the files run twice, and nothing is copied or started for them.
export function persistentTrialsMs(plans: string[][], fileDurations: Record<string, number> = {}): number {
  return plans.reduce((total, files) => total + files.reduce((sum, file) => sum + 2 * (fileDurations[file] ?? 0), 0), 0);
}

// Why no trial may share a process with others, or nothing where they may. A reset command and `--worker-env` stand
// for state outside the process, which a control run would not put back.
function reasonForIsolation(options: NodeInstrumentedOptions): string | undefined {
  if (options['isolated-trials']) return 'isolated-trials';
  if (options['after-failed-trial']) return 'after-failed-trial';
  if (workerEnvGiven()) return 'worker-env';
  return canStayAlive() ? undefined : 'unsupported-node';
}

const startsWith = (files: string[], prefix: string[]): boolean => prefix.length <= files.length && prefix.every((file, index) => file === files[index]);

// Whether test files pass without an edit when they run in this order and without the others. A file can need what an
// earlier one leaves behind, and then its failure in a trial says nothing about the edit. Each list is run at most
// once, and never when the baseline itself started with it. Trials that ask at the same time share one run.
export function createSelectionControls(baselineOrder: string[], run: (files: string[]) => Promise<boolean>) {
  const controls = new Map<string, Promise<boolean>>();
  const failing: string[][] = [];
  return {
    passes(files: string[]): Promise<boolean> {
      if (startsWith(baselineOrder, files)) return Promise.resolve(true);
      const key = JSON.stringify(files);
      let control = controls.get(key);
      if (!control) {
        control = run(files).then(passed => {
          if (!passed) failing.push(files);
          return passed;
        });
        controls.set(key, control);
      }
      return control;
    },
    // A list that starts like one whose control failed would fail in the same place.
    isKnownToFail: (files: string[]): boolean => failing.some(prefix => startsWith(files, prefix)),
  };
}

function toReportedNonComparison(mutant: NodeMutant, profile: string): NodeMutant {
  const { source: _src, operatorSwap: _swap, targeted: _t, fullDiagnostic: _fd, _cachedDiagnostic: _cd, auditIgnoreReason: _air, ...reported } = mutant;
  return profile === 'full'
    ? { ...reported, rule: reported.rule ?? reported.mutatorName }
    : { site: reported.id, rule: reported.mutatorName ?? reported.rule, ...reported, mutatorName: undefined };
}

function buildNamedAgreement(entry: NodeAgreementEntry | null | undefined, passedTests: Map<string, NodeTestCase>) {
  if (!entry) return null;
  return {
    agreeing: entry.agreeing.size,
    differing: [...entry.differing].map(id => passedTests.get(id)).filter(Boolean),
    unsure: [...entry.unsure].map(id => passedTests.get(id)).filter(Boolean),
    outside: entry.outside,
    outsideUnsure: entry.outsideUnsure,
    differ: entry.differ,
    agree: entry.agree,
    unknown: entry.unknown,
    ...(entry.realCopy !== undefined ? { realCopy: entry.realCopy } : {}),
    ...(entry.nonArray !== undefined ? { nonArray: entry.nonArray } : {}),
    ...(entry.nonPlain !== undefined ? { nonPlain: entry.nonPlain } : {}),
    ...(entry.sameValueSkip !== undefined ? { sameValueSkip: entry.sameValueSkip } : {}),
    ...(entry.valueDiffer !== undefined ? { valueDiffer: entry.valueDiffer } : {}),
    ...(entry.absorbed !== undefined ? { absorbed: entry.absorbed } : {}),
  };
}

// Seconds one trial may take. Without `--timeout` it follows the baseline, so that an endless edit of a fast suite
// does not wait for the general limit of 60 s; it never exceeds that limit.
export function adaptiveTrialTimeoutSeconds(explicit: number | undefined, baselineMs: number, reachedMs = Number.POSITIVE_INFINITY): number {
  const suite = Math.max(5, Math.min(60, Math.ceil(baselineMs * 10 / 1000)));
  if (Number.isFinite(explicit)) return explicit!;
  return Math.min(suite, Math.max(5, Math.ceil((5 * reachedMs + 1000) / 1000)));
}

interface InstrumentedFailure {
  status: string;
  reason: string;
  failedTests?: string[];
}

// Assertion messages put the values on later lines. Control characters must not reach the terminal.
const oneLine = (text: unknown): string => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim().replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
  return flat.length > 200 ? `${flat.slice(0, 200)}...` : flat;
};

function listSome(entries: string[], limit = 3): string {
  const more = entries.length - limit;
  return entries.slice(0, limit).join('; ') + (more > 0 ? `; +${more} more` : '');
}

// Why an instrumented baseline cannot be used, in terms of the tests and files the user can act on.
export function describeInstrumentedFailure(baseline: NodeTestOutcome): InstrumentedFailure {
  if (baseline.status === 'passed') {
    const recorded = new Set((baseline.observations ?? []).filter(record => !record.isChildProcess).map(record => record.file));
    const silent = baseline.files.filter(file => !recorded.has(file));
    return { status: 'incomplete', reason: `no observations were recorded for ${listSome(silent.map(oneLine)) || 'any test file'}` };
  }
  const failed = baseline.tests.filter(test => test.status === 'failed');
  const nameOf = (test: { file: string; name: string }) => `${oneLine(test.file)} > ${oneLine(test.name)}`;
  const details = [
    ...failed.map(test => `${nameOf(test)} (${oneLine(test.failures[0])})`),
    ...baseline.fileErrors.map(({ file, message }) => `${oneLine(file)}: ${oneLine(message)}`),
  ];
  return {
    status: baseline.status,
    reason: listSome(details) || oneLine(baseline.statusReason ?? 'unknown error'),
    ...(failed.length ? { failedTests: failed.map(nameOf) } : {}),
  };
}

// Puts a statement where it runs first when the module is evaluated, without moving any line. A BOM and a shebang
// have to stay in front, and a statement ends the directive prologue, so `"use strict"` is repeated before it.
export function withLoadProbe(input: Buffer, statement: string): Buffer {
  const source = input.toString('utf8');
  const prefix = /^\ufeff?(?:#![^\n]*\n?)?/.exec(source)![0];
  const body = source.slice(prefix.length);
  if (!body) return input;
  const strict = /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*(['"])use strict\1/.test(body) ? '"use strict";' : '';
  return Buffer.from(prefix + strict + statement + body, 'utf8');
}

// How long an unmarked target holds up the suite: clearly longer than the suite takes without it.
export function loadCheckStallMs(suiteMs: number, timeoutMs: number): number {
  return Math.max(suiteMs + 1_000, Math.min(Math.max(5_000, suiteMs * 3), timeoutMs));
}

// Boundary switches edit an expression, but the corresponding shard key identifies its operator.
export function nodeShardFilter(root: string, files: string[], options: NodeInstrumentedOptions): NonNullable<Parameters<typeof prepareBuiltinSwitches>[1]>['keepShard'] {
  const { shardKeys, shardBoundaryKeys, derivedShardKeys } = options;
  if (!shardKeys) return undefined;
  const shifts = new Set<string>();
  for (const subject of collectComparisons(root, files, { ...options, runner: 'node', mutators: undefined }).subjects) {
    for (const site of subject.sites) {
      const key = candidateKey(site);
      if (shardKeys.has(key) || derivedShardKeys?.has(key)) shifts.add(`${subject.file}:${site.edit[0]}`);
    }
  }
  return (mutation, file, bytes) => {
    if (mutation.shift !== undefined) return shifts.has(`${file}:${bytes[mutation.shift]}`);
    if (mutation.operator && shardBoundaryKeys?.has(`${file}:${bytes[mutation.operator[0]]}:${mutation.operator[1]}`)) return true;
    return shardKeys.has(candidateKey({
      location: { file, start: bytes[mutation.start], end: bytes[mutation.end] },
      rule: mutation.name, replacement: mutation.replacement,
    }));
  };
}

function nodeSelection(options: NodeInstrumentedOptions) {
  return {
    ...(options.test?.length || options['copy-exclude']?.length || options['copy-include']?.length || options.exclude?.length ? {
      selection: {
        tests: options.test,
        copyExclude: options['copy-exclude'],
        ...(options['copy-include']?.length ? { copyInclude: options['copy-include'] } : {}),
        ...(options.exclude?.length ? { exclude: options.exclude } : {}),
      },
    } : {}),
  };
}

function suiteTimeoutReport(options: NodeInstrumentedOptions, extraction: ExtractionRecord[], baseline: NodeTestOutcome, baselineMs: number) {
  return {
    schemaVersion: 1, runner: 'node', mutators: options.mutators ?? 'targeted', extraction, mutants: [], diagnostics: [],
    evaluation: 'baseline_error', baseline: nodeBaselineError(baseline, options['baseline-timeout'] ?? options.timeout ?? 60),
    ...nodeSelection(options),
    timings: { baselineMs },
  };
}

interface LoadCheck {
  baseline: NodeTestOutcome;
  // Whether the suite passed with the markers in place; nothing is known about the targets otherwise.
  passed: boolean;
  suiteMs: number;
  unloaded: Set<string>;
}

// Holds the thread for `stallMs` and then throws. A frozen clock (a mocked `Date`) ends the loop too, so that no
// process is left spinning.
export const stallStatement = (stallMs: number): string =>
  `for(let last=Date.now(),end=last+${stallMs},same=0;last<end&&same<1e8;){const now=Date.now();same=now===last?same+1:0;last=now}throw new Error("targeted-mutation load check");`;

// Which targets no selected test loads. A plain run cannot tell an edit that no test executes from one that the
// tests miss, for example where they import a built copy in `lib/`. The first run marks every target that is
// evaluated, in whatever process. Code can also run where it cannot write the mark (a `vm` context, a restricted
// child), and its tests may expect it to throw. So a target without a mark counts as unloaded only if the suite also
// passes, in less time than the target would hold it up, while the target stalls and then throws. The edits of any
// other target are tried as usual.
async function checkLoadedTargets(root: string, targets: NodeTarget[], options: NodeInstrumentedOptions, timeout: number): Promise<LoadCheck> {
  const marked = await runWithLoadProbes(root, targets, options, timeout, marker => `try{globalThis.process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(marker)},"")}catch{}`);
  const result: LoadCheck = { baseline: marked.baseline, passed: marked.passed, suiteMs: marked.suiteMs, unloaded: new Set() };
  if (!marked.passed || !marked.unmarked.length || options.signal?.aborted) return result;
  if (await passesWhileStalled(root, marked.unmarked, options, marked.suiteMs, timeout)) result.unloaded = new Set(marked.unmarked.map(target => target.file));
  return result;
}

interface NodeTarget {
  file: string;
  input: Buffer;
}

function runWithLoadProbes(root: string, edited: NodeTarget[], options: NodeInstrumentedOptions, timeout: number, statementFor: (marker: string) => string) {
  return withCopy(root, async (workspace: string, temp: string) => {
    const markers = resolve(temp, 'load-check');
    mkdirSync(markers);
    for (const [index, { file, input }] of edited.entries()) {
      writeFileSync(inside(workspace, file), withLoadProbe(input, statementFor(resolve(markers, String(index)))));
    }
    const startedAt = Date.now();
    const run = await runNodeTestAsync(workspace, temp, {
      testFiles: options.test,
      timeout,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const suiteMs = Date.now() - startedAt;
    return { baseline: run, passed: run.status === 'passed', suiteMs, unmarked: edited.filter((_, index) => !existsSync(resolve(markers, String(index)))) };
  }, { exclude: options['copy-exclude'], include: options['copy-include'] });
}

async function passesWhileStalled(root: string, targets: NodeTarget[], options: NodeInstrumentedOptions, suiteMs: number, timeout: number): Promise<boolean> {
  const stallMs = loadCheckStallMs(suiteMs, timeout);
  const stalled = await runWithLoadProbes(root, targets, options, stallMs, () => stallStatement(stallMs));
  return stalled.passed && stalled.suiteMs < stallMs;
}

// Targets that the instrumented baseline did not record although a test may have run them in a `vm` context.
async function findUndecidedTargets(root: string, targets: NodeTarget[], observations: NodeObservationRecord[], options: NodeInstrumentedOptions, suiteMs: number, timeout: number): Promise<Set<string>> {
  if (!observations.some(record => record.foreignContext)) return new Set();
  const loaded = new Set(observations.flatMap(record => record.loadedFiles ?? []));
  const unrecorded = targets.filter(target => !loaded.has(target.file));
  if (!unrecorded.length || options.signal?.aborted) return new Set();
  options.onProgress?.('Checking which targets the tests load...');
  const areUnloaded = await passesWhileStalled(root, unrecorded, options, suiteMs, timeout);
  return new Set(areUnloaded ? [] : unrecorded.map(target => target.file));
}

type NodeCheckpointStore = NonNullable<AnalysisOptions['checkpointStore']>;

// The plain source-rewrite path runs no trial for an edit whose outcome the checkpoint knows. Edits of unloaded
// targets are answered here in the same way, and are not written to the checkpoint: a later run checks again.
function settleUnloaded(unloaded: Set<string>, store: NodeCheckpointStore | undefined): NodeCheckpointStore {
  const isUnloaded = (key: string) => [...unloaded].some(file => key.startsWith(`${file}:`));
  return {
    get: key => (isUnloaded(key) ? { status: 'unreached', evidence: 'coverage' } : store?.get(key)),
    has: key => isUnloaded(key) || store?.has?.(key) === true,
    record: (key, outcome, diagnostic) => (isUnloaded(key) ? false : store?.record(key, outcome, diagnostic)),
  };
}

// `--audit` runs every edit again. Its results are recorded, but nothing recorded earlier answers for an edit.
const recordOnly = (store: NodeCheckpointStore): NodeCheckpointStore => ({
  get: () => undefined,
  has: () => false,
  record: (key, outcome, diagnostic) => store.record(key, outcome, diagnostic),
});

function warnUnloaded(unloaded: Set<string>): void {
  if (!unloaded.size) return;
  process.stderr.write(`Warning: no selected test loaded ${listSome([...unloaded].map(oneLine))}; edits there are reported as unreached. The tests may load a built copy (such as lib/ or dist/) instead of the source.\n`);
}

// Plain source rewrites on request (`--audit`). Without the load check, every edit of a target that no test loads
// would survive and be reported as a gap.
async function analyzeAudit(project: string, files: string[], options: NodeInstrumentedOptions, extraction: ExtractionRecord[], targets: NodeTarget[]): Promise<Record<string, unknown>> {
  const auditOptions = { ...options, runner: 'node' } as AnalysisOptions;
  if (options.signal?.aborted) return analyzePlain(project, files, auditOptions);

  options.onProgress?.('Checking which targets the tests load...');
  const loadCheck = await checkLoadedTargets(canonicalPath(project), targets, options, (options['baseline-timeout'] ?? options.timeout ?? 60) * 1000);
  if (loadCheck.baseline.suiteTimedOut && !options.signal?.aborted) {
    return suiteTimeoutReport(options, extraction, loadCheck.baseline, loadCheck.suiteMs);
  }
  const { unloaded } = loadCheck;
  if (loadCheck.passed && !options['after-failed-trial']) {
    auditOptions['baseline-timeout'] = options['baseline-timeout'] ?? options.timeout ?? 60;
    auditOptions.timeout = adaptiveTrialTimeoutSeconds(options.timeout, loadCheck.suiteMs);
  }
  if (!unloaded.size) return analyzePlain(project, files, auditOptions);

  warnUnloaded(unloaded);
  // The plain path consults no checkpoint under `audit`, and the checkpoint is what answers for the unloaded targets.
  // So `audit` is off here, and the reuse it rules out (prior reports, recorded outcomes) is taken away by hand.
  const store = auditOptions.checkpointStore;
  const report = await analyzePlain(project, files, {
    ...auditOptions,
    audit: false,
    skipKilledMap: null,
    checkpointStore: settleUnloaded(unloaded, store && recordOnly(store as NodeCheckpointStore)),
  });
  if (report.evaluation !== 'baseline_error') setUnreached(report, unloaded);
  return report;
}

// Plain source rewrites, for a project whose instrumented baseline cannot be used. The report says why.
async function analyzeWithoutInstrumentation(project: string, files: string[], options: NodeInstrumentedOptions, extraction: ExtractionRecord[], targets: NodeTarget[], failure: InstrumentedFailure): Promise<Record<string, unknown>> {
  const plainOptions = { ...options, runner: 'node' } as AnalysisOptions;
  if (options.signal?.aborted) return analyzePlain(project, files, plainOptions);

  const baselineTimeout = options['baseline-timeout'] ?? options.timeout ?? 60;
  options.onProgress?.('Checking which targets the tests load...');
  const loadCheck = await checkLoadedTargets(canonicalPath(project), targets, options, baselineTimeout * 1000);
  if (loadCheck.baseline.suiteTimedOut && !options.signal?.aborted) {
    return suiteTimeoutReport(options, extraction, loadCheck.baseline, loadCheck.suiteMs);
  }
  const { unloaded } = loadCheck;
  const warn = () => {
    process.stderr.write(`Warning: the instrumented baseline could not be used (${failure.status}): ${failure.reason}. Continuing with plain source rewrites, without reachability or operand recording.\n`);
    warnUnloaded(unloaded);
  };
  if (loadCheck.passed) warn();

  const report = await analyzePlain(project, files, {
    ...plainOptions,
    'baseline-timeout': baselineTimeout,
    // `--after-failed-trial` shares this limit in the plain path, and a reset command does not get faster with the suite.
    ...(loadCheck.passed && !options['after-failed-trial'] ? { timeout: adaptiveTrialTimeoutSeconds(options.timeout, loadCheck.suiteMs) } : {}),
    ...(unloaded.size ? { checkpointStore: settleUnloaded(unloaded, plainOptions.checkpointStore) } : {}),
  });
  if (report.evaluation === 'baseline_error') return report;
  if (!loadCheck.passed && !options.signal?.aborted) warn();
  report.instrumented = { ...failure };
  if (unloaded.size) setUnreached(report, unloaded);
  return report;
}

async function analyzePlain(project: string, files: string[], options: AnalysisOptions) {
  const report = await analyzeNodeAsync(project, files, options);
  report.operatorExecution = 'source-rewrite';
  return report;
}

// Edits that had to run although their target is unloaded (`--audit-ignores`, `--sample-prior-killed`) show nothing
// about the tests either.
function setUnreached(report: Awaited<ReturnType<typeof analyzeNodeAsync>>, unloaded: Set<string>): void {
  for (const mutant of report.mutants) {
    if (!unloaded.has(mutant.location.file)) continue;
    if (mutant.auditStatus !== undefined) mutant.auditStatus = 'unreached';
    if (mutant.status !== 'unreached' && mutant.status !== 'survived') continue;
    mutant.status = 'unreached';
    mutant.evidence = 'coverage';
    delete mutant[checkpointRestoredSymbol];
  }
  report.diagnostics = report.diagnostics.filter(gap => !unloaded.has(gap.location?.file ?? ''));
  report.unloadedFiles = [...unloaded];
}

// Runs baseline once under `node:test` with pure-JS instrumentation + `--import` preload to record
// per-test reachability and operand observations, synthesizes threshold/margin trials, skips unreached
// mutants, and runs reached trials in parallel. If instrumentation or observation capture is incomplete, the
// analysis continues with plain source rewrites. `--audit` asks for these from the start: nothing is instrumented,
// and only the targets that no test loads are set aside. Returns `null` where there is nothing to analyze (no
// targets, or none that parses), and the caller then runs the plain path itself.
export async function analyzeNodeInstrumentedAsync(project: string, files: string[], options: NodeInstrumentedOptions): Promise<Record<string, unknown> | null> {
  const startedAt = Date.now();
  const root = canonicalPath(project);
  if (options.deterministic) {
    process.stderr.write('Warning: --deterministic is unsupported with --runner node and will be ignored.\n');
    options = { ...options, deterministic: false };
  }
  const profile = options.mutators ?? 'targeted';
  const targets = selectScope(root, files, options).map((subject) => ({
    ...subject,
    input: readFileSync(inside(root, subject.file)),
  }));
  if (!targets.length) return null;

  const extraction: ExtractionRecord[] = [];
  for (const { file, input } of targets) {
    const ext = extract(input, { file, mode: options.mode, dialect: options.dialect });
    extraction.push({ file, path: ext.path, reason: ext.reason, diagnostics: ext.diagnostics, ...(ext.fallback === undefined ? {} : { fallback: ext.fallback }) });
  }
  const unparsed = extraction.filter(entry => entry.path === 'diagnostic');
  if (unparsed.length === targets.length) return null;
  const unparsedFiles = new Set(unparsed.map(entry => entry.file));
  const parsed = targets.filter(({ file }) => !unparsedFiles.has(file));
  if (options.shardKeys?.size === 0 && !options.derivedShardKeys?.size) return null;
  const hasSites = () => collectComparisons(root, files, { ...options, runner: 'node', mutators: profile }).subjects.some(subject =>
    subject.sites.some(site => !options.shardKeys || options.shardKeys.has(candidateKey(site)) || options.derivedShardKeys?.has(candidateKey(site))));
  if ((options.audit || unparsed.length) && !hasSites()) return null;
  if (options.audit) return analyzeAudit(project, files, options, extraction, parsed);
  if (unparsed.length) {
    return analyzeWithoutInstrumentation(project, files, options, extraction, parsed, {
      status: 'skipped',
      reason: listSome(unparsed.map(({ file, reason }) => `${oneLine(file)}: ${oneLine(reason ?? 'not analyzed')}`)),
    });
  }

  const typeContext = options['type-check']
    ? createTypeContext(root, targets.map((t) => t.file), {
      tsconfig: options.tsconfig,
      onWarning: options.onTypeCheckWarning,
      silent: options['type-check'] === 'auto',
    })
    : null;

  const { sources, mutants: rawPrepared } = prepareBuiltinSwitches(targets, {
    dialect: options.dialect,
    shifts: true,
    keepShard: nodeShardFilter(root, files, options),
    recordComparisons: true,
    trackLoadedFile: true,
    trackWorkerSnapshots: true,
    excludeRules: options['exclude-rule'],
    typeContext,
    targeted: true,
    auditIgnores: options['audit-ignores'] === true,
    ...(profile === 'targeted' ? { keep: targetedOrBoundary } : {}),
  });
  const prepared = rawPrepared as NodeMutant[];
  // Some comparisons are eligible only for source rewrites.
  if (!prepared.length && !hasSites()) return null;

  const baselineTimeoutMs = ((options['baseline-timeout'] ?? options.timeout) ?? 60) * 1000;
  const baselineStartedAt = Date.now();
  options.onProgress?.('Running instrumented baseline tests...');
  let suiteMs = 0;
  const baseline = await withCopy(root, async (workspace: string, temp: string) => {
    for (const { file, output } of sources) {
      writeFileSync(inside(workspace, file), output);
    }
    const suiteStartedAt = Date.now();
    const run = await runNodeTestAsync(workspace, temp, {
      testFiles: options.test,
      timeout: baselineTimeoutMs,
      recordObservations: true,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    suiteMs = Date.now() - suiteStartedAt;
    return run;
  }, { exclude: options['copy-exclude'], include: options['copy-include'] });
  const baselineMs = Math.max(0, Date.now() - baselineStartedAt);

  if (baseline.suiteTimedOut && !options.signal?.aborted) {
    return suiteTimeoutReport(options, extraction, baseline, baselineMs);
  }
  if (baseline.status !== 'passed' || !hasCompleteNodeObservations(baseline.files, baseline.observations)) {
    return analyzeWithoutInstrumentation(project, files, options, extraction, targets, describeInstrumentedFailure(baseline));
  }
  const instrumentedFiles = new Set(sources.map(({ file }) => file));
  const instrumentedTargets = targets.filter(t => instrumentedFiles.has(t.file));
  const observations = baseline.observations as NodeObservationRecord[];
  const hasUntrackedChild = observations.some((rec) => rec?.untrackedChildSpawned === true);

  const undecided = hasUntrackedChild ? new Set<string>() : await findUndecidedTargets(root, instrumentedTargets, observations, options, suiteMs, baselineTimeoutMs);
  // Where the recording may have missed the code, having no hits does not make an edit unreached.
  const mayMissHits = (file: string) => hasUntrackedChild || undecided.has(file);

  const passedTests = new Map<string, NodeTestCase>((baseline.tests as NodeTestCase[]).filter((t) => t.status === 'passed').map((t) => [t.id, t]));
  const normalized = observations.map((rec) => ({
    modules: [['', rec.file ?? '']],
    coverage: rec.coverage ?? { static: {}, perTest: {} },
    observed: rec.observed ?? {},
    comparisons: rec.comparisons ?? {},
    loadedComparisons: rec.loadedComparisons ?? [],
    loadedFiles: rec.loadedFiles ?? [],
  }));

  const coverageOf = indexCoverage(normalized, passedTests) as (id: string) => NodeCoverageInfo;
  const agreement = indexAgreement(normalized, passedTests) as Map<string, NodeAgreementEntry>;

  const probePrep = prepareAnalysisFromTrace(project, files, { ...options, runner: 'node' }, {
    baseline,
    trace: [],
  });
  const { rows: trace, overflowSites } = comparisonRecordsToTrace(normalized, passedTests, probePrep.subjects ?? []);
  // Build switch coverage lookup for comparison boundaries & shifts.
  const boundarySwitchByKey = new Map<string, string>();
  const shiftSwitchByKey = new Map<string, string>();
  for (const m of prepared) {
    if (m.operatorSwap) boundarySwitchByKey.set(`${m.location.file}:${m.operatorSwap.join(':')}`, m.id);
    if (m.parametric) shiftSwitchByKey.set(`${m.parametric.file}:${m.parametric.at}`, m.id);
  }

  const focusedPrep = prepareAnalysisFromTrace(project, files, { ...options, runner: 'node' }, {
    baseline,
    trace,
    overflowSites,
    runtimeComparisonKeys: [...shiftSwitchByKey.keys()],
    runtimeSwitchFiles: sources.map(({ file }) => file),
    observationsIncomplete: hasUntrackedChild,
  });

  const allSubjects = targets.map(({ file, input }) => ({
    file,
    input,
    digest: (probePrep.subjects as ScopeSubject[] | undefined)?.find((s) => s.file === file)?.digest ?? null,
    sites: [],
  }));
  const attempt = sourceTrialsAsync(root, allSubjects.map((s) => ({
    ...s,
    digest: s.digest ?? createHashDigest(s.input),
  })), { ...options, runner: 'node', timeout: adaptiveTrialTimeoutSeconds(options.timeout, suiteMs) }) as (args: { lane?: RewriteLane; trialTimeout?: number; trial?: unknown; reachingTestFiles?: string[] }) => Promise<TrialRunResult & { copyEnv?: NodeJS.ProcessEnv; tests?: NodeTestCase[] }>;
  const reachingFilesOf = indexReachingTestFiles(observations, baseline);
  // One run and its verdict. The reset command follows a run that did not pass before anything else starts.
  const settle = async (request: { trial?: unknown; reachingTestFiles?: string[] }, mutantId: string, lane?: RewriteLane) => {
    const durations = request.reachingTestFiles?.map(file => baseline.fileDurations?.[file]);
    const reachedMs = request.trial && durations?.length && durations.every(ms => ms !== undefined && Number.isFinite(ms))
      ? durations.reduce<number>((total, ms) => total + ms!, 0) : undefined;
    let runResult = await attempt({ ...request, lane, trialTimeout: adaptiveTrialTimeoutSeconds(options.timeout, suiteMs, reachedMs) });
    let expected: { tests?: NodeTestCase[] } = baseline as { tests: NodeTestCase[] };
    if (request.reachingTestFiles) {
      const { tests, baselineTests } = alignNodeTrial(runResult, baseline);
      runResult = { ...runResult, tests: tests as NodeTestCase[] };
      expected = { tests: baselineTests };
    }
    const status = verdict(runResult, expected);
    const reason = trialReason(status, runResult, expected);
    if (reason) runResult = { ...runResult, statusReason: reason };
    if (options['after-failed-trial'] && status !== 'survived' && !cutBySignal(options.signal, runResult)) {
      const hookRes = await runAfterFailedTrialHookAsync(options['after-failed-trial'], {
        cwd: root,
        reason: request.trial === undefined ? runResult.status : status,
        mutantId,
        workspace: root,
        originalRoot: root,
        env: runResult.copyEnv ?? lastCopyEnvironment(),
        timeoutMs: (options.timeout ?? 60) * 1000,
        signal: options.signal,
      });
      recordAfterFailedTrialResult(options, hookRes);
    }
    return { runResult, status };
  };
  const baselineOrder = [...new Set(baseline.tests.map(test => test.testFile ?? test.file))];
  const controls = createSelectionControls(baselineOrder, async files => (await settle({ reachingTestFiles: files }, '')).status === 'survived');
  const concurrency = options.concurrency ?? defaultNodeConcurrency();
  const isolationReason = reasonForIsolation(options);
  const persistent = isolationReason ? undefined : createPersistentSession({
    baseline,
    observations,
    openLane: () => openPersistentLane(root, sources as Array<{ file: string; output: string }>, { exclude: options['copy-exclude'], include: options['copy-include'] }, concurrency),
    timeoutMs: adaptiveTrialTimeoutSeconds(options.timeout, suiteMs) * 1000,
  });
  const sharedSwitches = new Map(prepared.filter(mutant => mutant.sharedWith).map(mutant => [mutant.id, mutant.sharedWith!]));
  const fallbackReasons: Record<string, number> = {};
  let isolated = 0;
  let inWorker = 0;
  // A trial in a process that stays alive, if there is one that can decide it.
  const tryPersistent = async (switched: ReturnType<typeof switchOf>, files: string[] | undefined) => {
    const answer = !persistent ? { declined: isolationReason! }
      : !files ? { declined: 'reach-unknown' }
        : !switched ? { declined: 'no-switch' }
          : await persistent.trial({ files, ...switched });
    if (!('declined' in answer) && (answer.status === 'killed' || !answer.rest.length)) {
      inWorker++;
      return { answer };
    }
    if (!options.signal?.aborted) {
      const reason = 'declined' in answer ? answer.declined : answer.restReason!;
      fallbackReasons[reason] = (fallbackReasons[reason] ?? 0) + 1;
      isolated++;
    }
    // The other files let the edit pass, so only these are left to run.
    return { rest: 'declined' in answer ? files : answer.rest };
  };
  const executeTrial = async (trial: Parameters<typeof switchOf>[0], switchId: string | undefined, mutantId: string, lane?: RewriteLane): Promise<{ runResult: TrialRunResult & { tests?: NodeTestCase[] }; status: string }> => {
    const reaching = switchId === undefined ? undefined : reachingFilesOf(switchId);
    const { answer, rest: reachingTestFiles } = await tryPersistent(switchOf(trial, switchId, sharedSwitches), reaching);
    if (answer) return { runResult: answer.run as TrialRunResult & { tests?: NodeTestCase[] }, status: answer.status };
    if (!reachingTestFiles || controls.isKnownToFail(reachingTestFiles)) return settle({ trial }, mutantId, lane);
    const narrowed = await settle({ trial, reachingTestFiles }, mutantId, lane);
    if (narrowed.status === 'survived' || cutBySignal(options.signal, narrowed.runResult)) return narrowed;
    // The run ended with the first file that failed; the files after it had no part in the verdict.
    const started = new Set((narrowed.runResult as { files?: string[] }).files ?? []);
    const last = reachingTestFiles.findLastIndex(file => started.has(file));
    if (await controls.passes(last < 0 ? reachingTestFiles : reachingTestFiles.slice(0, last + 1))) return narrowed;
    return settle({ trial }, mutantId, lane);
  };

  const runTrial = async (...args: Parameters<typeof executeTrial>) => {
    const start = performance.now();
    const result = await executeTrial(...args);
    return { ...result, durationMs: Math.max(0, Math.round(performance.now() - start)) };
  };

  const inputByFile = new Map<string, Buffer>(targets.map((t) => [t.file, t.input]));
  const auditIgnores = options['audit-ignores'] === true;

  // 1. Evaluate focused comparison trials (boundaries + synthesized thresholds/margins).
  const focusedTrials: NodeTrialLike[] = focusedPrep.trials ?? [];
  const focusedPriorMatches: Array<{ id: number; sortKey: string; prior: PriorHit }> = [];
  if (options.skipKilledMap?.size) {
    for (const [index, trial] of focusedTrials.entries()) {
      const isAuditIgnore = trial.ignored !== undefined && auditIgnores;
      if (trial.ignored !== undefined || isAuditIgnore) continue;
      const file = trial.site.location.file;
      const srcBytes = inputByFile.get(file);
      const editOriginal = srcBytes && Array.isArray(trial.edit)
        ? srcBytes.subarray(trial.edit[0], trial.edit[1]).toString('utf8')
        : (trial.site.original ?? trial.site.operator);
      const prior = matchPriorKilled(options.skipKilledMap, {
        location: trial.site.location,
        edit: trial.edit,
        rule: trial.rule,
        operator: trial.site.operator,
        original: editOriginal,
        replacement: trial.replacement,
      });
      if (prior) {
        focusedPriorMatches.push({
          id: index,
          sortKey: candidateKey({ location: trial.site.location, edit: trial.edit, rule: trial.rule, replacement: trial.replacement }),
          prior,
        });
      }
    }
  }
  const sampledFocusedIndices = selectSampledPriorIds(focusedPriorMatches, options['sample-prior-killed'] ?? 0);
  const focusedPriorByIndex = new Map<number, PriorHit>();
  const sampledPriorKeys = new Set<string>();
  for (const entry of focusedPriorMatches) {
    if (!sampledFocusedIndices.has(entry.id)) {
      focusedPriorByIndex.set(entry.id, entry.prior);
    } else {
      const trial = focusedTrials[entry.id];
      const text = inputByFile.get(trial.site.location.file);
      const original = text ? text.subarray(trial.edit[0], trial.edit[1]).toString('utf8') : undefined;
      for (const key of priorKilledKeysForMutant({
        location: trial.site.location,
        edit: trial.edit,
        rule: trial.rule,
        operator: trial.site.operator,
        original,
        replacement: trial.replacement,
      })) {
        sampledPriorKeys.add(key);
      }
    }
  }

  const focusedVerdicts = new Map<number, Record<string, unknown>>();
  const focusedTasks: Array<{ index: number; trial: NodeTrialLike; cov: NodeCoverageInfo | null; switchId: string | undefined }> = [];
  for (const [index, trial] of focusedTrials.entries()) {
    const isAuditIgnore = trial.ignored !== undefined && auditIgnores;
    if (trial.ignored !== undefined && !isAuditIgnore) continue;
    const file = trial.site.location.file;
    if (!isAuditIgnore && !sampledFocusedIndices.has(index)) {
      const prior = focusedPriorByIndex.get(index);
      if (prior) {
        focusedVerdicts.set(index, { status: 'killed', evidence: 'prior-report', ...(prior.tests ? { tests: prior.tests } : {}) });
        continue;
      }
      const cached = options.checkpointStore?.get(checkpointKeyForTrial(trial));
      if (cached && !(mayMissHits(file) && cached.status === 'unreached')) {
        focusedVerdicts.set(index, { ...cached, [checkpointRestoredSymbol]: true });
        continue;
      }
    }
    const opAt = (trial.site.operatorEdit ?? trial.site.edit)![0];
    const switchId = trial.rule === trial.site.rule
      ? boundarySwitchByKey.get(`${file}:${trial.edit[0]}:${trial.replacement}`)
      : shiftSwitchByKey.get(`${file}:${opAt}`);
    const cov = switchId !== undefined ? coverageOf(switchId) : null;
    if (!mayMissHits(file) && cov && cov.hits === 0 && (trial.observation?.rows?.length ?? 0) === 0) {
      const entry = { status: 'unreached', evidence: 'coverage' };
      focusedVerdicts.set(index, entry);
      if (!isAuditIgnore) options.checkpointStore?.record(checkpointKeyForTrial(trial), entry);
      continue;
    }
    focusedTasks.push({ index, trial, cov, switchId });
  }

  // 2. Evaluate non-comparison built-in targeted/full mutants.
  const shardKeys = options.shardKeys;
  const inShard = (mutant: NodeMutant) => !shardKeys || shardKeys.has(candidateKey({
    location: mutant.location,
    rule: mutant.mutatorName,
    replacement: mutant.replacement,
  }));
  const focusedBoundaryKeys = new Set(
    focusedTrials
      .filter((t) => t.rule === t.site.rule)
      .map((t) => `${t.site.location.file}:${t.edit[0]}:${t.replacement}`),
  );
  const nonComparisonMutants = prepared.filter((m) =>
    !m.parametric &&
    inShard(m) &&
    !(m.operatorSwap && focusedBoundaryKeys.has(`${m.location.file}:${m.operatorSwap.join(':')}`)));

  const nonCompPriorMatches: Array<{ id: string; sortKey: string; prior: PriorHit }> = [];
  if (options.skipKilledMap?.size) {
    for (const mutant of nonComparisonMutants) {
      if (mutant.status === 'ignored' || mutant.auditIgnoreReason !== undefined) continue;
      const prior = matchPriorKilled(options.skipKilledMap, mutant);
      if (prior) {
        nonCompPriorMatches.push({
          id: mutant.id,
          sortKey: candidateKey({ location: mutant.location, rule: mutant.mutatorName, replacement: mutant.replacement }),
          prior,
        });
      }
    }
  }
  const remainingSampleBudget = Math.max(0, (Number(options['sample-prior-killed']) || 0) - sampledFocusedIndices.size);
  const sampledNonCompIds = selectSampledPriorIds(nonCompPriorMatches, remainingSampleBudget);
  const nonCompPriorById = new Map<string, PriorHit>();
  const sampledNonCompPriorById = new Map<string, PriorHit>();
  for (const entry of nonCompPriorMatches) {
    if (!sampledNonCompIds.has(entry.id)) nonCompPriorById.set(entry.id, entry.prior);
    else sampledNonCompPriorById.set(entry.id, entry.prior);
  }

  const nonCompResults = new Map<string, NodeMutant>();
  const nonCompTasks: Array<{ mutant: NodeMutant; cov: NodeCoverageInfo; isAuditIgnore: boolean }> = [];
  for (const mutant of nonComparisonMutants) {
    if (mutant.status === 'ignored') {
      nonCompResults.set(mutant.id, { ...mutant });
      continue;
    }
    const isAuditIgnore = mutant.auditIgnoreReason !== undefined;
    if (!isAuditIgnore && !sampledNonCompIds.has(mutant.id)) {
      const prior = nonCompPriorById.get(mutant.id);
      if (prior) {
        nonCompResults.set(mutant.id, { ...mutant, status: 'killed', evidence: 'prior-report', ...(prior.tests ? { tests: prior.tests } : {}) });
        continue;
      }
      const cached = options.checkpointStore?.get(checkpointKeyForTrial(mutant));
      if (cached && !(mayMissHits(mutant.location.file) && cached.status === 'unreached')) {
        const { diagnostic: _diag, ...outcome } = cached;
        nonCompResults.set(mutant.id, { ...mutant, ...outcome, evidence: outcome.evidence ?? 'checkpoint', _cachedDiagnostic: hasUntrackedChild ? undefined : cached.diagnostic, [checkpointRestoredSymbol]: true });
        continue;
      }
    }
    const cov = coverageOf(mutant.id);
    if (!mayMissHits(mutant.location.file) && cov.hits === 0) {
      if (isAuditIgnore) {
        nonCompResults.set(mutant.id, { ...mutant, status: 'ignored', statusReason: mutant.auditIgnoreReason, evidence: 'ignored', auditStatus: 'unreached' });
      } else {
        const result = { ...mutant, status: 'unreached', evidence: 'coverage' };
        nonCompResults.set(mutant.id, result);
        options.checkpointStore?.record(checkpointKeyForTrial(mutant), result);
      }
      continue;
    }
    nonCompTasks.push({ mutant, cov, isAuditIgnore });
  }

  const totalActive = focusedTasks.length + nonCompTasks.length;
  const switchIds = [...focusedTasks.map(task => task.switchId), ...nonCompTasks.map(task => task.mutant.id)];
  const ownProcess = persistent ? needsOwnProcess(observations) : undefined;
  const plans = switchIds.map(id => (id === undefined ? undefined : reachingFilesOf(id)));
  const isShared = (files: string[] | undefined): files is string[] => ownProcess !== undefined && files !== undefined && !files.some(file => ownProcess.has(file));
  const reachedMs = persistentTrialsMs(plans.filter(isShared), baseline.fileDurations) + reachedTrialsMs(plans.filter(files => !isShared(files)), {
    files: baseline.files, fileDurations: baseline.fileDurations, suiteMs, copyMs: Math.max(0, baselineMs - suiteMs),
  });
  const eta = formatInitialEta(baselineMs, totalActive, concurrency, reachedMs);
  options.onProgress?.(`Baseline passed (${baseline.tests.length} tests${formatBaselineElapsed(baselineMs)}). Running ${totalActive} reached trial(s)${eta}...`);
  let done = 0;

  // A survivor without recorded operands stands where the recording may have missed them.
  const undecidedSites = ((focusedPrep.subjects ?? []) as unknown as ScopeSubject[]).filter(({ file }) => undecided.has(file)).flatMap(({ sites }) => sites.map(site => site.id));
  const standingPrep = undecidedSites.length ? {
    ...focusedPrep,
    sitesWithoutReliableCoverage: new Set([...(focusedPrep.sitesWithoutReliableCoverage ?? []), ...undecidedSites]),
  } satisfies Parameters<typeof completeAnalysis>[0] : focusedPrep;
  const inputs = new Map(allSubjects.map(subject => [subject.file, subject.input]));
  const nonComparisonDiagnostic = (res: NodeMutant): DiagnosticRecord | undefined => {
    if (res.status !== 'survived') return undefined;
    const seen = buildNamedAgreement(agreement.get(res.id), passedTests);
    const gap = res._cachedDiagnostic ?? targetedGap(res, seen) ?? fullBuiltinGap(res, seen);
    if (gap && !(hasUntrackedChild && gap.kind === 'INPUT GAP')) return gap;
    if (profile === 'targeted' || (mayMissHits(res.location?.file) && (res.targeted || gap))) {
      return {
        kind: 'SURVIVED',
        site: res.id,
        location: res.location,
        rule: res.mutatorName ?? res.rule,
        ...(res.original !== undefined ? { expression: res.original } : {}),
        mutations: [{ rule: res.mutatorName ?? res.rule, edit: res.edit, replacement: res.replacement, evidence: res.evidence }],
      };
    }
  };

  const runFocused = async ({ index, trial, cov, switchId }: (typeof focusedTasks)[number], lane?: RewriteLane) => {
    if (options.signal?.aborted) return;
    const { runResult, status, durationMs } = await runTrial(trial, switchId, trial.site.id ?? '', lane);
    // A runner the signal stopped did not finish its tests; a trial that completed keeps its verdict.
    if (cutBySignal(options.signal, runResult)) return;
    const reachedTests = cov ? [...cov.covered].map(id => passedTests.get(id)).filter((t): t is NodeTestCase => Boolean(t)).map(testcase) : [];
    const entry = {
      durationMs, status,
      evidence: 'reexecuted',
      ...(runResult.statusReason ? { statusReason: runResult.statusReason } : {}),
      ...(status === 'killed' ? { tests: (runResult.tests ?? []).filter((t) => t.status === 'failed').map(testcase) } : {}),
      ...(reachedTests.length ? { reachedTests } : {}),
    };
    focusedVerdicts.set(index, entry);
    if (trial.ignored === undefined && options.checkpointStore) {
      const { result, gap } = focusedCheckpointOutcome(standingPrep, index, entry, root, inputs.get(trial.site.location.file));
      if (result.status !== 'unevaluated') options.checkpointStore.record(checkpointKeyForTrial(trial), result, gap ?? undefined);
    }
    done++;
    options.onProgress?.(`Mutants: ${done}/${totalActive} completed${formatTrialDetail(trial.site.location, status, durationMs)}${remainingEta(Date.now() - trialsStartedAt, done, totalActive)}`);
  };

  const runNonComparison = async ({ mutant, cov, isAuditIgnore }: (typeof nonCompTasks)[number], lane?: RewriteLane) => {
    if (options.signal?.aborted) {
      nonCompResults.set(mutant.id, {
        ...mutant,
        status: 'unevaluated',
        statusReason: `Interrupted by signal (${options.signal!.reason || 'SIGTERM'})`,
        evidence: 'reexecuted',
      });
      return;
    }
    const trial = { site: { location: mutant.location } as NodeTrialLike['site'], edit: mutant.edit, replacement: mutant.replacement, source: mutant.source };
    const { runResult, status, durationMs } = await runTrial(trial, mutant.id, mutant.id, lane);
    if (cutBySignal(options.signal, runResult)) {
      nonCompResults.set(mutant.id, {
        ...mutant,
        status: 'unevaluated',
        statusReason: `Interrupted by signal (${options.signal!.reason || 'SIGTERM'})`,
        evidence: 'reexecuted',
      });
      return;
    }
    const failedList = status === 'killed' ? (runResult.tests ?? []).filter((t) => t.status === 'failed').map(testcase) : undefined;
    if (isAuditIgnore) {
      nonCompResults.set(mutant.id, {
        ...mutant,
        durationMs,
        status: 'ignored',
        statusReason: mutant.auditIgnoreReason,
        evidence: 'ignored',
        auditStatus: status,
        ...(failedList ? { auditTests: failedList } : {}),
      });
    } else {
      const reachedTests = [...cov.covered].map(id => passedTests.get(id)).filter((t): t is NodeTestCase => Boolean(t)).map(testcase);
      const sampledPrior = sampledNonCompPriorById.get(mutant.id);
      const result = {
        ...mutant,
        durationMs, status,
        evidence: 'reexecuted',
        ...(runResult.statusReason ? { statusReason: String(runResult.statusReason) } : {}),
        ...(failedList ? { tests: failedList } : {}),
        ...(reachedTests.length ? { reachedTests } : {}),
        ...(sampledPrior ? { priorKilled: priorProvenance(sampledPrior) } : {}),
      };
      nonCompResults.set(mutant.id, result);
      if (status !== 'unevaluated') {
        const diag = nonComparisonDiagnostic(result);
        if (typeof diag?.inapplicable !== 'string') {
          options.checkpointStore?.record(checkpointKeyForTrial(mutant), result, diag);
        }
      }
    }
    done++;
    options.onProgress?.(`Mutants: ${done}/${totalActive} completed${formatTrialDetail(trial.site.location, status, durationMs)}${remainingEta(Date.now() - trialsStartedAt, done, totalActive)}`);
  };

  // One queue, so that no lane waits for the last comparison trial before the other edits start.
  const queue = [
    ...focusedTasks.map(task => (lane?: RewriteLane) => runFocused(task, lane)),
    ...nonCompTasks.map(task => (lane?: RewriteLane) => runNonComparison(task, lane)),
  ];
  const trialsStartedAt = Date.now();
  const remainingEta = createRemainingEta();
  const lanes: RewriteLane[] = [];
  const stopWorkers = () => { void persistent?.close(); };
  options.signal?.addEventListener('abort', stopWorkers, { once: true });
  try {
    await inParallel(queue, concurrency, (run, _, worker) =>
      run(options['after-failed-trial'] ? undefined : lanes[worker] ??= new RewriteLane()));
  } finally {
    options.signal?.removeEventListener('abort', stopWorkers);
    for (const lane of lanes) lane?.dispose();
    await persistent?.close();
  }
  const trialsMs = Date.now() - trialsStartedAt;

  const trialIndexMap = new Map(focusedTrials.map((t, i) => [t, i]));
  // The queue has already consulted and updated the checkpoint for every settled trial.
  const focusedPrepWithSampling = standingPrep.options
    ? { ...standingPrep, options: { ...standingPrep.options, checkpointStore: undefined, sampledPriorKeys } }
    : standingPrep;
  const completedFocused = (focusedPrepWithSampling.trials
    ? await completeAnalysis(focusedPrepWithSampling, (trial: NodeTrialLike) => focusedVerdicts.get(trialIndexMap.get(trial)!))
    : focusedPrepWithSampling.report) as { mutants?: NodeMutant[]; diagnostics?: DiagnosticRecord[]; evaluation?: string };

  const nonCompMutantsFinal: NodeMutant[] = [];
  const nonCompDiagnostics: DiagnosticRecord[] = [];
  for (const mutant of nonComparisonMutants) {
    const res = nonCompResults.get(mutant.id) ?? { ...mutant, status: 'unevaluated', statusReason: 'Not evaluated' };
    nonCompMutantsFinal.push(toReportedNonComparison(res, profile));
    const gap = nonComparisonDiagnostic(res);
    if (gap) nonCompDiagnostics.push(gap);
  }

  const mergedMutants = [...(completedFocused.mutants ?? []), ...nonCompMutantsFinal].sort(order);
  const mergedDiagnostics = suppressEnclosingDiagnostics(
    [...(completedFocused.diagnostics ?? []), ...nonCompDiagnostics],
    mergedMutants,
  );

  const loadedFileSet = new Set(normalized.flatMap((n) => n.loadedFiles ?? []));
  const unloadedFiles = hasUntrackedChild ? [] : instrumentedTargets.map((t) => t.file).filter((f) => !loadedFileSet.has(f) && !undecided.has(f));
  const interrupted = Boolean(options.signal?.aborted);
  const hasIncomplete = interrupted || completedFocused.evaluation === 'incomplete' ||
    mergedMutants.some((m) => m.status === 'error' || m.status === 'unevaluated' || m.auditStatus === 'error');

  const persistentStats = persistent?.stats();
  const isolatedReasons = persistentStats?.isolatedReasons ?? [];
  const nonDiagnosticCount = extraction.filter(entry => entry.path !== 'diagnostic').length;
  const finalReport = {
    schemaVersion: 1,
    runner: 'node',
    mutators: profile,
    operatorExecution: 'instrumented-baseline',
    // With a child, Worker or `vm` context that recorded nothing, a survivor may never have been reached: only a kill proves exercise.
    capabilities: { operandRecording: true, thresholdSynthesis: !hasUntrackedChild, reachability: !hasUntrackedChild && !undecided.size },
    instrumented: { status: 'passed' },
    extraction,
    baseline: { status: 'passed', tests: baseline.tests.length },
    evaluation: mergedMutants.length ? (hasIncomplete ? 'incomplete' : 'evaluated') : 'no_sites',
    ...(!mergedMutants.length && targets.length === 0 ? { noSitesReason: 'no-source-files' } : {}),
    ...(!mergedMutants.length && targets.length > 0 && nonDiagnosticCount > 0 ? { scannedFiles: nonDiagnosticCount } : {}),
    ...(interrupted ? { interrupted: true, unevaluatedCount: mergedMutants.filter((m) => m.status === 'unevaluated').length } : {}),
    ...(unloadedFiles.length ? { unloadedFiles } : {}),
    ...nodeSelection(options),
    ...(totalActive ? { trials: {
      workers: persistentStats?.workers ?? 0,
      inWorker,
      isolated,
      ...(isolated ? { fallbackReasons } : {}),
      ...(isolated && isolatedReasons.length ? { isolatedReasons } : {}),
    } } : {}),
    mutants: mergedMutants,
    diagnostics: mergedDiagnostics,
    timings: { baselineMs, trialsMs, totalMs: Date.now() - startedAt },
  };
  Object.defineProperty(finalReport, baselineRunSymbol, {
    value: { status: baseline.status, tests: baseline.tests, plain: false },
    enumerable: false,
    configurable: true,
  });
  return applyAfterFailedTrialTotals(finalReport, options);
}

import { createHash } from 'node:crypto';
function createHashDigest(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}
