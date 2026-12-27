import { isComparisonRecord, resolveVitestRecordingRoute, type RecordingOutcome } from './comparison-handoff.mjs';
import { needsProbePreload } from './probe.mjs';
import { hasUnevaluatedSurvivor, onlyUnstableVerdicts } from './cli-gate.mjs';
import { sanitizeText } from './config-schema.mjs';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { analyze, analyzeNodeAsync, baselineRunSymbol, collectComparisons, comparisonInputs, completeAnalysis, interruptedComparisonReport, planComparisons, type ComparisonPlan, prepareAnalysis, prepareAnalysisFromTrace, sourceTrialsAsync, verdict, type AnalysisOptions } from './analysis.mjs';
import type { AnalysisReport, ByteSpan, DiagnosticRecord, ExtractionRecord, MutantRecord, PriorKilledEntry, SourceLocation, TestCaseResult } from './types.mjs';
import { analyzeNodeInstrumentedAsync } from './node-test-instrumented.mjs';
import { isSampledPriorMutant, matchPriorKilled, priorKilledKeysForMutant, priorProvenance, sampledPriorKeysSymbol, selectSampledPriorIds } from './baseline.mjs';
import { checkpointKeyForTrial, checkpointRestoredSymbol, computeCampaignContextDetails, openCheckpoint, type CheckpointOutcome } from './checkpoint.mjs';
import { analyzeConventional, failedTestCountSymbol } from './conventional.mjs';
import { suppressEnclosingDiagnostics } from './enclosing-suppression.mjs';
import { comparisonRecordsToTrace } from './playwright-bridge.mjs';
import { analyzePlaywrightSession } from './playwright.mjs';
import { selectScope } from './scope.mjs';
import { computeShardSelection, noSitesHint } from './shard.mjs';
import { applyAfterFailedTrialTotals, ensureAfterFailedTrialTracker, mergeHookTrials, shareAfterFailedTrialTracker } from './standard-plan.mjs';
import { failedTests } from './vitest-reporter.mjs';
import { canonicalPath, inside } from './vitest.mjs';
import { shiftText, type RecordedValue, type ThresholdShift } from './value-threshold.mjs';

type AnyRecord = Record<string, unknown>;

interface OperatorMutant extends MutantRecord {
  site?: string;
  operator?: string;
  operatorSwap?: [number, string];
  operatorEdit?: ByteSpan;
  source?: { edit: ByteSpan; replacement: string };
  targeted?: { form?: string; [key: string]: unknown };
  tests?: TestCaseResult[];
  reachedTests?: TestCaseResult[];
  fallback?: unknown;
  warmServer?: boolean;
  uiDiffs?: unknown[];
  priorKilled?: unknown;
  auditStatus?: string;
  auditTests?: TestCaseResult[];
  ignored?: string;
  [key: symbol]: unknown;
}

interface OperatorDiagnostic extends DiagnosticRecord {
  site?: string;
  operator?: string;
  tests?: TestCaseResult[];
  verification?: { baselineWithWitness?: string; rewriteWithWitness?: string };
  requirement?: string;
  suggestedTestFile?: string;
}

interface OperatorTrial {
  site: OperatorMutant & { location: SourceLocation; rule?: string; operatorEdit?: ByteSpan; edit: ByteSpan };
  edit: ByteSpan;
  rule: string;
  replacement: string;
  adjustment?: number;
  threshold?: { meta: { threshold: number } };
  // The other value a threshold that is no integer moves to.
  moveTo?: RecordedValue;
  source?: unknown;
  ignored?: string;
}

interface ShiftExtra {
  file: string;
  line?: number;
  at: number;
  shift: ThresholdShift;
}

interface SessionExtraResult {
  durationMs?: number;
  extra: number;
  status: string;
  evidence?: string;
  tests?: TestCaseResult[];
  reachedTests?: TestCaseResult[];
  statusReason?: string;
  fallback?: unknown;
  warmServer?: boolean;
  uiDiffs?: unknown[];
  priorKilled?: unknown;
  auditStatus?: string;
  auditTests?: TestCaseResult[];
}

interface SessionReport extends Partial<AnalysisReport> {
  timings?: Record<string, number>;
  evaluation?: string;
  mutants: OperatorMutant[];
  diagnostics?: OperatorDiagnostic[];
  extras?: SessionExtraResult[];
  extraction?: ExtractionRecord[];
  interrupted?: boolean;
  sessionFailure?: { reason?: string; teardownOverran?: boolean; [key: string]: unknown };
  unloadedFiles?: string[];
  trials?: unknown;
  sourceApplication?: string;
  recordingUnavailableReason?: string;
  unsupportedSession?: boolean;
  unsupportedReason?: string;
  baselineSnapshot?: { status: string; tests: TestCaseResult[] };
  [key: symbol]: unknown;
}

interface PreparedSubject {
  file: string;
  input: Buffer;
  sites?: Array<OperatorMutant & { id: string; operator?: string; unobserved?: boolean; operatorEdit?: ByteSpan; edit: ByteSpan }>;
}

interface PreparedTraceRow {
  site?: string;
  identity?: { project?: string; file?: string; id?: string; name?: string };
  operands?: unknown[];
  [key: string]: unknown;
}

interface PlaywrightSpecEntry {
  file: string;
  line?: number;
  rule: string;
  operator?: string;
  witness?: string;
  witnessDirectory?: string;
  requirement?: string;
}

interface WitnessRunResult {
  status: string;
  witnessFile?: string;
  witnessName?: string;
  tests?: Array<TestCaseResult & { file?: string; name?: string }>;
}

type PriorKilledMap = Map<string, PriorKilledEntry>;

interface CheckpointStore {
  get: (key: string) => Record<string, unknown> | null | undefined;
  record: (key: string, mutant: CheckpointOutcome | null | undefined, diag?: DiagnosticRecord | undefined) => unknown;
  complete: () => void;
  summary: () => { reused: number; applied: number; recorded: number; [key: string]: unknown };
  invalidationReason?: string | null;
}

interface PreparedAnalysis {
  options?: {
    'audit-ignores'?: boolean;
    audit?: boolean;
    skipKilledMap?: PriorKilledMap;
    checkpointStore?: CheckpointStore;
    signal?: AbortSignal;
    sampledPriorKeys?: Set<string>;
    [key: string]: unknown;
  };
  subjects?: PreparedSubject[];
  trials?: OperatorTrial[];
  skips?: Set<number>;
  trace?: PreparedTraceRow[];
  baseline?: { status?: string; tests?: Array<TestCaseResult & { project?: string }> };
  report?: SessionReport;
  specification?: { playwright?: PlaywrightSpecEntry[] };
  attempt?: (opts: { isBaseline?: boolean; witness?: unknown; trial?: unknown }) => Promise<WitnessRunResult>;
  [key: string]: unknown;
}

interface TrialVerdict {
  durationMs?: number;
  status: string;
  evidence?: string;
  tests?: unknown[];
  reachedTests?: TestCaseResult[];
  statusReason?: string;
  fallback?: unknown;
  warmServer?: boolean;
  uiDiffs?: unknown[];
  priorKilled?: unknown;
  [key: symbol]: unknown;
}

interface OperatorRunDeps {
  analyze: (project: string, files: string[], options: AnyRecord) => Promise<SessionReport>;
  analyzeNodeAsync?: (project: string, files: string[], options: AnyRecord) => Promise<SessionReport>;
  analyzePlaywrightSession?: (project: string, files: string[], options: AnyRecord) => Promise<SessionReport>;
  prepareAnalysis: (project: string, files: string[], options: AnyRecord) => Promise<PreparedAnalysis>;
  prepareAnalysisFromTrace?: (project: string, files: string[], options: AnyRecord, input: AnyRecord) => PreparedAnalysis;
  completeAnalysis: (prepared: PreparedAnalysis, settled: (trial: OperatorTrial) => TrialVerdict | undefined) => Promise<SessionReport>;
  analyzeConventional: (project: string, files: string[], options: AnyRecord) => Promise<SessionReport>;
  runPlainTests?: (project: string, testFiles: string[], options: AnyRecord) => Promise<PlainRun>;
}

interface PlainRun {
  status: string;
  tests?: Array<TestCaseResult & { file?: string; name?: string }>;
}

const order = (a: OperatorMutant, b: OperatorMutant): number => a.location.file.localeCompare(b.location.file) || a.location.start - b.location.start ||
  b.location.end - a.location.end;

const sourceEditSymbol = Symbol.for('targeted-mutation-ts/source-edit');

function fromSession(mutant: OperatorMutant, profile: string): OperatorMutant {
  const { source, operatorSwap: _swap, ...reported } = mutant;
  const sourceEdit = source ?? mutant[sourceEditSymbol];
  const out: OperatorMutant = profile === 'full'
    ? {
      ...reported,
      rule: reported.rule ?? reported.mutatorName,
    }
    // A targeted edit replaces a whole expression, so the report keeps the text it replaced.
    : {
      site: reported.id,
      rule: reported.mutatorName,
      ...reported,
      mutatorName: undefined,
    };
  if (sourceEdit) Object.defineProperty(out, sourceEditSymbol, { value: sourceEdit, enumerable: false, configurable: true });
  return out;
}

const definitive = new Set(['killed', 'survived', 'timeout', 'unreached']);

