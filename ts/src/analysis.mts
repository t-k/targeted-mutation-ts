import { candidateKey } from './candidate-key.mjs';
import { hasUnevaluatedSurvivor, survivorReason, unloadedReason } from './cli-gate.mjs';
import { inventoryReason } from './test-inventory.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, relative, resolve, sep } from 'node:path';
import { byteLocations, byteOffsets, extract, sourceDialect } from './extract.mjs';
import { callableComparisonSites, isMinMaxBoundary, isZeroDiffBoundaryEquivalent, synthesizeExampleCall } from './prototype.mjs';
import { marginGaps, thresholdGaps } from './threshold.mjs';
import { createLoopCounterLookup, subjectReachability, filterReachableThresholdGap, isBoundaryReachable } from './reachability.mjs';
import { checkpointKeyForTrial, checkpointRestoredSymbol } from './checkpoint.mjs';
import { suppressEnclosingDiagnostics } from './enclosing-suppression.mjs';
import { sanitizeText } from './config-schema.mjs';
import { formatTrialDetail, createRemainingEta, formatBaselineElapsed, formatInitialEta, formatInstrumentedFailure } from './cli-output.mjs';
import { isSampledPriorMutant, matchPriorKilled, matchTmtIgnoreDetail, normalizeComparisonExpression, priorProvenance, selectSampledPriorIds, tmtIgnoreDirectives, tmtIgnoreLineSymbol } from './baseline.mjs';
import { applyAfterFailedTrialTotals, ensureAfterFailedTrialTracker, recordAfterFailedTrialResult, runAfterFailedTrialHook, runAfterFailedTrialHookAsync } from './standard-plan.mjs';
import { shiftedReplacement, tightenComparison } from './displacement.mjs';
import { inParallel } from './in-parallel.mjs';
import { runNodeTest, runNodeTestAsync } from './node-test.mjs';
import { failedTests } from './vitest-reporter.mjs';
import { canonicalPath, inside, checkRunnerBeforeCopy, runVitest, runVitestAsync, hookEnvironment, lastCopyEnvironment, RewriteLane, withCopy } from './vitest.mjs';
import { createProbePreloadCheck, freshProbeBinding, instrument, installProbe, rewrite } from './probe.mjs';
import { createE2eRunner, e2eTrialEstimate } from './e2e.mjs';
import { playwrightTrialSource, runPlaywright, runPlaywrightAsync } from './playwright.mjs';
import { frontendExtension, selectScope, supportedExtensions } from './scope.mjs';
import { createTypeContext } from './type-equivalence.mjs';
import { loadTypeScript } from './typescript-compiler.mjs';
import { checkReplay, hasDecisionBinary } from './lean-replay.mjs';
import { ignoredSwaps, renderBuiltinSwitches } from './builtin-switches.mjs';
import { inspectTrace, pendingTraceDirectory, sameObservations } from './trace-buffer.mjs';
import type { ReachabilityConstraint, ThresholdGapLike } from './reachability.mjs';
import type { CheckpointOutcome } from './checkpoint.mjs';
import type { BridgeTraceRow } from './playwright-bridge.mjs';
import { constantThresholdLookup } from './constant-threshold.mjs';
import {
  VALUE_THRESHOLD_RULE, compareValues, displayInterval, displayValue, isComparablePair, isComputedValue, isNaNValue, isRecordedValue, jsonInterval,
  jsonValue, recordOf, valueLiteral, valueOfRecord, valueThresholdGap,
} from './value-threshold.mjs';
import type { OrderedValue, RecordedValue, ValueThresholdGap } from './value-threshold.mjs';
import type { HookTrialTotals } from './standard-plan.mjs';
import type { ByteSpan, DiagnosticRecord, ExtractionRecord, MutantRecord, PriorKilledEntry, SourceLocation } from './types.mjs';

export const baselineRunSymbol = Symbol.for('targeted-mutation-ts/baseline-run');

interface TestCaseInfo {
  id?: string;
  project?: unknown;
  file?: string;
  name?: string;
  nodeAncestorIds?: string[];
  nodeAncestors?: string[];
  browser?: string;
  worker?: unknown;
  status?: string;
  retry?: unknown;
  repeats?: unknown;
  concurrent?: unknown;
  [key: string]: unknown;
}

interface TraceRow {
  site?: string;
  operands?: [number, number];
  operator?: string;
  result?: boolean;
  identity?: TestCaseInfo;
  concurrent?: boolean;
  loaded?: string[];
  loadedFiles?: string[];
  hit?: string;
  [key: string]: unknown;
}

interface RunResult {
  suiteTimedOut?: boolean;
  durationMs?: number;
  status: string;
  tests?: TestCaseInfo[];
  output?: string;
  errors?: unknown[];
  files?: unknown[];
  fileErrors?: unknown[];
  statusReason?: string;
  copyEnv?: NodeJS.ProcessEnv;
  trace?: TraceRow[] | null;
  overlap?: boolean;
  synchronousTrace?: boolean;
  attempt?: number | string;
  runnerPid?: number;
  serverPid?: number;
  reachedTests?: unknown[];
  // The run was to end at its first failing test and one failed, so other tests may not have run.
  bailed?: boolean;
  bailedFile?: string;
  failedLoadFiles?: string[];
  [key: string]: unknown;
}

interface CandidateLike {
  stableId?: string;
  rule: string;
  operator?: string;
  original?: string;
  replacement: string;
  edit: ByteSpan;
  operatorEdit?: ByteSpan;
  left?: ByteSpan;
  right?: ByteSpan;
  reportLocation?: { file: string; line: number; column: number };
  source?: string;
  unobserved?: boolean;
  equivalenceHint?: string;
  equivalenceReason?: string;
  auditIgnoreReason?: string;
  [tmtIgnoreLineSymbol]?: string;
  [key: string]: unknown;
}

interface CandidateSite extends CandidateLike {
  id: string;
  location: SourceLocation;
}

interface BuiltinMutantLike {
  id: string;
  mutatorName: string;
  original: string;
  replacement: string;
  edit: ByteSpan;
  location: { file: string; line: number; column: number };
  source?: string;
  status?: string;
  auditIgnoreReason?: string;
  [tmtIgnoreLineSymbol]?: string;
  operatorSwap?: [number, string];
  targeted?: {
    form?: string;
    equivalenceHint?: string;
    equivalenceReason?: string;
  };
}

interface AnalysisSubject {
  file: string;
  input: Buffer;
  sites: CandidateSite[];
  digest?: string;
}

// A subject as planning accepts it. A site may lack its location only if the source has no `tmt:ignore` comment:
// matching such a comment reads the line and column.
interface PlannableSubject extends Omit<AnalysisSubject, 'sites'> {
  sites: Array<CandidateLike & { id: string; location?: Partial<SourceLocation> }>;
}

interface ThresholdMeta {
  functionName: string;
  threshold: number | null;
  isLiteral: boolean;
  operand: string;
  from: number;
  to: number;
  literalFrom: number;
  literalTo: number;
}

interface ThresholdContract {
  operator?: string;
  threshold?: number;
  rationale?: string;
  min?: number;
  max?: number;
}

interface CallableThresholdInfo {
  meta: ThresholdMeta;
  gap: ThresholdGapLike | null;
  specified: boolean;
  inputs: number[];
  contract: ThresholdContract | null;
}

interface ConstantThresholdInfo {
  operator: string;
  value: number;
  inputs: number[];
  min?: number;
  max?: number;
  gap: ThresholdGapLike | null;
  reachability: ReachabilityConstraint | null;
}

interface VariableMarginInfo {
  operator: string;
  pairs: [number, number][];
  gap: ThresholdGapLike | null;
}

interface IndexedObservations {
  tests: Map<string, TestCaseInfo>;
  bySite: Map<string, TraceRow[]>;
  loaded: Set<string>;
  loadedFiles: Set<string>;
}

interface MatchedObservations {
  observed: Map<string, [number, number][]>;
  rows: TraceRow[];
  complete: boolean;
  tests: Map<string, TestCaseInfo>;
  loaded: boolean;
  // Set when an operand was no safe integer and every evaluation could still be read back.
  values?: ComparedValues[];
}

// One evaluation of a comparison whose operands are not all safe integers. `test` is missing outside the tests.
interface ComparedValues {
  left: OrderedValue;
  right: OrderedValue;
  result: boolean;
  kind: RecordedValue[0];
  test?: string;
  concurrent?: boolean;
}

interface ValueThresholdInfo extends ValueThresholdGap {
  threshold: OrderedValue;
  kind: RecordedValue[0];
  computed: boolean;
}

interface ComparisonMeta {
  expression: string;
  left: string;
  right: string;
  operator?: string;
}

interface IgnoreMatch {
  reason: string;
  key: string;
}

interface FocusedTrial {
  site: CandidateSite;
  edit: ByteSpan;
  replacement: string;
  source?: string;
  rule: string;
  observation: MatchedObservations;
  threshold?: CallableThresholdInfo | null;
  thresholdGap?: ThresholdGapLike | null;
  marginGap?: ThresholdGapLike | null;
  reachability?: ReachabilityConstraint | null;
  adjustment?: number;
  thresholdValue?: number;
  isLiteralThreshold?: boolean;
  equivalentOnSafeIntegers?: string[];
  comparison?: ComparisonMeta;
  subjectText?: string;
  ignored?: string;
  ignoredSourceLine?: string;
  // The gap around a threshold that is no integer, and the value its own trial moves the threshold to.
  valueGap?: ValueThresholdInfo | null;
  moveTo?: RecordedValue;
  [key: string]: unknown;
}

interface AnalyzedMutant extends MutantRecord {
  site?: string;
  audit?: { status: string; [key: string]: unknown };
  [key: symbol]: unknown;
}

interface AnalysisReportState {
  timings?: Record<string, number>;
  schemaVersion: number;
  runner: string;
  extraction: ExtractionRecord[];
  mutants: AnalyzedMutant[];
  diagnostics: DiagnosticRecord[];
  evaluation: string;
  capabilities?: Record<string, unknown>;
  trials?: HookTrialTotals;
  instrumented?: Record<string, unknown>;
  [baselineRunSymbol]?: { status: string; tests: TestCaseInfo[]; plain?: boolean };
  [key: string]: unknown;
  [key: symbol]: unknown;
}

interface SiteOutcome {
  result: AnalyzedMutant;
  diagnostic: DiagnosticRecord | null;
}

interface CheckpointStore {
  get: (key: string) => Record<string, unknown> | null | undefined;
  has?: (key: string) => boolean;
  record: (key: string, outcome: CheckpointOutcome, diagnostic?: DiagnosticRecord) => unknown;
}

export interface AnalysisOptions {
  onCopy?: (ms: number) => void;
  runner?: string;
  mutators?: string;
  mode?: string;
  dialect?: string;
  config?: string;
  tsconfig?: string;
  spec?: string;
  test?: string[];
  related?: boolean;
  project?: string[];
  testProjects?: string[];
  testSpecs?: readonly unknown[];
  exclude?: string[];
  'copy-exclude'?: string[];
  'copy-include'?: string[];
  'exclude-rule'?: unknown[];
  'type-check'?: unknown;
  'after-failed-trial'?: unknown;
  'audit-ignores'?: boolean;
  'displace-thresholds'?: boolean;
  'sample-prior-killed'?: number;
  'baseline-timeout'?: number;
  'baseline-workers'?: number;
  timeout?: number;
  concurrency?: number;
  audit?: boolean;
  deterministic?: boolean;
  traceIsBaseline?: boolean;
  comparisonPlan?: ComparisonPlan;
  deferCheckpointRecord?: boolean;
  probeReachability?: boolean;
  shardKeys?: Set<string>;
  derivedShardKeys?: Set<string>;
  sampledPriorKeys?: Set<string>;
  skipKilledMap?: Map<string, PriorKilledEntry> | null;
  checkpointStore?: CheckpointStore;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  onTypeCheckWarning?: (message: string) => void;
  [key: string]: unknown;
}

interface SourceEdit {
  edit?: ByteSpan;
  replacement?: string;
}

// One edit as the runner applies it. A session edit carries its own span and text in `source`.
interface SourceTrial {
  site: CandidateSite;
  edit: ByteSpan;
  replacement: string;
  source?: unknown;
}

// A test placed in the copy: a wrapped call, code appended to a test file, or a new file.
interface WitnessPlacement {
  rewrite?: { file: string; content: string };
  appendTo?: string;
  source?: string;
  directory?: string;
  name?: string;
  content?: string;
  testName?: string;
  mutantId?: string;
  rawHookReason?: boolean;
}

interface AttemptSettings {
  onRunnerStart?: (ms: number) => void;
  onRunnerEnd?: (ms: number) => void;
  trialTimeout?: number;
  lane?: RewriteLane;
  playwright?: boolean;
  onCopy?: (ms: number) => void;
  testFiles?: string[];
  tracing?: boolean;
  activate?: string;
  trial?: SourceTrial;
  witness?: WitnessPlacement;
  coverageSites?: Set<string>;
  synchronousTrace?: boolean;
  collect?: string;
  isBaseline?: boolean;
  // End a Vitest trial at its first failing test. Only for callers that ask whether some test fails, not which.
  bail?: boolean;
  signal?: AbortSignal;
  // `--runner node`: the test files to run instead of the selected ones, in this order, up to the first that fails.
  reachingTestFiles?: string[];
  [key: string]: unknown;
}

// What `makeAttempt` hands to the runner for one run.
interface RunnerSettings {
  trace?: string;
  active?: string;
  product?: boolean;
  probePreload?: string;
  synchronousTrace?: boolean;
  isBaseline?: boolean;
  bail?: boolean;
  witnessFile?: string;
  signal?: AbortSignal;
  [key: string]: unknown;
}

type TrialRunner = (workspace: string, temp: string, settings: RunnerSettings) => RunResult | Promise<RunResult>;
type AfterRunHook = (run: RunResult, settings: AttemptSettings) => unknown;

interface PlaywrightSpecEntry {
  file: string;
  line?: number;
  rule: string;
  operator?: string;
  witness?: string;
  witnessDirectory?: string;
  requirement?: string;
}

type PlannedSite = { subject: AnalysisSubject; site: CandidateSite } & (
  | { kind: 'ignored'; ignored: IgnoreMatch }
  | { kind: 'prior'; prior: PriorKilledEntry }
  | { kind: 'cached'; cached: CheckpointOutcome }
  | { kind: 'run'; ignored?: IgnoreMatch; auditIgnored: boolean; sampledPrior: PriorKilledEntry | null }
);

interface GapDiagnostic extends DiagnosticRecord {
  site: string;
  tests?: TestCaseInfo[];
  witness?: {
    input?: number;
    operands: [number | string, number | string];
    original?: unknown;
    mutant?: unknown;
    [key: string]: unknown;
  };
  suggestedTest?: string;
  uiDiffs?: unknown[];
  priorKilled?: unknown;
}

interface FocusedResult extends AnalyzedMutant {
  tests?: unknown[];
  reachedTests?: unknown[];
  uiDiffs?: unknown[];
  priorKilled?: unknown;
}

// A trial another run already decided.
interface SettledTrial {
  durationMs?: number;
  status: string;
  evidence?: string;
  statusReason?: string;
  tests?: unknown;
  reachedTests?: unknown[];
  fallback?: unknown;
  warmServer?: boolean;
  uiDiffs?: unknown[];
  priorKilled?: unknown;
  [key: symbol]: unknown;
}

interface FocusedBaseline {
  status: string;
  tests: TestCaseInfo[];
}

interface PreparedTrials {
  root: string;
  report: AnalysisReportState;
  options: AnalysisOptions;
  attempt: (settings: AttemptSettings) => RunResult | Promise<RunResult>;
  baseline: FocusedBaseline;
  baselineMs?: number;
  traced: RunResult;
  trace: TraceRow[] | null;
  trials: FocusedTrial[];
  skips: Set<number>;
  subjects?: AnalysisSubject[];
  sitesWithoutReliableCoverage?: Set<string>;
  unloadedFiles?: Set<string>;
  observationsIncomplete?: boolean;
}

// A planned edit as the callers read it. `MutantRecord` is the shared record of an edit site; the site of a planned
// trial has no `status` before its result is reported.
interface PlannedTrial {
  site: MutantRecord & { edit: ByteSpan; [key: symbol]: unknown };
  edit: ByteSpan;
  rule: string;
  replacement: string;
  adjustment?: number;
}

// The callers keep their own views of the trials and subjects, so only the shared parts are named here.
interface PreparedAnalysis extends Pick<PreparedTrials, 'sitesWithoutReliableCoverage' | 'unloadedFiles' | 'observationsIncomplete'> {
  report: AnalysisReportState;
  options?: Record<string, unknown>;
  subjects?: Array<{ file: string; input: Buffer }>;
  trials?: PlannedTrial[];
  skips?: Set<number>;
  [key: string]: unknown;
}

interface RecordedBaseline {
  subjects?: AnalysisSubject[];
  extraction?: ExtractionRecord[];
  baseline?: unknown;
  trace?: unknown;
  deterministicStable?: unknown;
  observationsIncomplete?: unknown;
  overflowSites?: unknown;
  runtimeComparisonKeys?: string[];
  runtimeSwitchFiles?: string[];
  serverStaticComparisonKeys?: unknown;
  deterministicCoverageByKey?: unknown;
}

type AttemptFn = (settings?: Record<string, unknown>) => RunResult | Promise<RunResult>;

const sha = (source: Buffer | string): string => createHash('sha256').update(source).digest('hex');
const identity = (test: TestCaseInfo): string => JSON.stringify([test.project, test.file, test.id]);
const testcase = ({ id, project, file, name }: TestCaseInfo) => ({ id, project, file, name });
const literalKey: Record<string, string> = { '<': 'ltLiteral', '<=': 'leLiteral', '>': 'gtLiteral', '>=': 'geLiteral' };
const shiftKey: Record<string, string> = { '<': 'ltShift', '<=': 'leShift', '>': 'gtShift', '>=': 'geShift' };

function compare(operator: string, left: number, right: number): boolean | undefined {
  switch (operator) {
    case '<': return left < right;
    case '<=': return left <= right;
    case '>': return left > right;
    case '>=': return left >= right;
  }
}

// The Playwright extraction reports a logical operator with an operand-dropping edit (`jsx-disabled-drop-left/v1`).
// The complete built-in set as plain source edits, for runners that cannot use runtime switches.
// A comparison boundary or JSX disabled left-drop that the focused analysis already edits is left to it.
function builtInSites(comparisons: CandidateLike[], input: Buffer, file: string, dialect: string | undefined, selected: (line: number) => boolean, options: Record<string, unknown> = {}): CandidateLike[] {
  const focused = new Set(comparisons.map(candidate => `${candidate.edit[0]}:${candidate.replacement}`));
  const droppedLeft = new Set(comparisons.filter(candidate => candidate.rule === 'jsx-disabled-drop-left/v1')
    .map(candidate => `${candidate.edit[0]}:${candidate.edit[1]}`));
  return (renderBuiltinSwitches(input, file, selected, { dialect, ...options }).mutants as unknown as BuiltinMutantLike[])
    .filter(mutant => mutant.status === undefined &&
      !(mutant.operatorSwap && focused.has(mutant.operatorSwap.join(':'))) &&
      !(mutant.targeted?.form === 'left' && droppedLeft.has(`${mutant.edit[0]}:${mutant.edit[1]}`)))
    .map(mutant => ({ stableId: mutant.id, rule: mutant.mutatorName, original: mutant.original, replacement: mutant.replacement, edit: mutant.edit,
      reportLocation: mutant.location,
      left: [mutant.edit[0], mutant.edit[0]] as ByteSpan, right: [mutant.edit[1], mutant.edit[1]] as ByteSpan, source: mutant.source, unobserved: true,
      ...(mutant.auditIgnoreReason !== undefined ? { auditIgnoreReason: mutant.auditIgnoreReason } : {}),
      ...(mutant[tmtIgnoreLineSymbol] !== undefined ? { [tmtIgnoreLineSymbol]: mutant[tmtIgnoreLineSymbol] } : {}),
      ...(mutant.targeted?.equivalenceHint ? {
        equivalenceHint: mutant.targeted.equivalenceHint,
        equivalenceReason: mutant.targeted.equivalenceReason,
      } : {}) }));
}

