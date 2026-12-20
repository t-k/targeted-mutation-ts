import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { analyze, analyzeNodeAsync, baselineRunSymbol, completeAnalysis, prepareAnalysis, prepareAnalysisFromTrace, verdict } from './analysis.mjs';
import { analyzeNodeInstrumentedAsync } from './node-test-instrumented.mjs';
import { isSampledPriorMutant, matchPriorKilled, priorKilledKeysForMutant, priorProvenance, sampledPriorKeysSymbol, selectSampledPriorIds } from './baseline.mjs';
import { checkpointKeyForTrial, checkpointRestoredSymbol, computeCampaignContextDetails, openCheckpoint } from './checkpoint.mjs';
import { analyzeConventional } from './conventional.mjs';
import { suppressEnclosingDiagnostics } from './enclosing-suppression.mjs';
import { comparisonRecordsToTrace } from './playwright-bridge.mjs';
import { analyzePlaywrightSession } from './playwright.mjs';
import { selectScope } from './scope.mjs';
import { computeShardSelection } from './shard.mjs';
import { applyAfterFailedTrialTotals, ensureAfterFailedTrialTracker, mergeHookTrials, shareAfterFailedTrialTracker } from './standard-plan.mjs';
import { canonicalPath, inside } from './vitest.mjs';

const order = (a: any, b: any): number => a.location.file.localeCompare(b.location.file) || a.location.start - b.location.start ||
  b.location.end - a.location.end;

const sourceEditSymbol = Symbol.for('targeted-mutation-ts/source-edit');