// How far a threshold or tightening trial moves the right side of its comparison, or nothing for other trials.
function shiftOf(trial: OperatorTrial): ThresholdShift | undefined {
  if (trial.source || trial.rule === trial.site.rule) return undefined;
  if (trial.moveTo) return { to: trial.moveTo };
  const shift = trial.adjustment ?? (trial.rule === 'comparison-threshold/v1' && trial.threshold ? Number(trial.replacement) - trial.threshold.meta.threshold : undefined);
  return Number.isSafeInteger(shift) && shift !== 0 ? shift : undefined;
}
const shiftKey = (trial: OperatorTrial, shift: ThresholdShift): string => `${trial.site.location.file}:${(trial.site.operatorEdit ?? trial.site.edit)[0]}:${shiftText(shift)}`;

interface PriorCandidate {
  location: SourceLocation;
  edit: ByteSpan;
  rule: string;
  operator?: string;
  original?: string;
  replacement: string;
  [key: string]: unknown;
  [key: symbol]: unknown;
}

function trialPriorCandidate(trial: OperatorTrial, inputByFile: Map<string, Buffer> | null = null): PriorCandidate {
  const file = trial.site?.location?.file;
  const sourceBytes = file ? inputByFile?.get(file) : undefined;
  const original = sourceBytes && Array.isArray(trial.edit)
    ? sourceBytes.subarray(trial.edit[0], trial.edit[1]).toString('utf8')
    : (trial.site?.original ?? trial.site?.operator);
  return {
    location: trial.site.location,
    edit: trial.edit,
    rule: trial.rule,
    operator: trial.site.operator,
    original,
    replacement: trial.replacement,
  };
}

// The trials the session can run through a comparison's shift switch, without the ones a recorded run,
// prior report, or checkpoint already decided (except under audit modes that require fresh execution).
export function shiftTrials(prepared: PreparedAnalysis, { sampledPriorKeys = null, remainingSampleBudget = 0 }: { sampledPriorKeys?: Set<string> | null; remainingSampleBudget?: number } = {}): ShiftExtra[] {
  const listed = new Map<string, ShiftExtra>();
  const auditIgnores = prepared.options?.['audit-ignores'] === true;
  const isAuditReplay = prepared.options?.audit === true;
  const skipKilledMap = prepared.options?.skipKilledMap;
  const checkpointStore = prepared.options?.checkpointStore;
  const inputByFile = new Map<string, Buffer>((prepared.subjects ?? []).map((subject) => [subject.file, subject.input]));
  const priorDerivedMatches: Array<{ id: number; sortKey: string; candidate: PriorCandidate }> = [];
  if (!isAuditReplay && skipKilledMap?.size && remainingSampleBudget > 0) {
    for (const [index, trial] of (prepared.trials ?? []).entries()) {
      const isAuditIgnore = trial.ignored !== undefined && auditIgnores;
      if (trial.ignored !== undefined && !isAuditIgnore) continue;
      const shift = shiftOf(trial);
      if (shift === undefined || prepared.skips?.has(index)) continue;
      const candidate = trialPriorCandidate(trial, inputByFile);
      if (sampledPriorKeys && isSampledPriorMutant(sampledPriorKeys, candidate)) continue;
      if (matchPriorKilled(skipKilledMap, candidate)) {
        priorDerivedMatches.push({
          id: index,
          sortKey: `${trial.site.location.file}:${trial.edit[0]}:${trial.edit[1]}:${trial.rule}:${trial.replacement}`,
          candidate,
        });
      }
    }
    const picked = selectSampledPriorIds(priorDerivedMatches, remainingSampleBudget);
    if (sampledPriorKeys && picked.size) {
      for (const entry of priorDerivedMatches) {
        if (!picked.has(entry.id)) continue;
        for (const key of priorKilledKeysForMutant(entry.candidate)) sampledPriorKeys.add(key);
      }
    }
  }
  for (const [index, trial] of (prepared.trials ?? []).entries()) {
    const isAuditIgnore = trial.ignored !== undefined && auditIgnores;
    if (trial.ignored !== undefined && !isAuditIgnore) continue;
    const shift = shiftOf(trial);
    if (shift === undefined || prepared.skips?.has(index)) continue;
    if (!isAuditReplay && !isAuditIgnore) {
      const candidate = trialPriorCandidate(trial, inputByFile);
      const isSampled = isSampledPriorMutant(sampledPriorKeys, candidate);
      if (!isSampled && skipKilledMap?.size && matchPriorKilled(skipKilledMap, candidate)) continue;
      if (!isSampled && checkpointStore?.get(checkpointKeyForTrial(trial))) continue;
    }
    listed.set(shiftKey(trial, shift), {
      file: trial.site.location.file,
      ...(trial.site.location?.line !== undefined ? { line: trial.site.location.line } : {}),
      at: (trial.site.operatorEdit ?? trial.site.edit)[0],
      shift,
    });
  }
  return [...listed.values()];
}

// A comparison boundary is the same edit in both parts, so the session's run of it answers the focused trial.
// A threshold or tightening trial is answered by the extra trial the session ran for the same comparison and shift.
function sessionVerdicts(session: SessionReport, extras: ShiftExtra[] = [], { trustUnreached = false, keepUnstable = false }: { trustUnreached?: boolean; keepUnstable?: boolean } = {}): (trial: OperatorTrial) => TrialVerdict | undefined {
  const effectiveStatus = (mutant: OperatorMutant | SessionExtraResult): string =>
    (mutant.status === 'ignored' && mutant.auditStatus ? mutant.auditStatus : mutant.status);
  const effectiveTests = (mutant: OperatorMutant | SessionExtraResult): TestCaseResult[] | undefined =>
    (mutant.status === 'ignored' && mutant.auditTests ? mutant.auditTests : mutant.tests);
  // A Playwright session ends as `unstable` when the tests fail without the edit too. One more run with the edit would
  // fail for the same outside reason and read as a kill, so that answer stands.
  const answers = (status: string) => definitive.has(status) || (keepUnstable && status === 'unstable');
  const shifted = new Map<string, SessionExtraResult | undefined>(extras.map((extra, index) => [`${extra.file}:${extra.at}:${shiftText(extra.shift)}`,
    (session.extras ?? []).find((result) => result.extra === index)]));
  const swaps = new Map<string, OperatorMutant>(session.mutants.filter((mutant) => mutant.operatorSwap && answers(effectiveStatus(mutant)))
    .map((mutant) => [`${mutant.location.file}:${mutant.operatorSwap!.join(':')}`, mutant]));
  return (trial) => {
    const shift = shiftOf(trial);
    const mutant: OperatorMutant | SessionExtraResult | undefined = shift !== undefined ? shifted.get(shiftKey(trial, shift))
      : trial.rule !== trial.site.rule || trial.source ? undefined
        : swaps.get(`${trial.site.location.file}:${trial.edit[0]}:${trial.replacement}`);
    const status = mutant ? effectiveStatus(mutant) : undefined;
    if (!mutant || !status || !answers(status)) return undefined;
    const keepUnreached = trustUnreached && status === 'unreached' && mutant.evidence === 'coverage';
    // The focused analysis decides between unreached and survived from its own recorded comparisons,
    // unless a soundness-gated Playwright session already proved the edit was unreached by coverage.
    return {
      status: status === 'unreached' && !keepUnreached ? 'survived' : status,
      ...(keepUnreached ? { evidence: 'coverage' } : {}),
      tests: effectiveTests(mutant),
      ...(mutant.reachedTests?.length ? { reachedTests: mutant.reachedTests } : {}),
      ...(mutant.statusReason ? { statusReason: mutant.statusReason } : {}),
      ...(mutant.durationMs !== undefined ? { durationMs: mutant.durationMs } : {}),
      ...(mutant.fallback ? { fallback: mutant.fallback } : {}),
      ...(mutant.warmServer === true && status === 'survived' ? { warmServer: true } : {}),
      ...(mutant.uiDiffs?.length ? { uiDiffs: mutant.uiDiffs } : {}),
      ...(mutant.priorKilled ? { priorKilled: mutant.priorKilled } : {}),
    };
  };
}

function carryBaseline<T extends object>(target: T, source: object | null | undefined): T {
  const src = source as Record<symbol, unknown> | null | undefined;
  if (src?.[baselineRunSymbol]) {
    Object.defineProperty(target, baselineRunSymbol, { value: src[baselineRunSymbol], enumerable: false, configurable: true });
  }
  return target;
}
// Options the session takes over from the campaign as they are. An option is passed only when it is set, by the
// test its kind calls for, so that the session sees its own defaults for the rest.
const SESSION_OPTIONS_WHEN_TRUTHY = [
  'after-failed-trial', 'onHookWarning', 'audit-ignores', 'skipKilledMap', 'emptyScope', 'shardKeys', 'shardBoundaryKeys', 'derivedShardKeys', 'checkpointStore', 'exclude-rule',
  'type-check', 'tsconfig', 'onTypeCheckWarning', 'onProgress', 'reusableCopy',
];
const SESSION_OPTIONS_WHEN_DEFINED = ['sample-prior-killed', 'baseline-timeout', 'baseline-workers', 'progressIntervalMs'];
const SESSION_OPTIONS_WHEN_NOT_EMPTY = ['copy-include', 'exclude', 'testSpecs', 'project'];

export function sessionPassThrough(options: AnyRecord): AnyRecord {
  const passed: AnyRecord = {};
  for (const name of SESSION_OPTIONS_WHEN_TRUTHY) if (options[name]) passed[name] = options[name];
  for (const name of SESSION_OPTIONS_WHEN_DEFINED) if (options[name] !== undefined) passed[name] = options[name];
  for (const name of SESSION_OPTIONS_WHEN_NOT_EMPTY) {
    const value = name === 'project' ? options.project ?? options.testProjects : options[name];
    if (Array.isArray(value) && value.length) passed[name] = value;
  }
  return shareAfterFailedTrialTracker(options, passed);
}