function withProfileSites(comparisons: CandidateLike[], input: Buffer, file: string, { mutators, dialect, 'exclude-rule': excludeRules, 'audit-ignores': auditIgnores }: Record<string, unknown>, selected: (line: number) => boolean, typeEquivalence: unknown = null): CandidateLike[] {
  const start = (candidate: CandidateLike) => (candidate.operatorEdit ?? candidate.edit)[0];
  // Without a session nothing is recorded, so the targeted or full edits run as plain source edits.
  const added = mutators === 'full' ? builtInSites(comparisons, input, file, dialect as string | undefined, selected, { targeted: true, excludeRules, typeEquivalence, auditIgnores: Boolean(auditIgnores) })
    : mutators === 'targeted' ? builtInSites(comparisons, input, file, dialect as string | undefined, selected, { targeted: true, excludeRules, typeEquivalence, auditIgnores: Boolean(auditIgnores), keep: (mutation: BuiltinMutantLike) => mutation.targeted !== undefined })
      : [];
  return added.length ? [...comparisons, ...added].sort((a, b) => start(a) - start(b)) : comparisons;
}

export function collectComparisons(root: string, files: string[] | undefined, options: AnalysisOptions, targets?: ComparisonTarget[]): { subjects: AnalysisSubject[]; extraction: ExtractionRecord[] } {
  const subjects: AnalysisSubject[] = [];
  const extraction: ExtractionRecord[] = [];
  const scoped = targets ?? selectScope(root, files, options);
  const typeContext = options['type-check'] && ['targeted', 'full'].includes(options.mutators!)
    ? createTypeContext(root, scoped.map((subject: { file: string }) => subject.file), {
      tsconfig: options.tsconfig,
      onWarning: options.onTypeCheckWarning,
      silent: options['type-check'] === 'auto',
    })
    : null;
  for (const target of scoped) {
    const { file, selected } = target;
    const extension = file.match(frontendExtension)?.[0];
    if (extension) {
      extraction.push({ file, path: 'diagnostic', reason: 'unsupported-extension', diagnostics: [
        { severity: 'error', message: `Unsupported extension ${extension}. ${supportedExtensions}`, start: 0, end: 0 },
      ] });
      continue;
    }
    const input = 'input' in target ? target.input as Buffer : readFileSync(inside(root, file));
    const { path, fallback, reason, candidates: comparisons, diagnostics } = extract(input, { file, mode: options.mode, dialect: options.dialect, logical: options.runner === 'playwright' });
    extraction.push({ file, path, reason, diagnostics, ...(fallback === undefined ? {} : { fallback }) });
    if (path === 'diagnostic') continue;
    const excludedRules = new Set((options['exclude-rule'] ?? []).map((r: unknown) => String(r).trim()).filter(Boolean));
    // A boundary under a `// Stryker disable` comment is not edited by any profile.
    // Rule-scoped and bare `// tmt:ignore` comments are resolved per rule in `planFocusedTrials`
    // so ignoring `comparison-boundary/v1` does not suppress sibling `comparison-threshold/v1` trials,
    // and ignoring `comparison-threshold/v1` is honored directly.
    const disabled = ignoredSwaps(input, file, { dialect: options.dialect, strykerOnly: true });
    const kept = (comparisons as CandidateLike[]).filter((candidate) =>
      !disabled.has(`${candidate.edit[0]}:${candidate.replacement}`) &&
      !(candidate.rule !== 'comparison-boundary/v1' && excludedRules.has(candidate.rule)));
    if (kept.length !== comparisons.length) extraction.at(-1)!.ignored = comparisons.length - kept.length;
    const candidates = ['targeted', 'full'].includes(options.mutators!)
      ? withProfileSites(kept, input, file, options, selected, typeContext?.forFile(file) ?? null)
      : kept;
    const positions = byteLocations(input, candidates.map((candidate) => (candidate.operatorEdit ?? candidate.edit)[0]));
    // A comparison is in scope when any line from its left operand to its right operand is: a threshold on its
    // own line belongs to the comparison whose operator is on the line above.
    // The inclusive end is the start of the operand's last code point: the lookup accepts only code-point starts.
    const lastCodePoint = (end: number) => {
      let at = end - 1;
      while (at > 0 && (input[at] & 0xc0) === 0x80) at--;
      return at;
    };
    const reach = candidates.map((candidate) => {
      const [start, end] = candidate.operatorEdit ?? candidate.edit;
      return [Math.min(start, candidate.left?.[0] ?? start), Math.max(start, lastCodePoint(candidate.right?.[1] ?? end))];
    });
    // The lookup takes offsets in ascending order, and nested comparisons overlap.
    const offsets: number[] = [...new Set<number>(reach.flat())].sort((a, b) => a - b);
    const located = byteLocations(input, offsets);
    const lineAt = new Map<number, number>(offsets.map((offset, index) => [offset, located[index * 2]]));
    let digest: string | undefined;
    const sites: CandidateSite[] = candidates.flatMap((candidate, index) => {
      const [start, end] = candidate.operatorEdit ?? candidate.edit;
      const location: SourceLocation = candidate.reportLocation
        ? { ...candidate.reportLocation, start, end }
        : { file, line: positions[index * 2], column: positions[index * 2 + 1], start, end };
      let inScope = false;
      const startLine = lineAt.get(reach[index][0])!;
      const endLine = lineAt.get(reach[index][1])!;
      for (let line = startLine; line <= endLine && !inScope; line++) inScope = selected(line);
      if (!inScope) return [];
      digest ??= sha(input);
      const { reportLocation: _rl, stableId, ...stableCandidate } = candidate;
      const id = stableId ?? sha(JSON.stringify([
        file, digest, options.mode ?? 'module', options.dialect ?? sourceDialect(file),
        stableCandidate,
      ]));
      return [{ ...stableCandidate, location, id }];
    });
    if (sites.length) subjects.push({ file, input, sites, digest });
  }
  return { subjects, extraction };
}

const UUID_TOKEN_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const LONG_HEX_TOKEN_RE = /\b[0-9a-f]{8,}\b/gi;
const LONG_NUM_TOKEN_RE = /\b\d{6,}\b/g;

export function detectRunSpecificTestNameHint(missingTests: unknown, extraTests: unknown): string | null {
  if (!Array.isArray(missingTests) || !missingTests.length || !Array.isArray(extraTests) || !extraTests.length) {
    return null;
  }
  const maskName = (name: unknown) => {
    const kinds = new Set<string>();
    let masked = String(name).replace(UUID_TOKEN_RE, () => {
      kinds.add('UUID');
      return '<UUID>';
    });
    masked = masked.replace(LONG_HEX_TOKEN_RE, match => {
      // Require both hex letters (a-f) and digits (0-9) so pure decimal numbers stay numeric IDs
      // and ordinary a-f English words are not misclassified as hex IDs.
      if (!/\d/.test(match) || !/[a-f]/i.test(match)) return match;
      kinds.add('hex ID');
      return '<HEX>';
    });
    masked = masked.replace(LONG_NUM_TOKEN_RE, () => {
      kinds.add('numeric ID');
      return '<NUM>';
    });
    return { masked, kinds };
  };
  const missingByMasked = new Map<string, { originals: Set<unknown>; kinds: Set<string> }>();
  for (const name of missingTests) {
    const { masked, kinds } = maskName(name);
    if (!kinds.size || masked === name) continue;
    const entry = missingByMasked.get(masked) ?? { originals: new Set(), kinds: new Set() };
    entry.originals.add(name);
    for (const k of kinds) entry.kinds.add(k);
    missingByMasked.set(masked, entry);
  }
  if (!missingByMasked.size) return null;
  const matchedKinds = new Set<string>();
  for (const name of extraTests) {
    const { masked, kinds } = maskName(name);
    if (!kinds.size || masked === name) continue;
    const hit = missingByMasked.get(masked);
    if (!hit) continue;
    if (hit.originals.size === 1 && hit.originals.has(name)) continue;
    for (const k of hit.kinds) matchedKinds.add(k);
    for (const k of kinds) matchedKinds.add(k);
  }
  if (!matchedKinds.size) return null;
  const ordered = ['UUID', 'hex ID', 'numeric ID'].filter(k => matchedKinds.has(k));
  return `Test names appear to contain run-specific values (${ordered.join('/')}); use stable test names so baseline and instrumented runs match.`;
}

export function trialReason(status: string, run: RunResult, baseline: { tests?: TestCaseInfo[] }): string | undefined {
  if (status !== 'unstable' || !baseline.tests) return run.statusReason;
  const { baselineTests, bailed, partialAfterError } = trialInventory(run, baseline);
  return inventoryReason(baselineTests.values(), run.tests, identity, run.statusReason, { bailed: bailed || partialAfterError });
}

function trialInventory(run: RunResult, baseline: { tests?: TestCaseInfo[] }) {
  const runTests = run.tests ?? [];
  const baselineTests = new Map<string, TestCaseInfo>((baseline.tests ?? []).map((test) => [identity(test), test]));
  // A module exception prevented registration only in the affected test files.
  if (run.status === 'failed' && run.failedLoadFiles?.length) {
    const missing = new Set(run.failedLoadFiles);
    const presentIds = new Set(runTests.map(identity));
    for (const [id, test] of baselineTests) {
      if (presentIds.has(id)) continue;
      const file = typeof test.testFile === 'string' ? test.testFile : typeof test.file === 'string' ? test.file : undefined;
      if (file && missing.has(file)) baselineTests.delete(id);
    }
  }
  // A run that ended at its first failure lists fewer tests, or lists tests it did not start as skipped. The tests
  // that ran must still be those of the baseline. A run that passed must have run them all.
  const failedTest = run.status === 'failed' && runTests.some(test => test.status === 'failed');
  // Node runs files serially. Only the interrupted file and unstarted files may be incomplete.
  if (failedTest && run.bailed && run.bailedFile) {
    const completed = new Set(run.files);
    completed.delete(run.bailedFile);
    const presentByFile = new Set(runTests.map(test => `${test.testFile ?? test.file ?? ''}\0${identity(test)}`));
    for (const [id, test] of baselineTests) {
      const file = test.testFile ?? test.file;
      if (!completed.has(file) && !presentByFile.has(`${file ?? ''}\0${id}`)) baselineTests.delete(id);
    }
    return { runTests, baselineTests, failedTest, bailed: false, partialAfterError: false };
  }
  const bailed = failedTest && run.bailed === true;
  const partialAfterError = failedTest && Array.isArray(run.errors) && run.errors.length > 0;
  return { runTests, baselineTests, failedTest, bailed, partialAfterError };
}

export function verdict(run: RunResult, baseline: { tests?: TestCaseInfo[] }): string {
  if (!['passed', 'failed'].includes(run.status)) return run.status;
  const { runTests, baselineTests, failedTest, bailed, partialAfterError } = trialInventory(run, baseline);
  const failedParents: TestCaseInfo[] = [];
  // A title can include a value computed by the edit. Only tolerate changes with a real
  // failure and a complete inventory, even when the runner was configured to bail.
  const allowRenames = failedTest && !run.failedLoadFiles?.length &&
    runTests.length === baseline.tests?.length && runTests.length === baselineTests.size;
  let renamed = false;
  let skippedAfterPass = false;
  let pendingAfterPass = false;
  for (const test of runTests) {
    const id = identity(test);
    const original = baselineTests.get(id);
    if (!original || original.browser !== test.browser) return 'unstable';
    if (run.bailed && run.bailedFile && original.testFile && test.testFile && original.testFile !== test.testFile) return 'unstable';
    baselineTests.delete(id); // A duplicate cannot stand in for a missing test.
    if (original.name !== test.name) {
      if (!allowRenames || !test.id || !test.file) return 'unstable';
      renamed = true;
    }
    if (original.status === 'passed' && test.status === 'failed') failedParents.push(original);
    if (test.status === 'pending' && failedTest) {
      if (original.status === 'passed') pendingAfterPass = true;
    } else if (original.status === 'passed' && test.status === 'skipped' && bailed) skippedAfterPass = true;
    else if (original.status === 'passed' ? !['failed', 'passed'].includes(test.status ?? '') : original.status !== test.status) return 'unstable';
  }
  // A failing Node test may never reach the calls that register its subtests.
  if (!bailed && !partialAfterError) {
    for (const missing of baselineTests.values()) {
      if (!failedTest || !missing.testFile || !failedParents.some(parent => parent.testFile === missing.testFile &&
        (missing.nodeAncestorIds?.includes(parent.id!) ?? missing.nodeAncestors?.includes(parent.name!) ?? missing.name?.startsWith(parent.name + ' > ')))) return 'unstable';
    }
  }
  if (renamed && (skippedAfterPass || pendingAfterPass)) return 'unstable';
  if (failedTest && !failedParents.length) return 'unstable';
  return run.status === 'passed' ? 'survived' : 'killed';
}

// Synchronous adapters are used by direct callers. The CLI always awaits the runner, result
// collection and reset in that order, including before a trace retry.
const afterResult = <T, R>(value: T | Promise<T>, next: (v: T) => R | Promise<R>): R | Promise<R> =>
  typeof (value as { then?: unknown } | null | undefined)?.then === 'function' ? (value as Promise<T>).then(next) : next(value as T);
const abortedAttempt = (): RunResult => ({ status: 'error', tests: [], output: 'aborted' });

export function makeAttempt(root: string, subjects: AnalysisSubject[], runner: TrialRunner, copyExclude: string[] | undefined, probeChecks: Map<AnalysisSubject, (workspace: string, file: string) => boolean>, settings: AttemptSettings = {}, copyInclude: string[] = [], afterRun: AfterRunHook | null = null): RunResult | Promise<RunResult> {
  const { tracing = false, activate, trial, witness, coverageSites, synchronousTrace, collect, isBaseline = false, bail = false, signal } = settings;
  if (signal?.aborted) return abortedAttempt();
  const startedAt = performance.now();
  const execute = (workspace: string, temp: string, fresh = true) => {
    if (fresh) settings.onCopy?.(Math.max(0, Math.round(performance.now() - startedAt)));
    const setupStartedAt = settings.onStart ? performance.now() : 0;
    const trace = tracing ? resolve(temp, 'trace.jsonl') : undefined;
    if (trace) mkdirSync(pendingTraceDirectory(trace));
    const files = subjects.map(subject => ({ subject, file: inside(workspace, subject.file) }));
    const preloaded = tracing ? new Set(files.filter(({ file, subject }) => probeChecks.get(subject)!(workspace, file))) : null;
    const binding = preloaded?.size ? freshProbeBinding([...preloaded].map(({ subject }) => subject.input)) : undefined;
    const probePreload = tracing ? installProbe(workspace, binding) : undefined;
    for (const entry of files) {
      const { subject, file } = entry;
      if (!fresh) {
        let original: Buffer;
        try {
          original = readFileSync(inside(root, subject.file));
        } catch (cause) {
          throw new Error(`Source changed during analysis: ${subject.file}`, { cause });
        }
        if (!original.equals(subject.input)) throw new Error(`Source changed during analysis: ${subject.file}`);
      }
      if (sha(readFileSync(file)) !== subject.digest) throw new Error(`Source changed during analysis: ${subject.file}`);
      const observable = tracing ? subject.sites.filter((site) => !site.unobserved) : [];
      if (observable.length) writeFileSync(file, instrument(workspace, subject.file, subject.input, observable as Parameters<typeof instrument>[3],
        preloaded!.has(entry) ? binding : undefined, coverageSites));
      else if (!tracing && trial?.site.location.file === subject.file) {
        const output = rewrite(subject.input, (trial.source as SourceEdit | undefined)?.edit ?? trial.edit, (trial.source as SourceEdit | undefined)?.replacement ?? trial.replacement);
        writeFileSync(file, settings.playwright && /\.(?:[cm]?ts|tsx)$/i.test(file)
          ? playwrightTrialSource(file, output.toString('utf8')) : output);
      }
    }
    let witnessFile: string | undefined;
    if (witness?.rewrite) {
      // A test file with one of its calls wrapped, to record what the call gives where the test makes it.
      writeFileSync(inside(workspace, witness.rewrite.file), witness.rewrite.content);
    } else if (witness?.appendTo) {
      const path = inside(workspace, witness.appendTo);
      appendFileSync(path, witness.source!);
      witnessFile = relative(workspace, path);
    } else if (witness) {
      const folder = inside(workspace, witness.directory!);
      const path = resolve(folder, witness.name!);
      writeFileSync(path, readFileSync(inside(workspace, witness.content!)), { flag: 'wx' });
      witnessFile = relative(workspace, path);
    }
    settings.onRunnerStart?.(Math.max(0, Math.round(performance.now() - setupStartedAt)));
    const runStart = settings.onRunnerEnd ? performance.now() : 0;
    const run = runner(workspace, temp, { trace, active: activate, product: true, trial: (trial !== undefined || activate !== undefined) && !witness && !isBaseline, probePreload, synchronousTrace, isBaseline, bail, witnessFile, signal });
    return afterResult(run, (result: RunResult) => {
      settings.onRunnerEnd?.(performance.now() - runStart);
      if (trial) result = { ...result, durationMs: Math.max(0, Math.round(performance.now() - startedAt)) };
      // Parallel attempts must carry the environment of their own copy through disposal.
      const completed = typeof (run as { then?: unknown })?.then === 'function' ? { ...result, copyEnv: hookEnvironment(temp) } : result;
      if (!tracing && collect) {
        const path = resolve(workspace, collect);
        return { ...completed, collected: existsSync(path) ? readFileSync(path, 'utf8') : '' };
      }
      if (!tracing) return { ...completed, witnessFile, witnessName: witness?.testName };
      const { rows, overlap } = inspectTrace(trace!);
      return { ...completed, trace: rows as TraceRow[] | null, overlap, synchronousTrace };
    });
  };
  const copyOptions = { exclude: copyExclude, include: copyInclude, requiredFiles: settings.testFiles };
  const attempt = settings.lane && trial && !tracing && !witness
    ? settings.lane.run(root, copyOptions, trial.site.location.file, execute)
    : withCopy(root, execute, copyOptions);
  return afterResult(attempt, (result: RunResult) => {
    const reset = signal?.aborted ? undefined : afterRun?.(result, settings);
    return afterResult(reset, () => {
      if (!signal?.aborted && result.overlap && !synchronousTrace && ['passed', 'failed'].includes(result.status)) {
        return makeAttempt(root, subjects, runner, copyExclude, probeChecks, { ...settings, synchronousTrace: true }, copyInclude, afterRun);
      }
      return result;
    });
  });
}

// Sum copy creation time across attempts, including copies created in parallel.
export function trackCopyTime(report: { timings?: Record<string, number> }) {
  return (ms: number) => {
    const timings = report.timings ??= {};
    timings.copyMs = (timings.copyMs ?? 0) + ms;
  };
}

// Plain source edits may share a clean copy within one serial lane.
function plainTrials(root: string, subjects: AnalysisSubject[], options: AnalysisOptions, asynchronous: boolean) {
  const e2e = options.runner === 'e2e' ? createE2eRunner(root, asynchronous, options.config) : undefined;
  const playwright = asynchronous ? runPlaywrightAsync : runPlaywright;
  const node = asynchronous ? runNodeTestAsync : runNodeTest;
  const vitest = asynchronous ? runVitestAsync : runVitest;
  const runnerFor = ({ trial, witness, reachingTestFiles, trialTimeout }: AttemptSettings) => (workspace: string, temp: string, settings: RunnerSettings) => {
    const { isBaseline, witnessFile, signal } = settings;
    const timeout = (trialTimeout ?? (isBaseline ? options['baseline-timeout'] : undefined) ?? options.timeout ?? 60) * 1000;
    if (e2e) return e2e(workspace, temp, { isBaseline, tests: options.test, projects: options.project, config: options.config, timeout, signal: signal as AbortSignal | undefined, bail: trial !== undefined && !witness });
    if (options.runner === 'playwright') {
      const tests = options.test?.length && witnessFile ? [...options.test, witnessFile] : options.test;
      return playwright(workspace, temp, {
        config: options.config, projects: options.project, original: root, tests, timeout, signal: signal as AbortSignal | undefined,
        // A witness run is read test by test, so it runs them all.
        bail: trial !== undefined && !witness, isBaseline,
      });
    }
    if (options.runner === 'node') {
      return node(workspace, temp, {
        concurrency: options.concurrency ?? defaultNodeConcurrency(),
        testFiles: reachingTestFiles ?? options.test, bail: reachingTestFiles !== undefined, trial: trial !== undefined,
        timeout, signal: signal as AbortSignal | undefined,
      });
    }
    return vitest(workspace, temp, {
      ...settings, concurrency: isBaseline ? 1 : options.concurrency, config: options.config, testFiles: options.test, project: options.project, testProjects: options.testProjects, testSpecs: options.testSpecs, timeout,
    });
  };
  let checked = false;
  return (settings: AttemptSettings = {}) => {
    if (!checked && !e2e && options.runner !== 'node' && !options.signal?.aborted) {
      checkRunnerBeforeCopy(root, options.runner ?? 'vitest', options.config);
      checked = true;
    }
    return makeAttempt(root, subjects, runnerFor(settings), options['copy-exclude'], new Map(),
      { ...settings, playwright: options.runner === 'playwright', onCopy: options.onCopy, signal: options.signal, testFiles: options.test }, options['copy-include']);
  };
}

