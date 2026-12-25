import { inventoryReason } from './test-inventory.mjs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { comparisonRecordsToTrace, type ComparisonSubject, type TestIdentity, type WorkerRecord } from './playwright-bridge.mjs';
import { changedReach, indexAgreement, indexCoverage, indexReach, sampleSettled } from './standard-plan.mjs';

interface PassTest extends TestIdentity {
  status?: string;
  failures?: unknown[];
}

// The outcome of one Playwright pass, as `executePass` in the session reports it.
export interface PlaywrightPass {
  status?: string;
  statusReason?: string;
  tests?: PassTest[];
  errors?: unknown[];
  records?: WorkerRecord[];
  timedOut?: boolean;
  unstable?: boolean;
  totalHits?: number;
  output?: string;
}

// The parts of `planMutant`'s result that the decisions below read.
export interface TrialPlan {
  hitLimit?: number;
  serverStatic?: boolean;
  serverSide?: boolean;
  orderedTestIds?: string[];
  perTestHits?: Map<string, number> | Record<string, number>;
}

export type WarmTrialDecision =
  | {
    verdict: 'settled';
    result: { status: string; statusReason?: string; tests?: TestIdentity[]; warmServer?: boolean };
    reason?: undefined;
    needsServerRestart?: undefined;
  }
  | { verdict: 'fallback'; reason: string; needsServerRestart: boolean; result?: undefined };

// Project entries hold the options themselves or under `project`, depending on the Playwright version.
interface ProjectOptions {
  name?: string;
  timeout?: unknown;
  project?: ProjectOptions;
}

interface TimeoutConfig {
  timeout?: unknown;
  config?: { timeout?: unknown };
  projects?: ProjectOptions[];
}

interface TimeoutPlan {
  effectiveTestTimeoutMs?: number;
  configTimeoutMs?: number;
  cappedFromConfig?: boolean;
}

export interface PlaywrightTiming {
  timeoutSource?: string;
  testTimeoutMs?: number;
  configTestTimeoutMs?: number;
  testTimeoutCapped?: boolean;
  afterTestTimeout?: boolean;
  globalTimeoutMs?: number;
  serverStopMs?: number;
  serverStartMs?: number;
  cleanupMs?: number;
  testMs?: number;
  timedOutTest?: string | null;
  activeTest?: string | null;
  startedTests?: number;
  completedTests?: number;
}

interface ProjectDependencies {
  name?: string;
  dependencies?: unknown[];
  teardown?: unknown;
}

export const HIT_LIMIT_RE = /Mutation hit limit reached/;

// The notice Playwright reports as an error when `maxFailures` ends a run.
export function isMaxFailuresNotice(message: unknown): boolean {
  return /^Testing stopped early after \d+ maximum allowed failures\.$/.test(stripVTControlCharacters(String(message)).trim());
}