interface BesideSessionResult {
  prepared: PreparedAnalysis;
  ended: SessionReport | null;
  stopped?: boolean;
  extras: ShiftExtra[];
  derivedSampledPriorKeys: Set<string>;
  report?: SessionReport;
  error?: unknown;
}

// Starts the session, prepares the focused analysis while it runs (or first, with --concurrency 1), and waits for both.
// `ended` holds the focused report when that analysis finished in its preparation.
async function besideSession(project: string, files: string[], options: AnyRecord, run: OperatorRunDeps, profile: string, stopsSession: (report: SessionReport) => boolean): Promise<BesideSessionResult> {
  const signal = options.signal as AbortSignal | undefined;
  const stop = new AbortController();
  const onOuterAbort = () => stop.abort(signal?.reason);
  if (signal?.aborted) stop.abort(signal.reason);
  else signal?.addEventListener('abort', onOuterAbort, { once: true });
  let listExtras!: (value: ShiftExtra[]) => void;
  const extras = new Promise<ShiftExtra[]>(resolveList => { listExtras = resolveList; });
  let resolveStaticSampled!: (value: number) => void;
  const staticSampledPromise = new Promise<number>(res => { resolveStaticSampled = res; });
  const prepare = () => run.prepareAnalysis(project, files, shareAfterFailedTrialTracker(options, { ...options, mutators: undefined, traceIsBaseline: true }));
  // With --concurrency 1 nothing runs beside anything else: the recording run (the focused baseline) ends before
  // the session starts, so suites that bind fixed ports or shared resources never meet themselves.
  const serial = options.concurrency === 1;
  let prepared!: PreparedAnalysis;
  if (serial) {
    try {
      prepared = await prepare();
    } catch (error) {
      signal?.removeEventListener('abort', onOuterAbort);
      throw error;
    }
    if (!prepared.trials && (signal?.aborted || (prepared.report && stopsSession(prepared.report)))) {
      signal?.removeEventListener('abort', onOuterAbort);
      return { prepared, ended: prepared.report ?? null, stopped: true, extras: [], derivedSampledPriorKeys: new Set<string>() };
    }
  }
  const started = run.analyzeConventional(project, files, shareAfterFailedTrialTracker(options, {
    mutators: profile, lines: options.lines, since: options.since, config: options.config, test: options.test,
    'copy-exclude': options['copy-exclude'], dialect: options.dialect, 'isolated-trials': options['isolated-trials'],
    concurrency: options.concurrency, 'verify-trials': options['verify-trials'], timeout: options.timeout, signal: stop.signal, extras,
    ...sessionPassThrough(options),
    ...(options.comparisonPlan ? { comparisonTargets: (options.comparisonPlan as ComparisonPlan).targets } : {}),
    ...(options['sample-prior-killed'] !== undefined ? { onStaticSampled: (count: number) => resolveStaticSampled(count) } : {}),
  })).then((report) => ({ report }), (error: unknown) => ({ error })).finally(() => {
    signal?.removeEventListener('abort', onOuterAbort);
  });
  if (!serial) {
    try {
      prepared = await prepare();
    } catch (error) {
      listExtras([]);
      stop.abort();
      await started;
      throw error;
    }
  }
  // Without planned trials the focused analysis ended in its preparation.
  const ended = prepared.trials ? null : (prepared.report ?? null);
  const derivedSampledPriorKeys = new Set<string>();
  const sampleTarget = Number(options['sample-prior-killed']) || 0;
  let staticSampledCount = 0;
  if (sampleTarget > 0) {
    // Wait briefly for conventional session preparation (or session completion if mocked without callback).
    staticSampledCount = await Promise.race([
      staticSampledPromise,
      started.then(() => 0),
    ]);
  }
  const listed = shiftTrials(prepared, {
    sampledPriorKeys: derivedSampledPriorKeys,
    remainingSampleBudget: Math.max(0, sampleTarget - staticSampledCount),
  });
  listExtras(listed);
  if (ended && stopsSession(ended)) {
    stop.abort();
    const outcome = await started;
    return { prepared, ended, stopped: true, extras: listed, derivedSampledPriorKeys, ...outcome };
  }
  return { prepared, ended, extras: listed, derivedSampledPriorKeys, ...await started };
}

type RecordingRoute = { route: 'session' | 'separate'; reason?: string };

function readSessionTrace(outcome: Extract<RecordingOutcome, { status: 'recorded' }>, plan: ComparisonPlan) {
  try {
    const tests = outcome.tests as Array<TestCaseResult & { id: string }>;
    const passed = new Map(tests.filter(test => test.status === 'passed').map(test => [test.id, test]));
    if (!passed.size || !outcome.files.length || new Set(outcome.files).size !== outcome.files.length) return null;
    const records = outcome.files.map(file => JSON.parse(readFileSync(file, 'utf8')));
    if (!records.every(isComparisonRecord)) return null;
    const { rows, overflowSites } = comparisonRecordsToTrace(records, passed, plan.subjects);
    return {
      subjects: plan.subjects, extraction: plan.extraction, baseline: { status: 'passed', tests },
      trace: rows, overflowSites, runtimeComparisonKeys: outcome.runtimeComparisonKeys, runtimeSwitchFiles: outcome.runtimeSwitchFiles,
    };
  } catch {
    return null;
  }
}

function reproducedBaseline(session: SessionReport, plain: { status: string; tests?: unknown[] }) {
  const failed = failedTests(plain as Parameters<typeof failedTests>[0]);
  if (!failed.length && !['failed', 'timeout'].includes(plain.status)) return null;
  return { ...session.baseline!, status: 'failed', ...(failed.length ? { failedTests: failed } : {}) };
}

async function recordedSession(project: string, files: string[], options: AnyRecord, run: OperatorRunDeps, profile: string,
  stopsSession: (report: SessionReport) => boolean, route: RecordingRoute): Promise<BesideSessionResult> {
  const signal = options.signal as AbortSignal | undefined;
  const focused = shareAfterFailedTrialTracker(options, { ...options, runner: 'vitest', mutators: undefined, traceIsBaseline: true });
  const plan = options.comparisonPlan as ComparisonPlan;
  const sessionAbort = new AbortController();
  const sessionSignal = signal ? AbortSignal.any([signal, sessionAbort.signal]) : sessionAbort.signal;
  let failure: { error: unknown } | undefined;
  const prepare = async (stop?: AbortSignal) => {
    // The attempt retained by completeAnalysis must survive normal session teardown.
    const pending = new AbortController();
    const cancel = () => pending.abort(stop?.reason);
    stop?.addEventListener('abort', cancel, { once: true });
    try {
      return await run.prepareAnalysis(project, files, shareAfterFailedTrialTracker(options, {
        ...focused, signal: signal ? AbortSignal.any([signal, pending.signal]) : pending.signal,
      }));
    } catch (error) {
      failure = { error };
      sessionAbort.abort();
      throw error;
    } finally {
      stop?.removeEventListener('abort', cancel);
    }
  };
  const separate = (reason: string) => {
    Object.assign(route, { route: 'separate', reason });
    return besideSession(project, files, options, run, profile, stopsSession);
  };
  const derivedSampledPriorKeys = new Set<string>();
  let extras: ShiftExtra[] = [];
  const stopped = (report: SessionReport): BesideSessionResult => ({
    prepared: { report }, ended: report, stopped: true, extras, derivedSampledPriorKeys,
  });
  const interrupted = () => stopped(interruptedComparisonReport(plan, focused));
  if (signal?.aborted) return interrupted();
  if (!plan.keys.length) return separate('no-comparisons');
  if (options.deterministic) return separate('deterministic');
  if (plan.targets.some(target => needsProbePreload(plan.root, target.file, target.input))) return separate('commonjs');
  let prepared: PreparedAnalysis | undefined;
  let recordingCancelled = false;
  let staticSampled = 0;
  const list = (analysis: PreparedAnalysis) => shiftTrials(analysis, {
    sampledPriorKeys: derivedSampledPriorKeys,
    remainingSampleBudget: Math.max(0, Number(options['sample-prior-killed'] ?? 0) - staticSampled),
  });
  let session = await run.analyzeConventional(project, files, shareAfterFailedTrialTracker(options, {
    ...options, signal: sessionSignal, mutators: profile, comparisonTargets: plan.targets, comparisonKeys: plan.keys,
    onStaticSampled(count: number) { staticSampled = count; },
    async onBaselineRecorded(outcome: RecordingOutcome, stop: AbortSignal) {
      if (stop.aborted || signal?.aborted) throw new Error('Planning interrupted');
      if (outcome.status === 'recorded') {
        for (const key of outcome.sampledPriorKeys ?? []) derivedSampledPriorKeys.add(key);
        staticSampled = outcome.sampledPriorCount ?? staticSampled;
      }
      const trace = outcome.status === 'recorded' ? readSessionTrace(outcome, plan) : null;
      if (trace) {
        prepared = (run.prepareAnalysisFromTrace ?? prepareAnalysisFromTrace)(project, files, focused, trace);
      } else {
        Object.assign(route, { route: 'separate', reason: outcome.status === 'unavailable' ? outcome.reason : 'payload-failed' });
        if (options.concurrency === 1) return [];
        prepared = await prepare(stop);
        if (stop.aborted && !signal?.aborted) {
          recordingCancelled = true;
          prepared = undefined;
          throw new Error('Planning interrupted');
        }
        if (!prepared.trials && prepared.report && stopsSession(prepared.report)) sessionAbort.abort();
      }
      extras = list(prepared);
      if (stop.aborted || signal?.aborted) throw new Error('Planning interrupted');
      return extras;
    },
  }));
  if (failure) throw failure.error;
  if (recordingCancelled && !signal?.aborted) {
    session = { ...session };
    delete session.interrupted;
  }
  const interruptedSession = (): BesideSessionResult => {
    const ended = interruptedComparisonReport(plan, { ...focused, signal: signal?.aborted ? signal : AbortSignal.abort('SIGTERM') });
    return { prepared: { report: ended }, ended, extras, derivedSampledPriorKeys, report: { ...session, evaluation: 'incomplete' } };
  };
  if (!prepared?.trials && (signal?.aborted || (session.interrupted && !sessionAbort.signal.aborted))) return interruptedSession();
  if (session.recordingUnavailableReason) return separate(session.recordingUnavailableReason);
  if (session.unsupportedSession) return { prepared: { report: session }, ended: null, extras, derivedSampledPriorKeys, report: session };
  if (session.evaluation === 'baseline_error') {
    if (session.baseline?.status === 'timeout') return separate('baseline-timeout');
    const suspects = suspectTestFiles(session);
    const plain = suspects.length
      ? await (run.runPlainTests ?? runPlainTests)(project, suspects, options)
      : await sourceTrialsAsync(plan.root, plan.subjects, focused)({ isBaseline: true });
    if (signal?.aborted) return interruptedSession();
    const baseline = reproducedBaseline(session, plain);
    if (!baseline) return separate('baseline-not-reproduced');
    return stopped({ ...session, baseline, extraction: plan.extraction, operatorExecution: 'session' });
  }
  if (!prepared) {
    if (route.route === 'session') Object.assign(route, { route: 'separate', reason: 'session-ended' });
    prepared = await prepare();
    // The session has closed. Reserve sampled prior keys, but no shifts can be sent now.
    list(prepared);
  }
  const ended = prepared.trials ? null : prepared.report ?? null;
  return { prepared, ended, stopped: !!ended && stopsSession(ended), extras, derivedSampledPriorKeys, report: session };
}

