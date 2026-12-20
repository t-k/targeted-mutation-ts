import { readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { baselineRunSymbol, completeAnalysis, cutBySignal, prepareAnalysisFromTrace, sourceTrialsAsync, verdict } from './analysis.mjs';
import { matchPriorKilled, priorKilledKeysForMutant, priorProvenance, selectSampledPriorIds } from './baseline.mjs';
import { prepareBuiltinSwitches, targetedOrBoundary } from './builtin-switches.mjs';
import { checkpointKeyForTrial, checkpointRestoredSymbol } from './checkpoint.mjs';
import { formatBaselineElapsed, formatInitialEta } from './cli-output.mjs';
import { suppressEnclosingDiagnostics } from './enclosing-suppression.mjs';
import { extract } from './extract.mjs';
import { inParallel } from './in-parallel.mjs';
import { runNodeTestAsync } from './node-test.mjs';
import { comparisonRecordsToTrace } from './playwright-bridge.mjs';
import { selectScope } from './scope.mjs';
import { candidateKey } from './shard.mjs';
import { applyAfterFailedTrialTotals, indexAgreement, indexCoverage, recordAfterFailedTrialResult, runAfterFailedTrialHookAsync } from './standard-plan.mjs';
import { fullBuiltinGap, targetedGap } from './targeted-gaps.mjs';
import { createTypeContext } from './type-equivalence.mjs';
import { canonicalPath, inside, lastCopyEnvironment, withCopy } from './vitest.mjs';

const order = (a: any, b: any): number => a.location.file.localeCompare(b.location.file) || a.location.start - b.location.start ||
  b.location.end - a.location.end;

const testcase = ({ id, project, file, name }: { id: any; project: any; file: any; name: any }) => ({ id, project, file, name });

export function hasCompleteNodeObservations(baselineFiles: unknown, observations: unknown): boolean {
  if (!Array.isArray(baselineFiles) || !baselineFiles.length) return false;
  if (!Array.isArray(observations) || !observations.length) return false;
  const recordedFiles = new Set(observations.filter((r: any) => !r?.isChildProcess).map((r: any) => r?.file).filter(Boolean));
  return baselineFiles.every(file => recordedFiles.has(file));
}

function toReportedNonComparison(mutant: any, profile: string): any {
  const { source: _src, operatorSwap: _swap, targeted: _t, fullDiagnostic: _fd, auditIgnoreReason: _air, ...reported } = mutant;
  return profile === 'full'
    ? { ...reported, rule: reported.rule ?? reported.mutatorName }
    : { id: reported.id, site: reported.id, rule: reported.mutatorName ?? reported.rule, ...reported, mutatorName: undefined };
}

function buildNamedAgreement(entry: any, passedTests: Map<any, any>): any {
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

// Runs baseline once under `node:test` with pure-JS instrumentation + `--import` preload to record
// per-test reachability and operand observations, synthesizes threshold/margin trials, skips unreached
// mutants, and runs reached trials in parallel. Returns `null` if instrumentation or observation capture
// is incomplete so the caller safely falls back to the uninstrumented source-rewrite path.
export async function analyzeNodeInstrumentedAsync(project: string, files: string[], options: Record<string, any>): Promise<any> {
  if (options.audit) return null;
  const root = canonicalPath(project);
  const profile = options.mutators ?? 'targeted';
  const targets = selectScope(root, files, options).map((subject: any) => ({
    ...subject,
    input: readFileSync(inside(root, subject.file)),
  }));
  if (!targets.length) return null;

  const extraction: any[] = [];
  for (const { file, input } of targets) {
    const ext = extract(input, { file, mode: options.mode, dialect: options.dialect });
    extraction.push({ file, path: ext.path, reason: ext.reason, diagnostics: ext.diagnostics, ...(ext.fallback === undefined ? {} : { fallback: ext.fallback }) });
  }
  if (extraction.some(entry => entry.path === 'diagnostic')) return null;

  const typeContext = options['type-check']
    ? createTypeContext(root, targets.map((t: any) => t.file), {
      tsconfig: options.tsconfig,
      onWarning: options.onTypeCheckWarning,
      silent: options['type-check'] === 'auto',
    } as any)
    : null;

  const { sources, mutants: rawPrepared } = prepareBuiltinSwitches(targets, {
    dialect: options.dialect,
    shifts: true,
    recordComparisons: true,
    trackLoadedFile: true,
    trackWorkerSnapshots: true,
    excludeRules: options['exclude-rule'],
    typeContext,
    targeted: true,
    auditIgnores: options['audit-ignores'] === true,
    ...(profile === 'targeted' ? { keep: targetedOrBoundary } : {}),
  });
  const prepared = rawPrepared as any[];

  const baselineTimeoutMs = ((options['baseline-timeout'] ?? options.timeout) ?? 60) * 1000;
  const baselineStartedAt = Date.now();
  options.onProgress?.('Running instrumented baseline tests...');
  const baseline = await withCopy(root, async (workspace: string, temp: string) => {
    for (const { file, output } of sources) {
      writeFileSync(inside(workspace, file), output);
    }
    return runNodeTestAsync(workspace, temp, {
      testFiles: options.test,
      timeout: baselineTimeoutMs,
      recordObservations: true,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }, { exclude: options['copy-exclude'], include: options['copy-include'] });
  const baselineMs = Math.max(0, Date.now() - baselineStartedAt);

  if (baseline.status !== 'passed' || !hasCompleteNodeObservations(baseline.files, baseline.observations)) {
    return null;
  }
  const hasUntrackedChild = baseline.observations.some((rec: any) => rec?.untrackedChildSpawned === true);

  const passedTests = new Map<any, any>(baseline.tests.filter((t: any) => t.status === 'passed').map((t: any) => [t.id, t]));
  const normalized = baseline.observations.map((rec: any) => ({
    modules: [['', rec.file ?? '']],
    coverage: rec.coverage ?? { static: {}, perTest: {} },
    observed: rec.observed ?? {},
    comparisons: rec.comparisons ?? {},
    loadedComparisons: rec.loadedComparisons ?? [],
    loadedFiles: rec.loadedFiles ?? [],
  }));

  const coverageOf = indexCoverage(normalized, passedTests);
  const agreement = indexAgreement(normalized, passedTests);

  const probePrep = prepareAnalysisFromTrace(project, files, { ...options, runner: 'node' }, {
    baseline,
    trace: [],
  });
  const { rows: trace, overflowSites } = comparisonRecordsToTrace(normalized, passedTests, probePrep.subjects ?? []);
  const focusedPrep = prepareAnalysisFromTrace(project, files, { ...options, runner: 'node' }, {
    baseline,
    trace,
    overflowSites,
    observationsIncomplete: hasUntrackedChild,
  });

  // Build switch coverage lookup for comparison boundaries & shifts.
  const boundarySwitchByKey = new Map<string, any>();
  const shiftSwitchByKey = new Map<string, any>();
  for (const m of prepared) {
    if (m.operatorSwap) boundarySwitchByKey.set(`${m.location.file}:${m.operatorSwap.join(':')}`, m.id);
    if (m.parametric) shiftSwitchByKey.set(`${m.parametric.file}:${m.parametric.at}`, m.id);
  }

  const allSubjects = targets.map(({ file, input }: any) => ({
    file,
    input,
    digest: probePrep.subjects?.find((s: any) => s.file === file)?.digest ?? null,
    sites: [],
  }));
  const attempt: any = sourceTrialsAsync(root, allSubjects.map((s: any) => ({
    ...s,
    digest: s.digest ?? createHashDigest(s.input),
  })), { ...options, runner: 'node' });

  const inputByFile = new Map<string, Buffer>(targets.map((t: any) => [t.file, t.input]));
  const concurrency = options.concurrency ?? Math.max(1, Math.min(4, availableParallelism() - 1));
  const auditIgnores = options['audit-ignores'] === true;

  // 1. Evaluate focused comparison trials (boundaries + synthesized thresholds/margins).
  const focusedTrials: any[] = focusedPrep.trials ?? [];
  const focusedPriorMatches: Array<{ id: number; sortKey: string; prior: any }> = [];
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
  const sampledFocusedIndices = selectSampledPriorIds(focusedPriorMatches, options['sample-prior-killed']);
  const focusedPriorByIndex = new Map<number, any>();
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

  const focusedVerdicts = new Map<number, any>();
  const focusedTasks: Array<{ index: number; trial: any; cov: any }> = [];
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
      if (cached && !(hasUntrackedChild && cached.status === 'unreached')) {
        focusedVerdicts.set(index, { ...cached, [checkpointRestoredSymbol]: true });
        continue;
      }
    }
    const opAt = (trial.site.operatorEdit ?? trial.site.edit)[0];
    const switchId = trial.rule === trial.site.rule
      ? boundarySwitchByKey.get(`${file}:${trial.edit[0]}:${trial.replacement}`)
      : shiftSwitchByKey.get(`${file}:${opAt}`);
    const cov = switchId !== undefined ? coverageOf(switchId) : null;
    if (!hasUntrackedChild && cov && cov.hits === 0 && (trial.observation?.rows?.length ?? 0) === 0) {
      focusedVerdicts.set(index, { status: 'unreached', evidence: 'coverage' });
      continue;
    }
    focusedTasks.push({ index, trial, cov });
  }

  // 2. Evaluate non-comparison built-in targeted/full mutants.
  const shardKeys = options.shardKeys;
  const inShard = (mutant: any) => !shardKeys || shardKeys.has(candidateKey({
    location: mutant.location,
    rule: mutant.mutatorName,
    replacement: mutant.replacement,
  }));
  const focusedBoundaryKeys = new Set(
    focusedTrials
      .filter((t: any) => t.rule === t.site.rule)
      .map((t: any) => `${t.site.location.file}:${t.edit[0]}:${t.replacement}`),
  );
  const nonComparisonMutants = prepared.filter((m: any) =>
    !m.parametric &&
    inShard(m) &&
    !(m.operatorSwap && focusedBoundaryKeys.has(`${m.location.file}:${m.operatorSwap.join(':')}`)));

  const nonCompPriorMatches: Array<{ id: any; sortKey: string; prior: any }> = [];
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
  const nonCompPriorById = new Map<any, any>();
  const sampledNonCompPriorById = new Map<any, any>();
  for (const entry of nonCompPriorMatches) {
    if (!sampledNonCompIds.has(entry.id)) nonCompPriorById.set(entry.id, entry.prior);
    else sampledNonCompPriorById.set(entry.id, entry.prior);
  }

  const nonCompResults = new Map<any, any>();
  const nonCompTasks: Array<{ mutant: any; cov: any; isAuditIgnore: boolean }> = [];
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
      if (cached && !(hasUntrackedChild && cached.status === 'unreached')) {
        const { diagnostic: _diag, ...outcome } = cached;
        nonCompResults.set(mutant.id, { ...mutant, ...outcome, evidence: outcome.evidence ?? 'checkpoint', _cachedDiagnostic: hasUntrackedChild ? undefined : cached.diagnostic, [checkpointRestoredSymbol]: true });
        continue;
      }
    }
    const cov = coverageOf(mutant.id);
    if (!hasUntrackedChild && cov.hits === 0) {
      if (isAuditIgnore) {
        nonCompResults.set(mutant.id, { ...mutant, status: 'ignored', statusReason: mutant.auditIgnoreReason, evidence: 'ignored', auditStatus: 'unreached' });
      } else {
        nonCompResults.set(mutant.id, { ...mutant, status: 'unreached', evidence: 'coverage' });
      }
      continue;
    }
    nonCompTasks.push({ mutant, cov, isAuditIgnore });
  }

  const totalActive = focusedTasks.length + nonCompTasks.length;
  const eta = formatInitialEta(baselineMs, totalActive, concurrency);
  options.onProgress?.(`Baseline passed (${baseline.tests.length} tests${formatBaselineElapsed(baselineMs)}). Running ${totalActive} reached trial(s)${eta}...`);
  let done = 0;

  await inParallel(focusedTasks, concurrency, async ({ index, trial, cov }: any) => {
    if (options.signal?.aborted) return;
    const runResult = await attempt({ trial });
    // A runner the signal stopped did not finish its tests; a trial that completed keeps its verdict.
    if (cutBySignal(options.signal, runResult)) return;
    const status = verdict(runResult, baseline);
    const reachedTests = cov ? [...cov.covered].map(id => passedTests.get(id)).filter(Boolean).map(testcase) : [];
    const entry = {
      status,
      evidence: 'reexecuted',
      ...(runResult.statusReason ? { statusReason: runResult.statusReason } : {}),
      ...(status === 'killed' ? { tests: runResult.tests.filter((t: any) => t.status === 'failed').map(testcase) } : {}),
      ...(reachedTests.length ? { reachedTests } : {}),
    };
    if (options['after-failed-trial'] && !['survived', 'ignored', 'unreached'].includes(status)) {
      const hookRes = await runAfterFailedTrialHookAsync(options['after-failed-trial'], {
        cwd: root,
        reason: status,
        mutantId: trial.site.id,
        workspace: root,
        originalRoot: root,
        env: runResult.copyEnv ?? lastCopyEnvironment(),
        timeoutMs: (options.timeout ?? 60) * 1000,
        signal: options.signal,
      });
      recordAfterFailedTrialResult(options, hookRes);
    }
    focusedVerdicts.set(index, entry);
    done++;
    options.onProgress?.(`Mutants: ${done}/${totalActive} completed`);
  });

  await inParallel(nonCompTasks, concurrency, async ({ mutant, cov, isAuditIgnore }: any) => {
    if (options.signal?.aborted) {
      nonCompResults.set(mutant.id, {
        ...mutant,
        status: 'unevaluated',
        statusReason: `Interrupted by signal (${options.signal.reason || 'SIGTERM'})`,
        evidence: 'reexecuted',
      });
      return;
    }
    const trial = { site: { location: mutant.location }, edit: mutant.edit, replacement: mutant.replacement, source: mutant.source };
    const runResult = await attempt({ trial });
    if (cutBySignal(options.signal, runResult)) {
      nonCompResults.set(mutant.id, {
        ...mutant,
        status: 'unevaluated',
        statusReason: `Interrupted by signal (${options.signal.reason || 'SIGTERM'})`,
        evidence: 'reexecuted',
      });
      return;
    }
    const status = verdict(runResult, baseline);
    const failedList = status === 'killed' ? runResult.tests.filter((t: any) => t.status === 'failed').map(testcase) : undefined;
    if (options['after-failed-trial'] && !['survived', 'ignored', 'unreached'].includes(status)) {
      const hookRes = await runAfterFailedTrialHookAsync(options['after-failed-trial'], {
        cwd: root,
        reason: status,
        mutantId: mutant.id,
        workspace: root,
        originalRoot: root,
        env: runResult.copyEnv ?? lastCopyEnvironment(),
        timeoutMs: (options.timeout ?? 60) * 1000,
        signal: options.signal,
      });
      recordAfterFailedTrialResult(options, hookRes);
    }
    if (isAuditIgnore) {
      nonCompResults.set(mutant.id, {
        ...mutant,
        status: 'ignored',
        statusReason: mutant.auditIgnoreReason,
        evidence: 'ignored',
        auditStatus: status,
        ...(failedList ? { auditTests: failedList } : {}),
      });
    } else {
      const reachedTests = [...cov.covered].map(id => passedTests.get(id)).filter(Boolean).map(testcase);
      const sampledPrior = sampledNonCompPriorById.get(mutant.id);
      nonCompResults.set(mutant.id, {
        ...mutant,
        status,
        evidence: 'reexecuted',
        ...(runResult.statusReason ? { statusReason: runResult.statusReason } : {}),
        ...(failedList ? { tests: failedList } : {}),
        ...(reachedTests.length ? { reachedTests } : {}),
        ...(sampledPrior ? { priorKilled: priorProvenance(sampledPrior) } : {}),
      });
    }
    done++;
    options.onProgress?.(`Mutants: ${done}/${totalActive} completed`);
  });

  const trialIndexMap = new Map(focusedTrials.map((t: any, i: number) => [t, i]));
  const focusedPrepWithSampling = focusedPrep.options && sampledPriorKeys.size
    ? { ...focusedPrep, options: { ...focusedPrep.options, sampledPriorKeys } }
    : focusedPrep;
  const completedFocused: any = focusedPrepWithSampling.trials
    ? await (completeAnalysis as any)(focusedPrepWithSampling, (trial: any) => focusedVerdicts.get(trialIndexMap.get(trial)!))
    : focusedPrepWithSampling.report;

  const nonCompMutantsFinal: any[] = [];
  const nonCompDiagnostics: any[] = [];
  for (const mutant of nonComparisonMutants) {
    const res = nonCompResults.get(mutant.id) ?? { ...mutant, status: 'unevaluated', statusReason: 'Not evaluated' };
    nonCompMutantsFinal.push(toReportedNonComparison(res, profile));
    if (res.status === 'survived') {
      const seen = buildNamedAgreement(agreement.get(mutant.id), passedTests);
      const gap = res._cachedDiagnostic ?? targetedGap(res, seen) ?? fullBuiltinGap(res, seen);
      if (gap && !(hasUntrackedChild && gap.kind === 'INPUT GAP')) nonCompDiagnostics.push(gap);
      else if (profile === 'targeted' || (hasUntrackedChild && (res.targeted || gap))) {
        nonCompDiagnostics.push({
          kind: 'SURVIVED',
          site: res.id,
          location: res.location,
          rule: res.mutatorName ?? res.rule,
          ...(res.original !== undefined ? { expression: res.original } : {}),
          mutations: [{ rule: res.mutatorName ?? res.rule, edit: res.edit, replacement: res.replacement, evidence: res.evidence }],
        });
      }
    }
    if (options.checkpointStore && !res[checkpointRestoredSymbol] && res.evidence !== 'prior-report' && res.status !== 'ignored') {
      options.checkpointStore.record(checkpointKeyForTrial(res), res);
    }
  }

  // A comparison edit that survived where nothing was recorded for it (its code ran in a child or Worker without
  // the preload) has no operands to explain it with: it is still a gap.
  const focusedDiagnostics: any[] = [...(completedFocused.diagnostics ?? [])];
  if (hasUntrackedChild) {
    const explained = new Set(focusedDiagnostics.flatMap((gap: any) => [gap.site, ...(gap.mutations ?? []).map((edit: any) => `${gap.location?.file}:${edit.edit?.join('-')}:${edit.replacement}`)]));
    for (const mutant of completedFocused.mutants ?? []) {
      if (mutant.status !== 'survived' || explained.has(mutant.id) || explained.has(`${mutant.location?.file}:${mutant.edit?.join('-')}:${mutant.replacement}`)) continue;
      focusedDiagnostics.push({
        kind: 'SURVIVED',
        site: mutant.id,
        location: mutant.location,
        rule: mutant.rule,
        ...(mutant.original !== undefined ? { expression: mutant.original } : {}),
        mutations: [{ rule: mutant.rule, edit: mutant.edit, replacement: mutant.replacement, evidence: mutant.evidence }],
      });
    }
  }

  const mergedMutants = [...(completedFocused.mutants ?? []), ...nonCompMutantsFinal].sort(order);
  const mergedDiagnostics = suppressEnclosingDiagnostics(
    [...focusedDiagnostics, ...nonCompDiagnostics],
    mergedMutants as any,
  );

  const loadedFileSet = new Set(normalized.flatMap((n: any) => n.loadedFiles ?? []));
  const unloadedFiles = hasUntrackedChild ? [] : targets.map((t: any) => t.file).filter((f: string) => !loadedFileSet.has(f));
  const interrupted = Boolean(options.signal?.aborted);
  const hasIncomplete = interrupted || completedFocused.evaluation === 'incomplete' ||
    mergedMutants.some((m: any) => m.status === 'error' || m.status === 'unevaluated' || m.auditStatus === 'error');

  const nonDiagnosticCount = extraction.filter(entry => entry.path !== 'diagnostic').length;
  const finalReport = {
    schemaVersion: 1,
    runner: 'node',
    mutators: profile,
    operatorExecution: 'instrumented-baseline',
    // With a child or Worker that recorded nothing, a survivor may never have been reached: only a kill proves exercise.
    capabilities: { operandRecording: true, thresholdSynthesis: !hasUntrackedChild, reachability: !hasUntrackedChild },
    instrumented: { status: 'passed' },
    extraction,
    baseline: { status: 'passed', tests: baseline.tests.length },
    evaluation: mergedMutants.length ? (hasIncomplete ? 'incomplete' : 'evaluated') : 'no_sites',
    ...(!mergedMutants.length && targets.length === 0 ? { noSitesReason: 'no-source-files' } : {}),
    ...(!mergedMutants.length && targets.length > 0 && nonDiagnosticCount > 0 ? { scannedFiles: nonDiagnosticCount } : {}),
    ...(interrupted ? { interrupted: true, unevaluatedCount: mergedMutants.filter((m: any) => m.status === 'unevaluated').length } : {}),
    ...(unloadedFiles.length ? { unloadedFiles } : {}),
    ...(options.test?.length || options['copy-exclude']?.length || options['copy-include']?.length || options.exclude?.length ? {
      selection: {
        tests: options.test,
        copyExclude: options['copy-exclude'],
        ...(options['copy-include']?.length ? { copyInclude: options['copy-include'] } : {}),
        ...(options.exclude?.length ? { exclude: options.exclude } : {}),
      },
    } : {}),
    mutants: mergedMutants,
    diagnostics: mergedDiagnostics,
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