// Normalize Playwright per-test worker records into the shape consumed by `standard-plan.mjs` and `playwright-bridge.mjs`.
export function indexPlaywrightBaseline(
  records: WorkerRecord[] | undefined,
  passedTests: Map<string, TestIdentity>,
  comparisonSubjects: ComparisonSubject[] = [],
  timingByTest: Map<string, number> = new Map(),
) {
  const serverStaticIds = new Set<string>();
  // Edits the webServer process evaluated while a test ran: a warm survivor there may have been hidden by server state.
  const serverSideIds = new Set<string>();
  const loadedFiles = new Set<string>();
  let serverCooperating = (records?.length ?? 0) > 0;
  let anySwitchActivity = false;
  const recordedTestIds = new Set<string>();
  const normalized: Array<{ modules: [string, string][]; hits: number } & Required<Pick<WorkerRecord,
    'coverage' | 'observed' | 'comparisons' | 'loadedComparisons' | 'loadedFiles'>>> = [];

  for (const record of records ?? []) {
    if (record.testId) recordedTestIds.add(record.testId);
    if (!record.serverCooperating) serverCooperating = false;
    for (const file of record.loadedFiles ?? []) {
      if (typeof file === 'string') loadedFiles.add(file);
    }
    if (Array.isArray(record.serverCoverage)) {
      // Plans look ids up as strings, so anything else in the list never marks an edit.
      for (const id of record.serverCoverage) serverSideIds.add(id);
    }
    for (const [id, count] of Object.entries(record.serverBootStatic ?? {})) {
      if (Number(count) > 0) {
        serverStaticIds.add(id);
        anySwitchActivity = true;
      }
    }
    const hasPerTest = Object.keys(record.coverage?.perTest ?? {}).length > 0;
    const hasStatic = Object.keys(record.coverage?.static ?? {}).length > 0;
    const hasComparisons = (record.loadedComparisons?.length ?? 0) > 0;
    const hasFiles = (record.loadedFiles?.length ?? 0) > 0;
    if (hasPerTest || hasStatic || hasComparisons || hasFiles) anySwitchActivity = true;

    normalized.push({
      modules: [[record.project ?? '', record.file ?? ''] as [string, string]],
      coverage: {
        static: { ...(record.serverBootStatic ?? {}), ...(record.coverage?.static ?? {}) },
        perTest: record.coverage?.perTest ?? {},
      },
      observed: record.observed ?? {},
      hits: record.hitCount ?? 0,
      comparisons: record.comparisons ?? {},
      loadedComparisons: record.loadedComparisons ?? [],
      loadedFiles: record.loadedFiles ?? [],
    });
  }

  const coverageOf = indexCoverage(normalized, passedTests);
  const agreement = indexAgreement(normalized, passedTests);
  const reach = indexReach(normalized);
  const { rows: trace, overflowSites } = comparisonRecordsToTrace(normalized, passedTests, comparisonSubjects);

  function planMutant(id: string | number) {
    const base = coverageOf(id);
    const serverStatic = serverStaticIds.has(String(id));
    const serverSide = serverStatic || serverSideIds.has(String(id));
    const orderedTestIds = [...base.covered]
      .filter((testId: string) => passedTests.has(testId))
      .sort((a: string, b: string) => (timingByTest.get(a) ?? 0) - (timingByTest.get(b) ?? 0));
    return {
      ...base,
      hits: base.hits,
      serverStatic,
      serverSide,
      orderedTestIds,
      hitLimit: Math.max(100, base.hits * 100),
    };
  }

  return {
    normalized,
    serverStaticIds,
    serverSideIds,
    loadedFiles,
    recordedTestIds,
    serverCooperating: Boolean(serverCooperating),
    anySwitchActivity,
    coverageOf,
    planMutant,
    agreement,
    reach,
    trace,
    overflowSites,
  };
}

export function perTestSwitchHitsMap(records: WorkerRecord[] | undefined, switchId: string | number): Map<string, number> {
  const byTest = new Map<string, number>();
  for (const record of records ?? []) {
    for (const [testId, counts] of Object.entries(record.coverage?.perTest ?? {})) {
      const hits = Number((counts as Record<string, unknown>)?.[switchId] ?? 0);
      if (hits > 0) byTest.set(testId, (byTest.get(testId) ?? 0) + hits);
    }
  }
  return byTest;
}

export function sumSwitchHitsForTests(records: WorkerRecord[] | undefined, switchId: string | number, expectedTestIds?: Iterable<string>): number {
  let total = 0;
  const allowed = expectedTestIds ? new Set(expectedTestIds) : null;
  for (const record of records ?? []) {
    for (const [testId, counts] of Object.entries(record.coverage?.perTest ?? {})) {
      if (allowed && !allowed.has(testId)) continue;
      total += Number((counts as Record<string, unknown>)?.[switchId] ?? 0);
    }
  }
  return total;
}

export function hasHitLimitFailure(pass: PlaywrightPass | null | undefined): boolean {
  if (!pass) return false;
  if (pass.errors?.some((msg: unknown) => HIT_LIMIT_RE.test(String(msg)))) return true;
  for (const test of pass.tests ?? []) {
    if (test.failures?.some((msg: unknown) => HIT_LIMIT_RE.test(String(msg)))) return true;
  }
  return false;
}

// The failed tests that can speak for an edit: those that ran it in the baseline, or in this trial. A test that never
// ran the edit fails for another reason, such as state an earlier trial left behind.
function failuresReachingEdit(pass: PlaywrightPass, { reaching, activeId, passedTests }: {
  reaching: Iterable<string>;
  activeId?: string | number;
  passedTests: Map<string, TestIdentity>;
}) {
  const failed = (pass.tests ?? []).filter(t => t.status === 'failed' && passedTests.has(t.id!));
  const reached = new Set([...reaching, ...(activeId === undefined ? [] : perTestSwitchHitsMap(pass.records, activeId).keys())]);
  return { failed, reaching: failed.filter(t => reached.has(t.id!)).map(({ id, project, file, name }) => ({ id, project, file, name })) };
}