const RELATIONAL_COMPLEMENT: Record<string, string> = { '<': '>=', '<=': '>', '>': '<=', '>=': '<' };

function relationalComplementDiagnostics(prepared: PreparedAnalysis, profile: string, sessionMutants: OperatorMutant[], existingDiagnostics: OperatorDiagnostic[]): OperatorDiagnostic[] {
  if (profile !== 'full' || !prepared?.subjects?.length || !Array.isArray(prepared?.trace)) return [];
  const passedTestsByIdentity = new Map<string, TestCaseResult & { project?: string }>(
    (prepared.baseline?.tests ?? [])
      .filter((test) => test.status === 'passed')
      .map((test) => [JSON.stringify([test.project ?? '', test.file ?? '', test.id ?? test.name ?? '']), test]),
  );
  const siteBySwapKey = new Map<string, NonNullable<PreparedSubject['sites']>[number]>();
  for (const subject of prepared.subjects) {
    for (const site of subject.sites ?? []) {
      const comp = site.operator ? RELATIONAL_COMPLEMENT[site.operator] : undefined;
      if (!comp || site.unobserved) continue;
      const opAt = (site.operatorEdit ?? site.edit)[0];
      siteBySwapKey.set(`${subject.file}:${opAt}:${comp}`, site);
    }
  }
  if (!siteBySwapKey.size) return [];
  const rowsBySite = new Map<string, PreparedTraceRow[]>();
  for (const row of prepared.trace) {
    if (typeof row?.site === 'string' && row.identity && Array.isArray(row.operands) &&
        row.operands.length === 2 && row.operands.every(Number.isSafeInteger)) {
      let list = rowsBySite.get(row.site);
      if (!list) rowsBySite.set(row.site, list = []);
      list.push(row);
    }
  }
  const existingSites = new Set(existingDiagnostics.map(gap => gap.site));
  const out: OperatorDiagnostic[] = [];
  for (const mutant of sessionMutants ?? []) {
    if (mutant.status !== 'survived' || mutant.mutatorName !== 'EqualityOperator' || !mutant.operatorSwap || existingSites.has(mutant.id)) {
      continue;
    }
    const site = siteBySwapKey.get(`${mutant.location.file}:${mutant.operatorSwap[0]}:${mutant.operatorSwap[1]}`);
    if (!site) continue;
    const rows = rowsBySite.get(site.id);
    if (!rows?.length) continue;
    const testsMap = new Map<string, TestCaseResult>();
    let examplePair: unknown[] | null = null;
    for (const row of rows) {
      const idKey = JSON.stringify([row.identity!.project ?? '', row.identity!.file ?? '', row.identity!.id ?? row.identity!.name ?? '']);
      const matchedTest = passedTestsByIdentity.get(idKey);
      if (!matchedTest) continue;
      if (!examplePair) examplePair = row.operands!;
      if (!testsMap.has(idKey)) {
        testsMap.set(idKey, {
          ...(matchedTest.id !== undefined ? { id: matchedTest.id } : {}),
          project: matchedTest.project,
          file: matchedTest.file,
          name: matchedTest.name,
          status: matchedTest.status,
        });
      }
    }
    if (!testsMap.size) continue;
    existingSites.add(mutant.id);
    out.push({
      kind: 'ASSERTION GAP',
      site: mutant.id,
      location: mutant.location,
      rule: mutant.mutatorName,
      operator: site.operator,
      tests: [...testsMap.values()],
      ...(examplePair ? { example: { operands: [String(examplePair[0]), String(examplePair[1])] } } : {}),
      mutations: [{
        rule: mutant.mutatorName,
        edit: mutant.edit,
        replacement: mutant.replacement,
        evidence: mutant.evidence ?? 'reexecuted',
        ...(mutant.original !== undefined ? { original: mutant.original } : {}),
      }],
    });
  }
  return out;
}