function fromSession(mutant: any, profile: string): any {
  const { source, operatorSwap: _swap, ...reported } = mutant;
  const sourceEdit = source ?? mutant[sourceEditSymbol];
  const out = profile === 'full'
    ? {
      ...reported,
      rule: reported.rule ?? reported.mutatorName,
    }
    // A targeted edit replaces a whole expression, so the report keeps the text it replaced.
    : {
      id: reported.id,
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
function shiftOf(trial: any): number | undefined {
  if (trial.source || trial.rule === trial.site.rule) return undefined;
  const shift = trial.adjustment ?? (trial.rule === 'comparison-threshold/v1' ? Number(trial.replacement) - trial.threshold?.meta.threshold : undefined);
  return Number.isSafeInteger(shift) && shift !== 0 ? shift : undefined;
}
const shiftKey = (trial: any, shift: number): string => `${trial.site.location.file}:${(trial.site.operatorEdit ?? trial.site.edit)[0]}:${shift}`;

function trialPriorCandidate(trial: any, inputByFile: Map<string, any> | null = null): any {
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
export function shiftTrials(prepared: any, { sampledPriorKeys = null, remainingSampleBudget = 0 }: { sampledPriorKeys?: Set<string> | null; remainingSampleBudget?: number } = {}): Array<{ file: string; line?: number; at: number; shift: number }> {
  const listed = new Map<string, { file: string; line?: number; at: number; shift: number }>();
  const auditIgnores = prepared.options?.['audit-ignores'] === true;
  const isAuditReplay = prepared.options?.audit === true;
  const skipKilledMap = prepared.options?.skipKilledMap;
  const checkpointStore = prepared.options?.checkpointStore;
  const inputByFile = new Map<string, any>((prepared.subjects ?? []).map((subject: any) => [subject.file, subject.input]));
  const priorDerivedMatches: Array<{ id: number; sortKey: string; candidate: any }> = [];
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
function sessionVerdicts(session: any, extras: any[] = [], { trustUnreached = false }: { trustUnreached?: boolean } = {}) {
  const effectiveStatus = (mutant: any) => (mutant.status === 'ignored' && mutant.auditStatus ? mutant.auditStatus : mutant.status);
  const effectiveTests = (mutant: any) => (mutant.status === 'ignored' && mutant.auditTests ? mutant.auditTests : mutant.tests);
  const shifted = new Map<string, any>(extras.map((extra, index) => [`${extra.file}:${extra.at}:${extra.shift}`,
    (session.extras ?? []).find((result: any) => result.extra === index)]));
  const swaps = new Map<string, any>(session.mutants.filter((mutant: any) => mutant.operatorSwap && definitive.has(effectiveStatus(mutant)))
    .map((mutant: any) => [`${mutant.location.file}:${mutant.operatorSwap.join(':')}`, mutant]));
  return (trial: any) => {
    const shift = shiftOf(trial);
    const mutant = shift !== undefined ? shifted.get(shiftKey(trial, shift))
      : trial.rule !== trial.site.rule || trial.source ? undefined
        : swaps.get(`${trial.site.location.file}:${trial.edit[0]}:${trial.replacement}`);
    const status = mutant ? effectiveStatus(mutant) : undefined;
    if (mutant && !definitive.has(status)) return undefined;
    const keepUnreached = trustUnreached && status === 'unreached' && mutant.evidence === 'coverage';
    // The focused analysis decides between unreached and survived from its own recorded comparisons,
    // unless a soundness-gated Playwright session already proved the edit was unreached by coverage.
    return mutant && {
      status: status === 'unreached' && !keepUnreached ? 'survived' : status,
      ...(keepUnreached ? { evidence: 'coverage' } : {}),
      tests: effectiveTests(mutant),
      ...(mutant.reachedTests?.length ? { reachedTests: mutant.reachedTests } : {}),
      ...(mutant.statusReason ? { statusReason: mutant.statusReason } : {}),
      ...(mutant.fallback ? { fallback: mutant.fallback } : {}),
      ...(mutant.warmServer === true && status === 'survived' ? { warmServer: true } : {}),
      ...(mutant.uiDiffs?.length ? { uiDiffs: mutant.uiDiffs } : {}),
      ...(mutant.priorKilled ? { priorKilled: mutant.priorKilled } : {}),
    };
  };
}

function carryBaseline(target: any, source: any): any {
  if (source?.[baselineRunSymbol]) {
    Object.defineProperty(target, baselineRunSymbol, { value: source[baselineRunSymbol], enumerable: false, configurable: true });
  }
  return target;
}
// Options the session takes over from the campaign as they are. An option is passed only when it is set, by the
// test its kind calls for, so that the session sees its own defaults for the rest.
const SESSION_OPTIONS_WHEN_TRUTHY = [
  'after-failed-trial', 'onHookWarning', 'audit-ignores', 'skipKilledMap', 'emptyScope', 'shardKeys', 'checkpointStore', 'exclude-rule',
  'type-check', 'tsconfig', 'onTypeCheckWarning', 'onProgress', 'reusableCopy',
];
const SESSION_OPTIONS_WHEN_DEFINED = ['sample-prior-killed', 'baseline-timeout', 'baseline-workers', 'progressIntervalMs'];
const SESSION_OPTIONS_WHEN_NOT_EMPTY = ['copy-include', 'exclude', 'testSpecs'];

export function sessionPassThrough(options: Record<string, any>): Record<string, any> {
  const passed: Record<string, any> = {};
  for (const name of SESSION_OPTIONS_WHEN_TRUTHY) if (options[name]) passed[name] = options[name];
  for (const name of SESSION_OPTIONS_WHEN_DEFINED) if (options[name] !== undefined) passed[name] = options[name];
  for (const name of SESSION_OPTIONS_WHEN_NOT_EMPTY) if (options[name]?.length) passed[name] = options[name];
  return shareAfterFailedTrialTracker(options, passed);
}

// Starts the session, prepares the focused analysis while it runs (or first, with --concurrency 1), and waits for both.
// `ended` holds the focused report when that analysis finished in its preparation.
async function besideSession(project: string, files: string[], options: Record<string, any>, run: any, profile: string, stopsSession: (report: any) => boolean): Promise<any> {
  const stop = new AbortController();
  const onOuterAbort = () => stop.abort(options.signal?.reason);
  if (options.signal?.aborted) stop.abort(options.signal.reason);
  else options.signal?.addEventListener('abort', onOuterAbort, { once: true });
  let listExtras!: (value: any[]) => void;
  const extras = new Promise<any[]>(resolveList => { listExtras = resolveList; });
  let resolveStaticSampled!: (value: number) => void;
  const staticSampledPromise = new Promise<number>(res => { resolveStaticSampled = res; });
  const prepare = () => run.prepareAnalysis(project, files, shareAfterFailedTrialTracker(options, { ...options, mutators: undefined, traceIsBaseline: true }));
  // With --concurrency 1 nothing runs beside anything else: the recording run (the focused baseline) ends before
  // the session starts, so suites that bind fixed ports or shared resources never meet themselves.
  const serial = options.concurrency === 1;
  let prepared: any;
  if (serial) {
    try {
      prepared = await prepare();
    } catch (error) {
      options.signal?.removeEventListener('abort', onOuterAbort);
      throw error;
    }
    if (!prepared.trials && (options.signal?.aborted || stopsSession(prepared.report))) {
      options.signal?.removeEventListener('abort', onOuterAbort);
      return { prepared, ended: prepared.report, stopped: true, extras: [], derivedSampledPriorKeys: new Set<string>() };
    }
  }
  const started = run.analyzeConventional(project, files, shareAfterFailedTrialTracker(options, {
    mutators: profile, lines: options.lines, since: options.since, config: options.config, test: options.test,
    'copy-exclude': options['copy-exclude'], dialect: options.dialect, 'isolated-trials': options['isolated-trials'],
    concurrency: options.concurrency, 'verify-trials': options['verify-trials'], timeout: options.timeout, signal: stop.signal, extras,
    ...sessionPassThrough(options),
    ...(options['sample-prior-killed'] !== undefined ? { onStaticSampled: (count: number) => resolveStaticSampled(count) } : {}),
  })).then((report: any) => ({ report }), (error: any) => ({ error })).finally(() => {
    options.signal?.removeEventListener('abort', onOuterAbort);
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
  const ended = prepared.trials ? null : prepared.report;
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
    await started;
    return { prepared, ended, stopped: true, extras: listed, derivedSampledPriorKeys };
  }
  return { prepared, ended, extras: listed, derivedSampledPriorKeys, ...await started };
}

const RELATIONAL_COMPLEMENT: Record<string, string> = { '<': '>=', '<=': '>', '>': '<=', '>=': '<' };

function relationalComplementDiagnostics(prepared: any, profile: string, sessionMutants: any[], existingDiagnostics: any[]): any[] {
  if (profile !== 'full' || !prepared?.subjects?.length || !Array.isArray(prepared?.trace)) return [];
  const passedTestsByIdentity = new Map<string, any>(
    (prepared.baseline?.tests ?? [])
      .filter((test: any) => test.status === 'passed')
      .map((test: any) => [JSON.stringify([test.project ?? '', test.file ?? '', test.id ?? test.name ?? '']), test]),
  );
  const siteBySwapKey = new Map<string, any>();
  for (const subject of prepared.subjects) {
    for (const site of subject.sites ?? []) {
      const comp = RELATIONAL_COMPLEMENT[site.operator];
      if (!comp || site.unobserved) continue;
      const opAt = (site.operatorEdit ?? site.edit)[0];
      siteBySwapKey.set(`${subject.file}:${opAt}:${comp}`, site);
    }
  }
  if (!siteBySwapKey.size) return [];
  const rowsBySite = new Map<string, any[]>();
  for (const row of prepared.trace) {
    if (typeof row?.site === 'string' && row.identity && Array.isArray(row.operands) &&
        row.operands.length === 2 && row.operands.every(Number.isSafeInteger)) {
      let list = rowsBySite.get(row.site);
      if (!list) rowsBySite.set(row.site, list = []);
      list.push(row);
    }
  }
  const existingSites = new Set(existingDiagnostics.map(gap => gap.site));
  const out: any[] = [];
  for (const mutant of sessionMutants ?? []) {
    if (mutant.status !== 'survived' || mutant.mutatorName !== 'EqualityOperator' || !mutant.operatorSwap || existingSites.has(mutant.id)) {
      continue;
    }
    const site = siteBySwapKey.get(`${mutant.location.file}:${mutant.operatorSwap[0]}:${mutant.operatorSwap[1]}`);
    if (!site) continue;
    const rows = rowsBySite.get(site.id);
    if (!rows?.length) continue;
    const testsMap = new Map<string, any>();
    let examplePair: any[] | null = null;
    for (const row of rows) {
      const idKey = JSON.stringify([row.identity.project ?? '', row.identity.file ?? '', row.identity.id ?? row.identity.name ?? '']);
      const matchedTest = passedTestsByIdentity.get(idKey);
      if (!matchedTest) continue;
      if (!examplePair) examplePair = row.operands;
      if (!testsMap.has(idKey)) {
        testsMap.set(idKey, {
          ...(matchedTest.id !== undefined ? { id: matchedTest.id } : {}),
          project: matchedTest.project,
          file: matchedTest.file,
          name: matchedTest.name,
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
export async function attachPlaywrightSpecWitnesses(prepared: any, diagnostics: any[], allMutants: any[], afterFailedRun: (status: any, mutantId: string) => any = () => {}): Promise<{ diagnostics: any[]; plainBaseline: any }> {
  const pwSpecs = prepared?.specification?.playwright;
  if (!Array.isArray(pwSpecs) || !pwSpecs.length || !prepared?.attempt) return { diagnostics, plainBaseline: null };

  let plainBaseline: any = null;
  const signal = prepared.options?.signal;
  const ensurePlainBaseline = async () => {
    if (!plainBaseline && !signal?.aborted) plainBaseline = await prepared.attempt({ isBaseline: true });
    return plainBaseline;
  };

  // Ensure surviving mutants matched by `specification.playwright` that lacked an operand-level diagnostic
  // (for example non-integer comparisons or a sibling threshold edit at the same site) still receive a `SURVIVED` witness diagnostic entry.
  const editKeyOf = (site: any, rule: any, edit: any, replacement: any): string =>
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

  const verify = async (gap: any): Promise<any> => {
    const candidates = (Array.isArray(gap.mutations) && gap.mutations.length)
      ? gap.mutations
      : [{ rule: gap.rule, edit: undefined, replacement: undefined }];
    let matchedSpec: any = null;
    let matchedMutation: any = null;
    let matchedMutant: any = null;
    for (const candidate of candidates) {
      const cRule = candidate.rule ?? gap.rule;
      const mutant = allMutants.find(m =>
        (m.site ?? m.id) === gap.site &&
        (!cRule || (m.rule ?? m.mutatorName) === cRule) &&
        (!candidate.edit || (Array.isArray(m.edit) && m.edit[0] === candidate.edit[0] && m.edit[1] === candidate.edit[1])) &&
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

    const unconfirmed = {
      ...gap,
      requirement: match.requirement,
      suggestedTestFile: match.witness,
      verification: { baselineWithWitness: 'unconfirmed', rewriteWithWitness: 'unconfirmed' },
    };
    const base = await ensurePlainBaseline();
    const passedTest = base?.tests?.find((t: any) => t.status === 'passed');
    if (signal?.aborted || base?.status !== 'passed' || !passedTest) return unconfirmed;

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
    const origRun = await prepared.attempt({ witness });
    if (!signal?.aborted && origRun.status !== 'passed') await afterFailedRun(origRun.status, witnessMutantId);
    if (signal?.aborted) return unconfirmed;
    const mutRun = await prepared.attempt({ witness, trial });
    if (!signal?.aborted && mutRun.status !== 'passed') await afterFailedRun(mutRun.status, witnessMutantId);
    const isWitness = (t: any): boolean => t.file === origRun.witnessFile && (!origRun.witnessName || t.name === origRun.witnessName);
    const checkWitness = (run: any): any[] => {
      const wit = run.tests?.filter(isWitness);
      const orig = run.tests?.filter((t: any) => !isWitness(t));
      if (!wit?.length || orig.some((t: any) => !['passed', 'skipped'].includes(t.status)) ||
          verdict({ status: 'passed', tests: orig }, base) !== 'survived') return [];
      return wit;
    };
    const passed = checkWitness(origRun);
    const failed = checkWitness(mutRun);
    const baselineAccepted = origRun.status === 'passed' && passed.length > 0 && passed.every((t: any) => t.status === 'passed');
    const matching = baselineAccepted && mutRun.status === 'failed' && failed.length === passed.length &&
      failed.some((t: any) => t.status === 'failed') &&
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
  const out: any[] = [];
  for (const gap of seededDiagnostics) out.push(await verify(gap));
  return { diagnostics: out, plainBaseline };
}

async function runPlaywrightTargetedSession(project: string, files: string[], runOptions: Record<string, any>, run: any, profile: string, finalize: (report: any) => any): Promise<any> {
  const prepareFromTraceFn = run.prepareAnalysisFromTrace ?? prepareAnalysisFromTrace;
  const completeFn = run.completeAnalysis ?? completeAnalysis;
  const sessionFn = run.analyzePlaywrightSession ?? analyzePlaywrightSession;

  let prepared: any = null;
  let extras: any[] = [];
  const sampledPriorKeys = new Set<string>();

  const session = await sessionFn(project, files, {
    ...runOptions,
    mutators: profile,
    onBaselineRecorded(baseEvent: any) {
      if (baseEvent.sampledPriorKeys) {
        for (const key of baseEvent.sampledPriorKeys) sampledPriorKeys.add(key);
      }
      const passedMap = new Map<string, any>(baseEvent.baseline.tests.filter((t: any) => t.status === 'passed').map((t: any): [string, any] => [t.id, t]));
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
        serverStaticComparisonKeys: baseEvent.serverStaticComparisonKeys,
        deterministicStable: baseEvent.deterministicStable,
        deterministicCoverageByKey: baseEvent.deterministicCoverageByKey,
      });
      const sampleTarget = Number(runOptions['sample-prior-killed']) || 0;
      const staticSampled = baseEvent.sampledPriorCount ?? (sampledPriorKeys.size > 0 ? 1 : 0);
      extras = shiftTrials(prepared, {
        sampledPriorKeys,
        remainingSampleBudget: Math.max(0, sampleTarget - staticSampled),
      });
      return extras;
    },
  });

  if (session.evaluation === 'unsupported_session') {
    return { unsupportedSession: true, unsupportedReason: session.unsupportedReason };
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
      ...(session.selection ? { selection: session.selection } : {}),
    });
  }
  if (session.evaluation === 'no_sites') {
    return finalize({ ...session, operatorExecution: 'session' });
  }

  if (!prepared) {
    prepared = prepareFromTraceFn(project, files, runOptions, {
      baseline: session.baselineSnapshot ?? { status: 'passed', tests: [] },
      trace: [],
    });
  }

  if (session[sampledPriorKeysSymbol]) {
    for (const key of session[sampledPriorKeysSymbol]) sampledPriorKeys.add(key);
  }
  if (prepared?.options && sampledPriorKeys.size) {
    prepared = { ...prepared, options: { ...prepared.options, sampledPriorKeys } };
  }

  const baseSettled = sessionVerdicts(session, extras, { trustUnreached: session.sourceApplication !== 'unconfirmed' });
  const inputByFile = new Map<string, any>((prepared.subjects ?? []).map((subject: any) => [subject.file, subject.input]));
  const settled = (trial: any): any => {
    const isAuditIgnore = trial.ignored !== undefined && runOptions['audit-ignores'] === true;
    const candidate = trialPriorCandidate(trial, inputByFile);
    const isSampled = isSampledPriorMutant(sampledPriorKeys, candidate);
    const prior = !runOptions.audit && !isAuditIgnore
      ? matchPriorKilled(runOptions.skipKilledMap, candidate)
      : null;
    if (!runOptions.audit && !isAuditIgnore && !isSampled) {
      if (prior) return { status: 'killed', evidence: 'prior-report', ...(prior.tests ? { tests: prior.tests } : {}) };
      if (runOptions.checkpointStore) {
        const hit = runOptions.checkpointStore.get(checkpointKeyForTrial(trial));
        if (hit) return { ...hit, [checkpointRestoredSymbol]: true };
      }
    }
    const verdictResult = baseSettled(trial);
    if (verdictResult && isSampled && prior && !verdictResult.priorKilled) {
      return { ...verdictResult, priorKilled: priorProvenance(prior) };
    }
    return verdictResult;
  };
  const completed = prepared.trials ? await completeFn(prepared, settled) : prepared.report;
  if (runOptions.checkpointStore) {
    for (const mutant of completed.mutants ?? []) {
      if (mutant.evidence === 'prior-report' || mutant.status === 'ignored' || mutant.status === 'unevaluated') continue;
      runOptions.checkpointStore.record(checkpointKeyForTrial(mutant), mutant);
    }
  }
  const focused = carryBaseline({ ...completed, mutators: profile }, completed);
  const boundaries = new Set(focused.mutants.map((mutant: any) => `${mutant.location.file}:${mutant.edit[0]}:${mutant.replacement}`));
  const added = session.mutants.filter((mutant: any) => !(mutant.operatorSwap &&
    boundaries.has(`${mutant.location.file}:${mutant.operatorSwap.join(':')}`)));
  const mergedMutants = [...focused.mutants, ...added.map((mutant: any) => fromSession(mutant, profile))].sort(order);
  const combinedDiagnostics = [...(focused.diagnostics ?? []), ...(session.diagnostics ?? [])];
  const compDiags = relationalComplementDiagnostics(prepared, profile, session.mutants, combinedDiagnostics);
  const { diagnostics: mergedDiagnostics, plainBaseline } = await attachPlaywrightSpecWitnesses(
    prepared,
    (suppressEnclosingDiagnostics as any)([...combinedDiagnostics, ...compDiags], mergedMutants),
    mergedMutants,
  );
  if (plainBaseline?.status === 'passed') {
    Object.defineProperty(focused, baselineRunSymbol, {
      value: { status: plainBaseline.status, tests: plainBaseline.tests, plain: true },
      enumerable: false,
      configurable: true,
    });
  }

  const interrupted = Boolean(session.interrupted || focused.interrupted || runOptions.signal?.aborted);
  const unevaluatedCount = mergedMutants.filter(m => m.status === 'unevaluated').length;
  const mergedTrials = mergeHookTrials(session.trials, focused.trials);
  return carryBaseline(finalize({
    ...focused,
    runner: 'playwright',
    operatorExecution: 'session',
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

export function annotatePlaywrightSourceRewriteFallback(report: any, fallbackReason: string | undefined, unconfirmed?: Set<any>): any {
  if (!fallbackReason) return report;
  const withReason = { ...report, sessionFallbackReason: fallbackReason };
  if (fallbackReason !== 'no-runtime-switch-observations') return withReason;
  const mutants: any[] = report.mutants ?? [];
  if (report.evaluation === 'baseline_error' || report.evaluation === 'no_sites' || !mutants.length) {
    return withReason;
  }
  const confirmedFiles = new Set<string>();
  const confirmedSites = new Set<string>();
  for (const mutant of mutants) {
    // Only kills observed in THIS run's source-rewrite trials prove edits reached the running app;
    // prior-report kills and checkpoint-restored kills must never confirm other unconfirmed edits in the same file.
    if (mutant.status === 'killed' && mutant.evidence !== 'prior-report' && !mutant[checkpointRestoredSymbol]) {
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
  const isConfirmed = (mutant: any): boolean => {
    const key = mutant.site ?? mutant.id;
    const file = mutant.location?.file;
    return Boolean((key && confirmedSites.has(key)) || (file && confirmedFiles.has(file)));
  };
  const isSettledExternally = (mutant: any): boolean =>
    mutant.evidence === 'prior-report' || Boolean(mutant[checkpointRestoredSymbol]) || mutant.status === 'ignored';
  let hasUnconfirmedMutant = false;
  const unconfirmedSites = new Set<string>();
  const updatedMutants = mutants.map(mutant => {
    if (isConfirmed(mutant) || isSettledExternally(mutant)) return mutant;
    hasUnconfirmedMutant = true;
    unconfirmed?.add(mutant);
    const key = mutant.site ?? mutant.id;
    if (mutant.status !== 'survived') return mutant;
    if (key) unconfirmedSites.add(key);
    return {
      ...mutant,
      sourceVerdict: 'survived',
      status: 'unevaluated',
      statusReason: 'No runtime switch observations were recorded and no source-rewrite edit changed test behavior; edits may not have reached the running app',
    };
  });
  if (!hasUnconfirmedMutant) return withReason;
  const updatedDiagnostics = (report.diagnostics ?? []).filter((gap: any) => !unconfirmedSites.has(gap.site));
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
  options: Record<string, any>,
  run: Record<string, any> = { analyze, analyzeNodeAsync, analyzePlaywrightSession, prepareAnalysis, prepareAnalysisFromTrace, completeAnalysis, analyzeConventional },
): Promise<any> {
  const profile: string = options.mutators ?? 'targeted';
  const shardSelection = options.shard ? computeShardSelection(project, files, { ...options, mutators: profile }) : null;
  let checkpointStore: any = null;
  if (options.checkpoint) {
    const root = canonicalPath(project);
    const targets = selectScope(root, files, options).map(subject => ({
      ...subject, input: readFileSync(inside(root, subject.file)),
    }));
    const { context, filesHash, sourceHash, fixtureHash, envHash, optionsHash } = computeCampaignContextDetails(targets, { ...options, mutators: profile }, root);
    checkpointStore = openCheckpoint(options.checkpoint, context, { mutators: profile, filesHash, sourceHash, fixtureHash, envHash, optionsHash });
    if (checkpointStore.invalidationReason) {
      options.onProgress?.(`Checkpoint invalidated (${checkpointStore.invalidationReason}); starting fresh.`);
    }
  }
  const runOptions: Record<string, any> = {
    ...options,
    ...(shardSelection ? { shardKeys: shardSelection.keys } : {}),
    ...(shardSelection?.derivedKeys ? { derivedShardKeys: shardSelection.derivedKeys } : {}),
    ...(checkpointStore ? { checkpointStore } : {}),
  };
  ensureAfterFailedTrialTracker(runOptions);
  const finalize = (report: any): any => {
    let out = shardSelection?.meta ? { ...report, shard: shardSelection.meta } : report;
    applyAfterFailedTrialTotals(out, runOptions);
    if (checkpointStore) {
      if (!runOptions.signal?.aborted && out.evaluation === 'evaluated') checkpointStore.complete();
      const raw = checkpointStore.summary();
      const publicApplied = Array.isArray(out.mutants)
        ? out.mutants.filter((m: any) => Boolean(m?.[checkpointRestoredSymbol])).length
        : raw.applied;
      out = {
        ...out,
        checkpoint: {
          ...raw,
          applied: publicApplied,
          records: {
            reused: raw.reused,
            applied: raw.applied,
            recorded: raw.recorded,
          },
        },
      };
    }
    return out;
  };
  const rewriting = async (fallbackReason: string | undefined = undefined): Promise<any> => {
    const isPwFallback = runOptions.runner === 'playwright' && Boolean(fallbackReason);
    const out = await run.analyze(project, files, { ...runOptions, mutators: profile, ...(isPwFallback ? { deferCheckpointRecord: true } : {}) });
    // A timeout keeps its reported status, but restoring it would bypass source confirmation.
    const unconfirmed = new Set<any>();
    const annotated = runOptions.runner === 'playwright'
      ? annotatePlaywrightSourceRewriteFallback(out, fallbackReason, unconfirmed)
      : out;
    if (isPwFallback && checkpointStore) {
      const diagBySite = new Map((annotated.diagnostics ?? []).map((gap: any) => [gap.site, gap]));
      for (const mutant of annotated.mutants ?? []) {
        if (unconfirmed.has(mutant)) continue;
        if (mutant.evidence === 'prior-report' || mutant[checkpointRestoredSymbol] || mutant.status === 'ignored' || mutant.status === 'unevaluated') continue;
        checkpointStore.record(checkpointKeyForTrial(mutant), mutant, diagBySite.get(mutant.site ?? mutant.id));
      }
    }
    return carryBaseline(finalize({ ...annotated, mutators: profile, operatorExecution: 'source-rewrite' }), out);
  };
  if (runOptions.runner === 'node') {
    if (!runOptions.audit && !run.analyzeNodeAsync) {
      const instrumentedOut = await analyzeNodeInstrumentedAsync(project, files, { ...runOptions, mutators: profile });
      if (instrumentedOut) return carryBaseline(finalize(instrumentedOut), instrumentedOut);
    } else if (!runOptions.audit && run.analyzeNodeAsync === analyzeNodeAsync) {
      const instrumentedOut = await analyzeNodeInstrumentedAsync(project, files, { ...runOptions, mutators: profile });
      if (instrumentedOut) return carryBaseline(finalize(instrumentedOut), instrumentedOut);
    }
    const runnerFn = run.analyzeNodeAsync ?? analyzeNodeAsync;
    const out = await runnerFn(project, files, { ...runOptions, mutators: profile });
    return carryBaseline(finalize({ ...out, mutators: profile, operatorExecution: 'source-rewrite' }), out);
  }
  if (runOptions.audit) return rewriting();
  if (runOptions.runner === 'playwright') {
    let fallbackReason: string | undefined;
    if (run.analyzePlaywrightSession) {
      const sessionOut = await runPlaywrightTargetedSession(project, files, runOptions, run, profile, finalize);
      if (sessionOut && !sessionOut.unsupportedSession) return sessionOut;
      fallbackReason = sessionOut?.unsupportedReason;
    }
    return rewriting(fallbackReason);
  }
  const { prepared, ended, stopped, extras, derivedSampledPriorKeys, report: session, error } = await besideSession(project, files, runOptions, run, profile,
    report => report.evaluation === 'baseline_error' || report.extraction.some((file: any) => file.path === 'diagnostic'));
  if (stopped) return carryBaseline(finalize({ ...ended, mutators: profile }), ended);
  if (error) throw error;
  if (session.evaluation === 'baseline_error') return rewriting();
  const vitestSampledPriorKeys = new Set<string>([
    ...(session[sampledPriorKeysSymbol] ?? []),
    ...(derivedSampledPriorKeys ?? []),
  ]);
  const preparedWithSampling = prepared?.options && vitestSampledPriorKeys.size
    ? { ...prepared, options: { ...prepared.options, sampledPriorKeys: vitestSampledPriorKeys } }
    : prepared;
  const baseSettled = sessionVerdicts(session, extras);
  const vitestInputByFile = new Map<string, any>((preparedWithSampling.subjects ?? []).map((subject: any) => [subject.file, subject.input]));
  const teardownOverran = Boolean(session.sessionFailure?.teardownOverran);
  const settled = (trial: any): any => {
    const isAuditIgnore = trial.ignored !== undefined && runOptions['audit-ignores'] === true;
    const candidate = trialPriorCandidate(trial, vitestInputByFile);
    const isSampled = isSampledPriorMutant(vitestSampledPriorKeys, candidate);
    const prior = !runOptions.audit && !isAuditIgnore
      ? matchPriorKilled(runOptions.skipKilledMap, candidate)
      : null;
    if (!runOptions.audit && !isAuditIgnore && !isSampled) {
      if (prior) return { status: 'killed', evidence: 'prior-report', ...(prior.tests ? { tests: prior.tests } : {}) };
      if (checkpointStore) {
        const hit = checkpointStore.get(checkpointKeyForTrial(trial));
        if (hit) return { ...hit, [checkpointRestoredSymbol]: true };
      }
    }
    const verdictResult = baseSettled(trial);
    if (verdictResult && isSampled && prior && !verdictResult.priorKilled) {
      return { ...verdictResult, priorKilled: priorProvenance(prior) };
    }
    if (!verdictResult && teardownOverran) {
      return { status: 'unevaluated', statusReason: session.sessionFailure.reason };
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
  // A comparison boundary appears in both parts. The focused result carries the missing input, so it is the one kept.
  const boundaries = new Set(focused.mutants.map((mutant: any) => `${mutant.location.file}:${mutant.edit[0]}:${mutant.replacement}`));
  const added = session.mutants.filter((mutant: any) => !(mutant.operatorSwap &&
    boundaries.has(`${mutant.location.file}:${mutant.operatorSwap.join(':')}`)));
  const combinedDiagnostics = [...focused.diagnostics, ...(session.diagnostics ?? [])];
  const compDiags = relationalComplementDiagnostics(prepared, profile, session.mutants, combinedDiagnostics);
  const mergedMutants = [...focused.mutants, ...added.map((mutant: any) => fromSession(mutant, profile))].sort(order);
  const interrupted = Boolean(session.interrupted || focused.interrupted || runOptions.signal?.aborted);
  const unevaluatedCount = mergedMutants.filter(m => m.status === 'unevaluated').length;
  const mergedTrials = mergeHookTrials(session.trials, focused.trials);
  return carryBaseline(finalize({
    ...focused,
    operatorExecution: 'session',
    ...(mergedTrials ? { trials: mergedTrials } : {}),
    ...(interrupted ? { interrupted: true, unevaluatedCount } : {}),
    ...(session.sessionFailure ? { sessionFailure: session.sessionFailure } : {}),
    ...(session.unloadedFiles?.length ? { unloadedFiles: session.unloadedFiles } : {}),
    baseline: session.baseline?.status === 'skipped' ? session.baseline : (focused.baseline ?? session.baseline),
    evaluation: interrupted || session.evaluation === 'incomplete' || focused.evaluation === 'incomplete' ? 'incomplete' : 'evaluated',
    mutants: mergedMutants,
    diagnostics: (suppressEnclosingDiagnostics as any)([...combinedDiagnostics, ...compDiags], mergedMutants),
  }), focused);
}