// Rendering can change hit counts. For each expected test, check only whether it reached the target switch as in the baseline.
export function verifyPlaywrightControl(
  controlPass: PlaywrightPass | null | undefined,
  expectedTestIds: string[],
  switchId: string | number,
  baselinePerTestHits: Map<string, number> | Record<string, number> | undefined,
): boolean {
  if (!controlPass || controlPass.status !== 'passed') return false;
  if (controlPass.errors?.length || controlPass.timedOut || controlPass.unstable) return false;
  if (!controlPass.tests) return false;
  const passedIds = new Set<string>();
  for (const test of controlPass.tests) {
    if (test.status === 'skipped' && !expectedTestIds.includes(test.id ?? '')) continue;
    if (test.status !== 'passed') return false;
    if (test.id) passedIds.add(test.id);
  }
  if (!expectedTestIds.every(id => passedIds.has(id))) return false;
  const actualByTest = perTestSwitchHitsMap(controlPass.records, switchId);
  for (const testId of expectedTestIds) {
    const expected = baselinePerTestHits instanceof Map
      ? (baselinePerTestHits.get(testId) ?? 0)
      : Number(baselinePerTestHits?.[testId] ?? 0);
    const actual = actualByTest.get(testId) ?? 0;
    if ((actual > 0) !== (expected > 0)) return false;
  }
  return true;
}

// Classify a warm Playwright trial combined with its mandatory post-trial control pass.
export function classifyPlaywrightWarmTrial({ activeId, plan, trialPass, controlPass, executedTestIds, passedTests }: {
  activeId: string | number;
  plan: TrialPlan;
  trialPass: PlaywrightPass;
  controlPass: PlaywrightPass | null | undefined;
  executedTestIds: string[];
  passedTests: Map<string, TestIdentity>;
}): WarmTrialDecision {
  const controlOk = verifyPlaywrightControl(controlPass, executedTestIds, activeId, plan.perTestHits);

  if (!controlOk) {
    return {
      verdict: 'fallback',
      reason: 'control-differs',
      needsServerRestart: true,
    };
  }

  if (hasHitLimitFailure(trialPass) || (trialPass.totalHits ?? 0) > plan.hitLimit!) {
    return {
      verdict: 'settled',
      result: { status: 'timeout', statusReason: 'Mutation hit limit reached' },
    };
  }

  if (trialPass.status === 'timeout' || trialPass.timedOut) {
    return {
      verdict: 'settled',
      result: { status: 'timeout', statusReason: trialPass.statusReason ?? 'Playwright test timeout' },
    };
  }

  const { failed, reaching } = failuresReachingEdit(trialPass, { reaching: plan.orderedTestIds ?? executedTestIds, activeId, passedTests });
  if ((trialPass.totalHits ?? 0) > 0 && failed.length > 0 && !trialPass.unstable) {
    if (!reaching.length) return { verdict: 'fallback', reason: 'unreached-test-failed', needsServerRestart: false };
    return { verdict: 'settled', result: { status: 'killed', tests: reaching } };
  }

  const trialPassedIds = new Set((trialPass.tests ?? []).filter(t => t.status === 'passed').map(t => t.id));
  if ((trialPass.totalHits ?? 0) > 0 && trialPass.status === 'passed' && !trialPass.errors?.length &&
      executedTestIds.every(id => trialPassedIds.has(id))) {
    return {
      verdict: 'settled',
      // The control run cannot see a server-side cache that answered with the original output; say so.
      result: { status: 'survived', ...(plan.serverSide ? { warmServer: true } : {}) },
    };
  }

  return {
    verdict: 'fallback',
    reason: trialPass.errors?.length ? 'error-outside-tests' : 'inconclusive',
    needsServerRestart: Boolean(trialPass.errors?.length),
  };
}

// Choose the warm verdicts `--verify-trials` re-runs in fresh trials: warm server survivors first, since only a fresh
// webServer can show a server-side cache hid the edit, then the rest spread evenly as before.
export function sampleWarmVerdicts(entries: Array<{ id: string; warmServer?: boolean }>, count: number): string[] {
  if (!(count > 0)) return [];
  const server = entries.filter(entry => entry.warmServer).map(entry => entry.id);
  const chosen = server.slice(0, count);
  const rest = entries.filter(entry => !entry.warmServer).map(entry => entry.id);
  return [...chosen, ...sampleSettled(rest, count - chosen.length)];
}