export function sourceTrials(root: string, subjects: AnalysisSubject[], options: AnalysisOptions) {
  return plainTrials(root, subjects, options, false);
}

export function sourceTrialsAsync(root: string, subjects: AnalysisSubject[], options: AnalysisOptions) {
  const attempt = plainTrials(root, subjects, options, true);
  return async (settings: Record<string, unknown> = { isBaseline: true }) => attempt(settings);
}

function indexObservations(trace: TraceRow[] | null | undefined, baseline: { tests: TestCaseInfo[] }): IndexedObservations {
  const tests = new Map<string, TestCaseInfo>(baseline.tests.filter((test) => test.status === 'passed').map((test) => [identity(test), test]));
  const bySite = new Map<string, TraceRow[]>();
  const loaded = new Set<string>();
  const loadedFiles = new Set<string>();
  for (const row of trace ?? []) {
    if (typeof row?.site === 'string') {
      let rows = bySite.get(row.site);
      if (!rows) bySite.set(row.site, rows = []);
      rows.push(row);
    }
    if (Array.isArray(row?.loaded)) for (const site of row.loaded) loaded.add(site);
    if (Array.isArray(row?.loadedFiles)) for (const file of row.loadedFiles) loadedFiles.add(file);
  }
  return { tests, bySite, loaded, loadedFiles };
}

function validComparisonRow(site: CandidateSite, row: TraceRow): boolean {
  return Array.isArray(row.operands) && row.operands.length === 2 && row.operands.every(Number.isSafeInteger) &&
    row.operator === site.operator && compare(site.operator!, row.operands[0], row.operands[1]) === row.result;
}

// Every nonzero integer shift changes at least one of the two outcomes adjacent to the boundary.
function integerBoundaryPinned({ site, observation }: { site: CandidateSite; observation: MatchedObservations }): boolean {
  if (!observation.complete) return false;
  const adjacent = site.operator === '>=' || site.operator === '<' ? -1 : 1;
  let equal = false;
  let neighbor = false;
  for (const { operands } of observation.rows) {
    const [left, right] = operands!;
    equal ||= left === right;
    neighbor ||= left - right === adjacent;
    if (equal && neighbor) return true;
  }
  return false;
}

function matchObservations(site: CandidateSite, { tests, bySite, loaded }: IndexedObservations, fileLoaded = loaded.has(site.id)): MatchedObservations {
  const rows = bySite.get(site.id) ?? [];
  const observed = new Map<string, [number, number][]>();
  let complete = rows.length > 0;
  for (const row of rows) {
    const key = row.identity ? identity(row.identity) : null;
    const hasValidIdentity = (key !== null && tests.has(key)) || row.concurrent === true;
    if (!hasValidIdentity || !validComparisonRow(site, row)) {
      complete = false;
    } else if (key !== null && tests.has(key)) {
      if (!observed.has(key)) observed.set(key, []);
      observed.get(key)!.push(row.operands!);
    }
  }
  const values = complete ? undefined : comparedValues(site, rows, tests);
  return { observed, rows, complete, tests, loaded: fileLoaded, ...(values ? { values } : {}) };
}

// Every evaluation of the comparison with the values it compared, or nothing when one of them cannot be read back:
// an object, text beside a number, or a Date that compares as something else than its time.
function comparedValues(site: CandidateSite, rows: TraceRow[], tests: Map<string, TestCaseInfo>): ComparedValues[] | undefined {
  if (!rows.length || !['<', '<=', '>', '>='].includes(site.operator ?? '')) return undefined;
  const out: ComparedValues[] = [];
  for (const row of rows) {
    const key = row.identity ? identity(row.identity) : null;
    const known = key !== null && tests.has(key);
    const recorded = row.values as unknown;
    let pair: [OrderedValue, OrderedValue];
    let kind: RecordedValue[0] = 'number';
    if (validComparisonRow(site, row)) pair = row.operands!;
    else if (Array.isArray(recorded) && recorded.length === 2 && recorded.every(isRecordedValue)) {
      pair = [valueOfRecord(recorded[0]), valueOfRecord(recorded[1])];
      kind = recorded[1][0];
    } else return undefined;
    if ((!known && row.concurrent !== true) || row.operator !== site.operator || !isComparablePair(...pair) ||
        compareValues(site.operator!, ...pair) !== row.result) return undefined;
    out.push({ left: pair[0], right: pair[1], result: row.result!, kind, ...(known ? { test: key! } : {}), ...(row.concurrent ? { concurrent: true } : {}) });
  }
  return out;
}

const sameValue = (a: OrderedValue, b: OrderedValue): boolean => a === b || (isNaNValue(a) && isNaNValue(b));

// The gap around a threshold that is constant by its text and by its recorded values.
function valueThreshold(site: CandidateSite, observation: MatchedObservations, leftText: string, isConstant: () => boolean): ValueThresholdInfo | null {
  const { values } = observation;
  if (!values?.length) return null;
  const { right: threshold, kind } = values[0];
  if (values.some(row => !sameValue(row.right, threshold)) || !isConstant()) return null;
  const inputs = values.map(row => row.left);
  const gap = valueThresholdGap(site.operator!, threshold, inputs, kind);
  return gap && { ...gap, threshold, kind, computed: isComputedValue(leftText, inputs) };
}

function thresholdLookup(subject: AnalysisSubject): (site: CandidateSite) => ThresholdMeta | null {
  let offsets: Uint32Array;
  let byOperator: Map<string, Map<number, ThresholdMeta>> | undefined;
  return (site: CandidateSite) => {
    if (!byOperator) {
      const source = subject.input.toString();
      offsets = byteOffsets(source);
      byOperator = new Map();
      for (const { operator, ...entry } of callableComparisonSites(source, subject.file)) {
        let entries = byOperator.get(operator);
        if (!entries) byOperator.set(operator, entries = new Map());
        const left = offsets[entry.from];
        if (!entries.has(left)) entries.set(left, entry);
      }
    }
    const entry = byOperator.get(site.operator ?? '')?.get(site.left![0]);
    if (entry && offsets[entry.literalFrom] === site.right![0] && offsets[entry.literalTo] === site.right![1]) return entry;
    return null;
  };
}

function callableThreshold(_subject: AnalysisSubject, site: CandidateSite, observations: MatchedObservations, specification: Record<string, ThresholdContract>, lookupThreshold: (site: CandidateSite) => ThresholdMeta | null): CallableThresholdInfo | null {
  if (!observations.complete || !observations.rows.length) return null;
  const rawMeta = lookupThreshold(site);
  if (!rawMeta) return null;
  let thresholdValue = rawMeta.threshold;
  if (rawMeta.isLiteral) {
    if (observations.rows.some((row) => row.operands![1] !== thresholdValue)) return null;
  } else {
    const observed = observations.rows[0].operands![1];
    if (!Number.isSafeInteger(observed) || observations.rows.some((row) => row.operands![1] !== observed)) return null;
    thresholdValue = observed;
  }
  const meta = rawMeta.threshold === thresholdValue ? rawMeta : { ...rawMeta, threshold: thresholdValue };
  const contract = Object.hasOwn(specification, meta.functionName) ? specification[meta.functionName] : null;
  const specified = contract !== null && contract.operator === site.operator && contract.threshold === meta.threshold &&
    typeof contract.rationale === 'string' && contract.rationale.trim().length > 0;
  const inputs = observations.rows.map((row) => row.operands![0]);
  return { meta, gap: null, specified, inputs, contract };
}

function constantThreshold(site: CandidateSite, observation: MatchedObservations, callable: CallableThresholdInfo | null): ConstantThresholdInfo | null {
  if (!observation.complete || !observation.rows.length || !['<', '<=', '>', '>='].includes(site.operator ?? '')) return null;
  const value = observation.rows[0].operands![1];
  if (observation.rows.some((row) => row.operands![1] !== value)) return null;
  const inputs = observation.rows.map((row) => row.operands![0]);
  return {
    operator: site.operator!,
    value,
    inputs,
    min: callable?.specified ? callable.contract?.min : undefined,
    max: callable?.specified ? callable.contract?.max : undefined,
    gap: null,
    reachability: null,
  };
}

function variableMargin(site: CandidateSite, observation: MatchedObservations, constant: ConstantThresholdInfo | null): VariableMarginInfo | null {
  if (constant || !observation.complete || !observation.rows.length || !['<', '<=', '>', '>='].includes(site.operator ?? '')) return null;
  const pairs = observation.rows.map((row) => row.operands!);
  return { operator: site.operator!, pairs, gap: null };
}

const isBoundaryEquivalentShift = (operator: string, threshold: number, alternate: number): boolean =>
  (operator === '>=' || operator === '<') ? alternate === threshold + 1 : alternate === threshold - 1;

export function matchComparisonSiteIgnore(subject: AnalysisSubject, site: CandidateSite, ruleName: string, replacement: string, directivesByFile = new Map<string, Map<number, unknown>>()): IgnoreMatch | undefined {
  if (ruleName === site.rule && site.auditIgnoreReason !== undefined && site[tmtIgnoreLineSymbol] !== undefined) {
    return { reason: site.auditIgnoreReason, key: site[tmtIgnoreLineSymbol] };
  }
  let directives = directivesByFile.get(subject.file);
  if (!directives) {
    directives = tmtIgnoreDirectives(subject.input.toString('utf8'), undefined, subject.file);
    directivesByFile.set(subject.file, directives);
  }
  if (!directives.size) return undefined;
  const isRhsRule = ruleName === 'comparison-threshold/v1' || ruleName === 'comparison-margin/v1' || ruleName === 'comparison-tighten/v1' ||
    ruleName === VALUE_THRESHOLD_RULE;
  const charOffsetOf = (byteOff: number | undefined) => byteOff !== undefined
    ? subject.input.subarray(0, byteOff).toString('utf8').length
    : undefined;
  const opByte = (site.operatorEdit ?? site.edit)?.[0] ?? site.location.start;
  const opLine = site.location.line - 1;
  const opCol = site.location.column;
  const opChar = charOffsetOf(opByte);
  const leftByte = site.left?.[0];
  const rightByte = site.right?.[0];
  const locBytes: number[] = [];
  if (leftByte !== undefined) locBytes.push(leftByte);
  if (isRhsRule && rightByte !== undefined) locBytes.push(rightByte);
  const locs = locBytes.length ? byteLocations(subject.input, locBytes) : [];
  let cursor = 0;
  const leftLoc = leftByte !== undefined ? { line: locs[cursor++] - 1, col: locs[cursor++], char: charOffsetOf(leftByte) } : null;
  const rightLoc = isRhsRule && rightByte !== undefined ? { line: locs[cursor++] - 1, col: locs[cursor++], char: charOffsetOf(rightByte) } : null;

  // Group candidate columns & offsets per target line so `@col` and inline `/* tmt:ignore[...] */`
  // work consistently across operator, expression-start, and RHS-start positions.
  const perLine = new Map<number, { columns: number[]; offsets: number[] }>();
  const addPoint = (line: number, col: number | undefined, charOff: number | undefined) => {
    let bucket = perLine.get(line);
    if (!bucket) {
      bucket = { columns: [], offsets: [] };
      perLine.set(line, bucket);
    }
    if (col !== undefined && !bucket.columns.includes(col)) bucket.columns.push(col);
    if (charOff !== undefined && !bucket.offsets.includes(charOff)) bucket.offsets.push(charOff);
  };
  addPoint(opLine, opCol, opChar);
  if (leftLoc) addPoint(leftLoc.line, leftLoc.col, leftLoc.char);
  if (rightLoc) addPoint(rightLoc.line, rightLoc.col, rightLoc.char);

  for (const [line, bucket] of perLine) {
    const matched = matchTmtIgnoreDetail(directives as Map<number, never>, line, ruleName, {
      column: bucket.columns[0],
      columns: bucket.columns,
      replacement,
      offset: bucket.offsets[0],
      offsets: bucket.offsets,
    });
    if (matched !== undefined) return matched as IgnoreMatch;
  }
  return undefined;
}

export function planFocusedTrials(subjects: PlannableSubject[], trace: ReadonlyArray<TraceRow | BridgeTraceRow> | null | undefined, baseline: { tests: TestCaseInfo[] }, specification: Record<string, ThresholdContract>, displaceThresholds: boolean | undefined, excludeRules: unknown[] = [], observationsIncomplete = false): FocusedTrial[] {
  const excludedRuleSet = new Set((excludeRules ?? []).map(r => String(r).trim()).filter(Boolean));
  const sites: Array<{
    subject: AnalysisSubject;
    site: CandidateSite;
    observation: MatchedObservations;
    tightened: Partial<FocusedTrial> | null;
    callable: CallableThresholdInfo | null;
    constant: ConstantThresholdInfo | null;
    margin: VariableMarginInfo | null;
    reachability: ReachabilityConstraint | null;
    valueGap: ValueThresholdInfo | null;
  }> = [];
  const thresholdRequests: ConstantThresholdInfo[] = [];
  const marginRequests: VariableMarginInfo[] = [];
  const observations = indexObservations(trace as TraceRow[] | null | undefined, baseline);
  for (const subject of subjects as AnalysisSubject[]) {
    // A trace can omit the load marker for an individual comparison.
    const fileLoaded = observations.loadedFiles.has(subject.file) ||
      subject.sites.some(({ id }) => observations.loaded.has(id) || observations.bySite.has(id));
    const lookupThreshold = thresholdLookup(subject);
    const lookupReachability = subjectReachability(subject.file, subject.input);
    const isConstantAt = constantThresholdLookup(subject.file, subject.input);
    const { charOffset: charsBefore, lookup: lookupLoop } = createLoopCounterLookup(subject.input);
    for (const site of subject.sites) {
      const observation = matchObservations(site, observations, fileLoaded);
      const tightened = observationsIncomplete ? null : tightenComparison(subject.input, site, observation, Boolean(displaceThresholds)) as Partial<FocusedTrial> | null;
      const callable = observationsIncomplete ? null : callableThreshold(subject, site, observation, specification, lookupThreshold);
      const constant = observationsIncomplete ? null : constantThreshold(site, observation, callable);
      const margin = observationsIncomplete ? null : variableMargin(site, observation, constant);
      const lhsText = site.left ? subject.input.subarray(site.left[0], site.left[1]).toString('utf8') : '';
      const charOffset = charsBefore(site.location?.start ?? site.edit[0]);
      const reachability = lookupReachability(lhsText, charOffset) ??
        lookupLoop(charOffset, lhsText);
      if (constant) {
        constant.reachability = reachability;
        thresholdRequests.push(constant);
      }
      if (margin) marginRequests.push(margin);
      const valueGap = observationsIncomplete || !site.right ? null
        : valueThreshold(site, observation, lhsText, () => isConstantAt(charsBefore(site.right![0]), charsBefore(site.right![1])));
      sites.push({ subject, site, observation, tightened, callable, constant, margin, reachability, valueGap });
    }
  }
  const gaps = thresholdGaps(thresholdRequests.map(({ operator, value, inputs, min, max }) => ({
    operator, threshold: value, observations: inputs, min, max,
  })));
  thresholdRequests.forEach((entry, index) => {
    entry.gap = filterReachableThresholdGap(gaps[index], entry.reachability, entry.value, entry.operator, entry.inputs) ?? null;
  });
  const mGaps = marginGaps(marginRequests.map(({ operator, pairs }) => ({ operator, pairs })));
  marginRequests.forEach((entry, index) => { entry.gap = mGaps[index]; });

  const directivesByFile = new Map<string, Map<number, unknown>>();
  const ignoreForTrial = (subject: AnalysisSubject, site: CandidateSite, ruleName: string, replacement: string) =>
    matchComparisonSiteIgnore(subject, site, ruleName, replacement, directivesByFile);

  const trials: FocusedTrial[] = [];
  const decodedSubjectText = new WeakMap<AnalysisSubject, string>();
  for (const { subject, site, observation, tightened, callable, constant, margin, reachability, valueGap } of sites) {
    if (callable && constant) callable.gap = constant.gap;
    const comparisonMeta: ComparisonMeta | undefined = site.left && site.right
      ? {
        expression: normalizeComparisonExpression(subject.input.subarray(site.left[0], site.right[1]).toString('utf8')),
        left: normalizeComparisonExpression(subject.input.subarray(site.left[0], site.left[1]).toString('utf8')),
        right: normalizeComparisonExpression(subject.input.subarray(site.right[0], site.right[1]).toString('utf8')),
        operator: site.operator,
      }
      : undefined;
    let subjectText: string | undefined;
    if (comparisonMeta) {
      subjectText = decodedSubjectText.get(subject);
      if (subjectText === undefined) {
        const text: string = subject.input.toString('utf8');
        subjectText = text;
        decodedSubjectText.set(subject, text);
      }
    }
    const boundaryIgnored = ignoreForTrial(subject, site, site.rule, site.replacement);
    const boundary: FocusedTrial = {
      site, edit: site.edit, replacement: site.replacement, source: site.source, rule: site.rule,
      observation, threshold: callable, thresholdGap: constant?.gap ?? null, marginGap: margin?.gap ?? null,
      reachability, ...(valueGap ? { valueGap } : {}),
      ...(comparisonMeta ? { comparison: comparisonMeta, subjectText } : {}),
      ...(boundaryIgnored !== undefined ? { ignored: boundaryIgnored.reason, ignoredSourceLine: boundaryIgnored.key } : {}),
    };
    if (!excludedRuleSet.has(site.rule)) {
      trials.push(boundary);
    }
    let thresholdAdjustment: number | undefined;
    if (constant?.gap?.alternate !== undefined && !excludedRuleSet.has('comparison-threshold/v1')) {
      const { alternate } = constant.gap;
      const rhsText = subject.input.subarray(site.right![0], site.right![1]).toString();
      const isLiteral = /^-?\s*\d+$/.test(rhsText) && Number(rhsText.replace(/\s+/g, '')) === constant.value;
      if (isLiteral && isBoundaryEquivalentShift(site.operator!, constant.value, alternate)) {
        boundary.equivalentOnSafeIntegers = [`${site.operator} ${alternate}`];
      } else {
        thresholdAdjustment = alternate - constant.value;
        const replacement = isLiteral ? String(alternate) : shiftedReplacement(subject.input, site, thresholdAdjustment);
        const ignored = ignoreForTrial(subject, site, 'comparison-threshold/v1', replacement);
        trials.push({
          site, edit: site.right!, replacement, rule: 'comparison-threshold/v1', observation,
          adjustment: thresholdAdjustment, thresholdValue: constant.value, isLiteralThreshold: isLiteral,
          thresholdGap: constant.gap, threshold: callable,
          ...(comparisonMeta ? { comparison: comparisonMeta, subjectText } : {}),
          ...(ignored !== undefined ? { ignored: ignored.reason, ignoredSourceLine: ignored.key } : {}),
        });
      }
    }
    if (valueGap && !excludedRuleSet.has(VALUE_THRESHOLD_RULE)) {
      const replacement = valueLiteral(valueGap.alternate, valueGap.kind);
      const ignored = ignoreForTrial(subject, site, VALUE_THRESHOLD_RULE, replacement);
      trials.push({
        site, edit: site.right!, replacement, rule: VALUE_THRESHOLD_RULE, observation, valueGap,
        moveTo: recordOf(valueGap.alternate, valueGap.kind),
        ...(comparisonMeta ? { comparison: comparisonMeta, subjectText } : {}),
        ...(ignored !== undefined ? { ignored: ignored.reason, ignoredSourceLine: ignored.key } : {}),
      });
    }
    let marginAdjustment: number | undefined;
    if (margin?.gap?.alternate !== undefined && !excludedRuleSet.has('comparison-margin/v1')) {
      const { alternate } = margin.gap;
      if (!isBoundaryEquivalentShift(site.operator!, 0, alternate)) {
        marginAdjustment = alternate;
        const replacement = shiftedReplacement(subject.input, site, alternate);
        const ignored = ignoreForTrial(subject, site, 'comparison-margin/v1', replacement);
        trials.push({
          site, edit: site.right!, replacement,
          rule: 'comparison-margin/v1', observation, adjustment: alternate, marginGap: margin.gap,
          ...(comparisonMeta ? { comparison: comparisonMeta } : {}),
          ...(ignored !== undefined ? { ignored: ignored.reason, ignoredSourceLine: ignored.key } : {}),
        });
      }
    }
    if (tightened && !excludedRuleSet.has('comparison-tighten/v1') && tightened.adjustment !== thresholdAdjustment && tightened.adjustment !== marginAdjustment) {
      const ignored = ignoreForTrial(subject, site, 'comparison-tighten/v1', tightened.replacement!);
      trials.push({
        ...(tightened as FocusedTrial),
        threshold: callable,
        ...(comparisonMeta ? { comparison: comparisonMeta } : {}),
        ...(ignored !== undefined ? { ignored: ignored.reason, ignoredSourceLine: ignored.key } : {}),
      });
    }
  }
  return trials;
}

