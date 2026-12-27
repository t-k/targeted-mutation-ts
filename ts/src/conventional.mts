import { readRecordingOutcomeFile, writeAtomicJson, type RecordingOutcome, type ExtrasReply } from './comparison-handoff.mjs';
import { warmNodeOptions, warmOomReason } from './trial-memory.mjs';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareBuiltinSwitches, targetedOrBoundary } from './builtin-switches.mjs';
import { latestTrialDetail, formatRemainingEta, formatBaselineElapsed, formatInitialEta, formatSessionFailure } from './cli-output.mjs';
import { fullBuiltinGap, inapplicableReason, targetedGap } from './targeted-gaps.mjs';
import { checkpointKeyForTrial, checkpointRestoredSymbol } from './checkpoint.mjs';
import { matchPriorKilled, priorKilledKeysForMutant, priorProvenance, sampledPriorKeysSymbol, selectSampledPriorIds } from './baseline.mjs';
import { candidateKey } from './shard.mjs';
import { armExtendableDeadline, DEADLINE_EXTENSION_ENV, plannedEditShareMs } from './session-deadline.mjs';
import { clampTimerMs } from './timer-limit.mjs';
import type { DiagnosticRecord, MutantRecord, PriorKilledEntry, SourceLocation } from './types.mjs';
import { returnFinding } from './return-effects.mjs';
import { selectScope, type ScopeEntry } from './scope.mjs';
import { warnAfterFailedTrialFailureOnce } from './standard-plan.mjs';
import { createTypeContext } from './type-equivalence.mjs';
import { canonicalPath, copyEnvironment, inside, checkRunnerBeforeCopy, withCopy, workerEnvGiven } from './vitest.mjs';

// Keep the uncapped count for progress messages only.
export const failedTestCountSymbol = Symbol('failedTestCount');

interface SessionEvent {
  unsupportedSession?: boolean;
  unsupportedReason?: string;
  durationMs?: number;
  failedTestCount?: number;
  baseline?: { status: string; tests?: number; elapsedMs?: number; output?: string; [key: string]: unknown };
  plan?: { baselineSettled?: number; pendingTrials?: number; reachedMs?: number };
  observed?: Record<string, unknown>;
  id?: string;
  status?: string;
  evidence?: string;
  tests?: unknown;
  complete?: boolean;
  error?: string;
  progress?: { completed?: number; stage?: string; reason?: string; trialTimeoutSeconds?: number };
  loadedFiles?: string[];
  baselinePassedAt?: number;
  trialsStartedAt?: number;
  trialsMs?: number;
  sessionTimings?: Record<string, number>;
  trials?: { afterFailedTrialFailures?: number; [key: string]: unknown };
  extra?: unknown;
  [key: string]: unknown;
}

export function sessionTrialsMs(events: SessionEvent[], endedAt: number): number | undefined {
  const start = events.find(event => event.trialsStartedAt !== undefined)?.trialsStartedAt;
  if (start === undefined) return undefined;
  return events.find(event => event.trials)?.trialsMs ?? Math.max(0, endedAt - start);
}

interface EffectEntry {
  id: string;
  test?: unknown;
}

interface ConventionalMutant extends MutantRecord {
  parametric?: boolean;
  operatorSwap?: [number, string];
  sharedWith?: string;
  auditIgnoreReason?: string;
  targeted?: { operator?: string; evidence?: boolean; [key: string]: unknown };
  fullDiagnostic?: DiagnosticRecord;
  effects?: { now: EffectEntry[]; gone: EffectEntry[]; returned?: Parameters<typeof returnFinding>[0] };
  source?: unknown;
  _cachedDiagnostic?: DiagnosticRecord;
}

interface ConventionalOptions {
  mutators?: string;
  extras?: unknown;
  comparisonTargets?: (ScopeEntry & { input: Buffer })[];
  comparisonKeys?: string[];
  onBaselineRecorded?: (outcome: RecordingOutcome, signal: AbortSignal) => Promise<unknown[]>;
  'type-check'?: boolean | 'auto';
  tsconfig?: string;
  onTypeCheckWarning?: (message: string) => void;
  dialect?: string;
  'exclude-rule'?: string[];
  'audit-ignores'?: boolean;
  config?: string;
  test?: string[];
  project?: string[];
  testSpecs?: Array<{ project: string; file: string }>;
  'copy-exclude'?: string[];
  'copy-include'?: string[];
  exclude?: string[];
  shardKeys?: Set<string>;
  shardBoundaryKeys?: Set<string>;
  derivedShardKeys?: Set<string>;
  checkpointStore?: {
    get: (key: string) => (Record<string, unknown> & { evidence?: string; diagnostic?: DiagnosticRecord }) | undefined;
    record: (key: string, outcome: Record<string, unknown>, diagnostic?: DiagnosticRecord) => boolean;
  };
  skipKilledMap?: Map<string, PriorKilledEntry>;
  'sample-prior-killed'?: number;
  onStaticSampled?: (count: number) => void;
  timeout?: number;
  'baseline-timeout'?: number;
  'baseline-workers'?: number;
  concurrency?: number;
  'isolated-trials'?: boolean;
  'verify-trials'?: number;
  'after-failed-trial'?: string;
  progressIntervalMs?: number;
  onProgress?: (message: string) => void;
  signal?: AbortSignal;
  reusableCopy?: unknown;
  [key: string]: unknown;
}