export function effectsFromPlaywrightRecords(
  reach: ReturnType<typeof indexReach>,
  records: WorkerRecord[] | undefined,
  executedTestIds: Iterable<string>,
  passedTests: Map<string, TestIdentity>,
) {
  const byFile = new Map<string, Record<string, string[]>>();
  const seenTests = new Set<string>();
  for (const record of records ?? []) {
    const modKey = JSON.stringify([record.project ?? '', record.file ?? '']);
    let reached = byFile.get(modKey);
    if (!reached) byFile.set(modKey, reached = { '': [] });
    for (const [testId, counts] of Object.entries(record.coverage?.perTest ?? {})) {
      seenTests.add(testId);
      const c = (counts as Record<string, unknown>) ?? {};
      const ids = Object.keys(c).filter(id => Number(c[id]) > 0);
      reached[testId] = [...new Set([...(reached[testId] ?? []), ...ids])];
    }
  }
  const runs: Array<{ module: string | null; reached: Record<string, string[]> }> = [...byFile.entries()].map(([module, reached]) => ({ module, reached }));
  const untouched = [...executedTestIds].filter(id => !seenTests.has(id));
  if (untouched.length) {
    runs.push({ module: null, reached: Object.fromEntries(untouched.map(id => [id, []])) });
  }
  const { now, gone } = changedReach(reach, runs);
  const named = (list: Array<{ test: string; id: unknown }>) => list.map(({ test, id }) => ({
    id,
    ...(passedTests.has(test) ? { test: passedTests.get(test)!.name } : {}),
  }));
  return { now: named(now), gone: named(gone) };
}

export function resolvePlaywrightTestTimeout(loadedConfig: TimeoutConfig | null | undefined, activeProjects: ProjectOptions[] | undefined, trialTimeoutMs: number) {
  const trialCeilingMs = Math.max(500, trialTimeoutMs - 2_000);
  const projectList = activeProjects?.length ? activeProjects : (loadedConfig?.projects ?? []);
  const rawTimeouts: unknown[] = [];
  for (const proj of projectList) {
    const pObj = proj?.project ?? proj;
    if (pObj && Object.hasOwn(pObj, 'timeout')) {
      rawTimeouts.push(pObj.timeout);
    }
  }
  if (!rawTimeouts.length) {
    const topTimeout = loadedConfig?.config?.timeout ?? loadedConfig?.timeout;
    if (topTimeout !== undefined) rawTimeouts.push(topTimeout);
  }
  let hasUnlimited = false;
  let maxConfigTimeoutMs = 0;
  for (const value of rawTimeouts) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) {
      hasUnlimited = true;
    } else if (num > maxConfigTimeoutMs) {
      maxConfigTimeoutMs = num;
    }
  }
  // When every active project defines a finite per-test timeout within the trial budget,
  // omit the `timeout` override so Playwright honors each project's configured timeout.
  if (rawTimeouts.length > 0 && !hasUnlimited && maxConfigTimeoutMs > 0 && maxConfigTimeoutMs <= trialCeilingMs) {
    return {
      overrideTimeoutMs: undefined,
      effectiveTestTimeoutMs: maxConfigTimeoutMs,
      configTimeoutMs: maxConfigTimeoutMs,
      cappedFromConfig: false,
    };
  }
  return {
    overrideTimeoutMs: trialCeilingMs,
    effectiveTestTimeoutMs: trialCeilingMs,
    ...(maxConfigTimeoutMs > 0 ? { configTimeoutMs: maxConfigTimeoutMs } : {}),
    cappedFromConfig: maxConfigTimeoutMs > trialCeilingMs,
  };
}

// Whether a reported step is a wait that `expect.timeout` limits. `toPass` has a limit of its own and is left out; the
// assertions it repeats are steps themselves.
export function isExpectWait(step: { category?: string; title?: string; duration?: number } | null | undefined): boolean {
  return step?.category === 'expect' && Number.isFinite(step.duration) &&
    !/^(?:Expect "(?:poll |soft |not )*toPass"|expect(?:\.(?:poll|soft|not))*\.toPass)$/.test(step.title ?? '');
}