// `afterFailedRun(status, mutantId)` is told of every witness run that did not pass, so the caller can run the
// `--after-failed-trial` hook before the next run.
export async function attachPlaywrightSpecWitnesses(
  prepared: PreparedAnalysis,
  diagnostics: OperatorDiagnostic[],
  allMutants: OperatorMutant[],
  afterFailedRun: (status: string, mutantId: string) => unknown = () => {},
): Promise<{ diagnostics: OperatorDiagnostic[]; plainBaseline: WitnessRunResult | null }> {
  const pwSpecs = prepared?.specification?.playwright;
  if (!Array.isArray(pwSpecs) || !pwSpecs.length || !prepared?.attempt) return { diagnostics, plainBaseline: null };

  let plainBaseline: WitnessRunResult | null = null;
  const signal = prepared.options?.signal;
  const ensurePlainBaseline = async (): Promise<WitnessRunResult | null> => {
    if (!plainBaseline && !signal?.aborted) plainBaseline = await prepared.attempt!({ isBaseline: true });
    return plainBaseline;
  };

  // Ensure surviving mutants matched by `specification.playwright` that lacked an operand-level diagnostic
  // (for example non-integer comparisons or a sibling threshold edit at the same site) still receive a `SURVIVED` witness diagnostic entry.
  const editKeyOf = (site: unknown, rule: unknown, edit: unknown, replacement: unknown): string =>
    `${site ?? ''}|${rule ?? ''}|${Array.isArray(edit) ? `${edit[0]}:${edit[1]}` : ''}|${replacement ?? ''}`;
  const diagnosedEdits = new Set<string>();
  for (const gap of diagnostics) {
    if (Array.isArray(gap.mutations) && gap.mutations.length) {
      for (const m of gap.mutations) {
        diagnosedEdits.add(editKeyOf(gap.site, m.rule ?? gap.rule, m.edit, m.replacement));
      }
    } else {
      diagnosedEdits.add(editKeyOf(gap.site, gap.rule, undefined, undefined));
    }
  }
  const seededDiagnostics = [...diagnostics];
  for (const mutant of allMutants) {
    const key = mutant.site ?? mutant.id;
    const rule = mutant.rule ?? mutant.mutatorName;
    const editKey = editKeyOf(key, rule, mutant.edit, mutant.replacement);
    if (mutant.status !== 'survived' || diagnosedEdits.has(editKey) || diagnosedEdits.has(editKeyOf(key, rule, undefined, undefined))) continue;
    const hasSpec = pwSpecs.some(entry =>
      entry.file === mutant.location?.file &&
      (entry.line === undefined || entry.line === mutant.location?.line) &&
      entry.rule === rule &&
      (entry.operator === undefined || mutant.operator === undefined || entry.operator === mutant.operator));
    if (hasSpec) {
      diagnosedEdits.add(editKey);
      seededDiagnostics.push({
        kind: 'SURVIVED',
        site: key,
        location: mutant.location,
        rule,
        ...(mutant.operator ? { operator: mutant.operator } : {}),
        mutations: [{ rule, edit: mutant.edit, replacement: mutant.replacement, ...(mutant.source ? { source: mutant.source } : {}), evidence: mutant.evidence ?? 'reexecuted' }],
      });
    }
  }

  const verify = async (gap: OperatorDiagnostic): Promise<OperatorDiagnostic> => {
    const candidates = (Array.isArray(gap.mutations) && gap.mutations.length)
      ? gap.mutations
      : [{ rule: gap.rule, edit: undefined, replacement: undefined }];
    let matchedSpec: PlaywrightSpecEntry | null = null;
    let matchedMutation: NonNullable<OperatorDiagnostic['mutations']>[number] | null = null;
    let matchedMutant: OperatorMutant | undefined;
    for (const candidate of candidates) {
      const cRule = candidate.rule ?? gap.rule;
      const mutant = allMutants.find(m =>
        (m.site ?? m.id) === gap.site &&
        (!cRule || (m.rule ?? m.mutatorName) === cRule) &&
        (!candidate.edit || (Array.isArray(m.edit) && Array.isArray(candidate.edit) && m.edit[0] === candidate.edit[0] && m.edit[1] === candidate.edit[1])) &&
        (candidate.replacement === undefined || m.replacement === candidate.replacement),
      ) ?? allMutants.find(m =>
        (m.site ?? m.id) === gap.site &&
        (!cRule || (m.rule ?? m.mutatorName) === cRule),
      );
      const rule = cRule ?? mutant?.rule ?? mutant?.mutatorName;
      // A targeted `ignored-operand/v1` gap names its `||`/`&&`/`??` as `logicalOperator`, and session mutants carry no
      // `operator`, so both are needed to recognise the source-rewrite rule `jsx-disabled-drop-left/v1`.
      const operator = gap.operator ?? gap.logicalOperator ?? mutant?.operator;
      const match = pwSpecs.find(entry => {
        if (entry.file !== gap.location?.file) return false;
        if (entry.line !== undefined && entry.line !== gap.location?.line) return false;
        if (entry.rule === rule) {
          return entry.operator === undefined || operator === undefined || entry.operator === operator;
        }
        const repText = String(candidate.replacement ?? mutant?.replacement ?? '');
        const isOrLeftDrop = operator === '||' &&
          (mutant?.targeted?.form === 'left' || Array.isArray(gap.leftSpan) || (repText.startsWith('(') && repText.includes(',') && !repText.includes('||')));
        return entry.rule === 'jsx-disabled-drop-left/v1' &&
          rule === 'ignored-operand/v1' &&
          entry.operator === '||' &&
          isOrLeftDrop;
      });
      if (match?.witness && typeof match.requirement === 'string') {
        matchedSpec = match;
        matchedMutation = candidate;
        matchedMutant = mutant;
        break;
      }
    }
    if (!matchedSpec) return gap;
    const match = matchedSpec;
    const mutant = matchedMutant;

    const unconfirmed: OperatorDiagnostic = {
      ...gap,
      requirement: match.requirement,
      suggestedTestFile: match.witness,
      verification: { baselineWithWitness: 'unconfirmed', rewriteWithWitness: 'unconfirmed' },
    };
    const base = await ensurePlainBaseline();
    const passedTest = base?.tests?.find((t) => t.status === 'passed');
    if (signal?.aborted || base?.status !== 'passed' || !passedTest || !passedTest.file) return unconfirmed;

    const witnessMutantId = mutant?.id ?? gap.site ?? '';
    const witness = {
      content: match.witness,
      name: 'tmt-witness-' + randomUUID() + '.spec.ts',
      directory: match.witnessDirectory ?? dirname(passedTest.file),
      mutantId: witnessMutantId,
      rawHookReason: true,
    };
    const edit = matchedMutation?.edit ?? mutant?.edit;
    const replacement = matchedMutation?.replacement ?? mutant?.replacement;
    const sourceEdit = matchedMutation?.source ?? mutant?.source;
    const trial = {
      site: { id: witnessMutantId, location: gap.location },
      edit,
      replacement,
      ...(sourceEdit ? { source: sourceEdit } : {}),
    };
    const origRun = await prepared.attempt!({ witness });
    if (!signal?.aborted && origRun.status !== 'passed') await afterFailedRun(origRun.status, witnessMutantId);
    if (signal?.aborted) return unconfirmed;
    const mutRun = await prepared.attempt!({ witness, trial });
    if (!signal?.aborted && mutRun.status !== 'passed') await afterFailedRun(mutRun.status, witnessMutantId);
    const isWitness = (t: TestCaseResult & { file?: string; name?: string }): boolean =>
      t.file === origRun.witnessFile && (!origRun.witnessName || t.name === origRun.witnessName);
    const checkWitness = (run: WitnessRunResult): Array<TestCaseResult & { file?: string; name?: string }> => {
      const wit = run.tests?.filter(isWitness);
      const orig = run.tests?.filter((t) => !isWitness(t));
      if (!wit?.length || orig?.some((t) => !['passed', 'skipped'].includes(t.status)) ||
          verdict({ status: 'passed', tests: orig }, base) !== 'survived') return [];
      return wit;
    };
    const passed = checkWitness(origRun);
    const failed = checkWitness(mutRun);
    const baselineAccepted = origRun.status === 'passed' && passed.length > 0 && passed.every((t) => t.status === 'passed');
    const matching = baselineAccepted && mutRun.status === 'failed' && failed.length === passed.length &&
      failed.some((t) => t.status === 'failed') &&
      verdict({ status: 'failed', tests: failed }, { tests: passed }) === 'killed';
    return {
      ...gap,
      requirement: match.requirement,
      suggestedTestFile: match.witness,
      verification: {
        baselineWithWitness: baselineAccepted ? 'passed' : 'unconfirmed',
        rewriteWithWitness: matching ? 'failed' : 'unconfirmed',
      },
    };
  };
  // Each witness owns the same managed server port. Finish its reset before starting the next one.
  const out: OperatorDiagnostic[] = [];
  for (const gap of seededDiagnostics) out.push(await verify(gap));
  return { diagnostics: out, plainBaseline };
}

interface BaselineRecordedEvent {
  sampledPriorKeys?: Set<string>;
  sampledPriorCount?: number;
  baseline: { status: string; tests: Array<TestCaseResult & { id?: string }> };
  deterministicStable?: unknown;
  comparisonRecords?: unknown[];
  runtimeComparisonKeys?: string[];
  runtimeSwitchFiles?: string[];
  serverStaticComparisonKeys?: unknown;
  deterministicCoverageByKey?: unknown;
}

// The test files with a failed test in the session's baseline that may fail in any run. A session that did not get as
// far as a test (unsupported version, configuration error, nothing collected) names none, and a test that Node refuses
// something inside a worker thread, where the session runs, is known to depend on it.
function suspectTestFiles(session: SessionReport): string[] {
  const failed = (session.baseline as { failedTests?: Array<{ file?: string; failures?: unknown[] }> } | undefined)?.failedTests ?? [];
  if (failed.some(test => (test.failures ?? []).some(failure => /is not supported in workers/i.test(String(failure))))) return [];
  return [...new Set(failed.flatMap(test => (test.file ? [test.file] : [])))];
}

// One run of the given Vitest files without any edit, in the pool the project configures.
function runPlainTests(project: string, testFiles: string[], options: AnyRecord): Promise<PlainRun> {
  const normalized = (file: string) => file.replaceAll('\\', '/');
  const selected = new Set(testFiles.map(normalized));
  const specs = options.testSpecs as Array<{ project?: string; file: string }> | undefined;
  return sourceTrialsAsync(canonicalPath(project), [], {
    ...options, test: testFiles, ...(specs ? { testSpecs: specs.filter(spec => selected.has(normalized(spec.file))) } : {}),
  } as AnalysisOptions)() as Promise<PlainRun>;
}