function sitesForIndependentCoverage(subjects: AnalysisSubject[], trace: TraceRow[], baseline: { tests: TestCaseInfo[] }): Set<string> {
  const index = indexObservations(trace, baseline);
  const sites = new Set<string>();
  for (const { sites: candidates } of subjects) {
    for (const site of candidates) {
      const observation = matchObservations(site, index);
      if (observation.complete && observation.observed.size < index.tests.size) sites.add(site.id);
    }
  }
  return sites;
}

function indexFocusedCoverage(trace: TraceRow[], sites: Set<string>): Map<string, Map<string | null, number>> {
  const coverage = new Map<string, Map<string | null, number>>();
  for (const row of trace) {
    if (!row?.hit || !sites.has(row.hit)) continue;
    let counts = coverage.get(row.hit);
    if (!counts) coverage.set(row.hit, counts = new Map());
    const key = row.identity ? identity(row.identity) : null;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return coverage;
}

export function matchesFocusedCoverage(observed: Map<string, unknown[]>, counts: Map<string | null, number> | undefined): boolean {
  if (!observed.size || counts?.size !== observed.size) return false;
  for (const [test, hits] of counts) {
    if (observed.get(test as string)?.length !== hits) return false;
  }
  return true;
}

const deterministicWarnedSymbol = Symbol('targeted-mutation-ts/deterministic-binary-warned');

export function warnIfDecisionBinaryUnavailable(
  options: { deterministic?: boolean; runner?: string; [key: string]: unknown },
  available: () => boolean = hasDecisionBinary,
  write: (message: string) => void = (message) => { process.stderr.write(message); },
): boolean {
  if (!options.deterministic || options.runner === 'node' || options.runner === 'e2e') return false;
  if ((options as Record<symbol, unknown>)[deterministicWarnedSymbol]) return false;
  if (available()) return false;
  (options as Record<symbol, unknown>)[deterministicWarnedSymbol] = true;
  write('Warning: --deterministic requested, but the Lean decision binary (tmt-decide) is unavailable; deterministic skips that depend on the Lean decision binary are disabled.\n');
  return true;
}

const INSTRUMENTED_FAILED_TEST_LIMIT = 5;
const INSTRUMENTED_HINT_FILE_LIMIT = 3;

export interface InstrumentedFailedTest {
  file?: string;
  name?: string;
}

export interface InstrumentedSummary {
  status: string;
  timeoutSeconds?: number;
  failedTests?: InstrumentedFailedTest[];
  failedTestCount?: number;
  differingTests?: { missing?: string[]; extra?: string[] };
  hint?: string;
  [key: string]: unknown;
}

export function summarizeInstrumentedRun(
  tracedStatus: string,
  traced: Pick<RunResult, 'status' | 'tests'> | null | undefined,
  baseline: { tests?: TestCaseInfo[] } | null | undefined,
  baselineTimeoutSeconds: number,
  selection: Pick<AnalysisOptions, 'related' | 'test'> = {},
): InstrumentedSummary {
  const summary: InstrumentedSummary = { status: tracedStatus === 'survived' ? 'passed' : tracedStatus };
  if (tracedStatus === 'survived') return summary;
  if (traced?.status === 'timeout') {
    summary.timeoutSeconds = baselineTimeoutSeconds;
    return summary;
  }
  const tracedTests = Array.isArray(traced?.tests) ? traced.tests : [];
  const failedEntries = tracedTests.filter((t) => t.status === 'failed');
  if (failedEntries.length > 0) {
    summary.failedTests = failedEntries.slice(0, INSTRUMENTED_FAILED_TEST_LIMIT).map((t) => ({
      ...(t.file !== undefined ? { file: t.file } : {}),
      ...(t.name !== undefined ? { name: t.name } : {}),
    }));
    summary.failedTestCount = failedEntries.length;
    const failedFiles = [...new Set(
      failedEntries
        .map((t) => (typeof t.file === 'string' && !/[\p{Cc}\u2028\u2029]/u.test(t.file) ? t.file : ''))
        .filter(Boolean),
    )];
    if (failedFiles.length > 0) {
      const shownFiles = failedFiles.slice(0, INSTRUMENTED_HINT_FILE_LIMIT);
      const related = selection.related || selection.test?.some(file => !file.startsWith('!')) ? '' : '--related ';
      const excludeFlags = shownFiles
        .map((file) => `--test '!${file.replaceAll("'", "'\\''")}'`)
        .join(' ');
      const extraFiles = failedFiles.length > shownFiles.length ? ` (+${failedFiles.length - shownFiles.length} more)` : '';
      summary.hint = `Instrumented recording failed in ${shownFiles.join(', ')}${extraFiles}; exclude ${failedFiles.length === 1 ? 'it' : 'them'} with ${related}${excludeFlags}`;
    } else {
      summary.hint = 'Instrumented recording failed; review the failed tests before retrying.';
    }
  }
  if (Array.isArray(traced?.tests) && Array.isArray(baseline?.tests)) {
    const baseMap = new Map<string, TestCaseInfo>(baseline.tests.map((t) => [identity(t), t]));
    const tracedMap = new Map<string, TestCaseInfo>(traced.tests.map((t) => [identity(t), t]));
    const missingEntries = [...baseMap].filter(([k]) => !tracedMap.has(k)).map(([, t]) => t);
    const extraEntries = [...tracedMap].filter(([k]) => !baseMap.has(k)).map(([, t]) => t);
    const missingTests = missingEntries.map((t) => `${t.file} > ${t.name}`).slice(0, 5);
    const extraTests = extraEntries.map((t) => `${t.file} > ${t.name}`).slice(0, 5);
    if (missingTests.length || extraTests.length) {
      summary.differingTests = {
        ...(missingTests.length ? { missing: missingTests } : {}),
        ...(extraTests.length ? { extra: extraTests } : {}),
      };
      if (!summary.hint) {
        const byGroup = new Map<string, { missing: string[]; extra: string[] }>();
        for (const t of missingEntries) {
          const gk = JSON.stringify([t.project ?? '', t.file ?? '']);
          const entry = byGroup.get(gk) ?? { missing: [], extra: [] };
          entry.missing.push(t.name ?? '');
          byGroup.set(gk, entry);
        }
        for (const t of extraEntries) {
          const gk = JSON.stringify([t.project ?? '', t.file ?? '']);
          const entry = byGroup.get(gk);
          if (entry) entry.extra.push(t.name ?? '');
        }
        for (const { missing, extra } of byGroup.values()) {
          const dynamicHint = detectRunSpecificTestNameHint(missing, extra);
          if (dynamicHint) {
            summary.hint = dynamicHint;
            break;
          }
        }
      }
    }
  }
  return summary;
}

function leanSkips(trials: FocusedTrial[], baseline: { tests: TestCaseInfo[] }, deterministic: boolean, coverage: Map<string, Map<string | null, number>>): Set<number> {
  if (!deterministic || baseline.tests.some((test) => test.retry || test.repeats || test.concurrent)) return new Set();
  const requests: Record<string, unknown>[] = [];
  const indices: number[] = [];
  for (const [index, trial] of trials.entries()) {
    const { site, rule, observation } = trial;
    if (!observation.complete) continue;
    if (observation.observed.size !== observation.tests.size &&
        !matchesFocusedCoverage(observation.observed, coverage.get(site.id))) continue;
    const literal = rule === 'comparison-threshold/v1' && trial.isLiteralThreshold === true;
    const margin = rule === 'comparison-margin/v1' && Number.isSafeInteger(trial.adjustment);
    if (!literal && !margin && rule !== site.rule) continue;
    indices.push(index);
    requests.push({
      candidate: site.id, traceCandidate: site.id, complete: true, deterministic,
      original: site.operator,
      replacement: literal ? { [literalKey[site.operator!]]: Number(trial.replacement) }
        : margin ? { [shiftKey[site.operator!]]: trial.adjustment }
          : trial.replacement,
      observations: observation.rows.map((row) => row.operands),
    });
  }
  const accepted = checkReplay(requests as Parameters<typeof checkReplay>[0]);
  return new Set(indices.filter((_, position) => accepted?.[position] === true));
}

const HTTP_STATUS_CODE_PROP_RE = /\??\.statusCode$/;
const HTTP_RECEIVER_STATUS_RE = /^(?:res|resp|response|httpRes|httpResp|httpResponse|reply|r)\??\.status$/i;
const HTTP_STATUS_IDENT_RE = /^(?:statusCode|httpStatus|httpStatusCode|responseStatus|responseStatusCode)$/i;
const GENERIC_STATUS_PROP_RE = /\??\.status$/;

export function detectHttp1xxStatusBoundaryNote({ rule, lhsExpr, rhsValue, witnessLhs, sourceText, location }: {
  rule?: string;
  lhsExpr?: string;
  rhsValue?: number;
  witnessLhs?: number;
  sourceText?: string;
  location?: Partial<SourceLocation>;
} = {}): { note: string; ignoreSelector?: string } | null {
  if (!rule || !['comparison-boundary/v1', 'comparison-threshold/v1', 'comparison-margin/v1'].includes(rule)) return null;
  if (rhsValue !== 200) return null;
  if (!Number.isSafeInteger(witnessLhs) || witnessLhs! < 100 || witnessLhs! >= 200) return null;
  const lhs = String(lhsExpr ?? '').trim().replace(/^\(+|\)+$/g, '').trim();
  if (!lhs) return null;
  let isHttpStatus = HTTP_STATUS_CODE_PROP_RE.test(lhs) ||
    HTTP_RECEIVER_STATUS_RE.test(lhs) ||
    HTTP_STATUS_IDENT_RE.test(lhs);
  if (!isHttpStatus && (lhs === 'status' || GENERIC_STATUS_PROP_RE.test(lhs)) && typeof sourceText === 'string' && location?.line !== undefined && location.line >= 1) {
    const lineText = sourceText.split(/\r\n|[\n\r]/)[location.line - 1] ?? '';
    const escapedLhs = lhs.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const sameLhsRangeRe = new RegExp(`(?:^|[^\\w$.])${escapedLhs}\\s*(?:>=|<=|<|>)\\s*(?:300|400|500)\\b`);
    isHttpStatus = sameLhsRangeRe.test(lineText);
  }
  if (!isHttpStatus) return null;
  const selectorRule = rule.replace(/\/v\d+$/, '');
  return {
    note: `HTTP 1xx status (${witnessLhs}) is handled internally by standard HTTP clients (RFC 9110) and is typically unreachable in real HTTP tests`,
    ...(location?.column !== undefined ? { ignoreSelector: `${selectorRule}@${location.column}` } : {}),
  };
}

function formatSuggestedAssertion(callExpr: string, expected: unknown, runner = 'vitest'): string {
  const formatted = Object.is(expected, -0) ? '-0' : JSON.stringify(expected);
  if (runner === 'node') {
    return `assert.equal(${callExpr}, ${formatted})`;
  }
  return `expect(${callExpr}).toBe(${formatted})`;
}

function markMinMaxBoundary(gap: DiagnosticRecord, trial: FocusedTrial): void {
  const { site, observation, subjectText } = trial;
  if (!observation.complete || !observation.rows.length || (gap.kind !== 'ASSERTION GAP' && gap.kind !== 'INPUT GAP')) return;
  let nonNegative = true;
  for (const row of observation.rows) {
    if (row.negativeZero || !validComparisonRow(site, row)) return;
    const [left, right] = row.operands!;
    if (left === right && !Object.is(left, right)) return;
    if (left < 0 || right < 0) nonNegative = false;
  }
  if (!isMinMaxBoundary(subjectText, site.location.file, site.location, site.operator, gap.kind === 'ASSERTION GAP' || nonNegative)) return;
  Object.assign(gap, {
    equivalenceHint: 'likely-equivalent',
    equivalenceReason: 'likely equivalent: the min/max branches select equal operands at the boundary',
    ignoreSelector: `comparison-boundary@${site.location.column}`,
  });
}

// A survivor that no operand explains is still a gap: its operands were not integers, or some of its evaluations
// were not recorded. Edits of the complete built-in set are counted as other survivors, not as gaps.
function unexplainedSurvivor(trial: FocusedTrial, result: Record<string, unknown>): GapDiagnostic | null {
  const { site, observation } = trial;
  if (result.status !== 'survived' || (site.unobserved && !/\/v\d+$/.test(trial.rule))) return null;
  const hasUnusableOperands = observation.rows.some((row) => !validComparisonRow(site, row));
  return {
    kind: 'SURVIVED',
    site: site.id,
    location: site.location,
    rule: trial.rule,
    ...(result.original !== undefined ? { expression: result.original as string } : {}),
    ...(site.equivalenceHint ? { equivalenceHint: site.equivalenceHint, equivalenceReason: site.equivalenceReason }
      : hasUnusableOperands ? { note: 'some recorded operands are not safe integers, so the missing input cannot be named' } : {}),
  };
}

function isIntegerLiteralText(text: string | undefined): boolean {
  if (typeof text !== 'string') return false;
  let trimmed = text.trim();
  while (trimmed.startsWith('(') && trimmed.endsWith(')')) trimmed = trimmed.slice(1, -1).trim();
  return /^[+-]?\s*(?:0|[1-9][0-9_]*)$/.test(trimmed);
}

// Why no input can tell a surviving boundary edit apart: the two sides are never equal. Only complete recordings
// against a literal threshold that agree with the constraint support this; a variable RHS could take another value.
function unreachableBoundaryReason({ site, rule, observation, reachability, comparison, isLiteralThreshold }: FocusedTrial, observationsIncomplete: boolean): string | null {
  if (observationsIncomplete || !observation.complete || rule !== site.rule || !reachability) return null;
  if (!isLiteralThreshold && !isIntegerLiteralText(comparison?.right)) return null;
  const right = observation.rows[0]?.operands?.[1];
  if (right === undefined || observation.rows.some((row) => row.operands![1] !== right)) return null;
  if (isBoundaryReachable(reachability, right, observation.rows.map((row) => row.operands![0]))) return null;
  return `Equivalent at this boundary: the left operand can never equal ${right} (${reachability.kind} constraint)`;
}

// The same findings for a comparison whose operands are not all safe integers.
function diagnoseValues(trial: FocusedTrial, result: Record<string, unknown>, observationsIncomplete: boolean): GapDiagnostic | null {
  const { site, observation, valueGap, comparison } = trial;
  const rows = observation.values;
  if (result.status !== 'survived' || !rows?.length) return null;
  const moved = trial.moveTo ? valueOfRecord(trial.moveTo) : undefined;
  const edited = (left: OrderedValue, right: OrderedValue): boolean =>
    moved === undefined ? compareValues(trial.replacement, left, right) : compareValues(site.operator!, left, moved);
  const shown = (row: ComparedValues): [number | string, number | string] => [jsonValue(row.left, row.kind), jsonValue(row.right, row.kind)];
  const common = {
    site: site.id, location: site.location, rule: trial.rule, operator: site.operator,
    ...(comparison ? { comparison } : {}),
  };
  const differing = rows.filter(row => edited(row.left, row.right) !== row.result);
  if (differing.length) {
    const tests = [...new Set(differing.flatMap(row => row.test ?? []))].map(key => testcase(observation.tests.get(key)!));
    const [example] = differing;
    return {
      kind: 'ASSERTION GAP', ...common, tests,
      ...(tests.length ? {} : example.concurrent ? { concurrentTests: true } : { outsideTests: true }),
      example: { operands: shown(example), original: example.result, mutant: !example.result },
    };
  }
  if (observationsIncomplete) return null;
  const left = comparison?.left ?? 'the left side';
  const reachedTests = Array.isArray(result.reachedTests) && result.reachedTests.length ? { reachedTests: result.reachedTests } : {};
  if (rows.every(row => isNaNValue(row.left))) {
    const invalid = rows[0].kind === 'Date' ? 'an invalid date' : 'NaN';
    return { kind: 'INPUT GAP', ...common, ...reachedTests, missing: `a test in which \`${left}\` is a number: it was ${invalid} in every recorded evaluation, and no threshold changes that comparison` };
  }
  const computed = valueGap?.computed ?? isComputedValue(left, rows.map(row => row.left));
  const uncertain = computed ? { uncertain: true, note: 'these values are computed or read from a clock, so a test may not reach one exact value' } : {};
  if (!valueGap) {
    const right = rows[0].right;
    const constant = rows.every(row => sameValue(row.right, right));
    return {
      kind: 'INPUT GAP', ...common, ...reachedTests, ...uncertain,
      ...(constant ? { witness: { operands: [jsonValue(right, rows[0].kind), jsonValue(right, rows[0].kind)], original: compareValues(site.operator!, right, right), mutant: edited(right, right), expectation: 'hypothetical-operands' } }
        : { missing: `a test in which both sides of \`${comparison?.expression ?? site.operator}\` are equal` }),
    };
  }
  const { threshold, kind, witness } = valueGap;
  const inputs = displayInterval(valueGap.inputs, kind);
  return {
    kind: 'INPUT GAP', ...common, ...reachedTests, ...uncertain,
    ...(witness === undefined ? {} : {
      witness: { operands: [jsonValue(witness, kind), jsonValue(threshold, kind)], original: compareValues(site.operator!, witness, threshold), mutant: edited(witness, threshold), expectation: 'hypothetical-operands' },
    }),
    missing: `a test in which \`${left}\` is ${witness === undefined ? '' : `${displayValue(witness, kind)} or elsewhere `}in ${inputs}`,
    untestedInputs: { text: `no test has \`${left}\` in ${inputs}; every threshold there passes`, inputs: jsonInterval(valueGap.inputs, kind), thresholds: jsonInterval(valueGap.thresholds, kind) },
  };
}

function diagnose(trial: FocusedTrial, result: Record<string, unknown>, root: string | undefined, runner = 'vitest', observationsIncomplete = false): GapDiagnostic | null {
  if (result.status !== 'survived') return null;
  if (trial.observation.values && (trial.moveTo || trial.rule === trial.site.rule) && !trial.source) return diagnoseValues(trial, result, observationsIncomplete);
  const { site, threshold, observation } = trial;
  function values(lhs: number, rhs: number) {
    const original = compare(site.operator!, lhs, rhs);
    const mutant = trial.adjustment !== undefined ? compare(site.operator!, lhs, rhs + trial.adjustment)
      : compare(trial.replacement, lhs, rhs);
    return { original, mutant };
  }
  const differs = ([lhs, rhs]: [number, number]) => {
    const { original, mutant } = values(lhs, rhs);
    return original !== mutant;
  };
  const tests = [...observation.observed].filter(([, operands]) => operands.some(differs))
    .map(([key]) => testcase(observation.tests.get(key)!));
  // A Worker can prove a difference without recording a test identity. Its absence can never prove a missing input.
  const differingRow = observation.rows.find((row) => validComparisonRow(site, row) && differs(row.operands!));
  if (tests.length || differingRow) {
    const example = differingRow?.operands;
    const zeroDiffEq = trial.rule === 'comparison-boundary/v1' &&
      isZeroDiffBoundaryEquivalent(trial.subjectText, site.location?.file, site.location, site.operator);
    return {
      kind: 'ASSERTION GAP',
      site: site.id,
      rule: trial.rule,
      operator: site.operator,
      ...(trial.comparison ? { comparison: trial.comparison } : {}),
      location: site.location,
      tests,
      ...(!tests.length && differingRow?.concurrent ? { concurrentTests: true } : {}),
      ...(!tests.length && !differingRow?.concurrent ? { outsideTests: true } : {}),
      ...(example ? { example: { operands: example, ...values(example[0], example[1]) } } : {}),
      ...(zeroDiffEq ? {
        equivalenceHint: 'likely-equivalent',
        equivalenceReason: 'likely equivalent: when both sides are equal, the difference is 0 either way',
        ignoreSelector: `comparison-boundary@${site.location.column}`,
      } : {}),
    };
  }
  if (observationsIncomplete || !observation.complete) return null;
  const binary = observation.rows[0]?.operands;
  if (!binary) return null;
  const isConstantRhs = observation.rows.every((row) => row.operands![1] === binary[1]);
  const gap = trial.rule === 'comparison-threshold/v1' ? trial.thresholdGap : null;
  const mGap = trial.rule === 'comparison-margin/v1' ? trial.marginGap : null;
  const input = gap?.witness ?? (mGap?.witness !== undefined ? binary[1] + mGap.witness : binary[1] + (trial.adjustment ?? 0));
  const comparison = values(input, binary[1]);
  const expected = gap?.expected ?? mGap?.expected ?? comparison.original;
  const mutant = gap?.mutant ?? mGap?.mutant ?? comparison.mutant;
  const constantThreshold = threshold && threshold.meta.threshold === binary[1];
  const specified = constantThreshold && threshold.specified &&
    input >= (threshold.contract?.min ?? Number.MIN_SAFE_INTEGER) && input <= (threshold.contract?.max ?? Number.MAX_SAFE_INTEGER);
  const callExpr = constantThreshold ? `${threshold.meta.functionName}(${input})` : undefined;
  const suggestedTest = callExpr ? formatSuggestedAssertion(callExpr, expected, runner) : undefined;
  let exampleCall: string | undefined;
  const rhsDependsOnLeft = trial.comparison && new RegExp(`\\b${trial.comparison.left.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(trial.comparison.right);
  if (!suggestedTest && isConstantRhs && !rhsDependsOnLeft && trial.comparison && trial.subjectText && root) {
    const testSources: string[] = [];
    const seenTestFiles = new Set<string>();
    for (const t of observation.tests?.values?.() ?? []) {
      if (!t?.file || seenTestFiles.has(t.file)) continue;
      seenTestFiles.add(t.file);
      try {
        const abs = inside(root, t.file);
        if (existsSync(abs)) testSources.push(readFileSync(abs, 'utf8'));
      } catch {}
      if (testSources.length >= 4) break;
    }
    try {
      exampleCall = synthesizeExampleCall(trial.subjectText, site.location?.file, site.location, trial.comparison.left, input, testSources);
    } catch {}
  }
  const http1xxNote = isConstantRhs
    ? detectHttp1xxStatusBoundaryNote({
      rule: trial.rule,
      lhsExpr: trial.comparison?.left,
      rhsValue: binary[1],
      witnessLhs: input,
      sourceText: trial.subjectText,
      location: site.location,
    })
    : null;
  const reachedTests = Array.isArray(result.reachedTests) ? result.reachedTests : undefined;
  return {
    kind: 'INPUT GAP', site: site.id, location: site.location,
    ...(mGap ? { rule: 'comparison-margin/v1' } : {}),
    ...(trial.comparison ? { comparison: trial.comparison } : {}),
    witness: {
      input: constantThreshold ? input : undefined, operands: [input, binary[1]],
      ...(callExpr ? { call: callExpr } : {}),
      ...(mGap ? { margin: mGap.witness } : {}),
      original: expected, mutant,
      expectation: specified ? 'specification' : constantThreshold ? 'original' : 'hypothetical-operands',
    },
    ...(reachedTests?.length ? { reachedTests } : {}),
    observed: { operands: binary },
    observedInputs: constantThreshold ? [...new Set(threshold.inputs)].sort((a, b) => a - b) : undefined,
    suggestedTest,
    ...(exampleCall ? { exampleCall } : {}),
    ...(http1xxNote ?? {}),
    feasibleThresholds: gap?.interval ?? trial.thresholdGap?.interval ?? (constantThreshold ? threshold.gap?.interval : undefined),
    ...(mGap || trial.marginGap ? { feasibleMargins: (mGap ?? trial.marginGap)!.interval } : {}),
  };
}

async function verifyVitestWitness(root: string, attempt: PreparedTrials['attempt'], baseline: { tests: TestCaseInfo[] }, trial: FocusedTrial, gap: GapDiagnostic, signal?: AbortSignal) {
  const testFile = baseline.tests.find((test) => test.status === 'passed')!.file!;
  try {
    inside(root, testFile);
  } catch {
    return { baselineWithWitness: 'unconfirmed', rewriteWithWitness: 'unconfirmed' };
  }
  const target = relative(dirname(testFile), trial.site.location.file).split(sep).join('/');
  const modulePath = target.startsWith('../') ? target : './' + target;
  const key = trial.site.id.slice(0, 20);
  const testName = 'TMT generated threshold witness ' + key;
  const { functionName } = trial.threshold!.meta;
  const { input, original } = gap.witness!;
  const witness = {
    appendTo: testFile, testName,
    source: `
import { expect as __tmtExpect_${key}, it as __tmtIt_${key} } from 'vitest';
import { ${functionName} as __tmtSubject_${key} } from ${JSON.stringify(modulePath)};
__tmtIt_${key}(${JSON.stringify(testName)}, () => __tmtExpect_${key}(__tmtSubject_${key}(${input})).toBe(${original}));
`,
  };
  const originalRun = signal?.aborted ? abortedAttempt() : await attempt({ witness });
  const changedRun = signal?.aborted ? abortedAttempt() : await attempt({ witness, trial });
  return verifyWitnessRuns(baseline, originalRun, changedRun);
}

function browserSummary(run: RunResult) {
  return { attempt: run.attempt, runnerPid: run.runnerPid, serverPid: run.serverPid, status: run.status,
    tests: run.tests?.map((test) => ({ ...testcase(test), browser: test.browser, worker: test.worker, status: test.status })) };
}

function witnessCases(baseline: { tests: TestCaseInfo[] }, run: RunResult): TestCaseInfo[] {
  const isWitness = (test: TestCaseInfo) => test.file === run.witnessFile && (!run.witnessName || test.name === run.witnessName);
  const witnesses = run.tests?.filter(isWitness);
  const original = run.tests?.filter((test) => !isWitness(test)) ?? [];
  if (!witnesses?.length || original.some((test) => !['passed', 'skipped'].includes(test.status ?? '')) ||
      verdict({ status: 'passed', tests: original }, baseline) !== 'survived') return [];
  return witnesses;
}

function verifyWitnessRuns(baseline: { tests: TestCaseInfo[] }, original: RunResult, changed: RunResult) {
  const passed = witnessCases(baseline, original);
  const failed = witnessCases(baseline, changed);
  const baselineAccepted = original.status === 'passed' && passed.length > 0 && passed.every(test => test.status === 'passed');
  const matching = baselineAccepted && changed.status === 'failed' && failed.length === passed.length &&
    failed.some(test => test.status === 'failed') &&
    verdict({ status: 'failed', tests: failed }, { tests: passed }) === 'killed';
  return {
    baselineWithWitness: baselineAccepted ? 'passed' : 'unconfirmed',
    rewriteWithWitness: matching ? 'failed' : 'unconfirmed',
  };
}

// Find the byte offset of the first executable top-level position (after leading directives and imports)
// so the reachability probe runs even when a CommonJS module returns early before EOF.
export function reachabilityProbeOffset(file: string, input: Buffer): number {
  try {
    const text = input.toString('utf8');
    const ts: typeof import('typescript') = loadTypeScript();
    const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
    const parseDiagnostics = (tree as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics;
    if (parseDiagnostics?.length) return input.length;
    if (!tree.statements.length) return input.length;
    let insertPos = 0;
    let inPrologue = true;
    for (const stmt of tree.statements) {
      if (inPrologue && ts.isExpressionStatement(stmt) && ts.isStringLiteral(stmt.expression)) {
        insertPos = stmt.end;
        continue;
      }
      inPrologue = false;
      if (ts.isImportDeclaration(stmt) || ts.isImportEqualsDeclaration(stmt)) {
        insertPos = stmt.end;
        continue;
      }
      break;
    }
    if (insertPos === 0) insertPos = tree.statements[0].getStart(tree);
    return Buffer.byteLength(text.slice(0, insertPos), 'utf8');
  } catch {
    return input.length;
  }
}

async function analyzeBrowserRewrites(root: string, subjects: AnalysisSubject[], report: AnalysisReportState, options: AnalysisOptions, specification: { playwright?: PlaywrightSpecEntry[] }) {
  const baselineTimeoutSeconds = options['baseline-timeout'] ?? options.timeout ?? 60;
  const attempt = sourceTrialsAsync(root, subjects, { ...options, onCopy: trackCopyTime(report) });
  // As on node:test, a run with an edit active that did not pass may leave external state (a database the
  // webServer writes) behind, so the reset hook runs before the next run starts.
  const afterFailedTrial = async (status: string, site: CandidateSite, run: RunResult) => {
    if (options.signal?.aborted || !options['after-failed-trial'] || ['survived', 'ignored', 'unreached', 'passed'].includes(status)) return;
    const hookRes = await runAfterFailedTrialHookAsync(options['after-failed-trial'], {
      cwd: root,
      reason: status,
      mutantId: site.id,
      workspace: root,
      originalRoot: root,
      env: run.copyEnv ?? lastCopyEnvironment(),
      timeoutMs: (options.timeout ?? 60) * 1000,
      signal: options.signal,
    });
    recordAfterFailedTrialResult(options, hookRes);
  };

  // Pre-plan sites so runs where every selected edit is already resolved (ignored / prior-report / checkpoint)
  // avoid starting a redundant browser baseline or executing any trials.
  const directivesByFile = new Map<string, Map<number, unknown>>();
  const excludedRuleSet = new Set((options['exclude-rule'] ?? []).map((r) => String(r).trim()).filter(Boolean));
  const planned: PlannedSite[] = [];
  let needsExecution = false;
  // First pass: identify scoped prior-killed matches so --sample-prior-killed N applies inside the active scope.
  const scopedCandidates: Array<{ subject: AnalysisSubject; site: CandidateSite; ignored?: IgnoreMatch; auditIgnored: boolean; prior: PriorKilledEntry | null }> = [];
  const priorMatches: Array<{ id: number; sortKey: string }> = [];
  for (const subject of subjects) {
    for (const site of subject.sites) {
      if (excludedRuleSet.has(site.rule)) continue;
      if (options.shardKeys && !options.shardKeys.has(
        `${site.location.file}:${site.location.start}:${site.location.end}:${site.rule}:${site.replacement}`,
      )) continue;
      const ignored = matchComparisonSiteIgnore(subject, site, site.rule, site.replacement, directivesByFile);
      const auditIgnored = ignored !== undefined && options['audit-ignores'] === true;
      const prior = (!options.audit && !auditIgnored && ignored === undefined)
        ? matchPriorKilled(options.skipKilledMap, {
          location: site.location,
          edit: site.edit,
          rule: site.rule,
          operator: site.operator,
          original: site.original ?? site.operator,
          replacement: site.replacement,
        })
        : null;
      const idx = scopedCandidates.length;
      scopedCandidates.push({ subject, site, ignored, auditIgnored, prior });
      if (prior) {
        priorMatches.push({
          id: idx,
          sortKey: `${site.location.file}:${site.location.start}:${site.location.end}:${site.rule}:${site.replacement}`,
        });
      }
    }
  }
  const sampledPriorIndices = selectSampledPriorIds(priorMatches, options['sample-prior-killed']!);

  for (const [idx, { subject, site, ignored, auditIgnored, prior }] of scopedCandidates.entries()) {
    if (ignored !== undefined && !auditIgnored) {
      planned.push({ kind: 'ignored', subject, site, ignored });
      continue;
    }
    if (!options.audit && !auditIgnored && !sampledPriorIndices.has(idx)) {
      if (prior) {
        planned.push({ kind: 'prior', subject, site, prior });
        continue;
      }
      const cached = options.checkpointStore?.get(checkpointKeyForTrial({ ...site, location: site.location })) as CheckpointOutcome | null | undefined;
      if (cached) {
        planned.push({ kind: 'cached', subject, site, cached });
        continue;
      }
    }
    needsExecution = true;
    const sampledPrior = sampledPriorIndices.has(idx) ? prior : null;
    planned.push({ kind: 'run', subject, site, ignored, auditIgnored, sampledPrior });
  }
  if (!planned.length) return report;
  // One source rewrite per edit says whether the suite still passes, not whether it ran the edited code: a
  // survivor here may never have been reached, so it is no proof that the scope was exercised.
  report.capabilities = { reachability: false, ...(report.runner === 'e2e' ? { operandRecording: false } : {}) };

  const pendingProbes = new Set<string>();
  const singleFiles = new Set<string>();
  const unchanged = new Set<string>();
  if (options.probeReachability) {
    const seen = new Set<string>();
    for (const { kind, subject } of planned) {
      if (kind !== 'run') continue;
      if (seen.has(subject.file)) pendingProbes.add(subject.file);
      seen.add(subject.file);
    }
    if (report.runner === 'e2e') {
      for (const file of seen) if (!pendingProbes.has(file)) singleFiles.add(file);
    }
  }
  const runnableCount = planned.filter(item => item.kind === 'run').length;
  let baseline: RunResult | null = null;
  if (needsExecution) {
    const baselineStartedAt = Date.now();
    options.onProgress?.('Running baseline tests...');
    baseline = await attempt({ isBaseline: true });
    const baselineMs = Math.max(0, Date.now() - baselineStartedAt);
    report.timings = { ...report.timings, baselineMs };
    report.baseline = browserSummary(baseline);
    if (baseline.status !== 'passed' && !cutBySignal(options.signal, baseline)) {
      return { ...report, evaluation: 'baseline_error', baseline: {
        ...(report.baseline as ReturnType<typeof browserSummary>),
        ...(baseline.statusReason ? { statusReason: baseline.statusReason } : {}),
        ...(baseline.hints ? { hints: baseline.hints } : {}),
        ...(baseline.status === 'timeout' ? { timeoutSeconds: baselineTimeoutSeconds } : {}),
        ...(baseline.files?.length ? { files: baseline.files } : {}),
        ...(baseline.fileErrors?.length ? { fileErrors: baseline.fileErrors } : {}),
        output: baseline.output, errors: baseline.errors, failedTests: failedTests(baseline),
      } };
    }
    if (baseline.status === 'passed') {
      const eta = formatInitialEta(options.runner === 'e2e' ? e2eTrialEstimate(baselineMs) : baselineMs, runnableCount, 1);
      const count = report.runner === 'e2e' ? baseline.tests!.filter(test => test.status !== 'skipped').length : baseline.tests!.length;
      options.onProgress?.(`Baseline passed (${count} tests${formatBaselineElapsed(baselineMs)}). Running ${runnableCount} mutant(s)${eta}...`);
      Object.defineProperty(report, baselineRunSymbol, { value: { status: baseline.status, tests: baseline.tests, plain: true }, enumerable: false, configurable: true });
    }
  } else {
    const reason = planned.some(p => p.kind === 'cached') ? 'checkpoint'
      : planned.some(p => p.kind === 'prior') ? 'prior-report' : 'ignored';
    report.baseline = { status: 'skipped', reason };
  }

  report.evaluation = 'evaluated';
  report.instrumented = { status: 'unavailable', reason: 'browser-observations-unavailable' };
  const trialsStartedAt = Date.now();
  const remainingEta = createRemainingEta();
  let completed = 0;
  const trialCompleted = (site: CandidateSite, status: string, ms: number) => {
    completed++;
    const eta = remainingEta(Date.now() - trialsStartedAt, completed, runnableCount);
    options.onProgress?.(`Trials: ${completed}/${runnableCount} completed (${sanitizeText(site.location.file)}:${site.location.line} ${status}, ${(ms / 1000).toFixed(1)}s)${eta}`);
  };
  for (const item of planned) {
    const { subject, site } = item;
    if (item.kind === 'ignored') {
      report.mutants.push({
        id: site.id, site: site.id, location: site.location, rule: site.rule, operator: site.operator,
        original: site.original ?? site.operator,
        edit: site.edit, replacement: site.replacement, status: 'ignored', statusReason: item.ignored.reason,
        evidence: 'ignored',
        [tmtIgnoreLineSymbol]: item.ignored.key,
      });
      continue;
    }
    if (item.kind === 'prior') {
      report.mutants.push({
        id: site.id, site: site.id, location: site.location, rule: site.rule, operator: site.operator,
        original: site.original ?? subject.input.subarray(site.edit[0], site.edit[1]).toString('utf8'),
        edit: site.edit, replacement: site.replacement, status: 'killed', evidence: 'prior-report',
        ...(item.prior.tests ? { tests: item.prior.tests } : {}),
      });
      continue;
    }
    if (item.kind === 'cached') {
      const { diagnostic, ...outcome } = item.cached;
      report.mutants.push({
        id: site.id, site: site.id, location: site.location, rule: site.rule, operator: site.operator,
        original: site.original ?? subject.input.subarray(site.edit[0], site.edit[1]).toString('utf8'),
        edit: site.edit, replacement: site.replacement,
        ...outcome,
        evidence: outcome.evidence ?? 'checkpoint',
        [checkpointRestoredSymbol]: true,
      });
      const suppressConventionalE2eDiagnostic = report.runner === 'e2e' && options.mutators === 'full' &&
        !String(site.rule ?? '').includes('/') && !diagnostic?.requirement;
      if (diagnostic && !suppressConventionalE2eDiagnostic) report.diagnostics.push(diagnostic);
      continue;
    }
    if (options.signal?.aborted) {
      report.mutants.push(interruptedSiteResult(site, options.signal).result);
      continue;
    }
    const trial = { site, edit: site.edit, replacement: site.replacement, source: site.source };
    // A single kill already demonstrates reachability. Probe only a potential survivor.
    const early = singleFiles.has(subject.file) ? await attempt({ trial }) : undefined;
    if (early && cutBySignal(options.signal, early)) {
      report.mutants.push(interruptedSiteResult(site, options.signal!).result);
      continue;
    }
    const earlyStatus = early && verdict(early, baseline!);
    const delayedProbe = earlyStatus === 'survived';
    if (pendingProbes.delete(subject.file) || delayedProbe) {
      const at = reachabilityProbeOffset(subject.file, subject.input);
      const probe = await attempt({ trial: { site, edit: [at, at], replacement: "\n;throw new Error('__tmt_reachability_probe__');\n" } });
      if (cutBySignal(options.signal, probe)) {
        report.mutants.push(interruptedSiteResult(site, options.signal!).result);
        continue;
      }
      const status = verdict(probe, baseline!);
      await afterFailedTrial(status, site, probe);
      if (status === 'survived') {
        unchanged.add(subject.file);
        if (report.runner === 'e2e') {
          const warning = `Warning: source reachability probe for ${sanitizeText(subject.file)} did not fail the test suite; the app may be serving a prebuilt bundle (e.g. next start / vite preview) instead of loading edited source files.`;
          if (typeof options.onProgress === 'function') {
            options.onProgress(warning);
          } else {
            process.stderr.write(`${warning}\n`);
          }
        }
      }
    }
    const { ignored, auditIgnored } = item;
    if (unchanged.has(subject.file)) {
      report.evaluation = 'incomplete';
      if (auditIgnored) {
        report.mutants.push({
          id: site.id, site: site.id, location: site.location, rule: site.rule, operator: site.operator,
          original: site.original ?? subject.input.subarray(site.edit[0], site.edit[1]).toString('utf8'),
          edit: site.edit, replacement: site.replacement, status: 'ignored', statusReason: ignored!.reason,
          evidence: 'ignored',
          auditStatus: 'unevaluated',
          [tmtIgnoreLineSymbol]: ignored!.key,
        });
      } else {
        report.mutants.push({
          id: site.id, site: site.id, location: site.location, rule: site.rule, operator: site.operator,
          original: site.original ?? subject.input.subarray(site.edit[0], site.edit[1]).toString('utf8'),
          edit: site.edit, replacement: site.replacement, status: 'unevaluated',
          ...(options.audit && (delayedProbe || report.runner === 'e2e') ? { audit: { status: 'inconclusive' as const, source: 'unevaluated' } } : {}),
          statusReason: report.runner === 'e2e'
            ? 'The source reachability probe exception did not fail the test suite (the app may be serving a prebuilt bundle such as next start / vite preview or catching module load errors)'
            : 'No runtime switch observations were recorded and the source reachability probe exception did not fail the test suite (the app may be serving a prebuilt bundle or catching module load errors)',
          ...(item.sampledPrior ? { priorKilled: priorProvenance(item.sampledPrior) } : {}),
        });
      }
      trialCompleted(site, 'unevaluated', early?.durationMs ?? 0);
      continue;
    }
    const mutant = early ?? (options.signal?.aborted ? null : await attempt({ trial }));
    if (cutBySignal(options.signal, mutant)) {
      report.mutants.push(interruptedSiteResult(site, options.signal!).result);
      continue;
    }
    const durationMs = mutant!.durationMs!;
    const actualStatus = earlyStatus ?? verdict(mutant!, baseline!);
    await afterFailedTrial(actualStatus, site, mutant!);
    if (auditIgnored) {
      report.mutants.push({
        id: site.id, site: site.id, location: site.location, rule: site.rule, operator: site.operator,
        original: site.original ?? subject.input.subarray(site.edit[0], site.edit[1]).toString('utf8'),
        edit: site.edit, replacement: site.replacement, status: 'ignored', statusReason: ignored!.reason,
        evidence: 'ignored',
        durationMs, auditStatus: actualStatus,
        ...(actualStatus === 'killed' ? { auditTests: mutant!.tests!.filter((test) => test.status === 'failed').map(testcase) } : {}),
        [tmtIgnoreLineSymbol]: ignored!.key,
      });
      if (actualStatus === 'error') report.evaluation = 'incomplete';
      trialCompleted(site, actualStatus, durationMs);
      continue;
    }
    const startupError = report.runner === 'playwright' && actualStatus === 'error'
      ? mutant!.errors?.[0] : undefined;
    const reason = trialReason(actualStatus, mutant!, baseline!) || (typeof startupError === 'string' ? startupError : undefined);
    const result: FocusedResult = {
      id: site.id, site: site.id, location: site.location, rule: site.rule, operator: site.operator,
      original: site.original ?? subject.input.subarray(site.edit[0], site.edit[1]).toString('utf8'),
      edit: site.edit,
      replacement: site.replacement, durationMs, status: actualStatus, evidence: 'reexecuted', run: browserSummary(mutant!),
      ...(reason ? { statusReason: reason } : {}),
      ...(item.sampledPrior ? { priorKilled: priorProvenance(item.sampledPrior) } : {}),
    };
    if (result.status === 'killed') result.tests = mutant!.tests!.filter((test) => test.status === 'failed').map(testcase);
    if (options.audit && (report.runner === 'playwright' || report.runner === 'e2e')) {
      // The trial itself is the fresh source rewrite requested by --audit.
      result.audit = {
        status: ['killed', 'survived'].includes(actualStatus) ? 'reexecuted' : 'inconclusive',
        source: actualStatus, run: result.run,
      };
    } else if (options.audit) {
      const replay = options.signal?.aborted ? null : await attempt({ trial });
      if (cutBySignal(options.signal, replay)) {
        result.audit = { status: 'inconclusive', source: 'unevaluated' };
      } else {
        const replayed = verdict(replay!, baseline!);
        await afterFailedTrial(replayed, site, replay!);
        const agrees = ['killed', 'survived'].includes(replayed) && replayed === result.status;
        result.audit = { status: agrees ? 'agreed' : 'mismatch', source: replayed, run: browserSummary(replay!) };
        if (!agrees && ['killed', 'survived'].includes(result.status)) {
          result.status = 'unstable';
          const replayReason = trialReason(replayed, replay!, baseline!);
          if (replayReason) result.statusReason = replayReason;
        }
      }
    }
    report.mutants.push(result);
    if (result.status === 'error') report.evaluation = 'incomplete';

    let diagnostic: DiagnosticRecord | null = null;
    const match = (Array.isArray(specification.playwright) && specification.playwright.find((entry) =>
      entry.file === subject.file && entry.operator === site.operator && entry.rule === site.rule &&
      (entry.line === undefined || entry.line === site.location.line))) as PlaywrightSpecEntry | undefined;
    if (result.status === 'survived') {
      if (match?.witness && typeof match.requirement === 'string') {
        const witness = {
          content: match.witness, name: 'tmt-witness-' + randomUUID() + '.spec.ts',
          directory: match.witnessDirectory ?? dirname(baseline!.tests!.find((test) => test.status === 'passed')!.file!),
        };
        const original = options.signal?.aborted ? abortedAttempt() : await attempt({ witness });
        // A witness that fails on the original source may have left state behind, like any failed run.
        await afterFailedTrial(original.status, site, original);
        const changed = options.signal?.aborted ? abortedAttempt() : await attempt({ witness, trial });
        await afterFailedTrial(changed.status, site, changed);
        diagnostic = {
          kind: 'SURVIVED', site: site.id, location: site.location, requirement: match.requirement, suggestedTestFile: match.witness,
          verification: verifyWitnessRuns(baseline as FocusedBaseline, original, changed),
        };
        report.diagnostics.push(diagnostic);
      } else if (!(report.runner === 'e2e' && options.mutators === 'full' && !String(site.rule ?? '').includes('/'))) {
        // A specification adds witnesses for the edits it names; a survivor it does not name is still a gap.
        // Under --runner e2e --mutators full, conventional (non-targeted) survivors remain other survivors rather than targeted gaps.
        diagnostic = {
          kind: 'SURVIVED',
          site: site.id,
          location: site.location,
          rule: site.rule,
          ...(site.original !== undefined ? { expression: site.original } : {}),
          ...(site.equivalenceHint ? { equivalenceHint: site.equivalenceHint, equivalenceReason: site.equivalenceReason } : {}),
          mutations: [{
            rule: site.rule,
            edit: site.edit,
            replacement: site.replacement,
            evidence: 'reexecuted',
            ...(site.original !== undefined ? { original: site.original } : {}),
          }],
        };
        report.diagnostics.push(diagnostic);
      }
    }
    if (options.checkpointStore && !options.deferCheckpointRecord) {
      options.checkpointStore.record(checkpointKeyForTrial(result), result, diagnostic ?? undefined);
    }
    trialCompleted(site, result.status!, durationMs);
  }
  if (options.audit && (report.runner === 'playwright' || report.runner === 'e2e')) {
    let reexecuted = 0;
    let inconclusive = 0;
    for (const mutant of report.mutants) {
      let status = mutant.audit?.status;
      if (!mutant.audit && typeof mutant.auditStatus === 'string') {
        status = definitive(mutant.auditStatus) ? 'reexecuted' : 'inconclusive';
      }
      if (status === 'reexecuted') reexecuted++;
      if (status === 'inconclusive') inconclusive++;
    }
    report.audit = { reexecuted, ...(inconclusive ? { inconclusive } : {}) };
  }
  if (needsExecution) report.timings = { ...report.timings, trialsMs: Math.max(0, Date.now() - trialsStartedAt) };
  return finishRewrites(report, options);
}

function finishRewrites(report: AnalysisReportState, options: AnalysisOptions) {
  if (report.evaluation === 'evaluated' && hasUnevaluatedSurvivor(report.mutants)) report.evaluation = 'incomplete';
  if (options.signal?.aborted) {
    report.interrupted = true;
    report.evaluation = 'incomplete';
    report.unevaluatedCount = report.mutants.filter((m) => m.status === 'unevaluated').length;
  }
  return applyAfterFailedTrialTotals(report, options);
}

export function nodeBaselineError(baseline: RunResult, timeoutSeconds: number) {
  const errors = baseline.errors?.length
    ? baseline.errors
    : (baseline.statusReason ? [baseline.statusReason] : []);
  return {
    status: baseline.status,
    ...(baseline.status === 'timeout' ? baseline.suiteTimedOut
      ? { timeoutSeconds, hints: ['Increase --baseline-timeout <seconds> or narrow the suite with --test <file|glob>.'] }
      : { suiteTimedOut: false, hints: ['An individual test timed out. Check its timeout setting in node:test.'] }
      : {}),
    ...(baseline.statusReason ? { statusReason: baseline.statusReason } : {}),
    ...(baseline.files?.length ? { files: baseline.files } : {}),
    ...(baseline.fileErrors?.length ? { fileErrors: baseline.fileErrors } : {}),
    output: baseline.output,
    errors,
    failedTests: failedTests(baseline),
  };
}

function restoreNodeCheckpointMutant(site: CandidateSite, cached: CheckpointOutcome): SiteOutcome {
  const { diagnostic, ...outcome } = cached;
  return {
    result: {
      id: site.id,
      site: site.id,
      location: site.location,
      rule: site.rule,
      operator: site.operator,
      original: site.original ?? site.operator,
      edit: site.edit,
      replacement: site.replacement,
      ...outcome,
      evidence: outcome.evidence ?? 'checkpoint',
      [checkpointRestoredSymbol]: true,
    },
    diagnostic: diagnostic ?? null,
  };
}

// Whether the signal stopped this run before its tests finished. A run that completed keeps its verdict.
export function cutBySignal(signal: AbortSignal | undefined, run: { status?: string } | null | undefined): boolean {
  return Boolean(signal?.aborted) && !['passed', 'failed'].includes(run?.status ?? '');
}

// An edit whose trial the signal cut, or that never started: it says nothing about the tests.
function interruptedSiteResult(site: CandidateSite, signal: AbortSignal) {
  return {
    result: {
      id: site.id,
      site: site.id,
      location: site.location,
      rule: site.rule,
      operator: site.operator,
      original: site.original,
      edit: site.edit,
      replacement: site.replacement,
      status: 'unevaluated',
      statusReason: `Interrupted by signal (${signal.reason || 'SIGTERM'})`,
      evidence: 'reexecuted',
    },
    diagnostic: null,
  };
}

function buildNodeTrialResult(site: CandidateSite, mutant: RunResult, baseline: { tests?: TestCaseInfo[] }): SiteOutcome {
  const status = verdict(mutant, baseline);
  const reason = trialReason(status, mutant, baseline);
  const result = {
    id: site.id,
    site: site.id,
    location: site.location,
    rule: site.rule,
    operator: site.operator,
    original: site.original ?? site.operator,
    edit: site.edit,
    replacement: site.replacement,
    durationMs: mutant.durationMs,
    status,
    evidence: 'reexecuted',
    ...(reason ? { statusReason: reason } : {}),
    ...(status === 'killed' ? { tests: (mutant.tests ?? []).filter((test) => test.status === 'failed').map(testcase) } : {}),
  };
  const diagnostic = status === 'survived'
    ? {
      kind: 'SURVIVED',
      site: site.id,
      location: site.location,
      rule: site.rule,
      ...(site.original !== undefined ? { expression: site.original } : {}),
      ...(site.equivalenceHint ? { equivalenceHint: site.equivalenceHint, equivalenceReason: site.equivalenceReason } : {}),
      mutations: [{
        rule: site.rule,
        edit: site.edit,
        replacement: site.replacement,
        evidence: 'reexecuted',
        ...(site.original !== undefined ? { original: site.original } : {}),
      }],
    }
    : null;
  return { result, diagnostic };
}

function collectSourceSites(subjects: AnalysisSubject[], options: AnalysisOptions): Array<{ subject: AnalysisSubject; site: CandidateSite; trial: { site: CandidateSite; edit: ByteSpan; replacement: string; source?: string }; ignored?: IgnoreMatch }> {
  const entries: Array<{ subject: AnalysisSubject; site: CandidateSite; trial: { site: CandidateSite; edit: ByteSpan; replacement: string; source?: string }; ignored?: IgnoreMatch }> = [];
  const directivesByFile = new Map<string, Map<number, unknown>>();
  const excludedRuleSet = new Set((options['exclude-rule'] ?? []).map((r: unknown) => String(r).trim()).filter(Boolean));
  for (const subject of subjects) {
    for (const site of subject.sites) {
      if (excludedRuleSet.has(site.rule)) continue;
      if (options.shardKeys && !options.shardKeys.has(
        `${site.location.file}:${site.location.start}:${site.location.end}:${site.rule}:${site.replacement}`,
      )) continue;
      const ignored = matchComparisonSiteIgnore(subject, site, site.rule, site.replacement, directivesByFile);
      entries.push({
        subject,
        site,
        trial: { site, edit: site.edit, replacement: site.replacement, source: site.source },
        ...(ignored !== undefined ? { ignored } : {}),
      });
    }
  }
  return entries;
}

function ignoredSiteResult(site: CandidateSite, ignored: IgnoreMatch) {
  return {
    result: {
      id: site.id,
      site: site.id,
      location: site.location,
      rule: site.rule,
      operator: site.operator,
      original: site.original ?? site.operator,
      edit: site.edit,
      replacement: site.replacement,
      status: 'ignored',
      statusReason: ignored.reason,
      evidence: 'ignored',
      [tmtIgnoreLineSymbol]: ignored.key,
    },
    diagnostic: null,
  };
}

function createAfterRunHook(root: string, options: AnalysisOptions): ((run: RunResult, settings: AttemptSettings) => void) | null;
function createAfterRunHook(root: string, options: AnalysisOptions, runHook: typeof runAfterFailedTrialHookAsync): ((run: RunResult, settings: AttemptSettings) => void | Promise<void>) | null;
function createAfterRunHook(root: string, options: AnalysisOptions, runHook: typeof runAfterFailedTrialHook | typeof runAfterFailedTrialHookAsync = runAfterFailedTrialHook) {
  if (!options?.['after-failed-trial']) return null;
  ensureAfterFailedTrialTracker(options);
  return (run: RunResult, settings: AttemptSettings) => {
    const edited = settings?.trial || settings?.witness || settings?.activate;
    if (edited && run.status !== 'passed' && !options.signal?.aborted) {
      const reason = settings?.witness?.rawHookReason
        ? run.status
        : (run.status === 'failed' ? 'killed' : run.status);
      const hookRes = runHook(options['after-failed-trial'], {
        cwd: root,
        reason,
        mutantId: settings.trial?.site?.id ?? settings.witness?.mutantId ?? settings.activate ?? '',
        workspace: root,
        originalRoot: root,
        env: (run.copyEnv ?? lastCopyEnvironment()) as NodeJS.ProcessEnv,
        timeoutMs: (options.timeout ?? 60) * 1000,
        signal: options.signal,
      });
      return afterResult(hookRes, (result) => recordAfterFailedTrialResult(options, result));
    }
  };
}

// A source-rewrite run that had an edit or a witness in place and did not pass may leave external state behind (a
// database row, a file outside the copy), so the `--after-failed-trial` command runs before the next run starts.
// The runs are sequential: the copy released last is the one this run used.
export function hookAfterFailedRuns(attempt: AttemptFn, root: string, options: AnalysisOptions) {
  const afterRun = createAfterRunHook(root, options);
  if (!afterRun) return attempt;
  return (settings: Record<string, unknown> = {}) => {
    const run = attempt(settings) as RunResult;
    afterRun(run, settings);
    return run;
  };
}

// The same for trials that run beside each other: each result names the variables of its own copy.
export function hookAfterFailedRunsAsync(attempt: AttemptFn, root: string, options: AnalysisOptions) {
  const afterRun = createAfterRunHook(root, options, runAfterFailedTrialHookAsync);
  if (!afterRun) return attempt;
  return async (settings: Record<string, unknown> = {}) => {
    if (options.signal?.aborted) return abortedAttempt();
    const run = await attempt(settings);
    await afterRun(run, settings);
    return run;
  };
}

// Trials of `--runner node` that run at once without `--concurrency`. A trial runs its test files one after another,
// but each file is a process beside its runner, so a trial counts as two of the CPUs. Small machines keep up to four.
export function defaultNodeConcurrency(cpus: number = availableParallelism()): number {
  return Math.max(1, Math.min(4, cpus - 1), Math.floor(cpus / 2));
}

export async function analyzeNodeAsync(project: string, files: string[] | undefined, options: AnalysisOptions): Promise<AnalysisReportState> {
  const root = canonicalPath(project);
  const { subjects, extraction } = collectComparisons(root, files, options);
  const nonDiagnosticCount = extraction.filter(entry => entry.path !== 'diagnostic').length;
  const report: AnalysisReportState = {
    schemaVersion: 1, runner: 'node', extraction, mutants: [], diagnostics: [], evaluation: 'no_sites',
    ...(extraction.length === 0 ? { noSitesReason: 'no-source-files' } : nonDiagnosticCount > 0 && !subjects.length ? { scannedFiles: nonDiagnosticCount } : {}),
  };
  if (['targeted', 'full'].includes(options.mutators!)) report.mutators = options.mutators;
  if (options.config !== undefined || options.test?.length || options['copy-exclude']?.length || options['copy-include']?.length || options.exclude?.length) {
    report.selection = {
      config: options.config,
      tests: options.test,
      copyExclude: options['copy-exclude'],
      ...(options['copy-include']?.length ? { copyInclude: options['copy-include'] } : {}),
      ...(options.exclude?.length ? { exclude: options.exclude } : {}),
    };
  }
  const entries = collectSourceSites(subjects, options);
  if (!subjects.length || (options.shardKeys && !entries.length)) return report;

  const baselineTimeoutSeconds = options['baseline-timeout'] ?? options.timeout ?? 60;
  const attempt = sourceTrialsAsync(root, subjects, { ...options, onCopy: trackCopyTime(report) });
  const baselineStartedAt = Date.now();
  options.onProgress?.('Running baseline tests...');
  const baseline = await attempt({ isBaseline: true });
  const baselineMs = Math.max(0, Date.now() - baselineStartedAt);
  if (baseline.status !== 'passed' && options.signal?.aborted) {
    // A baseline the signal stopped says nothing about the project: the run is interrupted, not failing.
    const mutants = entries
      .map(({ site, ignored }) => (ignored !== undefined ? ignoredSiteResult(site, ignored) : interruptedSiteResult(site, options.signal!)).result);
    return {
      ...report, evaluation: 'incomplete', interrupted: true, mutants,
      unevaluatedCount: mutants.filter(mutant => mutant.status === 'unevaluated').length,
    };
  }
  if (baseline.status !== 'passed') {
    return { ...report, evaluation: 'baseline_error', baseline: nodeBaselineError(baseline, baselineTimeoutSeconds) };
  }
  report.baseline = { status: 'passed', tests: baseline.tests!.length };
  report.evaluation = 'evaluated';
  report.capabilities = { operandRecording: false, thresholdSynthesis: false, reachability: false };
  Object.defineProperty(report, baselineRunSymbol, { value: { status: baseline.status, tests: baseline.tests, plain: true }, enumerable: false, configurable: true });

  const nodePriorMatches: Array<{ id: number; sortKey: string; hit: PriorKilledEntry }> = [];
  if (!options.audit && options.skipKilledMap?.size) {
    for (const [idx, { site, ignored }] of entries.entries()) {
      if (ignored !== undefined) continue;
      const hit = matchPriorKilled(options.skipKilledMap, site);
      if (hit) {
        nodePriorMatches.push({
          id: idx,
          sortKey: `${site.location.file}:${site.location.start}:${site.location.end}:${site.rule}:${site.replacement}`,
          hit,
        });
      }
    }
  }
  const sampledNodeIndices = selectSampledPriorIds(nodePriorMatches, options['sample-prior-killed']!);
  const nodePriorByIndex = new Map<number, PriorKilledEntry>();
  const sampledNodePriorByIndex = new Map<number, PriorKilledEntry>();
  for (const m of nodePriorMatches) {
    if (!sampledNodeIndices.has(m.id)) nodePriorByIndex.set(m.id, m.hit);
    else sampledNodePriorByIndex.set(m.id, m.hit);
  }
  const concurrency = options.concurrency ?? defaultNodeConcurrency();
  const runnableCount = entries.filter(({ site, ignored }, idx) => {
    if (ignored !== undefined && !options['audit-ignores']) return false;
    if (nodePriorByIndex.has(idx) && ignored === undefined) return false;
    if (!options.audit && options.checkpointStore && !sampledNodePriorByIndex.has(idx) && ignored === undefined &&
        options.checkpointStore.has!(checkpointKeyForTrial({ ...site, location: site.location }))) {
      return false;
    }
    return true;
  }).length;
  const eta = formatInitialEta(baselineMs, runnableCount, concurrency);
  options.onProgress?.(`Baseline passed (${baseline.tests!.length} tests${formatBaselineElapsed(baselineMs)}). Running ${runnableCount} mutant(s)${eta}...`);
  let done = 0;
  const trialsStartedAt = Date.now();
  const remainingEta = createRemainingEta();
  let executed = 0;
  const indexedEntries = entries.map((entry, idx) => ({ ...entry, idx }));
  const lanes: RewriteLane[] = [];
  const outcomes = await inParallel(indexedEntries, concurrency, async ({ site, trial, ignored, idx }, _, worker): Promise<SiteOutcome> => {
    if (ignored !== undefined && !options['audit-ignores']) {
      done++;
      return ignoredSiteResult(site, ignored);
    }
    const prior = nodePriorByIndex.get(idx);
    const sampledPrior = sampledNodePriorByIndex.get(idx);
    if (prior && ignored === undefined) {
      done++;
      return {
        result: {
          id: site.id,
          site: site.id,
          location: site.location,
          rule: site.rule,
          operator: site.operator,
          original: site.original,
          edit: site.edit,
          replacement: site.replacement,
          status: 'killed',
          evidence: 'prior-report',
          ...(prior.tests ? { tests: prior.tests } : {}),
        },
        diagnostic: null,
      };
    }
    const cached = (!options.audit && !sampledPrior) ? options.checkpointStore?.get(checkpointKeyForTrial({ ...site, location: site.location })) : null;
    if (cached && ignored === undefined) {
      const restored = restoreNodeCheckpointMutant(site, cached as CheckpointOutcome);
      done++;
      return restored;
    }
    if (options.signal?.aborted) {
      done++;
      return interruptedSiteResult(site, options.signal!);
    }
    const lane = options['after-failed-trial'] ? undefined : lanes[worker] ??= new RewriteLane();
    const mutant = await attempt({ trial, lane });
    // A runner the signal stopped mid-trial did not finish its tests; a trial that completed keeps its verdict.
    if (cutBySignal(options.signal, mutant)) {
      done++;
      return interruptedSiteResult(site, options.signal!);
    }
    const built = buildNodeTrialResult(site, mutant, baseline);
    if (sampledPrior) {
      built.result.priorKilled = priorProvenance(sampledPrior);
      if (built.diagnostic) built.diagnostic.priorKilled = priorProvenance(sampledPrior);
    }
    if (options['after-failed-trial'] && !['survived', 'ignored', 'unreached'].includes(String(built.result.status))) {
      const hookRes = await runAfterFailedTrialHookAsync(options['after-failed-trial'], {
        cwd: root,
        reason: String(built.result.status),
        mutantId: site.id,
        workspace: root,
        originalRoot: root,
        env: mutant.copyEnv ?? lastCopyEnvironment(),
        timeoutMs: (options.timeout ?? 60) * 1000,
        signal: options.signal,
      });
      recordAfterFailedTrialResult(options, hookRes);
    }
    if (ignored !== undefined) {
      const auditStatus = built.result.status;
      done++;
      options.onProgress?.(`Mutants: ${done}/${entries.length} completed${formatTrialDetail(site.location, built.result.status, mutant.durationMs)}${remainingEta(Date.now() - trialsStartedAt, ++executed, runnableCount)}`);
      return {
        result: {
          ...ignoredSiteResult(site, ignored).result,
          durationMs: mutant.durationMs,
          auditStatus,
          ...(auditStatus === 'killed' && built.result.tests ? { auditTests: built.result.tests } : {}),
        },
        diagnostic: null,
      };
    }
    if (options.checkpointStore) {
      options.checkpointStore.record(checkpointKeyForTrial(built.result), built.result, built.diagnostic ?? undefined);
    }
    done++;
    options.onProgress?.(`Mutants: ${done}/${entries.length} completed${formatTrialDetail(site.location, built.result.status, mutant.durationMs)}${remainingEta(Date.now() - trialsStartedAt, ++executed, runnableCount)}`);
    return built;
  }).finally(() => { for (const lane of lanes) lane?.dispose(); });
  report.timings = { ...report.timings, baselineMs, trialsMs: Date.now() - trialsStartedAt };
  for (const { result, diagnostic } of outcomes) {
    report.mutants.push(result);
    if (result.status === 'error' || result.status === 'unevaluated' || ('auditStatus' in result && result.auditStatus === 'error')) report.evaluation = 'incomplete';
    if (diagnostic) report.diagnostics.push(diagnostic);
  }
  report.diagnostics = suppressEnclosingDiagnostics(report.diagnostics, report.mutants);
  if (options.signal?.aborted) {
    report.evaluation = 'incomplete';
    report.interrupted = true;
    report.unevaluatedCount = report.mutants.filter((m) => m.status === 'unevaluated').length;
  }
  return applyAfterFailedTrialTotals(report, options);
}

function definitive(status: string | null | undefined): boolean {
  return status === 'killed' || status === 'survived';
}

export function focusedAuditStatus(source: string | null | undefined, probe: string | null | undefined, predicted: boolean, status: string): string {
  if (!definitive(source)) return 'inconclusive';
  if ((predicted && source !== 'survived') || (definitive(probe) && source !== probe)) return 'mismatch';
  if (source === status && (probe === null ? predicted : definitive(probe))) return 'agreed';
  return 'inconclusive';
}

// The whole focused analysis in one call.
// Only the plain source-rewrite path calls this (the session runs prepareAnalysis and completeAnalysis itself).
// One rewrite per edit says whether the suite still passes, not whether it ran the edit: an edit of a file no test
// loads survives all the same, so the report says that it did not record reachability.
export async function analyze(project: string, files: string[] | undefined, options: AnalysisOptions): Promise<AnalysisReportState> {
  const prepared = await prepareAnalysis(project, files, options);
  const report = prepared.trials ? await completeAnalysis(prepared) : prepared.report;
  // Set on the report itself: a spread would drop the non-enumerable recorded baseline run that the undo-changes phase reuses.
  report.capabilities = { reachability: false, ...report.capabilities };
  return report;
}

type ComparisonTarget = ReturnType<typeof selectScope>[number] & { input: Buffer };
export type ComparisonInputs = ReturnType<typeof collectComparisons> & {
  root: string;
  targets: ComparisonTarget[];
  extractMs: number;
};

export type ComparisonPlan = ComparisonInputs & {
  report: AnalysisReportState;
  keys: string[];
};

export function comparisonInputs(project: string, files: string[] | undefined, options: AnalysisOptions): ComparisonInputs {
  const root = canonicalPath(project);
  const extractStart = Date.now();
  const targets = selectScope(root, files, options).map(target => ({ ...target, input: readFileSync(inside(root, target.file)) }));
  const comparisons = collectComparisons(root, files, options, targets);
  return { root, targets, ...comparisons, extractMs: Date.now() - extractStart };
}

export function planComparisons(project: string, files: string[] | undefined, options: AnalysisOptions, inputs = comparisonInputs(project, files, options)): ComparisonPlan {
  const { subjects, extraction, extractMs } = inputs;
  const nonDiagnosticCount = extraction.filter(entry => entry.path !== 'diagnostic').length;
  const report: AnalysisReportState = {
    timings: { extractMs },
    schemaVersion: 1, runner: options.runner ?? 'vitest', extraction, mutants: [], diagnostics: [], evaluation: 'no_sites',
    ...(extraction.length === 0 ? { noSitesReason: 'no-source-files' } : nonDiagnosticCount > 0 && !subjects.length ? { scannedFiles: nonDiagnosticCount } : {}),
  };
  if (['targeted', 'full'].includes(options.mutators!)) report.mutators = options.mutators;
  if (options.config !== undefined || options.test?.length || options['copy-exclude']?.length || options['copy-include']?.length || options.exclude?.length) {
    report.selection = {
      config: options.config,
      tests: options.test,
      copyExclude: options['copy-exclude'],
      ...(options['copy-include']?.length ? { copyInclude: options['copy-include'] } : {}),
      ...(options.exclude?.length ? { exclude: options.exclude } : {}),
    };
  }
  const keys = subjects.flatMap(subject => subject.sites.flatMap(site => {
    const key = candidateKey(site);
    if (options.shardKeys && !options.shardKeys.has(key) && !options.derivedShardKeys?.has(key)) return [];
    return [`${subject.file}:${(site.operatorEdit ?? site.edit)[0]}`];
  }));
  return { ...inputs, report, keys };
}

export function interruptedComparisonReport(plan: ComparisonPlan, options: AnalysisOptions) {
  const report = { ...plan.report };
  report.mutants = collectSourceSites(plan.subjects, options).map(({ site, ignored }) =>
    (ignored !== undefined ? ignoredSiteResult(site, ignored) : interruptedSiteResult(site, options.signal!)).result);
  return finishRewrites(report, options);
}

// Everything up to the planned trials: extraction, the baseline and the recorded comparisons.
// Returns { report } when the analysis already ended there.
export async function prepareAnalysis(project: string, files: string[] | undefined, options: AnalysisOptions): Promise<PreparedAnalysis> {
  if (options.runner === 'node') return { report: await analyzeNodeAsync(project, files, options) };
  const plan = options.comparisonPlan ?? planComparisons(project, files, options);
  const { root, subjects, report, keys } = plan;
  if (!keys.length) return { report };
  const specification = options.spec ? JSON.parse(readFileSync(inside(root, options.spec), 'utf8')) : {};
  if (report.runner === 'playwright' || report.runner === 'e2e') return { report: await analyzeBrowserRewrites(root, subjects, report, options, report.runner === 'e2e' ? {} : specification) };
  const baselineTimeoutSeconds = options['baseline-timeout'] ?? options.timeout ?? 60;
  // Keep single-worker trace ordering when --deterministic or --audit compares trace replay order index-by-index.
  const baselineWorkers = (options.deterministic || options.audit) ? 1 : (options['baseline-workers'] ?? 1);
  checkRunnerBeforeCopy(root, 'vitest', options.config);
  const runner = (workspace: string, temp: string, settings: RunnerSettings) => runVitestAsync(workspace, temp, {
    ...settings,
    concurrency: settings.isBaseline ? 1 : options.concurrency,
    config: options.config,
    testFiles: options.test,
    project: options.project, testProjects: options.testProjects,
    testSpecs: options.testSpecs,
    timeout: (settings?.isBaseline ? baselineTimeoutSeconds : (options.timeout ?? 60)) * 1000,
    ...(settings?.isBaseline && baselineWorkers > 1 ? { workers: baselineWorkers } : {}),
  });
  const probeChecks = new Map(subjects.map(subject => [subject, createProbePreloadCheck(subject.input)]));
  const afterRun = createAfterRunHook(root, options, runAfterFailedTrialHookAsync);
  const trackCopy = trackCopyTime(report);
  const attempt = (settings: AttemptSettings) => {
    const recording = settings.tracing && settings.isBaseline;
    const onCopy = (ms: number) => {
      trackCopy(ms);
      if (recording) report.timings!.recordingCopyMs = (report.timings!.recordingCopyMs ?? 0) + ms;
    };
    // Elapsed time to runner invocation includes workspace creation and probe setup.
    const onRunnerStart = (ms: number) => {
      report.timings!.recordingStartMs = (report.timings!.recordingStartMs ?? 0) + ms;
    };
    return makeAttempt(root, subjects, runner, options['copy-exclude'], probeChecks,
      { ...settings, onCopy, ...(recording && { onRunnerStart }), signal: options.signal, testFiles: options.test }, options['copy-include'], afterRun);
  };
  const interrupted = () => ({ report: interruptedComparisonReport(plan, options) });
  // Beside a session, which runs the suite on its own, the recording run stands for the baseline when it passes.
  // Otherwise the plain baseline runs first, so a failing suite is reported as before.
  if (options.signal?.aborted) return interrupted();
  const baselineStart = Date.now();
  if (!options.traceIsBaseline) options.onProgress?.('Running baseline tests...');
  const recorded = options.traceIsBaseline ? await attempt({ tracing: true, isBaseline: true }) : null;
  if (options.signal?.aborted) return interrupted();
  // Do not re-run a plain baseline when the recording run already timed out under the same suite/limit.
  const plainBaseline = recorded?.status === 'passed' || recorded?.status === 'timeout' ? null : await attempt({ isBaseline: true });
  const baseline = (plainBaseline ?? (recorded?.status === 'passed' ? { status: 'passed', tests: recorded.tests } : recorded)) as RunResult & FocusedBaseline;
  if (cutBySignal(options.signal, baseline)) return interrupted();
  if (baseline.status !== 'passed') {
    const timeoutSeconds = baselineTimeoutSeconds;
    return { report: { ...report, evaluation: 'baseline_error', baseline: {
      status: baseline.status,
      ...(baseline.statusReason ? { statusReason: baseline.statusReason } : {}),
      ...(baseline.status === 'timeout' ? { timeoutSeconds } : {}),
      ...(baseline.files?.length ? { files: baseline.files } : {}),
      ...(baseline.fileErrors?.length ? { fileErrors: baseline.fileErrors } : {}),
      output: baseline.output, errors: baseline.errors, failedTests: failedTests(baseline),
    } } };
  }
  const baselineMs = Math.max(0, Date.now() - baselineStart);
  report.timings = { ...report.timings, ...(plainBaseline ? { baselineMs } : { recordingMs: baselineMs }) };
  const baselineElapsed = (baselineMs / 1000).toFixed(1);
  // Beside a session, the session reports the baseline; the recording run that stood in for it says what it did.
  options.onProgress?.(plainBaseline
    ? `Baseline passed (${baseline.tests.length} tests, ${baselineElapsed}s).`
    : `Recorded comparisons (${baseline.tests.length} tests, ${baselineElapsed}s).`);
  report.baseline = { status: 'passed', tests: baseline.tests.length };
  Object.defineProperty(report, baselineRunSymbol, {
    value: { status: baseline.status, tests: baseline.tests, plain: !!plainBaseline }, configurable: true,
  });

  const recordStart = Date.now();
  if (!(recorded?.status === 'passed')) options.onProgress?.('Recording comparison observations...');
  const traced = recorded?.status === 'passed' ? recorded : await attempt({ tracing: true, isBaseline: true });
  if (options.signal?.aborted) return interrupted();
  if (!(recorded?.status === 'passed')) {
    const recordingMs = Date.now() - recordStart;
    report.timings = { ...report.timings, recordingMs };
    const recordElapsed = (recordingMs / 1000).toFixed(1);
    options.onProgress?.(`Recording completed (${recordElapsed}s).`);
  }
  const tracedStatus = verdict(traced, baseline);
  const instrumentedSummary = summarizeInstrumentedRun(tracedStatus, traced, baseline, baselineTimeoutSeconds, options);
  const instrumentedFailure = formatInstrumentedFailure(instrumentedSummary);
  if (instrumentedFailure) options.onProgress?.(instrumentedFailure);
  if (typeof instrumentedSummary.hint === 'string') options.onProgress?.(`Hint: ${instrumentedSummary.hint}`);
  report.instrumented = instrumentedSummary;
  let trace = tracedStatus === 'survived' ? traced.trace! : null;
  let coverage = new Map<string, Map<string | null, number>>();
  if (trace && (options.deterministic || options.audit)) {
    const coverageSites = options.deterministic ? sitesForIndependentCoverage(subjects, trace, baseline) : new Set<string>();
    const replay = await attempt({ tracing: true, isBaseline: true, coverageSites, synchronousTrace: traced.synchronousTrace });
    if (options.signal?.aborted) return interrupted();
    const replayStatus = verdict(replay, baseline);
    report.instrumented!.stable = replayStatus === 'survived' && sameObservations(trace, replay.trace);
    const reason = trialReason(replayStatus, replay, baseline);
    if (replayStatus === 'unstable' && reason) report.instrumented!.statusReason = reason;
    if (!report.instrumented!.stable) trace = null;
    else if (coverageSites.size) coverage = indexFocusedCoverage(replay.trace!, coverageSites);
  }

  // Source rewrites can use recorded comparisons even though they cannot prove reachability.
  report.capabilities = { operandRecording: !!trace, thresholdSynthesis: !!trace };
  const rawTrials = planFocusedTrials(subjects, trace, baseline, specification, options['displace-thresholds'], options['exclude-rule']);
  const trials = (options.shardKeys
    ? rawTrials.filter(trial => {
      const parentKey = `${trial.site.location.file}:${trial.site.location.start}:${trial.site.location.end}:${trial.site.rule}:${trial.site.replacement}`;
      return trial.rule === trial.site.rule
        ? options.shardKeys!.has(parentKey)
        : (options.shardKeys!.has(parentKey) || Boolean(options.derivedShardKeys?.has(parentKey)));
    })
    : rawTrials) as Array<FocusedTrial & PlannedTrial>;
  warnIfDecisionBinaryUnavailable(options);
  const skips = leanSkips(trials, baseline, !!options.deterministic, coverage);
  // Each observation already accounts for load markers and hits at sibling sites in the file.
  const unloadedFiles = new Set<string>();
  if (trace || (report.instrumented?.status === 'passed' && report.instrumented.stable !== false)) {
    for (const trial of rawTrials) {
      if (!trial.observation.loaded) unloadedFiles.add(trial.site.location.file);
    }
  }
  return { root, report, options, attempt, baseline, baselineMs, traced, trace, trials, skips, subjects, unloadedFiles };
}

// Prepares focused comparison trials (boundaries, integer thresholds, variable-RHS margins, displaced thresholds,
// and Lean-checked deterministic skips) directly from an already-recorded baseline trace.
export function prepareAnalysisFromTrace(project: string, files: string[] | undefined, options: AnalysisOptions, recordedBaseline: RecordedBaseline): PreparedAnalysis {
  const root = canonicalPath(project);
  const { subjects, extraction } = recordedBaseline.subjects && recordedBaseline.extraction
    ? { subjects: recordedBaseline.subjects, extraction: recordedBaseline.extraction }
    : options.comparisonPlan ?? collectComparisons(root, files, { ...options, mutators: undefined, runner: 'vitest' });
  const report: AnalysisReportState = {
    schemaVersion: 1,
    runner: options.runner ?? 'playwright',
    extraction,
    mutants: [],
    diagnostics: [],
    evaluation: 'no_sites',
  };
  if (options.config !== undefined || options.test?.length || options['copy-exclude']?.length || options['copy-include']?.length || options.exclude?.length) {
    report.selection = {
      config: options.config,
      tests: options.test,
      copyExclude: options['copy-exclude'],
      ...(options['copy-include']?.length ? { copyInclude: options['copy-include'] } : {}),
      ...(options.exclude?.length ? { exclude: options.exclude } : {}),
    };
  }
  const baseline = recordedBaseline.baseline as FocusedBaseline;
  report.baseline = { status: 'passed', tests: baseline.tests.length };
  Object.defineProperty(report, baselineRunSymbol, {
    value: { status: baseline.status, tests: baseline.tests, plain: false },
    enumerable: false,
    configurable: true,
  });
  if (report.runner === 'vitest') {
    report.timings = { ...options.comparisonPlan?.report.timings, recordingMs: 0, recordingCopyMs: 0, recordingStartMs: 0 };
    report.capabilities = { operandRecording: !!recordedBaseline.trace, thresholdSynthesis: !!recordedBaseline.trace };
  }
  const allScopedSubjects = report.runner === 'vitest' ? subjects : selectScope(root, files, options).map(({ file }) => {
    const input = readFileSync(inside(root, file));
    return { file, input, digest: sha(input), sites: [] };
  });
  const attempt = hookAfterFailedRunsAsync(sourceTrialsAsync(root, allScopedSubjects, { ...options, onCopy: trackCopyTime(report) }), root, options);
  if (!subjects.length) return { report, options, attempt, specification: options.spec ? JSON.parse(readFileSync(inside(root, options.spec), 'utf8')) : {} };

  const specification = options.spec ? JSON.parse(readFileSync(inside(root, options.spec), 'utf8')) : {};
  const deterministicStable = recordedBaseline.deterministicStable;
  let trace = (recordedBaseline.trace as TraceRow[] | null | undefined) ?? null;
  report.instrumented = {
    status: trace ? 'passed' : 'unavailable',
    ...(deterministicStable !== undefined ? { stable: deterministicStable } : {}),
  };
  if (options.deterministic && deterministicStable === false) {
    trace = null;
  }

  const observationsIncomplete = recordedBaseline.observationsIncomplete === true;
  const rawTrials = planFocusedTrials(subjects, trace, baseline, specification, options['displace-thresholds'], options['exclude-rule'], observationsIncomplete);
  const trials = (options.shardKeys
    ? rawTrials.filter(trial => {
      const parentKey = `${trial.site.location.file}:${trial.site.location.start}:${trial.site.location.end}:${trial.site.rule}:${trial.site.replacement}`;
      return trial.rule === trial.site.rule
        ? options.shardKeys!.has(parentKey)
        : (options.shardKeys!.has(parentKey) || Boolean(options.derivedShardKeys?.has(parentKey)));
    })
    : rawTrials) as Array<FocusedTrial & PlannedTrial>;

  const overflowSites = (recordedBaseline.overflowSites as Set<string> | undefined) ?? new Set<string>();
  // A missing probe gives no reachability evidence. Keep the source rewrite verdict even if a sibling loaded the file.
  const runtimeKeys = recordedBaseline.runtimeComparisonKeys && new Set(recordedBaseline.runtimeComparisonKeys);
  const switchFiles = new Set(recordedBaseline.runtimeSwitchFiles ?? recordedBaseline.runtimeComparisonKeys?.map(key => key.slice(0, key.lastIndexOf(':'))));
  const loadedFiles = new Set(trace?.flatMap(row => row.loadedFiles ?? []));
  const loadedSites = new Set(trace?.flatMap(row => [...(row.loaded ?? []), ...(typeof row.site === 'string' ? [row.site] : [])]));
  for (const subject of subjects) {
    if (subject.sites.some(site => loadedSites.has(site.id))) loadedFiles.add(subject.file);
  }
  const serverStaticKeys = new Set((recordedBaseline.serverStaticComparisonKeys as Iterable<string> | undefined) ?? []);
  const sitesWithoutReliableCoverage = new Set<string>();
  const unloadedFiles = new Set<string>();
  for (const subject of subjects) {
    const knownUnloaded = switchFiles.has(subject.file) && !loadedFiles.has(subject.file);
    if (knownUnloaded || (loadedFiles.size > 0 && !loadedFiles.has(subject.file))) unloadedFiles.add(subject.file);
    for (const site of subject.sites) {
      const at = (site.operatorEdit ?? site.edit)[0];
      const key = `${subject.file}:${at}`;
      if (serverStaticKeys.has(key) || (!knownUnloaded && runtimeKeys && !runtimeKeys.has(key))) sitesWithoutReliableCoverage.add(site.id);
    }
  }
  const coverage = new Map<string, Map<string, number>>();
  if (trace && options.deterministic && deterministicStable) {
    const byKey = (recordedBaseline.deterministicCoverageByKey as Record<string, unknown> | undefined) ?? {};
    for (const subject of subjects) {
      for (const site of subject.sites) {
        if (overflowSites.has(site.id) || sitesWithoutReliableCoverage.has(site.id)) continue;
        const at = (site.operatorEdit ?? site.edit)[0];
        const rawCounts = byKey[`${subject.file}:${at}`];
        if (!rawCounts || typeof rawCounts !== 'object') continue;
        const counts = new Map<string, number>();
        for (const [testKey, hits] of Object.entries(rawCounts)) {
          if (Number(hits) > 0) counts.set(testKey, Number(hits));
        }
        coverage.set(site.id, counts);
      }
    }
  }
  const eligibleTrials = trials.map(trial =>
    (overflowSites.has(trial.site.id) || sitesWithoutReliableCoverage.has(trial.site.id))
      ? { ...trial, observation: { ...trial.observation, complete: false } }
      : trial);
  warnIfDecisionBinaryUnavailable(options);
  const skips = leanSkips(eligibleTrials, baseline, !!(options.deterministic && deterministicStable && !observationsIncomplete), coverage);
  return { root, report, options, attempt, baseline, traced: { status: 'passed', trace }, trace, trials, skips, subjects, specification, sitesWithoutReliableCoverage, unloadedFiles, observationsIncomplete };
}

// Runs the planned trials. `settled` answers a trial that another run already decided: it returns
// { status, tests } for the same edit, or nothing when this analysis has to run the edit itself.
// `observationsIncomplete`: part of the suite ran where nothing was recorded (a child or Worker without the preload),
// so a comparison without recorded operands may still have run and a surviving trial stands as survived.
// Callers pass the prepared analysis through their own views of it, so the public signature leaves its parts open.
type CompletionInput = Partial<Record<keyof PreparedTrials | 'specification', unknown>> & Pick<PreparedTrials, 'sitesWithoutReliableCoverage'>;
type CheckedPreparation<T> = T & {
  [K in keyof T as string extends K ? never : K extends string ? Exclude<K, keyof CompletionInput> : never]: never;
};
export async function completeAnalysis<Prepared extends CompletionInput>(prepared: CheckedPreparation<Prepared>, settled?: (trial: never) => object | null | undefined): Promise<AnalysisReportState>;
export async function completeAnalysis(prepared: PreparedTrials, settled?: (trial: never) => object | null | undefined): Promise<AnalysisReportState> {
  if (prepared.options['after-failed-trial'] || prepared.report.runner !== 'vitest') return finishTrials(prepared, settled);
  const lane = new RewriteLane();
  try {
    return await finishTrials({ ...prepared, attempt: settings => prepared.attempt({ ...settings, lane }) }, settled);
  } finally {
    lane.dispose();
  }
}

function focusedResult(trial: FocusedTrial, sourceBytes: Buffer | undefined, predicted: boolean, observationsIncomplete: boolean): FocusedResult {
  const { site } = trial;
  const editOriginal = sourceBytes && Array.isArray(trial.edit)
    ? sourceBytes.subarray(trial.edit[0], trial.edit[1]).toString('utf8')
    : (site.original ?? site.operator);
  const mutantId = trial.rule === site.rule
    ? site.id
    : `${site.id}:${trial.rule}:${trial.edit[0]}:${trial.edit[1]}:${trial.replacement}`;
  return {
    id: mutantId, site: site.id, location: site.location, rule: trial.rule, operator: site.operator,
    original: editOriginal,
    ...(trial.rule === 'comparison-boundary/v1' && !observationsIncomplete && integerBoundaryPinned(trial)
      ? { integerBoundaryPinned: true } : {}),
    edit: trial.edit, replacement: trial.replacement, equivalentOnSafeIntegers: trial.equivalentOnSafeIntegers,
    status: trial.ignored !== undefined ? 'ignored' : predicted ? 'survived' : 'unevaluated',
    evidence: trial.ignored !== undefined ? 'ignored' : predicted ? 'predicted' : 'reexecuted',
    ...(trial.ignored !== undefined ? { statusReason: trial.ignored } : {}),
    ...(trial.ignoredSourceLine !== undefined ? { [tmtIgnoreLineSymbol]: trial.ignoredSourceLine } : {}),
  };
}

function applyFocusedReachability(trial: FocusedTrial, result: FocusedResult, { report, sitesWithoutReliableCoverage, unloadedFiles, observationsIncomplete }: Pick<PreparedTrials, 'report' | 'sitesWithoutReliableCoverage' | 'unloadedFiles' | 'observationsIncomplete'>) {
  const { site } = trial;
  // Operator edits are never traced, so reach is unknown and a surviving run stands as survived.
  if (result.status === 'survived' && !site.unobserved && !sitesWithoutReliableCoverage?.has(site.id) &&
      (report.instrumented!.stable === false || (trial.observation.rows.length === 0 && !observationsIncomplete))) {
    result.sourceVerdict = 'survived';
    result.status = report.instrumented!.stable === false ? 'unstable'
      : trial.observation.loaded ? 'unreached' : 'unevaluated';
    if (result.status === 'unstable' && typeof report.instrumented!.statusReason === 'string') {
      result.statusReason = report.instrumented!.statusReason;
    }
    if (result.status === 'unreached') delete result.reachedTests;
    else if (result.status === 'unevaluated') {
      if (unloadedFiles?.has(site.location.file)) result.baselineUnloaded = true;
      result.statusReason ??= result.baselineUnloaded ? unloadedReason : survivorReason;
    }
  }
}

function focusedDiagnostic(trial: FocusedTrial, result: FocusedResult, root: string, report: AnalysisReportState, observationsIncomplete: boolean) {
  const unreachableReason = result.status === 'survived' ? unreachableBoundaryReason(trial, observationsIncomplete) : null;
  const gap = unreachableReason !== null ? null
    : diagnose(trial, result, root, report.runner, observationsIncomplete) ?? unexplainedSurvivor(trial, result);
  if (gap && !observationsIncomplete && trial.rule === 'comparison-boundary/v1') markMinMaxBoundary(gap, trial);
  if (gap && result.uiDiffs?.length) gap.uiDiffs = result.uiDiffs;
  if (gap && result.priorKilled) gap.priorKilled = result.priorKilled;
  return { gap, unreachableReason };
}

// Streaming Node checkpoints must carry the same verdict and standalone diagnostic as a completed trial.
export function focusedCheckpointOutcome(prepared: PreparedAnalysis, index: number, entry: SettledTrial, root: string, input: Buffer | undefined) {
  const trial = prepared.trials![index] as FocusedTrial & PlannedTrial;
  const incomplete = prepared.observationsIncomplete ?? false;
  const result = { ...focusedResult(trial, input, false, incomplete), ...entry, tests: entry.tests as unknown[] | undefined };
  applyFocusedReachability(trial, result, prepared);
  const { gap } = focusedDiagnostic(trial, result, root, prepared.report, incomplete);
  return { result, gap: gap && { ...gap, mutations: [focusedMutation(result)] } };
}

function focusedMutation(result: FocusedResult) {
  return {
    rule: result.rule, edit: result.edit, replacement: result.replacement, evidence: result.evidence,
    ...(result.original !== undefined ? { original: result.original } : {}),
  };
}

async function finishTrials({ root, report, options, attempt, baseline, baselineMs, traced, trace, trials, skips, subjects, sitesWithoutReliableCoverage, unloadedFiles, observationsIncomplete = false }: PreparedTrials, settled: (trial: never) => object | null | undefined = () => undefined): Promise<AnalysisReportState> {
  report.evaluation = 'evaluated';
  let plainFallbackBaseline: RunResult | null = null;
  const inputByFile = new Map<string, Buffer>((subjects ?? []).map((subject) => [subject.file, subject.input]));

  const phaseStart = Date.now();
  const remainingEta = createRemainingEta();
  const totalTrials = trials.length;
  const initialMutants = report.mutants.length;
  let rewriteRunMs = 0;
  const rewriteTiming = report.runner === 'vitest' ? { onRunnerEnd: (ms: number) => { rewriteRunMs += ms; } } : {};
  let rewriteCount = 0;
  let auditProbeCount = 0;
  let witnessCount = 0;
  let completedTrials = 0;
  const phaseLabel = options.audit ? 'Audit' : 'Source-rewrite';
  // Resolve warm and checkpoint results once so only actual rewrites contribute to the ETA.
  const planned = trials.map((trial, index) => {
    const predicted = skips.has(index);
    const { site } = trial;
    const sourceBytes = inputByFile.get(site.location?.file);
    const result = focusedResult(trial, sourceBytes, predicted, observationsIncomplete);
    const auditIgnored = trial.ignored !== undefined && options['audit-ignores'] === true;
    if (trial.ignored !== undefined && !auditIgnored) {
      return { kind: 'final' as const, result };
    }
    // Prior-report kills take precedence even over --deterministic predicted survival (except under audit modes
    // or when explicitly selected by --sample-prior-killed for re-evaluation in the current runner).
    const priorCandidate = {
      location: site.location,
      edit: trial.edit,
      rule: trial.rule,
      operator: site.operator,
      original: result.original,
      replacement: trial.replacement,
    };
    const isSampledPrior = isSampledPriorMutant(options.sampledPriorKeys, priorCandidate);
    let sampledPriorHit: PriorKilledEntry | null = null;
    if (!options.audit && !auditIgnored && options.skipKilledMap?.size) {
      const prior = matchPriorKilled(options.skipKilledMap, priorCandidate);
      if (prior) {
        if (isSampledPrior) {
          sampledPriorHit = prior;
        } else {
          result.status = 'killed';
          result.evidence = 'prior-report';
          if (prior.tests) result.tests = prior.tests;
          return { kind: 'final' as const, result };
        }
      }
    }

    if (!predicted || options.audit || auditIgnored || isSampledPrior) {
      let known = options.audit ? undefined : (settled as (trial: FocusedTrial) => SettledTrial | null | undefined)(trial);
      if (!known && !options.audit && !auditIgnored && !isSampledPrior && options.checkpointStore) {
        const hit = options.checkpointStore.get(checkpointKeyForTrial(trial));
        if (hit) known = { ...(hit as CheckpointOutcome), [checkpointRestoredSymbol]: true };
      }
      if (known?.evidence === 'prior-report' && !auditIgnored && !isSampledPrior) {
        result.status = 'killed';
        result.evidence = 'prior-report';
        if (known.tests) result.tests = known.tests as unknown[];
        return { kind: 'final' as const, result };
      }
      return { kind: 'evaluate' as const, trial, result, predicted, auditIgnored, isSampledPrior, sampledPriorHit, known };
    }
    return { kind: 'predicted' as const, trial, result, predicted };
  });
  const runnable = planned.filter(item => item.kind === 'evaluate' && !item.known).length;
  if (runnable > 0 && options.audit) {
    options.onProgress?.(`${phaseLabel}: running ${runnable} trial(s)${formatInitialEta(baselineMs!, runnable, 1)}...`);
  }
  for (const item of planned) {
    const { result } = item;
    if (item.kind === 'final') {
      report.mutants.push(result);
      completedTrials++;
      continue;
    }
    const { trial, predicted } = item;
    const { site } = trial;
    let audit: { source: string; probe: string | null } | undefined;
    if (item.kind === 'evaluate') {
      const { known, auditIgnored, isSampledPrior, sampledPriorHit } = item;
      if (!known && !rewriteCount && report.runner === 'vitest' && options.traceIsBaseline && !options.signal?.aborted) {
        options.onProgress?.('Using source-rewrite for edits without a definitive Vitest warm session verdict.');
      }
      if (!known && report.runner === 'vitest' && report[baselineRunSymbol]?.plain === false && !options.signal?.aborted) {
        plainFallbackBaseline ??= await attempt({ isBaseline: true });
        if (plainFallbackBaseline.status === 'passed') {
          Object.defineProperty(report, baselineRunSymbol, {
            value: { status: 'passed', tests: plainFallbackBaseline.tests, plain: true }, configurable: true,
          });
        } else if (!cutBySignal(options.signal, plainFallbackBaseline)) {
          if (auditIgnored) {
            result.status = 'ignored';
            result.evidence = 'ignored';
            result.statusReason = trial.ignored;
            result.auditStatus = 'unevaluated';
          } else {
            result.status = 'unevaluated';
            result.statusReason = 'The plain Vitest baseline did not pass before source-rewrite';
          }
          report.evaluation = 'incomplete';
          report.mutants.push(result);
          completedTrials++;
          continue;
        }
      }
      const source = known || options.signal?.aborted ? null : await attempt({ trial, ...rewriteTiming });
      if (source) rewriteCount++;
      let referenceBaseline: { tests?: TestCaseInfo[] } = baseline;
      let interrupted = !known && cutBySignal(options.signal, source);
      if (!known && !interrupted && report.runner === 'playwright' && report[baselineRunSymbol]?.plain === false) {
        if (!plainFallbackBaseline && !options.signal?.aborted) {
          plainFallbackBaseline = await attempt({ isBaseline: true });
          if (plainFallbackBaseline?.status === 'passed') {
            Object.defineProperty(report, baselineRunSymbol, {
              value: { status: plainFallbackBaseline.status, tests: plainFallbackBaseline.tests, plain: true },
              enumerable: false,
              configurable: true,
            });
          }
        }
        interrupted = cutBySignal(options.signal, plainFallbackBaseline);
      }
      if (!known && plainFallbackBaseline?.status === 'passed') referenceBaseline = plainFallbackBaseline;
      if (interrupted) {
        if (auditIgnored) {
          result.status = 'ignored';
          result.evidence = 'ignored';
          result.statusReason = trial.ignored;
          result.auditStatus = 'unevaluated';
        } else {
          result.status = 'unevaluated';
          result.statusReason = `Interrupted by signal (${options.signal!.reason || 'SIGTERM'})`;
        }
        report.mutants.push(result);
        completedTrials++;
        continue;
      }
      const durationMs = known?.durationMs ?? source?.durationMs;
      if (durationMs !== undefined) result.durationMs = durationMs;
      const actual = known ? known.status : verdict(source!, referenceBaseline);
      if (auditIgnored) {
        result.status = 'ignored';
        result.evidence = 'ignored';
        result.statusReason = trial.ignored;
        result.auditStatus = actual;
        if (actual === 'error') report.evaluation = 'incomplete';
        if (actual === 'killed') {
          result.auditTests = known ? known.tests as unknown[] | undefined : source!.tests!.filter((test) => test.status === 'failed').map(testcase);
        }
        report.mutants.push(result);
        completedTrials++;
        continue;
      }
      if (!predicted || isSampledPrior) {
        result.status = actual;
        if (known?.evidence) result.evidence = known.evidence;
        else if (isSampledPrior) result.evidence = 'reexecuted';
        if (known?.[checkpointRestoredSymbol]) (result as Record<symbol, unknown>)[checkpointRestoredSymbol] = true;
        const reason = known?.statusReason ?? (source && trialReason(actual, source, referenceBaseline));
        if (reason) result.statusReason = reason;
        else if (actual === 'error') {
          const output = source?.output?.trim();
          const detail = source?.errors?.[0] ?? output?.match(/^Vitest .*\(exit code .*$/m)?.[0] ?? output;
          result.statusReason = detail ? String(detail).split(/\r?\n/)[0].slice(0, 300) : 'The test runner failed without a diagnostic';
        }
        if (actual === 'killed') result.tests = known ? known.tests as unknown[] | undefined : source!.tests!.filter((test) => test.status === 'failed').map(testcase);
        if (known?.reachedTests?.length) result.reachedTests = known.reachedTests;
        if (known?.fallback) result.fallback = known.fallback;
        if (known?.warmServer === true && actual === 'survived') result.warmServer = true;
        if (known?.uiDiffs?.length) result.uiDiffs = known.uiDiffs;
        if (known?.priorKilled) result.priorKilled = known.priorKilled;
        else if (sampledPriorHit) result.priorKilled = priorProvenance(sampledPriorHit);
      }

      if (options.audit) {
        const needsProbe = trial.rule === site.rule && trace && trial.observation.rows.length;
        const focused = needsProbe && !options.signal?.aborted
          ? await attempt({ tracing: true, activate: site.id, synchronousTrace: traced.synchronousTrace }) : null;
        if (focused) auditProbeCount++;
        const activation = focused?.trace?.some((row) => row.site === site.id && row.operator === site.replacement);
        const verified = activation && !cutBySignal(options.signal, focused);
        audit = { source: actual, probe: needsProbe ? (verified ? verdict(focused!, baseline) : 'unevaluated') : null };
      }
    }

    applyFocusedReachability(trial, result, { report, sitesWithoutReliableCoverage, unloadedFiles, observationsIncomplete });
    if (audit) {
      const status = focusedAuditStatus(audit.source, audit.probe, predicted, result.status);
      result.audit = { status, ...audit };
      if (status === 'mismatch') result.status = 'unstable';
    }
    report.mutants.push(result);
    // The runner broke down in this trial, which is neither a kill nor a survivor: the analysis is not complete.
    if (result.status === 'error') report.evaluation = 'incomplete';
    const { gap, unreachableReason } = focusedDiagnostic(trial, result, root, report, observationsIncomplete);
    if (options.checkpointStore && result.status !== 'unevaluated') {
      options.checkpointStore.record(checkpointKeyForTrial(result), result, gap ?? undefined);
    }
    // After the checkpoint, which keeps the verdict of the trial: a later run records its operands again.
    if (unreachableReason !== null) {
      Object.assign(result, { status: 'ignored', evidence: 'ignored', sourceVerdict: 'survived', statusReason: unreachableReason });
    }
    if (gap) {
      if (options.audit && gap.suggestedTest && !options.signal?.aborted) {
        witnessCount++;
        gap.verification = await verifyVitestWitness(root, attempt, baseline, trial, gap, options.signal);
      }
      const duplicate = trial.adjustment === undefined && (report.diagnostics as GapDiagnostic[]).find((other) => other.site === gap.site && other.kind === gap.kind &&
        (gap.kind !== 'INPUT GAP' || (gap.witness && other.witness ? gap.witness.operands.every((value, index) => value === other.witness!.operands[index]) : !gap.witness && !other.witness)));
      const mutationEntry = focusedMutation(result);
      if (duplicate) {
        if (gap.tests) {
          const existing = new Set(duplicate.tests!.map(identity));
          duplicate.tests!.push(...gap.tests.filter((test) => !existing.has(identity(test))));
        }
        if (gap.uiDiffs?.length && !duplicate.uiDiffs?.length) duplicate.uiDiffs = gap.uiDiffs;
        if (gap.priorKilled && !duplicate.priorKilled) duplicate.priorKilled = gap.priorKilled;
        duplicate.mutations!.push(mutationEntry);
      } else {
        report.diagnostics.push({ ...gap, mutations: [mutationEntry] });
      }
    }
    completedTrials++;
    if (options.audit || rewriteCount > 0) {
      const elapsedSec = ((Date.now() - phaseStart) / 1000).toFixed(1);
      options.onProgress?.(`${phaseLabel}: ${completedTrials}/${totalTrials} completed${formatTrialDetail(result.location, result.auditStatus ?? result.status, result.durationMs)} (${elapsedSec}s elapsed${options.signal?.aborted ? '' : remainingEta(Date.now() - phaseStart, rewriteCount, runnable)})`);
    }
  }
  if (options.audit) report.audit = { reexecuted: rewriteCount };
  if (totalTrials > 0 && (options.audit || rewriteCount > 0)) {
    const elapsedSec = ((Date.now() - phaseStart) / 1000).toFixed(1);
    const parts = [`${rewriteCount} source-rewrite`];
    if (auditProbeCount > 0) parts.push(`${auditProbeCount} probe-audit`);
    if (witnessCount > 0) parts.push(`${witnessCount} witness`);
    const settledCount = report.mutants.slice(initialMutants).filter(mutant => mutant.status !== 'unevaluated').length;
    options.onProgress?.(`${phaseLabel} finished: ${settledCount}/${totalTrials} settled (${parts.join(', ')}, ${elapsedSec}s).`);
  }
  report.timings = { ...report.timings, trialsMs: Date.now() - phaseStart, ...(report.runner === 'vitest' && { rewriteRunMs: Math.round(rewriteRunMs) }) };
  return finishRewrites(report, options);
}