const MIN_EXPECT_TIMEOUT_MS = 1_000;

// The limit for one assertion in a warm trial: three times the longest wait of the unmodified suite, at least a
// second. The config wrapper never raises the project's own limit to it. No cap without a measured assertion.
export function expectTimeoutCapMs(longestBaselineMs: number | undefined): number | undefined {
  return longestBaselineMs === undefined ? undefined : Math.max(MIN_EXPECT_TIMEOUT_MS, Math.ceil(longestBaselineMs * 3));
}

const PLAYWRIGHT_TIMEOUT_RES = [
  /^Test timeout of (\d+)ms exceeded(?:\.| while )/i,
  /^Tearing down .* exceeded the test timeout of (\d+)ms\.$/i,
  /^"(?:beforeAll|afterAll)" hook timeout of (\d+)ms exceeded\.$/i,
  /^Worker teardown timeout of (\d+)ms exceeded(?:\.| while )/i,
  /^Fixture ".*" timeout of (\d+)ms exceeded\b/i,
];

export function extractPlaywrightTimeoutMs(errors: unknown): number | null {
  if (!Array.isArray(errors)) return null;
  for (const err of errors) {
    const msg = (typeof err === 'string' ? err : String((err as { message?: unknown })?.message ?? '')).trim();
    for (const re of PLAYWRIGHT_TIMEOUT_RES) {
      const match = re.exec(msg);
      if (match) {
        const ms = Number(match[1]);
        if (Number.isFinite(ms) && ms > 0) return ms;
      }
    }
  }
  return null;
}

function formatLimitDuration(ms: number, exactMs = false): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  if (exactMs || ms < 1000) return `${Math.round(ms)}ms`;
  if (ms % 1000 === 0) return `${ms / 1000}s`;
  return `${(ms / 1000).toFixed(1).replace(/\.0$/, '')}s`;
}

function formatLimitPair(primaryMs: number, secondaryMs: number): [string, string] {
  const a = formatLimitDuration(primaryMs);
  const b = formatLimitDuration(secondaryMs);
  if (primaryMs !== secondaryMs && a === b) {
    return [formatLimitDuration(primaryMs, true), formatLimitDuration(secondaryMs, true)];
  }
  return [a, b];
}

export function resolveTimedOutTestBudget({ timedOutTestTimeoutMs, projectConfigTimeoutMs, trialCeilingMs, timeoutPlan }: {
  timedOutTestTimeoutMs?: number | null;
  projectConfigTimeoutMs?: number | null;
  trialCeilingMs?: number;
  timeoutPlan?: TimeoutPlan;
}) {
  const effectiveMs = Number(timedOutTestTimeoutMs);
  if (Number.isFinite(effectiveMs) && effectiveMs > 0) {
    const projectCfgMs = Number(projectConfigTimeoutMs);
    if (Number.isFinite(projectCfgMs) && projectCfgMs > 0) {
      // Only attribute capping when the effective timeout actually equals the trial cap
      // (a shorter per-test override like `test.setTimeout(3000)` is not capped by the trial budget).
      const capped = Number.isFinite(trialCeilingMs) && projectCfgMs > trialCeilingMs!
        && effectiveMs === trialCeilingMs;
      return {
        testTimeoutMs: effectiveMs,
        configTestTimeoutMs: projectCfgMs,
        testTimeoutCapped: capped,
      };
    }
    return {
      testTimeoutMs: effectiveMs,
      testTimeoutCapped: false,
    };
  }
  return {
    ...(timeoutPlan?.effectiveTestTimeoutMs !== undefined ? { testTimeoutMs: timeoutPlan.effectiveTestTimeoutMs } : {}),
    ...(timeoutPlan?.configTimeoutMs !== undefined ? { configTestTimeoutMs: timeoutPlan.configTimeoutMs } : {}),
    ...(timeoutPlan?.cappedFromConfig ? { testTimeoutCapped: true } : {}),
  };
}