async function runPlaywrightTargetedSession(
  project: string,
  files: string[],
  runOptions: AnyRecord,
  run: OperatorRunDeps,
  profile: string,
  finalize: (report: SessionReport) => SessionReport,
): Promise<SessionReport> {
  const prepareFromTraceFn = run.prepareAnalysisFromTrace ?? prepareAnalysisFromTrace;
  const completeFn = run.completeAnalysis ?? completeAnalysis;
  const sessionFn = (run.analyzePlaywrightSession ?? analyzePlaywrightSession) as (project: string, files: string[], options: AnyRecord) => Promise<SessionReport>;

  let prepared: PreparedAnalysis | null = null;
  let extras: ShiftExtra[] = [];
  const sampledPriorKeys = new Set<string>();

  const session = await sessionFn(project, files, {
    ...runOptions,
    mutators: profile,
    onBaselineRecorded(baseEvent: BaselineRecordedEvent) {
      if (baseEvent.sampledPriorKeys) {
        for (const key of baseEvent.sampledPriorKeys) sampledPriorKeys.add(key);
      }
      const passedMap = new Map<string, TestCaseResult>(
        baseEvent.baseline.tests.filter((t) => t.status === 'passed' && t.id !== undefined).map((t): [string, TestCaseResult] => [t.id!, t]),
      );
      const probePrep = prepareFromTraceFn(project, files, runOptions, {
        baseline: baseEvent.baseline,
        trace: [],
        deterministicStable: baseEvent.deterministicStable,
      });
      const { rows, overflowSites } = comparisonRecordsToTrace(
        baseEvent.comparisonRecords ?? [],
        passedMap,
        probePrep.subjects ?? [],
      );
      prepared = prepareFromTraceFn(project, files, runOptions, {
        baseline: baseEvent.baseline,
        trace: rows,
        overflowSites,
        runtimeComparisonKeys: baseEvent.runtimeComparisonKeys,
        runtimeSwitchFiles: baseEvent.runtimeSwitchFiles,
        serverStaticComparisonKeys: baseEvent.serverStaticComparisonKeys,
        deterministicStable: baseEvent.deterministicStable,
        deterministicCoverageByKey: baseEvent.deterministicCoverageByKey,
      });
      const sampleTarget = Number(runOptions['sample-prior-killed']) || 0;
      const staticSampled = baseEvent.sampledPriorCount ?? (sampledPriorKeys.size > 0 ? 1 : 0);
      extras = shiftTrials(prepared!, {
        sampledPriorKeys,
        remainingSampleBudget: Math.max(0, sampleTarget - staticSampled),
      });
      return extras;
    },
  });

  if (session.evaluation === 'unsupported_session') {
    return { mutants: [], unsupportedSession: true, unsupportedReason: session.unsupportedReason };
  }
  if (session.evaluation === 'baseline_error') {
    return finalize({
      schemaVersion: 1,
      runner: 'playwright',
      mutators: profile,
      extraction: [],
      mutants: [],
      diagnostics: [],
      evaluation: 'baseline_error',
      baseline: session.baseline,
      timings: session.timings,
      ...(session.selection ? { selection: session.selection } : {}),
    });
  }
  if (session.evaluation === 'no_sites') {
    // The switch renderer skips some expressions (e.g. type assertions) that still have source edits.
    if (session.scannedFiles && collectComparisons(canonicalPath(project), files, { ...runOptions, mutators: undefined }).subjects.length) {
      return { mutants: [], unsupportedSession: true, unsupportedReason: 'comparison-without-runtime-switch' };
    }
    return finalize({ ...session, operatorExecution: 'session' });
  }

  let activePrepared: PreparedAnalysis = prepared ?? prepareFromTraceFn(project, files, runOptions, {
    baseline: session.baselineSnapshot ?? { status: 'passed', tests: [] },
    trace: [],
  });

  const sessionSampled = session[sampledPriorKeysSymbol] as Iterable<string> | undefined;
  if (sessionSampled) {
    for (const key of sessionSampled) sampledPriorKeys.add(key);
  }
  if (activePrepared?.options && sampledPriorKeys.size) {
    activePrepared = { ...activePrepared, options: { ...activePrepared.options, sampledPriorKeys } };
  }

  const baseSettled = sessionVerdicts(session, extras, { trustUnreached: session.sourceApplication !== 'unconfirmed', keepUnstable: true });
  const inputByFile = new Map<string, Buffer>((activePrepared.subjects ?? []).map((subject) => [subject.file, subject.input]));
  const skipKilledMap = runOptions.skipKilledMap as PriorKilledMap | undefined;
  const checkpointStore = runOptions.checkpointStore as CheckpointStore | undefined;
  const signal = runOptions.signal as AbortSignal | undefined;
  const settled = (trial: OperatorTrial): TrialVerdict | undefined => {
    const isAuditIgnore = trial.ignored !== undefined && runOptions['audit-ignores'] === true;
    const candidate = trialPriorCandidate(trial, inputByFile);
    const isSampled = isSampledPriorMutant(sampledPriorKeys, candidate);
    const prior = !runOptions.audit && !isAuditIgnore
      ? matchPriorKilled(skipKilledMap, candidate)
      : null;
    if (!runOptions.audit && !isAuditIgnore && !isSampled) {
      if (prior) return { status: 'killed', evidence: 'prior-report', ...(prior.tests ? { tests: prior.tests } : {}) };
      if (checkpointStore) {
        const hit = checkpointStore.get(checkpointKeyForTrial(trial));
        if (hit) return { ...hit, [checkpointRestoredSymbol]: true } as unknown as TrialVerdict;
      }
    }
    const verdictResult = baseSettled(trial);
    if (verdictResult && isSampled && prior && !verdictResult.priorKilled) {
      return { ...verdictResult, priorKilled: priorProvenance(prior) };
    }
    return verdictResult;
  };
  const completed: SessionReport = activePrepared.trials ? await completeFn(activePrepared, settled) : activePrepared.report!;
  if (checkpointStore) {
    for (const mutant of completed.mutants ?? []) {
      if (mutant.evidence === 'prior-report' || mutant.status === 'ignored' || mutant.status === 'unevaluated') continue;
      checkpointStore.record(checkpointKeyForTrial(mutant), mutant);
    }
  }
  const focused = carryBaseline({ ...completed, mutators: profile }, completed);
  const boundaries = new Set(focused.mutants.map((mutant: OperatorMutant) => `${mutant.location.file}:${mutant.edit![0]}:${mutant.replacement}`));
  const added = session.mutants.filter((mutant: OperatorMutant) => !(mutant.operatorSwap &&
    boundaries.has(`${mutant.location.file}:${mutant.operatorSwap.join(':')}`)));
  const mergedMutants = [...focused.mutants, ...added.map((mutant: OperatorMutant) => fromSession(mutant, profile))].sort(order);
  const combinedDiagnostics = [...(focused.diagnostics ?? []), ...(session.diagnostics ?? [])];
  const compDiags = relationalComplementDiagnostics(activePrepared, profile, session.mutants, combinedDiagnostics);
  const { diagnostics: mergedDiagnostics, plainBaseline } = await attachPlaywrightSpecWitnesses(
    activePrepared,
    suppressEnclosingDiagnostics([...combinedDiagnostics, ...compDiags], mergedMutants) as OperatorDiagnostic[],
    mergedMutants,
  );
  if (plainBaseline?.status === 'passed') {
    Object.defineProperty(focused, baselineRunSymbol, {
      value: { status: plainBaseline.status, tests: plainBaseline.tests, plain: true },
      enumerable: false,
      configurable: true,
    });
  }

  const interrupted = Boolean(session.interrupted || focused.interrupted || signal?.aborted);
  const unevaluatedCount = mergedMutants.filter(m => m.status === 'unevaluated').length;
  const mergedTrials = mergeHookTrials(session.trials, focused.trials);
  return carryBaseline(finalize({
    ...focused,
    runner: 'playwright',
    operatorExecution: 'session',
    timings: {
      ...focused.timings, ...session.timings,
      ...(focused.timings?.copyMs !== undefined ? { copyMs: focused.timings.copyMs + (session.timings?.copyMs ?? 0) } : {}),
      trialsMs: (focused.timings?.trialsMs ?? 0) + (session.timings?.trialsMs ?? 0),
    },
    ...(mergedTrials ? { trials: mergedTrials } : {}),
    ...(interrupted ? { interrupted: true, unevaluatedCount } : {}),
    ...(session.sessionFailure ? { sessionFailure: session.sessionFailure } : {}),
    ...(session.unloadedFiles?.length ? { unloadedFiles: session.unloadedFiles } : {}),
    baseline: session.baseline?.status === 'skipped' ? session.baseline : (focused.baseline ?? session.baseline),
    evaluation: interrupted || session.evaluation === 'incomplete' || focused.evaluation === 'incomplete' ? 'incomplete' : 'evaluated',
    mutants: mergedMutants,
    diagnostics: mergedDiagnostics,
  }), focused);
}

export function annotatePlaywrightSourceRewriteFallback(report: SessionReport, fallbackReason: string | undefined, unconfirmed?: Set<OperatorMutant>): SessionReport {
  if (!fallbackReason) return report;
  const withReason: SessionReport = { ...report, sessionFallbackReason: fallbackReason };
  if (fallbackReason !== 'no-runtime-switch-observations') return withReason;
  const mutants = report.mutants ?? [];
  if (report.evaluation === 'baseline_error' || report.evaluation === 'no_sites' || !mutants.length) {
    return withReason;
  }
  const confirmedFiles = new Set<string>();
  const confirmedSites = new Set<string>();
  for (const mutant of mutants) {
    // A supervisor timeout has no test result. Only a fresh JSON test result can confirm a rewrite.
    const run = mutant.run;
    const effectiveStatus = mutant.auditStatus ?? mutant.status;
    const testTimeout = effectiveStatus === 'timeout' && run?.status === 'timeout' &&
      Array.isArray(run.tests) && run.tests.some(test => test?.status === 'timedOut' && test.id && test.file);
    if ((effectiveStatus === 'killed' || testTimeout) && mutant.evidence !== 'prior-report' && !mutant[checkpointRestoredSymbol]) {
      const file = mutant.location?.file;
      if (file) confirmedFiles.add(file);
      const key = mutant.site ?? mutant.id;
      if (key) confirmedSites.add(key);
    }
  }
  for (const gap of report.diagnostics ?? []) {
    if (gap.verification?.baselineWithWitness === 'passed' && gap.verification?.rewriteWithWitness === 'failed') {
      // A verified witness confirms only the specific site it exercised, not other mutants in the same file.
      if (gap.site) confirmedSites.add(gap.site);
    }
  }
  const isConfirmed = (mutant: OperatorMutant): boolean => {
    const key = mutant.site ?? mutant.id;
    const file = mutant.location?.file;
    return Boolean((key && confirmedSites.has(key)) || (file && confirmedFiles.has(file)));
  };
  const isSettledExternally = (mutant: OperatorMutant): boolean =>
    mutant.evidence === 'prior-report' || Boolean(mutant[checkpointRestoredSymbol]) || (mutant.status === 'ignored' && mutant.auditStatus === undefined);
  let hasUnconfirmedMutant = false;
  const unconfirmedSites = new Set<string>();
  const updatedMutants = mutants.map(mutant => {
    if (isConfirmed(mutant) || isSettledExternally(mutant)) return mutant;
    hasUnconfirmedMutant = true;
    unconfirmed?.add(mutant);
    const key = mutant.site ?? mutant.id;
    if ((mutant.auditStatus ?? mutant.status) !== 'survived') return mutant;
    if (key) unconfirmedSites.add(key);
    if (mutant.auditStatus !== undefined) return { ...mutant, sourceVerdict: 'survived', auditStatus: 'unevaluated' };
    return {
      ...mutant,
      sourceVerdict: 'survived',
      status: 'unevaluated',
      statusReason: 'No runtime switch observations were recorded and no source-rewrite edit changed test behavior; edits may not have reached the running app',
    };
  });
  if (!hasUnconfirmedMutant) return withReason;
  const updatedDiagnostics = (report.diagnostics ?? []).filter((gap) => !gap.site || !unconfirmedSites.has(gap.site));
  return {
    ...withReason,
    sourceApplication: 'unconfirmed',
    evaluation: 'incomplete',
    mutants: updatedMutants,
    diagnostics: updatedDiagnostics,
  };
}