const supervisor = fileURLToPath(new URL('./runner-process.mjs', import.meta.url));
const session = fileURLToPath(new URL('./standard-session.mjs', import.meta.url));
const setupSource = new URL('./standard-setup.mjs', import.meta.url);
const runnerSource = new URL('./standard-runner.mjs', import.meta.url);

function readEvents(path: string): SessionEvent[] {
  if (!existsSync(path)) return [];
  const input = readFileSync(path, 'utf8');
  return input.split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line) as SessionEvent);
}

// The session runs beside its caller, which may block while it waits for other runs.
function superviseSession(workspace: string, temp: string, manifest: string, limit: number, signal: AbortSignal, extensionFile: string): Promise<{ status: number | null; signal: NodeJS.Signals | null; error?: Error; stderr: string }> {
  const log = resolve(temp, 'mutation-session.stderr');
  const descriptor = openSync(log, 'w');
  return new Promise(settle => {
    const child = spawn(process.execPath, [supervisor, resolve(temp, 'mutation-session.pid'), String(limit), session, manifest], {
      cwd: workspace, stdio: ['ignore', 'ignore', descriptor], signal,
      env: {
        ...process.env, ...copyEnvironment(temp), CI: 'true', VITEST: '1', NODE_ENV: 'test',
        VITE_CACHE_DIR: resolve(temp, 'vite-cache'),
        VITEST_FS_MODULE_CACHE: 'false',
        VITEST_FS_MODULE_CACHE_PATH: resolve(temp, 'vitest-fs-cache'),
        NODE_OPTIONS: warmNodeOptions(copyEnvironment(temp).NODE_OPTIONS ?? process.env.NODE_OPTIONS),
        [DEADLINE_EXTENSION_ENV]: extensionFile,
      },
    });
    // Five seconds after the supervisor's own deadline, including whatever the session has granted itself.
    const deadline = armExtendableDeadline({ limitMs: limit + 5_000, extensionFile, onExpire: () => child.kill('SIGTERM') });
    const finish = (result: { status: number | null; signal: NodeJS.Signals | null; error?: Error }) => {
      deadline.cancel();
      closeSync(descriptor);
      const raw = readFileSync(log, 'utf8');
      settle({ ...result, stderr: raw.length > 4 * 1024 * 1024 ? raw.slice(-4 * 1024 * 1024) : raw });
    };
    let failure: Error | undefined;
    child.once('error', error => { failure = error; });
    child.once('close', (status, stopped) => finish({ status, signal: stopped, error: failure }));
  });
}