export function formatPlaywrightTimeoutReason(timeoutMs: number, timing: PlaywrightTiming = {}): string {
  const trialLabel = formatLimitDuration(timeoutMs);
  const source = timing.timeoutSource;
  const parts: string[] = [];
  let headline: string;

  if (source === 'test') {
    const hasTestTimeout = Number.isFinite(timing.testTimeoutMs) && timing.testTimeoutMs! > 0;
    const [effLabel, pairedTrialLabel] = hasTestTimeout
      ? formatLimitPair(timing.testTimeoutMs!, timeoutMs)
      : [trialLabel, trialLabel];
    headline = hasTestTimeout
      ? `Playwright test timed out after ${effLabel}`
      : `Playwright timed out after ${trialLabel}`;
    if (hasTestTimeout) {
      if (timing.testTimeoutCapped && Number.isFinite(timing.configTestTimeoutMs)) {
        parts.push(`capped from config ${formatLimitDuration(timing.configTestTimeoutMs!)}`);
      }
      if (timing.testTimeoutMs !== timeoutMs) {
        parts.push(`trial limit: ${pairedTrialLabel}`);
      }
    }
  } else if (source === 'global') {
    const hasGlobalTimeout = Number.isFinite(timing.globalTimeoutMs) && timing.globalTimeoutMs! > 0;
    if (hasGlobalTimeout) {
      const [globalLabel, pairedTrialLabel] = formatLimitPair(timing.globalTimeoutMs!, timeoutMs);
      headline = `Playwright global timeout reached after ${globalLabel}`;
      if (timing.globalTimeoutMs !== timeoutMs) {
        parts.push(`trial limit: ${pairedTrialLabel}`);
      }
    } else {
      headline = `Playwright timed out after ${trialLabel}`;
    }
  } else {
    const hasTestTimeout = Number.isFinite(timing.testTimeoutMs) && timing.testTimeoutMs! > 0;
    const [effLabel, pairedTrialLabel] = hasTestTimeout
      ? formatLimitPair(timing.testTimeoutMs!, timeoutMs)
      : [trialLabel, trialLabel];
    headline = `Playwright timed out after ${pairedTrialLabel}`;
    const testPrefix = timing.afterTestTimeout ? 'after test timeout' : 'test timeout';
    if (timing.testTimeoutCapped && hasTestTimeout && Number.isFinite(timing.configTestTimeoutMs)) {
      parts.push(`${testPrefix}: ${effLabel} (capped from config ${formatLimitDuration(timing.configTestTimeoutMs!)})`);
    } else if (hasTestTimeout) {
      if (timing.afterTestTimeout || timing.testTimeoutMs !== timeoutMs) {
        parts.push(`${testPrefix}: ${effLabel}`);
      }
    }
  }

  if (Number.isFinite(timing.serverStopMs) && timing.serverStopMs! >= 500) {
    parts.push(`server stop: ${(timing.serverStopMs! / 1000).toFixed(1)}s`);
  }
  if (Number.isFinite(timing.serverStartMs) && timing.serverStartMs! >= 500) {
    parts.push(`webServer start: ${(timing.serverStartMs! / 1000).toFixed(1)}s`);
  }
  if (Number.isFinite(timing.testMs) && timing.testMs! >= 0) {
    parts.push(`tests: ${(timing.testMs! / 1000).toFixed(1)}s`);
  }
  if (timing.timedOutTest) {
    parts.push(`test: "${timing.timedOutTest}"`);
  } else if (timing.startedTests === 0) {
    parts.push('no test started');
  } else if (timing.activeTest) {
    parts.push(`active test: "${timing.activeTest}"`);
  }
  if (Number.isFinite(timing.completedTests) && timing.completedTests! > 0) {
    parts.push(`completed: ${timing.completedTests}`);
  }
  if (Number.isFinite(timing.cleanupMs) && timing.cleanupMs! >= 500) {
    parts.push(`cleanup: ${(timing.cleanupMs! / 1000).toFixed(1)}s`);
  }
  return parts.length
    ? `${headline} (${parts.join(', ')})`
    : headline;
}

export function diffLocatorSnapshots(baselineSnap: Record<string, unknown> | null | undefined, mutantSnap: Record<string, unknown> | null | undefined, limit = 3) {
  if (!baselineSnap || !mutantSnap || typeof baselineSnap !== 'object' || typeof mutantSnap !== 'object') {
    return [];
  }
  const diffs: Array<{ locator: string; originalText: string; editedText: string }> = [];
  const keys = [...new Set([...Object.keys(baselineSnap), ...Object.keys(mutantSnap)])].sort();
  for (const locator of keys) {
    const orig = baselineSnap[locator] ?? '';
    const edited = mutantSnap[locator] ?? '';
    if (orig !== edited) {
      diffs.push({
        locator,
        originalText: String(orig),
        editedText: String(edited),
      });
      if (diffs.length >= limit) break;
    }
  }
  return diffs;
}