// Vitest and Playwright (without --audit): built-in mutations and targeted rules run in one switched session
// with per-test coverage and dual-realm comparison/probe recording, falling back to source rewrites when needed.
export async function analyzeOperators(
  project: string,
  files: string[],
  options: AnyRecord,
  run: OperatorRunDeps = {
    analyze,
    analyzeNodeAsync,
    analyzePlaywrightSession: analyzePlaywrightSession as unknown as OperatorRunDeps['analyzePlaywrightSession'],
    prepareAnalysis,
    prepareAnalysisFromTrace,
    completeAnalysis,
    analyzeConventional: analyzeConventional as unknown as OperatorRunDeps['analyzeConventional'],
  },
): Promise<SessionReport> {
  const startedAt = Date.now();
  const profile = (options.mutators as string | undefined) ?? 'targeted';
  const vitest = (options.runner ?? 'vitest') === 'vitest';
  const mockedDeps = run.prepareAnalysis !== prepareAnalysis || run.analyzeConventional !== analyzeConventional;
  const recording: RecordingRoute = { route: mockedDeps && process.env.TMT_VITEST_RECORDING === undefined ? 'separate' : resolveVitestRecordingRoute() };
  const inputs = vitest && !options.audit && (recording.route === 'session' || run.prepareAnalysis === prepareAnalysis)
    ? comparisonInputs(project, files, { ...options, mutators: undefined }) : undefined;
  const shardSelection = options.shard ? computeShardSelection(project, files, { ...options, mutators: profile }, inputs) : null;
  let checkpointStore: CheckpointStore | null = null;
  if (options.checkpoint) {
    const root = canonicalPath(project);
    const targets = inputs?.targets ?? selectScope(root, files, options).map(subject => ({
      ...subject, input: readFileSync(inside(root, subject.file)),
    }));
    const { context, filesHash, sourceHash, fixtureHash, envHash, optionsHash } = computeCampaignContextDetails(targets, { ...options, mutators: profile }, root);
    const store = openCheckpoint(options.checkpoint as string, context, { mutators: profile, filesHash, sourceHash, fixtureHash, envHash, optionsHash }, { overwrite: Boolean(options.audit) });
    checkpointStore = store;
    if (store.invalidationReason) {
      (options.onProgress as ((msg: string) => void) | undefined)?.(`Checkpoint invalidated (${store.invalidationReason}); starting fresh.`);
    }
  }
  const runOptions: AnyRecord = {
    ...options,
    ...(shardSelection ? { shardKeys: shardSelection.keys } : {}),
    ...(shardSelection?.boundarySwapKeys ? { shardBoundaryKeys: shardSelection.boundarySwapKeys } : {}),
    ...(shardSelection?.derivedKeys ? { derivedShardKeys: shardSelection.derivedKeys } : {}),
    ...(checkpointStore ? { checkpointStore } : {}),
  };
  ensureAfterFailedTrialTracker(runOptions);
  const signal = runOptions.signal as AbortSignal | undefined;
  if (runOptions.audit && checkpointStore) {
    process.stderr.write(
      'Warning: --audit re-executes every eligible edit with source-rewrite and does not skip trials using saved --checkpoint outcomes; new outcomes are still recorded to the checkpoint.\n',
    );
  }
  if (runOptions.audit) (options.onProgress as ((message: string) => void) | undefined)?.('Audit: rerunning every eligible edit with source-rewrite. This can take a long time.');
  const finalize = (report: SessionReport): SessionReport => {
    let out: SessionReport = shardSelection?.meta ? { ...report, shard: shardSelection.meta } : report;
    out = { ...out, timings: { ...(out.timings as Record<string, number> | undefined), totalMs: Date.now() - startedAt } };
    const hint = out.evaluation === 'no_sites' && noSitesHint(project, files, runOptions);
    if (hint) out.noSitesHint = hint;
    if (runOptions.audit && !out.audit) {
      out.audit = { reexecuted: out.mutants.filter(m => (m.evidence === 'reexecuted' && m.status !== 'unevaluated') || m.auditStatus !== undefined).length };
    }
    if (vitest && !runOptions.audit) {
      out.trials = { ...(out.trials as object), comparisonRecording: recording };
    }
    applyAfterFailedTrialTotals(out, runOptions);
    if (out.evaluation === 'evaluated' && (onlyUnstableVerdicts(out.mutants ?? []) || hasUnevaluatedSurvivor(out.mutants ?? []))) out.evaluation = 'incomplete';
    if (checkpointStore) {
      if (!signal?.aborted && out.evaluation === 'evaluated') checkpointStore.complete();
      const raw = checkpointStore.summary();
      const publicApplied = Array.isArray(out.mutants)
        ? out.mutants.filter((m) => Boolean(m?.[checkpointRestoredSymbol])).length
        : raw.applied;
      out = {
        ...out,
        checkpoint: {
          ...raw,
          ...(runOptions.audit ? { resumed: false, reused: 0 } : {}),
          applied: publicApplied,
          records: {
            reused: runOptions.audit ? 0 : raw.reused,
            applied: raw.applied,
            recorded: raw.recorded,
          },
        },
      };
    }
    return out;
  };
  const rewriting = async (fallbackReason: string | undefined = undefined): Promise<SessionReport> => {
    if (fallbackReason) {
      const runner = runOptions.runner === 'playwright' ? 'Playwright' : 'Vitest';
      const mode = fallbackReason === 'comparison-without-runtime-switch'
        ? 'source-rewrite without operand recording (the comparison has no runtime switch)'
        : 'source-rewrite';
      const reason = fallbackReason.trim().split(/[\r\n]/)[0].slice(0, 240);
      (options.onProgress as ((msg: string) => void) | undefined)?.(`${runner} warm session unavailable; using ${mode}: ${sanitizeText(reason)}`);
    }
    if (runOptions.runner === 'playwright' && fallbackReason === 'playwright-runner-api-unavailable') {
      process.stderr.write('Warning: this Playwright version lacks the TestRunner API for warm sessions and operand recording. Using source-rewrite.\n');
    }
    const isPwFallback = runOptions.runner === 'playwright' && Boolean(fallbackReason);
    const probeReachability = (isPwFallback && fallbackReason === 'no-runtime-switch-observations') || runOptions.runner === 'e2e';
    if (isPwFallback && probeReachability) {
      const probeWarning = 'Warning: Playwright may be serving a prebuilt bundle. Checking whether source edits reach the running app.';
      if (typeof options.onProgress === 'function') {
        (options.onProgress as (msg: string) => void)(probeWarning);
      } else {
        process.stderr.write(`${probeWarning}\n`);
      }
    }
    const out = await run.analyze(project, files, { ...runOptions, comparisonPlan: undefined, mutators: profile, probeReachability, ...(isPwFallback ? { deferCheckpointRecord: true } : {}) });
    // A timeout keeps its reported status, but restoring it would bypass source confirmation.
    const unconfirmed = new Set<OperatorMutant>();
    const annotated = runOptions.runner === 'playwright'
      ? annotatePlaywrightSourceRewriteFallback(out, fallbackReason, unconfirmed)
      : out;
    if (isPwFallback && checkpointStore) {
      const diagBySite = new Map((annotated.diagnostics ?? []).map((gap) => [gap.site, gap]));
      for (const mutant of annotated.mutants ?? []) {
        if (unconfirmed.has(mutant)) continue;
        if (mutant.evidence === 'prior-report' || mutant[checkpointRestoredSymbol] || mutant.status === 'ignored' || mutant.status === 'unevaluated') continue;
        checkpointStore.record(checkpointKeyForTrial(mutant), mutant, diagBySite.get(mutant.site ?? mutant.id));
      }
    }
    return carryBaseline(finalize({ ...annotated, mutators: profile, operatorExecution: 'source-rewrite' }), out);
  };
  if (runOptions.runner === 'node') {
    if (!run.analyzeNodeAsync) {
      const instrumentedOut = await analyzeNodeInstrumentedAsync(project, files, { ...runOptions, mutators: profile }) as SessionReport | null;
      if (instrumentedOut) return carryBaseline(finalize(instrumentedOut), instrumentedOut);
    } else if (run.analyzeNodeAsync === analyzeNodeAsync) {
      const instrumentedOut = await analyzeNodeInstrumentedAsync(project, files, { ...runOptions, mutators: profile }) as SessionReport | null;
      if (instrumentedOut) return carryBaseline(finalize(instrumentedOut), instrumentedOut);
    }
    const runnerFn = run.analyzeNodeAsync ?? analyzeNodeAsync;
    const out = await runnerFn(project, files, { ...runOptions, mutators: profile }) as SessionReport;
    return carryBaseline(finalize({ ...out, mutators: profile, operatorExecution: 'source-rewrite' }), out);
  }
  if (runOptions.runner === 'e2e' && runOptions.deterministic) {
    process.stderr.write('Warning: --deterministic is unsupported with --runner e2e and will be ignored.\n');
    runOptions.deterministic = false;
  }
  if (runOptions.audit || runOptions.runner === 'e2e') return rewriting();
  if (runOptions.runner === 'playwright') {
    let fallbackReason: string | undefined;
    if (run.analyzePlaywrightSession) {
      const sessionOut = await runPlaywrightTargetedSession(project, files, runOptions, run, profile, finalize);
      if (sessionOut && !sessionOut.unsupportedSession) return sessionOut;
      fallbackReason = sessionOut?.unsupportedReason;
    }
    return rewriting(fallbackReason);
  }
  if (inputs) runOptions.comparisonPlan = planComparisons(project, files, { ...runOptions, mutators: undefined }, inputs);
  const stopsSession = (report: SessionReport) => {
    if (report.evaluation === 'baseline_error') return true;
    const extraction = report.extraction ?? [];
    if (!extraction.length) return false;
    if (report.evaluation === 'no_sites') return extraction.every(file => file.path === 'diagnostic');
    return extraction.some(file => file.path === 'diagnostic');
  };
  const { prepared, ended, stopped, extras, derivedSampledPriorKeys, report: session, error } = recording.route === 'session'
    ? await recordedSession(project, files, runOptions, run, profile, stopsSession, recording)
    : await besideSession(project, files, runOptions, run, profile, stopsSession);
  // The focused recording can time out after the parallel session has already evaluated edits.
  if (stopped && ended?.evaluation === 'baseline_error' && ended.baseline?.status === 'timeout' &&
      session?.baseline?.status === 'passed') {
    const internalStop = session.interrupted && !signal?.aborted;
    const reason = 'Focused recording timed out after the session baseline passed';
    const report = { ...session };
    if (internalStop) delete report.interrupted;
    return carryBaseline(finalize({
      ...report,
      operatorExecution: 'session',
      mutators: profile,
      evaluation: 'incomplete',
      sessionFailure: internalStop ? { ...session.sessionFailure, reason } : session.sessionFailure ?? { reason },
      mutants: session.mutants.map(mutant => {
        const edit = fromSession(mutant, profile);
        if (internalStop && edit.status === 'unevaluated') edit.statusReason = reason;
        return edit;
      }),
    }), session);
  }
  if (stopped && ended) return carryBaseline(finalize({ ...ended, mutators: profile }), ended);
  if (session?.unsupportedSession) return rewriting(session.unsupportedReason);
  if (error) throw error;
  if (!session) return rewriting('the runner returned no session report');
  if (session.evaluation === 'baseline_error') {
    const plainBaselinePassed = [prepared?.baseline?.status, prepared?.report?.baseline?.status].includes('passed');
    // Tests can fail only inside the session, whose worker threads differ from the project's own pool (`process.env.TZ`,
    // a native module). Running the failed files alone tells, without the time the whole suite takes.
    const suspects = plainBaselinePassed ? [] : suspectTestFiles(session);
    const fallback = (reason: string) => {
      const baseline = session.baseline as { failedTests?: { file?: string; name?: string }[] } | undefined;
      const failures = baseline?.failedTests ?? [];
      if (!failures.length) return rewriting(reason);
      const names = failures.slice(0, 3).map(({ file, name }) =>
        [file?.slice(-18), name?.slice(0, 18)].filter(Boolean).join(' > ').replace(/\s+/g, ' '));
      const more = ((session[failedTestCountSymbol] as number | undefined) ?? failures.length) - names.length;
      const cause = reason.trim().split(/[\r\n]/)[0].slice(0, 90);
      return rewriting(`${cause}. Failed: ${names.join(', ')}${more > 0 ? ` +${more} more` : ''}`);
    };
    if (!suspects.length) return fallback(String(session.baseline?.output || session.sessionFailure?.reason || 'the warm baseline did not pass'));
    (options.onProgress as ((msg: string) => void) | undefined)?.(`Baseline tests failed in the session; running ${suspects.length} test file(s) again outside it...`);
    const plain = await (run.runPlainTests ?? runPlainTests)(project, suspects, runOptions);
    const baseline = reproducedBaseline(session, plain);
    if (!baseline) return fallback('baseline failures did not reproduce outside the session');
    return carryBaseline(finalize({
      ...session,
      mutators: profile,
      operatorExecution: 'session',
      ...(prepared?.report?.extraction ? { extraction: prepared.report.extraction } : {}),
      baseline,
    }), session);
  }
  const sessionSampled = session[sampledPriorKeysSymbol] as Iterable<string> | undefined;
  const vitestSampledPriorKeys = new Set<string>([
    ...(sessionSampled ?? []),
    ...(derivedSampledPriorKeys ?? []),
  ]);
  const preparedWithSampling = prepared?.options && vitestSampledPriorKeys.size
    ? { ...prepared, options: { ...prepared.options, sampledPriorKeys: vitestSampledPriorKeys } }
    : prepared;
  const baseSettled = sessionVerdicts(session, extras);
  const vitestInputByFile = new Map<string, Buffer>((preparedWithSampling.subjects ?? []).map((subject) => [subject.file, subject.input]));
  const skipKilledMap = runOptions.skipKilledMap as PriorKilledMap | undefined;
  const teardownOverran = Boolean(session.sessionFailure?.teardownOverran);
  const settled = (trial: OperatorTrial): TrialVerdict | undefined => {
    const isAuditIgnore = trial.ignored !== undefined && runOptions['audit-ignores'] === true;
    const candidate = trialPriorCandidate(trial, vitestInputByFile);
    const isSampled = isSampledPriorMutant(vitestSampledPriorKeys, candidate);
    const prior = !runOptions.audit && !isAuditIgnore
      ? matchPriorKilled(skipKilledMap, candidate)
      : null;
    if (!runOptions.audit && !isAuditIgnore && !isSampled) {
      if (prior) return { status: 'killed', evidence: 'prior-report', ...(prior.tests ? { tests: prior.tests } : {}) };
      if (checkpointStore) {
        const hit = checkpointStore.get(checkpointKeyForTrial(trial));
        if (hit) return { ...hit, [checkpointRestoredSymbol]: true } as unknown as TrialVerdict;
      }
    }
    const verdictResult = baseSettled(trial);
    if (verdictResult && isSampled && prior && !verdictResult.priorKilled) {
      return { ...verdictResult, priorKilled: priorProvenance(prior) };
    }
    if (!verdictResult && teardownOverran) {
      return { status: 'unevaluated', statusReason: session.sessionFailure?.reason };
    }
    return verdictResult;
  };
  const completed = ended ?? await run.completeAnalysis(preparedWithSampling, settled);
  if (checkpointStore) {
    for (const mutant of completed.mutants ?? []) {
      if (mutant.evidence === 'prior-report' || mutant.status === 'ignored' || mutant.status === 'unevaluated') continue;
      checkpointStore.record(checkpointKeyForTrial(mutant), mutant);
    }
  }
  const focused = carryBaseline({ ...completed, mutators: profile }, completed);
  if (session.evaluation === 'no_sites') return carryBaseline(finalize({ ...focused, operatorExecution: 'session' }), focused);
  // Prefer focused evidence unless interruption left only a placeholder for a settled swap.
  const boundaryKey = (m: OperatorMutant) => `${m.location.file}:${m.edit![0]}:${m.replacement}`;
  if (focused.interrupted) {
    const settledSwaps = new Set(session.mutants.flatMap(m => m.operatorSwap && definitive.has(m.status)
      ? [`${m.location.file}:${m.operatorSwap.join(':')}`] : []));
    focused.mutants = focused.mutants.filter(m => m.status !== 'unevaluated' || !settledSwaps.has(boundaryKey(m)));
  }
  const boundaries = new Set(focused.mutants.map(boundaryKey));
  const added = session.mutants.filter((mutant: OperatorMutant) => !(mutant.operatorSwap &&
    boundaries.has(`${mutant.location.file}:${mutant.operatorSwap.join(':')}`)));
  const combinedDiagnostics = [...(focused.diagnostics ?? []), ...(session.diagnostics ?? [])];
  const compDiags = relationalComplementDiagnostics(prepared, profile, session.mutants, combinedDiagnostics);
  const mergedMutants = [...focused.mutants, ...added.map((mutant) => fromSession(mutant, profile))].sort(order);
  const interrupted = Boolean(session.interrupted || focused.interrupted || signal?.aborted);
  const unevaluatedCount = mergedMutants.filter(m => m.status === 'unevaluated').length;
  const mergedTrials = mergeHookTrials(session.trials, focused.trials);
  return carryBaseline(finalize({
    ...focused,
    timings: {
      // Keep sessionCopyMs separate when copyMs includes both workspaces.
      ...focused.timings, ...session.timings,
      ...(focused.timings?.copyMs !== undefined ? { copyMs: focused.timings.copyMs + (session.timings?.copyMs ?? 0) } : {}),
      trialsMs: (focused.timings?.trialsMs ?? 0) + (session.timings?.trialsMs ?? 0),
    },
    operatorExecution: 'session',
    ...(mergedTrials ? { trials: mergedTrials } : {}),
    ...(interrupted ? { interrupted: true, unevaluatedCount } : {}),
    ...(session.sessionFailure ? { sessionFailure: session.sessionFailure } : {}),
    ...(session.unloadedFiles?.length ? { unloadedFiles: session.unloadedFiles } : {}),
    baseline: session.baseline?.status === 'skipped' ? session.baseline : (focused.baseline ?? session.baseline),
    evaluation: interrupted || session.evaluation === 'incomplete' || focused.evaluation === 'incomplete' ? 'incomplete' : 'evaluated',
    mutants: mergedMutants,
    diagnostics: suppressEnclosingDiagnostics([...combinedDiagnostics, ...compDiags], mergedMutants) as OperatorDiagnostic[],
  }), focused);
}