export async function analyzeConventional(project: string, files: string[], options: ConventionalOptions): Promise<Record<string, unknown>> {
  const prepareStarted = performance.now();
  const root = canonicalPath(project);
  const profile = options.mutators ?? 'targeted';
  const prefix = '.tmt-session-' + randomUUID();
  const targets = options.comparisonTargets ?? selectScope(root, files, options).map((subject: ScopeEntry) => ({
    ...subject, input: readFileSync(inside(root, subject.file)),
  }));
  const originals = new Map<string, Buffer>(targets.map(({ file, input }: { file: string; input: Buffer }) => [file, input]));
  const recording = options.onBaselineRecorded;
  const awaitsExtras = options.extras !== undefined || !!recording;
  const typeContext = options['type-check']
    ? createTypeContext(root, targets.map((t) => t.file), {
      tsconfig: options.tsconfig,
      onWarning: options.onTypeCheckWarning,
      silent: options['type-check'] === 'auto',
    })
    : null;
  const { sources, mutants: rawPrepared, returnSites, runtimeComparisonKeys } = prepareBuiltinSwitches(targets, {
    dialect: options.dialect,
    returns: true,
    shifts: awaitsExtras,
    recordComparisons: !!recording,
    foreignMarker: recording ? prefix : undefined,
    excludeRules: options['exclude-rule'],
    typeContext,
    targeted: true,
    trackLoadedFile: true,
    auditIgnores: options['audit-ignores'] === true,
    ...(profile === 'targeted' ? { keep: targetedOrBoundary } : {}),
  });
  const typeCheckMs = typeContext?.elapsedMs ? Math.round(typeContext.elapsedMs()) : 0;
  const prepared = rawPrepared as unknown as ConventionalMutant[];
  const report = {
    schemaVersion: 1, runner: 'vitest', mutators: profile,
    scannedFileList: targets.map(target => target.file),
    extraction: [], mutants: [], diagnostics: [], evaluation: 'no_sites',
    ...(targets.length === 0 ? { noSitesReason: 'no-source-files' } : {}),
    selection: {
      config: options.config,
      tests: options.test,
      copyExclude: options['copy-exclude'],
      ...(options['copy-include']?.length ? { copyInclude: options['copy-include'] } : {}),
      ...(options.exclude?.length ? { exclude: options.exclude } : {}),
    },
  };
  // Shift switches belong to the session and not to the report.
  const shardKeys = options.shardKeys;
  const shardBoundaryKeys = options.shardBoundaryKeys;
  const inShard = (mutant: ConventionalMutant) => !shardKeys || mutant.parametric ||
    shardKeys.has(candidateKey({
      location: mutant.location,
      rule: mutant.mutatorName,
      replacement: mutant.replacement,
    })) ||
    Boolean(mutant.operatorSwap && shardBoundaryKeys?.has(`${mutant.location.file}:${mutant.operatorSwap.join(':')}`));
  const mutants = prepared.filter(mutant => !mutant.parametric && inShard(mutant));
  const ckpt = options.checkpointStore;
  const priorMatches = [];
  if (options.skipKilledMap?.size) {
    for (const mutant of mutants) {
      if (mutant.status !== undefined || mutant.auditIgnoreReason !== undefined) continue;
      const hit = matchPriorKilled(options.skipKilledMap, mutant);
      if (hit) priorMatches.push({ id: mutant.id, sortKey: candidateKey({ location: mutant.location, rule: mutant.mutatorName, replacement: mutant.replacement }), hit });
    }
  }
  const sampledPriorIds = selectSampledPriorIds(priorMatches, options['sample-prior-killed'] ?? 0);
  options.onStaticSampled?.(sampledPriorIds.size);
  const priorKilledById = new Map();
  const sampledPriorById = new Map();
  const sampledPriorKeys = new Set();
  const mutantById = new Map(mutants.map(m => [m.id, m]));
  for (const entry of priorMatches) {
    if (!sampledPriorIds.has(entry.id)) {
      priorKilledById.set(entry.id, entry.hit);
    } else {
      sampledPriorById.set(entry.id, entry.hit);
      const m = mutantById.get(entry.id);
      if (m) {
        for (const key of priorKilledKeysForMutant(m)) sampledPriorKeys.add(key);
      }
    }
  }
  const cachedById = new Map();
  if (ckpt) {
    for (const mutant of mutants) {
      if (mutant.status !== undefined || mutant.auditIgnoreReason !== undefined || priorKilledById.has(mutant.id) || sampledPriorIds.has(mutant.id)) continue;
      const hit = ckpt.get(checkpointKeyForTrial(mutant));
      if (hit) cachedById.set(mutant.id, hit);
    }
  }
  const runnable = prepared.filter(mutant => mutant.status === undefined && inShard(mutant) && !cachedById.has(mutant.id) && !priorKilledById.has(mutant.id));
  const runnableIds = new Set(runnable.map(mutant => mutant.id));
  const sessionRunnable = runnable.filter(mutant => !(mutant.sharedWith && runnableIds.has(mutant.sharedWith)));
  if (recording) {
    const inserted = new Set(runtimeComparisonKeys);
    const reason = !sessionRunnable.some(mutant => !mutant.parametric) ? 'no-static-mutants'
      : options.comparisonKeys?.some(key => !inserted.has(key)) ? 'missing-recorder' : undefined;
    if (reason) return { ...report, recordingUnavailableReason: reason };
  }
  const hasDerivedExtras = Boolean(awaitsExtras && options.derivedShardKeys?.size && prepared.some(mutant => mutant.parametric));
  if (!mutants.length && !hasDerivedExtras) {
    return {
      ...report,
      ...(targets.length > 0 ? { scannedFiles: targets.length } : {}),
    };
  }
  if (!sessionRunnable.length && !hasDerivedExtras) {
    const cachedDiagnostics: DiagnosticRecord[] = [];
    const mapped = mutants.map(({ targeted: _rule, fullDiagnostic: _fd, auditIgnoreReason: _air, ...mutant }) => {
      const prior = priorKilledById.get(mutant.id);
      if (prior) {
        return { ...mutant, status: 'killed', evidence: 'prior-report', ...(prior.tests ? { tests: prior.tests } : {}) };
      }
      const cached = cachedById.get(mutant.id);
      if (cached?.diagnostic) cachedDiagnostics.push(cached.diagnostic);
      if (!cached) return mutant;
      const { diagnostic: _diag, ...outcome } = cached;
      return { ...mutant, ...outcome, evidence: outcome.evidence ?? 'checkpoint', [checkpointRestoredSymbol]: true };
    });
    return {
      ...report,
      evaluation: 'evaluated',
      mutants: mapped,
      diagnostics: cachedDiagnostics,
    };
  }

  // The expressions behind the switches an edit's tests newly reach or no longer reach, without the edit's own.
  const places = new Map(prepared.map(mutant => [mutant.id, mutant]));
  const expressionsOf = (entries: EffectEntry[], own: SourceLocation, plain: boolean) => {
    const seen = new Map();
    for (const { id, test } of entries) {
      const { location, original } = places.get(id) ?? {};
      if (!location || (location.file === own.file && own.start === location.start && location.end === own.end)) continue;
      // An edit without a probe is plain text: what stands inside it is evaluated without a switch to show it.
      if (plain && location.file === own.file && own.start <= location.start && location.end <= own.end) continue;
      seen.set(`${test}:${location.file}:${location.start}:${location.end}`, { ...(test === undefined ? {} : { test }),
        location: { file: location.file, line: location.line, column: location.column }, expression: original });
    }
    return [...seen.values()].slice(0, 3);
  };
  const withEffects = (gap: DiagnosticRecord | null | undefined, mutant: ConventionalMutant): DiagnosticRecord | null | undefined => {
    if (!gap || !mutant.effects || !mutant.location) return gap;
    const plain = mutant.targeted?.operator === 'await' || mutant.targeted?.operator === 'cleanup';
    const nowRuns = expressionsOf(mutant.effects.now, mutant.location, plain);
    const noLongerRuns = expressionsOf(mutant.effects.gone, mutant.location, plain);
    const { returned } = mutant.effects, site = returnSites.get(mutant.id);
    // Where no test evaluates the edit to another value, the function returns the same by itself.
    const tells = returned && site && (returned.status === 'changed' || gap.kind === 'ASSERTION GAP' || gap.uncertain);
    return { ...gap, ...(nowRuns.length || noLongerRuns.length ? { effects: { nowRuns, noLongerRuns } } : {}),
      ...(tells ? { returnValue: returnFinding(returned, site) } : {}) };
  };
  const mutantsBySessionId = new Map();
  for (const mutant of mutants) {
    if (cachedById.has(mutant.id)) continue;
    const sessionKey = mutant.sharedWith && runnableIds.has(mutant.sharedWith) ? mutant.sharedWith : mutant.id;
    let list = mutantsBySessionId.get(sessionKey);
    if (!list) mutantsBySessionId.set(sessionKey, list = []);
    list.push(mutant);
  }
  const persistedSessionIds = new Set();
  let liveOutputPath: string | null = null;
  let liveSessionFinished = false;
  const syncLiveCheckpoint = (currentEvents: SessionEvent[]) => {
    if (!ckpt || !currentEvents?.length) return;
    const base = currentEvents.find(event => event.baseline)?.baseline;
    if (base?.status !== 'passed') return;
    // Wait until at least one settled mutant event is present: `standard-session.mjs` always appends
    // `{ observed }` (when non-empty) before any `{ id }` result, so reading `observed` once a result
    // exists avoids caching `{}` during the gap between `{ baseline }` and `{ observed }`.
    if (!currentEvents.some(event => event.id !== undefined)) return;
    const liveObserved = currentEvents.find(event => event.observed)?.observed ?? {};
    for (const event of currentEvents) {
      if (event.id === undefined || persistedSessionIds.has(event.id)) continue;
      persistedSessionIds.add(event.id);
      const group = mutantsBySessionId.get(event.id);
      if (!group) continue;
      for (const mutant of group) {
        const result = { ...event, id: mutant.id };
        if (result.status === 'ignored') continue;
        const judgedMutant = {
          ...mutant,
          ...result,
          evidence: result.evidence ?? (result.status === 'unreached' ? 'coverage' : 'reexecuted'),
        };
        const gap = withEffects(
          targetedGap(judgedMutant, liveObserved[judgedMutant.id]) ?? fullBuiltinGap(judgedMutant, liveObserved[judgedMutant.id]),
          judgedMutant,
        );
        ckpt.record(checkpointKeyForTrial(judgedMutant), judgedMutant, gap ?? undefined);
      }
    }
  };

  const sessionPrepareMs = performance.now() - prepareStarted - typeCheckMs;
  const copyStarted = Date.now();
  checkRunnerBeforeCopy(root, 'vitest', options.config);
  return withCopy(root, async (workspace: string, temp: string) => {
    const copyMs = Date.now() - copyStarted;
    const foreignMarker = resolve(temp, 'foreign-realm');
    for (const { file, output } of sources) {
      const path = inside(workspace, file);
      if (!readFileSync(path).equals(originals.get(file)!)) throw new Error(`Source changed during analysis: ${file}`);
      writeFileSync(path, recording ? output.replaceAll(JSON.stringify(prefix), () => JSON.stringify(foreignMarker)) : output);
    }
    const setup = resolve(workspace, prefix + '-setup.mjs');
    const workerRunner = resolve(workspace, prefix + '-runner.mjs');
    copyFileSync(setupSource, setup);
    copyFileSync(runnerSource, workerRunner);
    const manifest = resolve(temp, 'mutation-session.json');
    const deadlineExtensionFile = resolve(temp, 'session-deadline.json');
    const output = resolve(temp, 'mutation-session.jsonl');
    liveOutputPath = output;
    const runTimeoutMs = options.timeout ? options.timeout * 1000 : 60_000;
    const baselineTimeoutMs = options['baseline-timeout'] ? options['baseline-timeout'] * 1000 : runTimeoutMs;
    const baseRunnable = sessionRunnable.filter(mutant => !mutant.parametric).length;
    const sessionConcurrency = options.concurrency ?? Math.max(1, availableParallelism() - 1);
    writeFileSync(manifest, JSON.stringify({
      workspace, originalRoot: root, setup, workerRunner, output, temporary: temp, awaitsExtras, deadlineExtensionFile,
      ...(recording ? { recording: { foreignMarker, runtimeComparisonKeys, runtimeSwitchFiles: sources.map(source => source.file),
        sampledPriorCount: sampledPriorIds.size, sampledPriorKeys: [...sampledPriorKeys] } } : {}),
      ...(options['after-failed-trial'] ? { afterFailedTrial: options['after-failed-trial'] } : {}),
      mutants: sessionRunnable.map(({ id, location, parametric, targeted }) => ({
        id,
        ...(location ? { location: { file: location.file, line: location.line } } : {}),
        ...(parametric ? { parametric } : {}),
        ...(targeted?.evidence ? { evidence: true } : {}),
        // The session leaves the edit out when every observation is marked as none of the rule's business.
        ...(inapplicableReason(targeted) ? { sequenceIndex: true } : {}),
        ...(targeted ? { effects: true } : {}),
        ...(targeted && returnSites.has(id) ? { returns: returnSites.get(id)!.key } : {}),
      })),
      isolatedTrials: options['isolated-trials'] === true,
      concurrency: sessionConcurrency,
      ...(workerEnvGiven() ? { workerEnv: true } : {}),
      verifyTrials: options['verify-trials'] ?? 0,
      runTimeout: runTimeoutMs,
      baselineTimeout: baselineTimeoutMs,
      ...(options['baseline-workers'] !== undefined ? { baselineWorkers: options['baseline-workers'] } : {}),
      ...(options.progressIntervalMs !== undefined ? { progressIntervalMs: options.progressIntervalMs } : {}),
      config: options.config === undefined ? undefined : inside(workspace, options.config),
      files: [...new Set((options.test ?? []).map((file: string) => inside(workspace, file)))],
      project: options.project,
      ...(options.testSpecs?.length ? { selectedSpecs: options.testSpecs.map(({ project, file }: { project: string; file: string }) => ({ project, file: inside(workspace, file) })) } : {}),
    }));
    // The supervising spawn adds five seconds to this limit for its own timer. The session extends both by the
    // hooks it measures and by the trials it adds later (see session-deadline.mjs).
    const limit = clampTimerMs(75_000 + baselineTimeoutMs + plannedEditShareMs(runTimeoutMs) * sessionRunnable.length, 5_000);
    // The focused analysis names its threshold edits once it has recorded the comparisons.
    // Guarded by `finished` so a late resolution never writes after `withCopy` deletes `temp`,
    // while a write error during a live session aborts the child and propagates to the caller.
    const extras = resolve(temp, 'extras.json');
    const sessionAbort = new AbortController();
    const onAbort = () => sessionAbort.abort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) sessionAbort.abort();
    let finished = false;
    let extraLocations: unknown[] = [];
    let extrasError = null;
    let checkpointError = null;
    let recordingTimer: ReturnType<typeof setTimeout> | undefined;
    let planning: Promise<void> | undefined;
    const reply = (payload: ExtrasReply) => {
      if (finished || sessionAbort.signal.aborted) return;
      try {
        if (payload.status === 'ready') extraLocations = payload.extras;
        writeAtomicJson(extras, payload);
      } catch (error) {
        extrasError = error;
        sessionAbort.abort();
      }
    };
    const plan = async (list: Promise<unknown>) => {
      try {
        const edits = await list;
        if (!Array.isArray(edits)) throw new Error('Invalid derived edits');
        reply({ version: 1, status: 'ready', extras: edits });
      } catch (error) {
        reply({ version: 1, status: 'failed', reason: String(error) });
      }
    };
    if (recording) {
      const path = resolve(temp, 'comparisons.json');
      const poll = (delay: number) => {
        recordingTimer = setTimeout(() => {
          if (finished || sessionAbort.signal.aborted) return;
          if (!existsSync(path)) return poll(delay === 2 ? 5 : Math.min(20, delay * 2));
          planning = plan((async () => {
            const outcome = readRecordingOutcomeFile(path);
            if (!outcome || (outcome.status === 'recorded' && outcome.files.some(file => dirname(file) !== temp))) {
              return recording({ version: 1, status: 'unavailable', reason: 'payload-failed' }, sessionAbort.signal);
            }
            return recording(outcome, sessionAbort.signal);
          })());
        }, delay);
        recordingTimer.unref?.();
      };
      poll(2);
    } else if (awaitsExtras) {
      void plan(Promise.resolve(options.extras));
    }
    let progressTimer = null;
    let pollProgress = null;
    if (options.onProgress || ckpt) {
      const progressIntervalMs = options.progressIntervalMs ?? 5_000;
      const pollIntervalMs = options.onProgress
        ? Math.min(200, Math.max(50, Math.floor(progressIntervalMs / 2)))
        : 200;
      const etaConcurrency = options['isolated-trials'] === true ? 1 : sessionConcurrency;
      const baselineStartedAt = Date.now();
      let baselineDoneAt = baselineStartedAt;
      let lastReportAt = baselineStartedAt;
      options.onProgress?.('Running baseline tests...');
      let baselineReported = false;
      let lastDone = -1;
      let lastStageKey = '';
      const formatStageSuffix = (stage?: string, stageReason?: string, trialTimeoutSeconds?: number, elapsed?: number) => {
        const parts = [];
        if (stage === 'isolated') parts.push(stageReason ? `isolated fallback: ${stageReason}` : 'isolated fallback');
        else if (stage === 'in-worker') parts.push('in-worker');
        else if (stage) parts.push(stage);
        if (typeof trialTimeoutSeconds === 'number' && trialTimeoutSeconds > 0) {
          parts.push(`limit ${trialTimeoutSeconds}s per trial`);
        }
        if (elapsed !== undefined) parts.push(`${elapsed}s elapsed`);
        return parts.length ? ` (${parts.join(', ')})` : '';
      };
      pollProgress = ({ final = false } = {}) => {
        const now = Date.now();
        const current = readEvents(output);
        // Flush any newly settled session verdicts to the durable checkpoint BEFORE emitting
        // isolated-fallback progress so an immediate SIGINT always sees settled warm results.
        try {
          syncLiveCheckpoint(current);
        } catch (writeError) {
          if (!finished && !sessionAbort.signal.aborted) {
            checkpointError = writeError;
            sessionAbort.abort();
          }
          return;
        }
        if (!options.onProgress) return;
        const totalRunnable = baseRunnable + extraLocations.length;
        const sessionComplete = current.some(event => event.complete === true);
        if (!baselineReported) {
          const base = current.find(event => event.baseline)?.baseline;
          const planEvent = current.find(event => event.plan);
          if (base?.status === 'passed' && (planEvent || final || sessionComplete)) {
            baselineReported = true;
            baselineDoneAt = now;
            lastReportAt = now;
            const baselineMs = typeof base.elapsedMs === 'number' && Number.isFinite(base.elapsedMs) && base.elapsedMs >= 0
              ? base.elapsedMs
              : Math.max(0, baselineDoneAt - baselineStartedAt);
            const pendingCount = typeof planEvent?.plan?.pendingTrials === 'number'
              ? planEvent.plan.pendingTrials
              : totalRunnable;
            const eta = formatInitialEta(baselineMs, pendingCount, etaConcurrency, planEvent?.plan?.reachedMs);
            options.onProgress(`Baseline passed (${base.tests} tests${formatBaselineElapsed(baselineMs)}). Running ${pendingCount} mutant(s)${eta}...`);
          } else if (!final && !sessionComplete && now - lastReportAt >= progressIntervalMs) {
            lastReportAt = now;
            const elapsed = Math.max(1, Math.round((now - baselineStartedAt) / 1000));
            options.onProgress(`Running baseline tests... (${elapsed}s elapsed)`);
          }
        }
        if (baselineReported && totalRunnable > 0) {
          const detail = latestTrialDetail(current, mutantsBySessionId, extraLocations);
          const recordedDone = current.filter(event => event.id !== undefined || event.extra !== undefined).length;
          let latestProgress = 0;
          let latestStage;
          let latestStageReason;
          let latestTrialTimeoutSeconds;
          for (const event of current) {
            if (typeof event.progress?.completed === 'number' && event.progress.completed > latestProgress) {
              latestProgress = event.progress.completed;
            }
            if (event.progress?.stage !== undefined) {
              latestStage = event.progress.stage;
              latestStageReason = event.progress.reason ?? latestStageReason;
              latestTrialTimeoutSeconds = event.progress.trialTimeoutSeconds;
            }
          }
          const provisionalCap = Math.max(0, totalRunnable - 1);
          const done = Math.min(totalRunnable, Math.max(recordedDone, Math.min(latestProgress, provisionalCap)));
          const settled = current.find(event => event.plan)?.plan?.baselineSettled ?? 0;
          const start = current.find(event => event.trialsStartedAt !== undefined)?.trialsStartedAt ?? baselineDoneAt;
          const eta = formatRemainingEta(now - start, done - settled, totalRunnable - settled);
          const stageKey = `${latestStage ?? ''}:${latestStageReason ?? ''}:${latestTrialTimeoutSeconds ?? ''}`;
          if ((done > lastDone && done > 0) || (stageKey !== lastStageKey && latestStage === 'isolated')) {
            lastDone = Math.max(lastDone, done);
            lastStageKey = stageKey;
            lastReportAt = now;
            options.onProgress(`Mutants: ${Math.max(0, done)}/${totalRunnable} completed${detail}${formatStageSuffix(latestStage, latestStageReason, latestTrialTimeoutSeconds)}${eta}`);
          } else if (!sessionComplete && now - lastReportAt >= progressIntervalMs) {
            lastReportAt = now;
            const elapsed = Math.max(1, Math.round((now - baselineDoneAt) / 1000));
            options.onProgress(`Mutants: ${Math.max(0, done)}/${totalRunnable} completed${detail}${formatStageSuffix(latestStage, latestStageReason, latestTrialTimeoutSeconds, elapsed)}${eta}`);
          }
        }
      };
      progressTimer = setInterval(pollProgress, pollIntervalMs);
      progressTimer.unref?.();
    }
    let run;
    try {
      run = await superviseSession(workspace, temp, manifest, limit, sessionAbort.signal, deadlineExtensionFile);
      pollProgress?.({ final: true });
    } finally {
      if (progressTimer) clearInterval(progressTimer);
      finished = true;
      clearTimeout(recordingTimer);
      sessionAbort.abort();
      await planning;
      liveSessionFinished = true;
      options.signal?.removeEventListener('abort', onAbort);
    }
    if (extrasError) throw extrasError;
    if (checkpointError) throw checkpointError;
    const events = readEvents(output);
    const trialsMs = sessionTrialsMs(events, Date.now());
    const interrupted = Boolean(options.signal?.aborted);
    const completed = !interrupted && run.status === 0 && events.at(-1)?.complete === true;
    const sessionFailure = completed ? undefined : formatSessionFailure({ runnerLabel: 'Vitest', events, run });
    const eventError = events.findLast(event => event.error)?.error;
    const oom = sessionFailure && !interrupted && warmOomReason([eventError, run.error?.message, run.stderr].join('\n'));
    if (sessionFailure && oom) sessionFailure.reason = oom;
    const baselineErrorText = oom || (eventError ?? run.error?.message ??
      (run.stderr?.trim() || `Vitest session stopped (exit ${run.status ?? run.signal})`));
    const baselineEvent = events.find(event => event.baseline);
    const baseline = baselineEvent?.baseline ?? { status: 'error', output: baselineErrorText };
    if (baseline.status !== 'passed') {
      if (interrupted) {
        const reason = `Interrupted by signal (${options.signal?.reason || 'SIGTERM'})`;
        const partialMutants = mutants.map(({ targeted: _rule, fullDiagnostic: _fd, effects: _effects, ...mutant }) => (
          mutant.status ? mutant : { ...mutant, status: 'unevaluated', statusReason: reason }
        ));
        return {
          ...report,
          baseline,
          evaluation: 'incomplete',
          interrupted: true,
          unevaluatedCount: partialMutants.filter(m => m.status === 'unevaluated').length,
          ...(sessionFailure ? { sessionFailure } : {}),
          mutants: partialMutants,
          diagnostics: [],
        };
      }
      const unsupported = events.find(event => event.unsupportedSession);
      if (unsupported) {
        return { ...report, unsupportedSession: true, unsupportedReason: unsupported.unsupportedReason ?? baselineErrorText, evaluation: 'baseline_error', baseline };
      }
      return { ...report, evaluation: 'baseline_error', baseline, [failedTestCountSymbol]: baselineEvent?.failedTestCount };
    }
    const results = new Map(events.filter(event => event.id !== undefined).map(event => [event.id, event]));
    const observed = events.find(event => event.observed)?.observed ?? {};
    const judged = mutants.map(mutant => {
      const prior = priorKilledById.get(mutant.id);
      if (prior) {
        return { ...mutant, status: 'killed', evidence: 'prior-report', ...(prior.tests ? { tests: prior.tests } : {}) };
      }
      const cached = cachedById.get(mutant.id);
      if (cached) {
        const { diagnostic: _diag, ...outcome } = cached;
        return { ...mutant, ...outcome, id: mutant.id, evidence: outcome.evidence ?? 'checkpoint', _cachedDiagnostic: cached.diagnostic, [checkpointRestoredSymbol]: true };
      }
      const rawResult = results.get(mutant.id) ?? (mutant.sharedWith ? results.get(mutant.sharedWith) : undefined);
      const result = rawResult ? { ...rawResult, id: mutant.id } : undefined;
      if (mutant.auditIgnoreReason !== undefined) {
        const auditStatus = result?.status ?? 'unevaluated';
        return {
          ...mutant,
          status: 'ignored',
          statusReason: mutant.auditIgnoreReason,
          evidence: 'ignored',
          auditStatus,
          ...(typeof result?.durationMs === 'number' ? { durationMs: result.durationMs } : {}),
          ...(auditStatus === 'killed' && result?.tests ? { auditTests: result.tests } : {}),
        };
      }
      // An edit the session left out was not run.
      if (result?.status === 'ignored') {
        const reason = inapplicableReason(mutant.targeted);
        return { ...mutant, ...result, ...(reason ? { statusReason: reason } : {}) };
      }
      if (result) {
        const prior = sampledPriorById.get(mutant.id);
        return {
          ...mutant,
          ...result,
          evidence: result.evidence ?? (result.status === 'unreached' ? 'coverage' : 'reexecuted'),
          ...(prior ? { priorKilled: priorProvenance(prior) } : {}),
        };
      }
      const unevaluatedReason = interrupted
        ? `Interrupted by signal (${options.signal?.reason || 'SIGTERM'})`
        : (sessionFailure?.reason || 'Mutation session ended early');
      return mutant.status ? mutant : { ...mutant, status: 'unevaluated', statusReason: unevaluatedReason };
    });
    const diagnostics = [];
    for (const mutant of judged) {
      if (mutant.status === 'ignored' || mutant.evidence === 'prior-report') continue;
      const gap = mutant._cachedDiagnostic
        ? { ...mutant._cachedDiagnostic, ...(mutant.location ? { location: mutant.location } : {}) }
        : withEffects(targetedGap(mutant, observed[mutant.id]) ?? fullBuiltinGap(mutant, observed[mutant.id]), mutant) ??
          (mutant.status === 'survived' && mutant.targeted ? {
            kind: 'SURVIVED',
            site: mutant.id,
            location: mutant.location,
            rule: mutant.mutatorName ?? mutant.rule,
            ...(mutant.original !== undefined ? { expression: mutant.original } : {}),
            mutations: [{ rule: mutant.mutatorName ?? mutant.rule, edit: mutant.edit, replacement: mutant.replacement, evidence: mutant.evidence }],
          } : null);
      if (gap) diagnostics.push(gap);
      if (ckpt && !cachedById.has(mutant.id) && (results.has(mutant.id) || (mutant.sharedWith && results.has(mutant.sharedWith)))) {
        ckpt.record(checkpointKeyForTrial(mutant), mutant, gap ?? undefined);
      }
    }
    const unevaluatedCount = judged.filter(m => m.status === 'unevaluated').length;
    const loadedSet = new Set(events.flatMap(event => Array.isArray(event.loadedFiles) ? event.loadedFiles : []));
    let unloadedFiles;
    if (completed && !interrupted && loadedSet.size > 0) {
      const byFile = new Map();
      for (const m of judged) {
        const f = m.location?.file;
        if (!f || m.status === 'ignored') continue;
        let list = byFile.get(f);
        if (!list) { list = []; byFile.set(f, list); }
        list.push(m);
      }
      const unloaded: string[] = [];
      for (const [f, list] of byFile) {
        if (!loadedSet.has(f) && list.length > 0 && list.every((m: ConventionalMutant) => m.status === 'unreached')) {
          unloaded.push(f);
        }
      }
      if (unloaded.length) unloadedFiles = unloaded.sort();
    }
    const sourceEditSymbol = Symbol.for('targeted-mutation-ts/source-edit');
    const { elapsedMs: _baselineElapsedMs, ...reportedBaseline } = baseline as { elapsedMs?: number; [key: string]: unknown };
    const trialEvent = events.find(event => event.trials);
    const sessionTrials = trialEvent?.trials;
    if ((sessionTrials?.afterFailedTrialFailures ?? 0) > 0) {
      warnAfterFailedTrialFailureOnce(options, `${sessionTrials?.afterFailedTrialFailures} failure(s) in session`);
    }
    const out = {
      timings: {
        copyMs, sessionPrepareMs, typeCheckMs, sessionCopyMs: copyMs,
        ...trialEvent?.sessionTimings,
        ...(_baselineElapsedMs === undefined ? {} : { baselineMs: _baselineElapsedMs }),
        ...(trialsMs === undefined ? {} : { trialsMs }),
      },
      ...report, baseline: reportedBaseline, evaluation: completed ? 'evaluated' : 'incomplete', trials: sessionTrials,
      ...(interrupted ? { interrupted: true, unevaluatedCount } : {}),
      ...(sessionFailure ? { sessionFailure } : {}),
      ...(unloadedFiles ? { unloadedFiles } : {}),
      ...(awaitsExtras ? { extras: events.filter(event => event.extra !== undefined) } : {}),
      mutants: judged.map(({ targeted: _rule, fullDiagnostic: _fd, effects: _effects, _cachedDiagnostic: _cd, auditIgnoreReason: _air, source, ...mutant }) => {
        if (source) Object.defineProperty(mutant, sourceEditSymbol, { value: source, enumerable: false, configurable: true });
        return mutant;
      }),
      diagnostics,
    };
    if (sampledPriorKeys.size) {
      Object.defineProperty(out, sampledPriorKeysSymbol, { value: sampledPriorKeys, enumerable: false, configurable: true });
    }
    return out;
  }, {
    exclude: options['copy-exclude'],
    include: options['copy-include'],
    requiredFiles: options.test,
    onProgress: options.onProgress,
    reuseCopy: options.reusableCopy,
    onBeforeCleanup: () => {
      if (!liveSessionFinished && liveOutputPath) syncLiveCheckpoint(readEvents(liveOutputPath));
    },
  });
}