// The last event of a session. A trial in which the managed server did not stop or start is an `error`: it says
// nothing about its mutation, so the session ends without `complete` and the campaign is reported incomplete,
// as it is for a Vitest session whose fresh run broke down. The first such trial is named as the reason.
export function playwrightSessionEndEvent(outcomes: Array<{ id: string; outcome: { status?: string; statusReason?: string } | null | undefined }>) {
  const broken = outcomes.find(({ outcome }) => outcome?.status === 'error');
  if (!broken) return { complete: true };
  return {
    error: broken.outcome!.statusReason || 'Playwright runner broke down during an isolated trial',
    activeMutants: [{ id: broken.id }],
  };
}

export function classifyIsolatedStartupFailure({ plan, started, startupHitCount, passedTests, fallbackReason, serverStartMs }: {
  plan?: TrialPlan;
  started?: Pick<PlaywrightPass, 'status' | 'errors'>;
  startupHitCount?: number;
  passedTests: Map<string, TestIdentity>;
  fallbackReason?: string;
  serverStartMs?: number;
}) {
  if (plan?.serverStatic && Number(startupHitCount ?? 0) > 0) {
    return {
      status: 'killed',
      killedBy: 'server-startup-error',
      tests: [...passedTests.values()].map(({ id, project, file, name }) => ({ id, project, file, name })),
      ...(fallbackReason ? { fallback: fallbackReason } : {}),
    };
  }
  const baseReason = started?.errors?.[0] ?? 'Playwright webServer failed to start for isolated trial';
  const elapsedNote = Number.isFinite(serverStartMs) && serverStartMs! >= 500
    ? ` (webServer start: ${(serverStartMs! / 1000).toFixed(1)}s)`
    : '';
  return {
    status: 'error',
    statusReason: `${baseReason}${elapsedNote}`,
    ...(fallbackReason ? { fallback: fallbackReason } : {}),
  };
}

export function assessIsolatedPlaywrightPass({ isoPass, plan, expectedTestIds, passedTests, activeId }: {
  isoPass: PlaywrightPass;
  plan: TrialPlan;
  expectedTestIds: string[];
  passedTests: Map<string, TestIdentity>;
  activeId?: string | number;
}): { status: string; statusReason?: string; tests?: TestIdentity[] } {
  if (hasHitLimitFailure(isoPass) || (isoPass.totalHits ?? 0) > plan.hitLimit! || HIT_LIMIT_RE.test(isoPass.output ?? '')) {
    return { status: 'timeout', statusReason: 'Mutation hit limit reached' };
  }
  if (isoPass.status === 'timeout' || isoPass.timedOut) {
    return { status: 'timeout', statusReason: isoPass.statusReason ?? 'Playwright test timeout' };
  }
  // The server evaluated a `server-static` edit before any test, so every test ran with it.
  const { failed, reaching } = failuresReachingEdit(isoPass, {
    reaching: plan.serverStatic ? passedTests.keys() : expectedTestIds, activeId, passedTests,
  });
  // Even `serverStatic` trials must prove the active switch fired (`totalHits > 0` harvested from boot/spool/request)!
  const haveHits = (isoPass.totalHits ?? 0) > 0;
  if (haveHits && failed.length > 0 && !isoPass.unstable && !isoPass.errors?.length) {
    if (!reaching.length) {
      return {
        status: 'unstable',
        statusReason: 'Only tests that never ran this edit failed (state left by another test or trial, or a test that depends on an earlier one)',
      };
    }
    return { status: 'killed', tests: reaching };
  }
  const actualPassed = new Set((isoPass.tests ?? []).filter(t => t.status === 'passed').map(t => t.id));
  if (haveHits && isoPass.status === 'passed' && !isoPass.errors?.length && !failed.length &&
      expectedTestIds.length > 0 && expectedTestIds.every(id => actualPassed.has(id))) {
    return { status: 'survived' };
  }
  if (isoPass.errors?.length) {
    return { status: 'error', statusReason: isoPass.errors.join('\n') };
  }
  // Isolated runs also execute other baseline tests in the selected spec files.
  const reason = haveHits
    ? 'Playwright ran a different set of tests than in the baseline run (test inventory mismatch)'
    : 'Playwright did not reach this mutation when re-run in isolation (non-deterministic branch or leaked test state)';
  return {
    status: 'unstable',
    statusReason: inventoryReason(expectedTestIds.map(id => passedTests.get?.(id) ?? { id }), isoPass.tests, undefined, reason, { isolatedBaseline: passedTests }),
  };
}

// Projects that some project depends on, transitively. Playwright runs their tests (such as a login setup) in
// addition to the files a `--test` filter selects.
function dependencyProjectNames(projects: ProjectDependencies[] | undefined): Set<string> {
  const byName = new Map((projects ?? []).map((project): [string, ProjectDependencies] => [project.name ?? '', project]));
  const names = new Set<string>();
  const visit = (name: string) => {
    if (names.has(name)) return;
    names.add(name);
    for (const next of byName.get(name)?.dependencies ?? []) visit(next as string);
    if (byName.get(name)?.teardown) visit(byName.get(name)!.teardown as string);
  };
  for (const project of projects ?? []) {
    for (const name of project.dependencies ?? []) visit(name as string);
    if (project.teardown) visit(project.teardown as string);
  }
  return names;
}

// Checks that a `--test` selection ran exactly the selected files, apart from files whose tests all belong to
// dependency projects.
export function checkPlaywrightTestSelection({ expectedFiles, tests, projects }: {
  expectedFiles: string[];
  tests?: Array<{ file?: string; project?: string }>;
  projects?: ProjectDependencies[];
}) {
  const expected = new Set(expectedFiles);
  const dependencies = dependencyProjectNames(projects);
  const projectsByFile = new Map<string, Set<string>>();
  for (const { file, project } of tests ?? []) {
    if (!file) continue;
    if (!projectsByFile.has(file)) projectsByFile.set(file, new Set());
    projectsByFile.get(file)!.add(project ?? '');
  }
  const missing = [...expected].filter(file => !projectsByFile.has(file)).sort();
  const unexpected = [...projectsByFile]
    .filter(([file, names]) => !expected.has(file) && [...names].some(name => !dependencies.has(name)))
    .map(([file]) => file)
    .sort();
  if (!missing.length && !unexpected.length) return { ok: true, missing, unexpected };
  const hint = unexpected.length
    ? ' Only files of projects named in another project\'s dependencies may run beside the selection; add the other files with --test.'
    : '';
  return {
    ok: false,
    missing,
    unexpected,
    message: `Playwright test selection mismatch (missing: ${missing.join(', ') || 'none'}; unexpected: ${unexpected.join(', ') || 'none'}).${hint}`,
  };
}

// How long the configured `webServer` entries may take to come up: Playwright waits `timeout` (60 seconds unless
// set) for each. The session reserves this before a start, so the overall limit cannot end a startup that the
// project's own configuration still allows.
export function webServerStartAllowanceMs(webServers: unknown): number {
  return (Array.isArray(webServers) ? webServers : []).reduce((sum: number, server: { timeout?: unknown } | null | undefined) => {
    const timeout = Number(server?.timeout);
    return sum + (Number.isFinite(timeout) && timeout > 0 ? timeout : 60_000);
  }, 0);
}

// An isolated trial runs every test in the files of the tests that reached the edit, so a test never runs without
// the earlier tests of its file that it may depend on (serial suites, shared pages, stored state). The reaching
// tests remain the ones whose passing makes a survivor. `exactFilters` turns workspace-relative files into the
// anchored filters the baseline uses, so a file is never joined by another one whose path ends the same way.
export function isolatedTrialSelection(
  plan: TrialPlan,
  passedTests: Map<string, TestIdentity>,
  allLocations: string[],
  exactFilters: (files: string[]) => string[],
) {
  if (plan.serverStatic) {
    return { expectedTestIds: [...passedTests.keys()], locations: allLocations, testIds: undefined };
  }
  const expectedTestIds: string[] = plan.orderedTestIds!;
  const locations = exactFilters([...new Set(expectedTestIds.map(id => passedTests.get(id)?.file).filter(Boolean) as string[])]);
  return { expectedTestIds, locations, testIds: undefined };
}


export function controlFallbackWarning() {
  let consecutive = 0;
  let warned = false;
  return (reason?: string) => {
    consecutive = reason === 'control-differs' ? consecutive + 1 : 0;
    if (warned || consecutive < 2) return false;
    warned = true;
    return true;
  };
}
