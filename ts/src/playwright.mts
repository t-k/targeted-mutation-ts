import { loadTypeScript } from './typescript-compiler.mjs';
import { browserStartupHints } from './browser-diagnostics.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { matchPriorKilled, priorKilledKeysForMutant, priorProvenance, sampledPriorKeysSymbol, selectSampledPriorIds } from './baseline.mjs';
import { prepareBuiltinSwitches, targetedOrBoundary } from './builtin-switches.mjs';
import { latestTrialDetail, formatRemainingEta, formatBaselineElapsed, formatInitialEta, formatDurationEstimate, formatSessionFailure } from './cli-output.mjs';
import { checkpointKeyForTrial, checkpointRestoredSymbol } from './checkpoint.mjs';
import { readProcessStartSignature } from './playwright-bridge.mjs';
import { resolvePlaywrightConfig, warnCiDependentWebServer } from './playwright-config.mjs';
import { isMaxFailuresNotice } from './playwright-plan.mjs';
import { extract } from './extract.mjs';
import { selectScope } from './scope.mjs';
import { warnAfterFailedTrialFailureOnce } from './standard-plan.mjs';
import { candidateKey } from './candidate-key.mjs';
import { fullBuiltinGap, inapplicableReason, targetedGap } from './targeted-gaps.mjs';
import { armExtendableDeadline, DEADLINE_EXTENSION_ENV } from './session-deadline.mjs';
import { clampTimerMs } from './timer-limit.mjs';
import { createTypeContext } from './type-equivalence.mjs';
import type { DiagnosticRecord, ExtractionRecord, MutantRecord, PriorKilledEntry, SourceLocation, TrialRunResult } from './types.mjs';
import { canonicalPath, copyEnvironment, inside, runnerPackage, runSupervisedCommand, withCopy } from './vitest.mjs';

interface PlaywrightJsonError {
  message?: unknown;
  location?: { file?: string };
}

interface PlaywrightJsonResult {
  status?: string;
  workerIndex?: number;
  parallelIndex?: number;
  retry?: number;
  errors?: PlaywrightJsonError[];
}

interface PlaywrightJsonTest {
  projectName: string;
  status: string;
  results: PlaywrightJsonResult[];
}

interface PlaywrightJsonSpec {
  id: string;
  file: string;
  title: string;
  tests: PlaywrightJsonTest[];
}

interface PlaywrightJsonSuite {
  title?: string;
  file?: string;
  suites?: PlaywrightJsonSuite[];
  specs?: PlaywrightJsonSpec[];
}

interface PlaywrightJsonReport {
  config: {
    rootDir: string;
    projects: Array<{ name: string; metadata?: { tmtBrowser?: string } }>;
    metadata?: { tmtBrowser?: string };
  };
  suites: PlaywrightJsonSuite[];
  errors: PlaywrightJsonError[];
}

interface PlaywrightSessionEvent {
  durationMs?: number;
  trialsStartedAt?: number;
  trialsMs?: number;
  baseline?: { status: string; tests?: unknown[]; elapsedMs?: number; output?: string; errors?: unknown[]; [key: string]: unknown };
  plan?: { baselineSettled?: number; pendingTrials?: number; reachedMs?: number; warmReachedMs?: number; staticMs?: number; fixedMs?: number; warmCount?: number };
  observed?: Record<string, unknown>;
  id?: string;
  status?: string;
  evidence?: string;
  tests?: unknown;
  extra?: unknown;
  complete?: boolean;
  unsupportedSession?: string;
  error?: string;
  progress?: { completed?: number };
  trials?: { afterFailedTrialFailures?: number; [key: string]: unknown };
  [key: string]: unknown;
}

export function warmTrialMs(warmReachedMs: number, warmCount: number, fixedMs: number, staticMs = 0): number {
  return staticMs + 2 * warmReachedMs + warmCount * fixedMs;
}

export function summarizePlaywrightSession(events: PlaywrightSessionEvent[], endedAt: number, diagnostic = 'Playwright session failed without a diagnostic', failure?: ReturnType<typeof formatSessionFailure>) {
  const baseEvent = events.find(event => event.baseline !== undefined);
  const abnormal = failure?.exitCode || failure?.signal;
  const baseline: PlaywrightSessionEvent['baseline'] = baseEvent?.baseline ? { ...baseEvent.baseline }
    : abnormal ? { status: 'error', output: diagnostic } : undefined;
  if (baseline && baseline.status !== 'passed') {
    const errors = new Set((baseline.errors ?? []).filter(message => String(message ?? '').trim()));
    if (typeof baseline.statusReason === 'string' && baseline.statusReason.trim()) errors.add(baseline.statusReason);
    if (abnormal && failure) {
      errors.add(failure.reason);
      if (failure.stderr) errors.add(failure.stderr);
      errors.add(`Playwright session stopped (exit ${failure.exitCode ?? failure.signal})`);
    }
    if (!errors.size && !baseline.output?.trim() && baseline.status === 'error') errors.add(diagnostic);
    if (errors.size) baseline.errors = [...errors];
  }
  const timings: Record<string, number> = {};
  const startup = events.find(event => typeof event.serverStartupMs === 'number')?.serverStartupMs;
  if (typeof startup === 'number') timings.serverStartupMs = startup;
  if (baseline?.elapsedMs !== undefined) {
    timings.baselineMs = baseline.elapsedMs;
    timings.recordingMs = baseline.elapsedMs;
    delete baseline.elapsedMs;
  }
  const start = events.find(event => event.trialsStartedAt !== undefined)?.trialsStartedAt;
  const trialEvent = events.find(event => event.trials);
  if (trialEvent?.trialsMs !== undefined) timings.trialsMs = trialEvent.trialsMs;
  else if (start !== undefined) timings.trialsMs = Math.max(0, endedAt - start);
  return { baseEvent: baseEvent && { ...baseEvent, baseline }, baseline, timings, trials: trialEvent?.trials };
}

interface PlaywrightEffectEntry {
  id: string;
  test?: unknown;
}

interface PlaywrightMutant extends MutantRecord {
  mutatorName?: string;
  parametric?: unknown;
  sharedWith?: string;
  auditIgnoreReason?: string;
  auditStatus?: string;
  auditTests?: unknown;
  targeted?: { operator?: string; evidence?: boolean; [key: string]: unknown };
  fullDiagnostic?: DiagnosticRecord & { wrapSafe?: boolean; pureBoolean?: boolean; truthMode?: number };
  effects?: { now?: PlaywrightEffectEntry[]; gone?: PlaywrightEffectEntry[] };
  uiDiffs?: unknown[];
  _cachedDiagnostic?: DiagnosticRecord;
  [checkpointRestoredSymbol]?: boolean;
}

type PlaywrightPriorHit = PriorKilledEntry;

interface PlaywrightSessionOptions {
  mutators?: string;
  mode?: string;
  dialect?: string;
  'type-check'?: boolean | 'auto';
  tsconfig?: string;
  onTypeCheckWarning?: (message: string) => void;
  'exclude-rule'?: string[];
  'audit-ignores'?: boolean;
  config?: string;
  project?: string[];
  test?: string[];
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
  timeout?: number;
  'baseline-timeout'?: number;
  deterministic?: boolean;
  'isolated-trials'?: boolean;
  'playwright-locator-hints'?: boolean;
  'verify-trials'?: number;
  'after-failed-trial'?: string;
  progressIntervalMs?: number;
  onProgress?: (message: string) => void;
  onBaselineRecorded?: (event: Record<string, unknown>) => Promise<unknown[] | undefined>;
  signal?: AbortSignal;
  [key: string]: unknown;
}

const supervisor = fileURLToPath(new URL('./runner-process.mjs', import.meta.url));
const sessionEntry = fileURLToPath(new URL('./playwright-session.mjs', import.meta.url));
const serverPreloadUrl = pathToFileURL(fileURLToPath(new URL('./playwright-server-preload.mjs', import.meta.url))).href;
const workerPreloadUrl = pathToFileURL(fileURLToPath(new URL('./playwright-worker-preload.mjs', import.meta.url))).href;

export interface PlaywrightConfigWrapperOptions {
  injectServerPreload?: boolean;
  originsFile?: string;
  bridgeEnv?: Record<string, string> | null;
}

export function createPlaywrightConfigWrapper(root: string, name?: string, {
  injectServerPreload = false,
  originsFile = '',
  bridgeEnv = null,
}: PlaywrightConfigWrapperOptions = {}): string {
  const original = resolvePlaywrightConfig(root, name);
  const wrapper = resolve(dirname(original), `.tmt-playwright-${randomUUID()}.config.mts`);
  const serializedBridgeEnv = JSON.stringify(bridgeEnv ?? {});
  const serializedServerPreload = JSON.stringify(injectServerPreload ? serverPreloadUrl : '');
  const serializedWorkerPreload = JSON.stringify(injectServerPreload ? workerPreloadUrl : '');
  const serializedOriginsFile = JSON.stringify(originsFile ?? '');
  writeFileSync(wrapper, `import imported from ${JSON.stringify('./' + basename(original))};
import { realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
const config = imported.default ?? imported;
const root = process.env.TMT_WORKSPACE;
const configDirectory = dirname(fileURLToPath(import.meta.url));
const bridgeEnv = ${serializedBridgeEnv};
const srvPreload = ${serializedServerPreload};
const wrkPreload = ${serializedWorkerPreload};
const originsOut = ${serializedOriginsFile};
const own = directory => {
  const raw = realpathSync(resolve(configDirectory, directory ?? '.'));
  let resolved = raw;
  if (process.platform === 'win32') {
    try {
      const native = realpathSync.native(raw);
      if (raw.startsWith('\\\\\\\\') || !native.startsWith('\\\\\\\\')) resolved = native;
    } catch {}
  }
  const target = relative(root, resolved);
  if (isAbsolute(target) || target === '..' || target.startsWith('..' + sep)) {
    throw new Error('Managed webServer cwd escapes the trial workspace');
  }
  return resolved;
};
const buildServerNodeOptions = raw => {
  let base = String(raw ?? '');
  if (wrkPreload) {
    base = base.replaceAll('--import=' + wrkPreload, '').replaceAll('--import ' + wrkPreload, '').trim();
  }
  if (srvPreload && !base.includes(srvPreload)) {
    base = (base ? base + ' ' : '') + '--import ' + srvPreload;
  }
  return base;
};
const settings = Array.isArray(config.webServer) ? config.webServer : config.webServer ? [config.webServer] : [];
if (!settings.length) throw new Error('Playwright analysis requires a managed webServer');
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
const configuredBaseUrls = [];
for (const project of config.projects?.length ? config.projects : [config]) {
  const target = project.use?.baseURL ?? config.use?.baseURL;
  if (target) {
    try { configuredBaseUrls.push(new URL(target)); } catch {}
  }
}
const allowedOrigins = new Set();
const harvestOriginsList = [];
const addOrigin = origin => {
  if (!allowedOrigins.has(origin)) {
    allowedOrigins.add(origin);
    harvestOriginsList.push(origin);
  }
};
const checkLoopback = url => {
  if (!loopback.has(url.hostname) || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error('The managed webServer must listen on loopback');
  }
};
const registerServer = server => {
  const hasExplicitUrl = server.url !== undefined && server.url !== null && String(server.url).trim() !== '';
  if (!hasExplicitUrl && !String(server.port ?? '').trim()) {
    const hasWait = Boolean(server.wait && typeof server.wait === 'object' && (server.wait.stdout != null || server.wait.stderr != null));
    if (!hasWait) throw new Error('Playwright webServer must set url, port, or wait');
    for (const base of configuredBaseUrls) {
      checkLoopback(base);
      addOrigin(base.origin);
    }
    return;
  }
  const url = new URL(hasExplicitUrl ? server.url : ('http://localhost:' + server.port));
  checkLoopback(url);
  if (hasExplicitUrl) {
    addOrigin(url.origin);
  } else {
    const matchingBases = [...new Set(
      configuredBaseUrls
        .filter(b => b.protocol === url.protocol && b.port === url.port && loopback.has(b.hostname))
        .map(b => b.origin),
    )];
    if (matchingBases.length > 1) {
      throw new Error('Playwright projects target multiple loopback hosts on webServer.port (' + server.port + '); set webServer.url explicitly');
    }
    addOrigin(matchingBases[0] ?? url.origin);
  }
};
const servers = settings.map(server => {
  registerServer(server);
  if (typeof server.command !== 'string' ||
      (process.env.TMT_ORIGINAL && server.command.includes(process.env.TMT_ORIGINAL))) {
    throw new Error('The managed webServer command must run the trial workspace');
  }
  const baseEnv = server.env ?? {};
  const mergedEnv = srvPreload ? {
    ...baseEnv,
    ...bridgeEnv,
    NODE_OPTIONS: buildServerNodeOptions(baseEnv.NODE_OPTIONS ?? process.env.NODE_OPTIONS),
  } : undefined;
  return {
    ...server,
    cwd: own(server.cwd),
    reuseExistingServer: false,
    stdout: server.stdout ?? 'pipe',
    stderr: server.stderr ?? 'pipe',
    ...(mergedEnv ? { env: mergedEnv } : {}),
  };
});
if (originsOut) {
  try { writeFileSync(originsOut, JSON.stringify(harvestOriginsList), 'utf8'); } catch {}
}
for (const project of config.projects?.length ? config.projects : [config]) {
  const target = project.use?.baseURL ?? config.use?.baseURL;
  if (target) {
    const targetOrigin = new URL(target).origin;
    if (!allowedOrigins.has(targetOrigin)) {
      throw new Error('Playwright baseURL (' + targetOrigin + ') must target a managed webServer origin (' + harvestOriginsList.join(', ') + ')');
    }
  }
}
const browser = (project) => project.use?.browserName ?? project.use?.defaultBrowserType ?? config.use?.browserName ?? 'chromium';
const capTimeoutValue = (configured, fallback) => {
  const rawCap = Number(process.env.TMT_PW_TEST_TIMEOUT_CAP_MS);
  const eff = configured !== undefined ? configured : fallback;
  if (!Number.isFinite(rawCap) || rawCap <= 0) return eff;
  if (eff === undefined) return Math.min(30_000, rawCap);
  const num = Number(eff);
  if (!Number.isFinite(num) || num <= 0) return rawCap;
  return Math.min(num, rawCap);
};
// Both settings below follow the environment of the run at hand, like the timeout above: only warm trials set them.
const capExpect = configured => {
  const cap = Number(process.env.TMT_PW_EXPECT_TIMEOUT_CAP_MS);
  if (!Number.isFinite(cap) || cap <= 0) return configured;
  const limit = configured?.timeout === undefined ? 5_000 : Number(configured.timeout);
  return { ...configured, timeout: limit > 0 ? Math.min(limit, cap) : cap };
};
const withoutArtifacts = use => process.env.TMT_PW_ARTIFACTS_OFF === '1'
  ? { ...use, trace: 'off', video: 'off', screenshot: 'off' }
  : use;
const projects = config.projects?.map(project => {
  const configuredTimeout = project.timeout !== undefined ? project.timeout : config.timeout;
  const next = {
    ...project,
    metadata: {
      ...project.metadata,
      tmtBrowser: browser(project),
      ...(configuredTimeout !== undefined ? { tmtConfigTimeoutMs: configuredTimeout } : {}),
    },
  };
  Object.defineProperty(next, 'timeout', {
    enumerable: true,
    configurable: true,
    get: () => capTimeoutValue(project.timeout, config.timeout),
  });
  // A project without assertion settings of its own takes the top-level ones, which are capped below.
  if (project.expect) Object.defineProperty(next, 'expect', { enumerable: true, configurable: true, get: () => capExpect(project.expect) });
  Object.defineProperty(next, 'use', { enumerable: true, configurable: true, get: () => withoutArtifacts(project.use) });
  return next;
});
const webServer = Array.isArray(config.webServer) ? servers : servers[0];
const wrappedConfig = { ...config, projects, webServer,
  metadata: {
    ...config.metadata,
    tmtBrowser: browser(config),
    ...(config.timeout !== undefined ? { tmtConfigTimeoutMs: config.timeout } : {}),
  },
};
Object.defineProperty(wrappedConfig, 'timeout', {
  enumerable: true,
  configurable: true,
  get: () => capTimeoutValue(config.timeout, undefined),
});
Object.defineProperty(wrappedConfig, 'expect', { enumerable: true, configurable: true, get: () => capExpect(config.expect) });
Object.defineProperty(wrappedConfig, 'use', { enumerable: true, configurable: true, get: () => withoutArtifacts(config.use) });
export default wrappedConfig;
`, { flag: 'wx' });
  return wrapper;
}

export function playwrightCollectionReason(tests: readonly { status: string }[]): string | undefined {
  if (!tests.length) return 'Playwright collected no tests. Check the selected test files and configuration.';
  if (tests.every(test => test.status === 'skipped')) return 'All collected Playwright tests were skipped.';
  return undefined;
}

export function classifyPlaywright(report: PlaywrightJsonReport, exitCode: number | null, workspace?: string) {
  const browsers = new Map<string, string | undefined>(report.config.projects.map((project) => [project.name, project.metadata?.tmtBrowser]));
  const fallback = report.config.metadata?.tmtBrowser;
  const tests: Array<{
    id: string;
    file: string;
    project: string;
    browser: string | undefined;
    name: string;
    status: string;
    worker?: number;
    parallelIndex?: number;
    retry?: number;
    failures: unknown[];
  }> = [];
  let timeout = false;
  let unstable = false;
  let incomplete = false;

  function walk(suite: PlaywrightJsonSuite, parents: string[] = []): void {
    const headings = suite.title && !suite.file?.endsWith(suite.title) ? [...parents, suite.title] : parents;
    for (const child of suite.suites ?? []) walk(child, headings);
    for (const spec of suite.specs ?? []) {
      const seen = new Map<string, number>();
      for (const test of spec.tests) {
        const count = seen.get(test.projectName) ?? 0;
        seen.set(test.projectName, count + 1);
        const last = test.results.at(-1);
        const status = test.status === 'flaky' ? 'unstable' : test.status === 'skipped' ? 'skipped'
          : test.status === 'expected' ? 'passed' : 'failed';
        if (test.results.some((attempt) => attempt.status === 'timedOut')) timeout = true;
        if (test.status === 'flaky' || test.results.some((attempt) => attempt.status === 'interrupted')) unstable = true;
        if (!last && status !== 'skipped') incomplete = true;
        tests.push({
          id: `${spec.id}:${count}`, file: workspace ? relative(workspace, resolve(report.config.rootDir, spec.file)) : spec.file, project: test.projectName, browser: browsers.get(test.projectName) ?? fallback,
          name: [...headings, spec.title].join(' > '),
          status: status === 'failed' && last?.status === 'timedOut' ? 'timedOut' : status, worker: last?.workerIndex, parallelIndex: last?.parallelIndex,
          retry: last?.retry, failures: (last?.errors ?? []).map((error) => error.message),
        });
      }
    }
  }
  for (const root of report.suites) walk(root);

  const failed = tests.some(test => test.status === 'failed');
  const files = [...new Set(tests.map(test => test.file).filter(Boolean))].sort();
  const fileErrors = report.errors
    .filter((error) => error?.location?.file)
    .map((error) => ({
      file: workspace ? relative(workspace, resolve(report.config.rootDir, error.location!.file!)) : error.location!.file!,
      message: String(error.message ?? error),
    }));
  // `--max-failures` ends the run with a notice among the errors. The tests it left out are listed as skipped.
  const errors = report.errors.filter((error) => !isMaxFailuresNotice(error?.message));
  const bailed = errors.length < report.errors.length;
  const status = errors.length || incomplete || !tests.length ? 'error'
    : timeout ? 'timeout' : unstable ? 'unstable'
      : exitCode === 0 && !failed && tests.some(test => test.status === 'passed') ? 'passed'
        : exitCode === 1 && failed ? 'failed' : 'error';
  const messages = errors.map(error => error.message);
  if (!messages.length && exitCode === 0 && status === 'error') {
    const reason = playwrightCollectionReason(tests);
    if (reason) messages.push(reason);
  }
  return { status, tests, files, errors: messages, fileErrors, ...(bailed ? { bailed } : {}) };
}

// Playwright takes test files as patterns, so a path is passed with its pattern characters escaped.
export const testFilters = (root: string, tests: string[] = []): string[] => [...new Set(tests.map(file => relative(root, inside(root, file))))]
  .map(file => file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

// Exact anchored filters match only the resolved workspace paths (preventing suffix matches like
// `nested/e2e/foo.spec.ts` and leading-dash filenames like `-foo.spec.ts` from being parsed as CLI flags).
export const exactTestFilters = (root: string, tests: string[] = []): string[] => [...new Set(tests.map(file => inside(root, file).replaceAll('\\', '/')))]
  // Playwright treats bare patterns as case-insensitive. Explicit RegExp syntax preserves case.
  .map(file => new RegExp(`^${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`).toString());

// `--retries=0` overrides the project's setting: templates retry twice with CI set, which tmt always sets, and a killed
// edit would then run every failing test three times.
export function buildPlaywrightTestArgs({ wrapper, timeout = 60_000, outputDir, projects = [], filters = [], bail = false }: {
  wrapper: string;
  timeout?: number;
  outputDir: string;
  projects?: string[];
  filters?: string[];
  bail?: boolean;
}): string[] {
  return [
    'test',
    '--config', wrapper,
    '--workers=1',
    '--retries=0',
    ...(bail ? ['--max-failures=1'] : []),
    '--reporter=json',
    '--global-timeout', String(Math.max(100, timeout - 3000)),
    ...projects.map(project => `--project=${project}`),
    '--output', outputDir,
    ...filters,
  ];
}

function extractPlaywrightCliError(output: unknown): string[] {
  if (!output) return [];
  const lines = String(output).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const match = lines.find(line => /^(?:Error:|Project\(s\)|No tests found)/i.test(line));
  return [match ?? lines[0]].filter(Boolean);
}

export interface PlaywrightRunSettings {
  config?: string;
  projects?: string[];
  tests?: string[];
  timeout?: number;
  original?: string;
  // The first failure decides a run with an edit; the rest of the suite is not needed.
  bail?: boolean;
  isBaseline?: boolean;
  wrapperOptions?: PlaywrightConfigWrapperOptions;
  extraEnv?: Record<string, string>;
  signal?: AbortSignal;
}

function playwrightCommand(root: string, temp: string, { config, projects = [], tests = [], timeout = 60_000, original, bail, wrapperOptions, extraEnv }: PlaywrightRunSettings = {}) {
  const bin = resolve(dirname(runnerPackage(root, 'playwright', config)), 'cli.js');
  const pidsFile = resolve(temp, 'playwright-rewrite-pids.jsonl');
  const effectiveWrapperOptions = {
    ...(wrapperOptions ?? {}),
    injectServerPreload: wrapperOptions?.injectServerPreload ?? true,
    bridgeEnv: {
      ...(wrapperOptions?.bridgeEnv ?? {}),
      TMT_PW_PIDS_FILE: pidsFile,
    },
  };
  const wrapper = createPlaywrightConfigWrapper(root, config, effectiveWrapperOptions);
  const report = resolve(temp, 'playwright.json');
  const pid = resolve(temp, 'playwright.pid');
  const server = resolve(temp, 'server.pid');
  const attempt = randomUUID();
  const args = [supervisor, pid, String(timeout), bin, ...buildPlaywrightTestArgs({
    wrapper, timeout, outputDir: resolve(temp, 'results'), projects, filters: exactTestFilters(root, tests), bail,
  })];
  const options = {
    cwd: root, encoding: 'utf8' as const, timeout: timeout + 5000, maxBuffer: 4 * 1024 * 1024,
    env: {
      ...process.env, ...copyEnvironment(temp), CI: 'true', PLAYWRIGHT_JSON_OUTPUT_FILE: report, TMT_RUN_ID: attempt, TMT_SERVER_PID_FILE: server,
      TMT_WORKSPACE: root, TMT_ORIGINAL: original ?? '',
      ...(extraEnv ?? {}),
    },
  };
  return { args, options, report, pid, server, timeout, attempt, pidsFile, config, project: config ? dirname(resolve(root, config)) : root };
}

type PlaywrightRunOutcome = Omit<TrialRunResult, 'attempt'> & { status: string; attempt?: string; [key: string]: unknown };

export function runPlaywright(root: string, temp: string, settings?: PlaywrightRunSettings): PlaywrightRunOutcome {
  const command = playwrightCommand(root, temp, settings);
  try {
    return playwrightOutcome(root, command, spawnSync(process.execPath, command.args, command.options));
  } finally {
    terminateRecordedPids(command.pidsFile);
  }
}

export async function runPlaywrightAsync(root: string, temp: string, settings?: PlaywrightRunSettings): Promise<PlaywrightRunOutcome> {
  if (settings?.signal?.aborted) return { status: 'error', tests: [], output: 'aborted' };
  if (settings?.isBaseline) await warnCiDependentWebServer(root, temp, { config: settings.config, original: settings.original ?? root });
  const command = playwrightCommand(root, temp, settings);
  try {
    const child = await runSupervisedCommand(command, settings?.signal, 'Playwright');
    return playwrightOutcome(root, command, child);
  } finally {
    terminateRecordedPids(command.pidsFile);
  }
}

function playwrightOutcome(
  root: string,
  { report, pid, server, timeout, attempt, project, config }: ReturnType<typeof playwrightCommand>,
  child: { status: number | null; stdout?: string | Buffer; stderr?: string | Buffer; error?: (Error & { code?: string }) | undefined },
): PlaywrightRunOutcome {
  const output = [child.error?.message, child.stderr, child.stdout].filter(Boolean).join('\n');
  // The supervisor renames the file of a runner it has already stopped.
  const pidRecord = [pid, pid + '.done'].find(path => existsSync(path));
  const runnerPid = pidRecord ? Number(readFileSync(pidRecord, 'utf8')) : undefined;
  const serverPid = existsSync(server) ? Number(readFileSync(server, 'utf8')) : undefined;
  const metadata = { output, attempt, runnerPid, serverPid };
  const startup = (errors: unknown[] = [], startupTimeout = false) => {
    const hints = browserStartupHints(root, project, [output, ...errors].join('\n'), startupTimeout, { runner: 'playwright', config });
    return hints.length ? { ...metadata, hints } : metadata;
  };
  if (child.status === 124 || child.error?.code === 'ETIMEDOUT') {
    return { status: 'timeout', statusReason: `Playwright timed out after ${Math.round(timeout / 1000)}s`, ...startup() };
  }
  if (child.error || !existsSync(report)) {
    const errors = extractPlaywrightCliError(output);
    return { status: 'error', errors: errors.length ? errors : [`Playwright produced no report (exit ${child.status})`], ...startup() };
  }
  try {
    const classified = classifyPlaywright(JSON.parse(readFileSync(report, 'utf8')), child.status, root);
    if (classified.status === 'error' && !classified.errors.some(message => String(message ?? '').trim())) {
      const cliErrors = extractPlaywrightCliError(output);
      classified.errors = cliErrors.length ? cliErrors : [`Playwright ${classified.tests.length ? 'run failed' : 'collected no tests'} (exit ${child.status})`];
    }
    return { ...classified, ...(classified.status === 'error' || classified.status === 'timeout' ? startup(classified.errors) : metadata) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const errors = extractPlaywrightCliError(output);
    return { status: 'error', errors: errors.length ? errors : [message], ...startup(), output: output + '\n' + message };
  }
}

function readJsonlEvents(path: string): PlaywrightSessionEvent[] {
  if (!existsSync(path)) return [];
  const input = readFileSync(path, 'utf8');
  const completeLines = input.split('\n').slice(0, -1);
  return completeLines.filter(Boolean).map(line => JSON.parse(line) as PlaywrightSessionEvent);
}

function supervisePlaywrightSession(
  workspace: string,
  temp: string,
  manifest: string,
  limit: number,
  signal: AbortSignal,
  extensionFile: string,
): Promise<{ status: number | null; signal: NodeJS.Signals | null; error?: Error; stderr: string }> {
  const log = resolve(temp, 'playwright-session.stderr');
  const descriptor = openSync(log, 'w');
  return new Promise(settle => {
    const child = spawn(process.execPath, [supervisor, resolve(temp, 'playwright-session.pid'), String(limit), sessionEntry, manifest], {
      cwd: workspace,
      stdio: ['ignore', 'ignore', descriptor],
      signal,
      env: { ...process.env, ...copyEnvironment(temp), CI: 'true', [DEADLINE_EXTENSION_ENV]: extensionFile },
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

const NON_NODE_SERVER_RUNTIMES = new Set(['workerd', 'deno', 'bun', 'bunx']);

export function readProcProcessTable(root: string): string {
  const rows: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return '';
  }
  for (const pid of entries) {
    if (!/^\d+$/.test(pid)) continue;
    const dir = resolve(root, pid);
    let stat: string;
    try {
      stat = readFileSync(resolve(dir, 'stat'), 'utf8');
    } catch {
      continue; // The process may have exited since readdir.
    }
    const end = stat.lastIndexOf(')');
    const ppid = stat.slice(end + 1).trim().split(/\s+/, 2)[1];
    if (end < 0 || !/^\d+$/.test(ppid)) continue;
    let name: string;
    try {
      name = basename(readlinkSync(resolve(dir, 'exe')));
    } catch {
      name = stat.slice(stat.indexOf('(') + 1, end);
    }
    rows.push(`${pid} ${ppid} ${name.replace(/[\r\n]/g, ' ')}`);
  }
  return rows.join('\n');
}

// Inspect executable names only. Arguments can mention a runtime even when it is not running.
export function serverRuntimeFallback(rootPid: number, table: string): 'non-node-server-runtime' | 'server-process-inspection-unavailable' | undefined {
  const parents = new Map<number, number>();
  const runtimes: number[] = [];
  for (const line of table.split('\n')) {
    const row = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!row) continue;
    const pid = Number(row[1]);
    parents.set(pid, Number(row[2]));
    const name = basename(row[3].replaceAll('\\', '/')).toLowerCase();
    if (NON_NODE_SERVER_RUNTIMES.has(name.endsWith('.exe') ? name.slice(0, -4) : name)) runtimes.push(pid);
  }
  if (!parents.has(rootPid)) return 'server-process-inspection-unavailable';
  for (let pid of runtimes) {
    const seen = new Set<number>();
    while (pid && !seen.has(pid)) {
      if (pid === rootPid) return 'non-node-server-runtime';
      seen.add(pid);
      pid = parents.get(pid) ?? 0;
    }
  }
  return undefined;
}

export function readPidStartSignature(pid: number): string | null {
  return readProcessStartSignature(pid);
}

export function terminateRecordedPids(
  pidsFile: string | null | undefined,
  { readStartSignature = readPidStartSignature, platform = process.platform }: {
    readStartSignature?: (pid: number) => string | null;
    platform?: NodeJS.Platform;
  } = {},
): void {
  if (!pidsFile || !existsSync(pidsFile)) return;
  let lines: string[] = [];
  try {
    lines = readFileSync(pidsFile, 'utf8').trim().split('\n').filter(Boolean);
  } catch {
    return;
  }
  const pidEntries = new Map<number, string | null>();
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (Number.isInteger(parsed?.pid) && parsed.pid > 1 && parsed.pid !== process.pid) {
        const lstart = typeof parsed.lstart === 'string' && parsed.lstart.trim() ? parsed.lstart.trim() : null;
        if (!pidEntries.has(parsed.pid) || lstart) {
          pidEntries.set(parsed.pid, lstart);
        }
      }
    } catch {}
  }
  const matchesIdentity = (pid: number, expectedLstart: string | null) => {
    if (!expectedLstart) return false;
    const current = readStartSignature(pid);
    return Boolean(current && current === expectedLstart);
  };
  const signalPid = (pid: number, sig: NodeJS.Signals) => {
    if (platform !== 'win32') {
      try { process.kill(-pid, sig); } catch {}
    }
    try { process.kill(pid, sig); } catch {}
  };
  const alive: Array<[number, string | null]> = [];
  for (const [pid, expectedLstart] of pidEntries) {
    try {
      process.kill(pid, 0);
      if (!matchesIdentity(pid, expectedLstart)) continue;
      signalPid(pid, 'SIGTERM');
      alive.push([pid, expectedLstart]);
    } catch {}
  }
  if (!alive.length) return;
  const deadline = Date.now() + 300;
  while (Date.now() < deadline) {
    if (alive.every(([pid]) => { try { process.kill(pid, 0); return false; } catch { return true; } })) return;
  }
  for (const [pid, expectedLstart] of alive) {
    try {
      process.kill(pid, 0);
      if (!matchesIdentity(pid, expectedLstart)) continue;
      signalPid(pid, 'SIGKILL');
    } catch {}
  }
}

// Switches can invalidate narrowing when webServer type-checks the trial copy.
export function playwrightTrialSource(file: string, output: string): string {
  if (!/\.(?:[cm]?ts|tsx)$/i.test(file)) return output;
  const bom = output.startsWith('\ufeff') ? '\ufeff' : '';
  const header = output.slice(bom.length).match(/^#![^\r\n]*(?:\r\n?|\n)?/)?.[0] ?? '';
  const newline = output.includes('\r\n') ? '\r\n' : '\n';
  const prefix = header && !/[\r\n]$/.test(header) ? header + newline : header;
  let body = output.slice(bom.length + header.length);
  // TypeScript honors the last leading check directive. Leave comments in code untouched.
  if (/@ts-check/i.test(body)) {
    const ts: typeof import('typescript') = loadTypeScript();
    for (const { pos, end } of ts.getLeadingCommentRanges(body, 0) ?? []) {
      const comment = body.slice(pos, end);
      if (/^\/\/\/?\s*@ts-check\b/i.test(comment)) body = body.slice(0, pos) + comment.replace('@', ' ') + body.slice(end);
    }
  }
  return bom + prefix + '// @ts-nocheck' + newline + body;
}

// Runs a switched Playwright E2E session: instruments sources once with pure-JS switches + comparison probes,
// starts webServer + browserServer once, collects dual-realm baseline observations, plans threshold/margin shifts,
// and decides reached mutants with post-trial control checks and automatic isolated fallback.
export async function analyzePlaywrightSession(project: string, files: string[], options: PlaywrightSessionOptions): Promise<Record<string, unknown>> {
  const extractStartedAt = Date.now();
  const root = canonicalPath(project);
  const profile = options.mutators ?? 'targeted';
  const targets = selectScope(root, files, options).map((subject) => ({
    ...subject,
    input: readFileSync(inside(root, subject.file)),
  }));
  const extraction: ExtractionRecord[] = [];
  for (const { file, input } of targets) {
    const ext = extract(input, { file, mode: options.mode, dialect: options.dialect });
    extraction.push({ file, path: ext.path, reason: ext.reason, diagnostics: ext.diagnostics, ...(ext.fallback === undefined ? {} : { fallback: ext.fallback }) });
  }
  if (extraction.some(item => item.path === 'diagnostic')) {
    return {
      schemaVersion: 1,
      runner: 'playwright',
      mutators: profile,
      extraction,
      timings: { extractMs: Date.now() - extractStartedAt },
      mutants: [],
      diagnostics: [],
      evaluation: 'no_sites',
    };
  }
  const originals = new Map<string, Buffer>(targets.map(({ file, input }) => [file, input]));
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
    recordComparisons: true,
    trackLoadedFile: true,
    excludeRules: options['exclude-rule'],
    typeContext,
    targeted: true,
    auditIgnores: options['audit-ignores'] === true,
    ...(profile === 'targeted' ? { keep: targetedOrBoundary } : {}),
  });
  const prepared = rawPrepared as PlaywrightMutant[];
  const timings: Record<string, number> = { extractMs: Date.now() - extractStartedAt };

  const nonDiagnosticCount = extraction.filter(entry => entry.path !== 'diagnostic').length;
  const report = {
    schemaVersion: 1,
    runner: 'playwright',
    mutators: profile,
    extraction,
    timings,
    mutants: [],
    diagnostics: [],
    evaluation: 'no_sites',
    ...(options.config !== undefined || options.test?.length || options['copy-exclude']?.length || options['copy-include']?.length || options.exclude?.length ? {
      selection: {
        config: options.config,
        tests: options.test,
        copyExclude: options['copy-exclude'],
        ...(options['copy-include']?.length ? { copyInclude: options['copy-include'] } : {}),
        ...(options.exclude?.length ? { exclude: options.exclude } : {}),
      },
    } : {}),
  };

  const shardKeys = options.shardKeys;
  const shardBoundaryKeys = options.shardBoundaryKeys;
  const inShard = (mutant: PlaywrightMutant) => !shardKeys || Boolean(mutant.parametric) ||
    shardKeys.has(candidateKey({
      location: mutant.location,
      rule: mutant.mutatorName,
      replacement: mutant.replacement,
    })) ||
    Boolean((mutant as { operatorSwap?: [number, string] }).operatorSwap &&
      shardBoundaryKeys?.has(`${mutant.location.file}:${(mutant as { operatorSwap?: [number, string] }).operatorSwap!.join(':')}`));
  const mutants = prepared.filter((mutant) => !mutant.parametric && inShard(mutant));
  const ckpt = options.checkpointStore;
  const priorMatches: Array<{ id: string; sortKey: string; hit: PlaywrightPriorHit }> = [];
  if (options.skipKilledMap?.size) {
    for (const mutant of mutants) {
      if (mutant.status !== undefined || mutant.auditIgnoreReason !== undefined) continue;
      const hit = matchPriorKilled(options.skipKilledMap, mutant);
      if (hit) priorMatches.push({ id: mutant.id, sortKey: candidateKey({ location: mutant.location, rule: mutant.mutatorName, replacement: mutant.replacement }), hit });
    }
  }
  const sampledPriorIds = selectSampledPriorIds(priorMatches, options['sample-prior-killed'] ?? 0);
  const priorKilledById = new Map<string, PlaywrightPriorHit>();
  const sampledPriorById = new Map<string, PlaywrightPriorHit>();
  const sampledPriorKeys = new Set<string>();
  const mutantById = new Map(mutants.map((m) => [m.id, m]));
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
  const cachedById = new Map<string, Record<string, unknown> & { evidence?: string; diagnostic?: DiagnosticRecord }>();
  if (ckpt) {
    for (const mutant of mutants) {
      if (mutant.status !== undefined || mutant.auditIgnoreReason !== undefined || priorKilledById.has(mutant.id) || sampledPriorIds.has(mutant.id)) continue;
      const hit = ckpt.get(checkpointKeyForTrial(mutant));
      if (hit) cachedById.set(mutant.id, hit);
    }
  }
  const runnable = prepared.filter((mutant) => mutant.status === undefined && inShard(mutant) && !cachedById.has(mutant.id) && !priorKilledById.has(mutant.id));
  const runnableIds = new Set(runnable.map((mutant) => mutant.id));
  const sessionRunnable = runnable.filter((mutant) => !(mutant.sharedWith && runnableIds.has(mutant.sharedWith)));
  const hasComparisons = (!shardKeys || Boolean(shardBoundaryKeys?.size) || Boolean(options.derivedShardKeys?.size)) && prepared.some((mutant) => mutant.parametric);
  if (!mutants.length && !hasComparisons) {
    return {
      ...report,
      ...(targets.length === 0 ? { noSitesReason: 'no-source-files' } : nonDiagnosticCount > 0 ? { scannedFiles: nonDiagnosticCount } : {}),
    };
  }
  if (!sessionRunnable.length && !hasComparisons) {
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
    const skipReason = cachedById.size ? 'checkpoint' : priorKilledById.size ? 'prior-report' : 'ignored';
    return {
      ...report,
      baseline: { status: 'skipped', reason: skipReason },
      evaluation: 'evaluated',
      mutants: mapped,
      diagnostics: cachedDiagnostics,
    };
  }

  const places = new Map<string, PlaywrightMutant>(prepared.map((mutant) => [mutant.id, mutant]));
  const expressionsOf = (entries: PlaywrightEffectEntry[] | undefined, own: SourceLocation, plain: boolean) => {
    const seen = new Map<string, Record<string, unknown>>();
    for (const { id, test } of entries ?? []) {
      const { location, original } = places.get(id) ?? {};
      if (!location || (location.file === own.file && own.start === location.start && location.end === own.end)) continue;
      if (plain && location.file === own.file && own.start <= location.start && location.end <= own.end) continue;
      seen.set(`${test}:${location.file}:${location.start}:${location.end}`, {
        ...(test === undefined ? {} : { test }),
        location: { file: location.file, line: location.line, column: location.column },
        expression: original,
      });
    }
    return [...seen.values()].slice(0, 3);
  };
  const withEffects = (gap: DiagnosticRecord | null | undefined, mutant: PlaywrightMutant): DiagnosticRecord | null | undefined => {
    if (!gap) return gap;
    let out = gap;
    if (mutant.effects) {
      const plain = mutant.targeted?.operator === 'await' || mutant.targeted?.operator === 'cleanup';
      const nowRuns = expressionsOf(mutant.effects.now, mutant.location, plain);
      const noLongerRuns = expressionsOf(mutant.effects.gone, mutant.location, plain);
      if (nowRuns.length || noLongerRuns.length) out = { ...out, effects: { nowRuns, noLongerRuns } };
    }
    if (Array.isArray(mutant.uiDiffs) && mutant.uiDiffs.length) {
      out = { ...out, uiDiffs: mutant.uiDiffs };
    }
    return out;
  };
  const mutantsBySessionId = new Map<string, PlaywrightMutant[]>();
  for (const mutant of mutants) {
    if (cachedById.has(mutant.id) || priorKilledById.has(mutant.id) || mutant.auditIgnoreReason !== undefined) continue;
    const sessionKey = mutant.sharedWith && runnableIds.has(mutant.sharedWith) ? mutant.sharedWith : mutant.id;
    let list = mutantsBySessionId.get(sessionKey);
    if (!list) mutantsBySessionId.set(sessionKey, list = []);
    list.push(mutant);
  }
  const persistedSessionIds = new Set<string>();
  let liveOutputPath: string | null = null;
  let liveSessionFinished = false;
  const syncLiveCheckpoint = (currentEvents: PlaywrightSessionEvent[]) => {
    if (!ckpt || !currentEvents?.length) return;
    const base = currentEvents.find(event => event.baseline !== undefined)?.baseline;
    if (base?.status !== 'passed') return;
    if (!currentEvents.some(event => event.id !== undefined)) return;
    const liveObserved = currentEvents.find(event => event.observed)?.observed ?? {};
    for (const event of currentEvents) {
      if (event.id === undefined || persistedSessionIds.has(event.id)) continue;
      const group = mutantsBySessionId.get(event.id);
      if (!group) {
        persistedSessionIds.add(event.id);
        continue;
      }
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
      persistedSessionIds.add(event.id);
    }
  };

  const copyStartedAt = Date.now();
  runnerPackage(root, 'playwright', options.config);
  return withCopy(root, async (workspace: string, temp: string) => {
    timings.copyMs = Date.now() - copyStartedAt;
    for (const { file, output } of sources) {
      const path = inside(workspace, file);
      if (!readFileSync(path).equals(originals.get(file)!)) throw new Error(`Source changed during analysis: ${file}`);
      writeFileSync(path, playwrightTrialSource(file, output));
    }
    await warnCiDependentWebServer(workspace, temp, { config: options.config, original: root });
    const manifest = resolve(temp, 'playwright-session.json');
    const output = resolve(temp, 'playwright-session.jsonl');
    liveOutputPath = output;
    const pidsFile = resolve(temp, 'pw-pids.jsonl');
    const extrasPath = resolve(temp, 'extras.json');
    const deadlineExtensionFile = resolve(temp, 'session-deadline.json');
    const runTimeoutMs = options.timeout ? options.timeout * 1000 : 60_000;
    const baselineTimeoutMs = options['baseline-timeout'] ? options['baseline-timeout'] * 1000 : runTimeoutMs;
    const baseRunnableCount = sessionRunnable.filter((mutant) => !mutant.parametric).length;
    const priorSkippedCount = priorKilledById.size;
    const cachedAppliedCount = cachedById.size;
    const formatStartProgress = (testCount: number, expectedCount: number, baselineMs: number) => {
      const staticTotal = mutants.length;
      const elapsed = formatBaselineElapsed(baselineMs);
      const skippedParts: string[] = [];
      if (priorSkippedCount > 0) skippedParts.push(`${priorSkippedCount} skipped from prior report`);
      if (cachedAppliedCount > 0) skippedParts.push(`${cachedAppliedCount} reused from checkpoint`);
      const derivedCount = Math.max(0, expectedCount - baseRunnableCount);
      if (skippedParts.length || derivedCount > 0) {
        const detail = [
          ...skippedParts,
          `${baseRunnableCount} remaining static`,
          ...(derivedCount > 0 ? [`+${derivedCount} derived`] : []),
        ].join(', ');
        return `Baseline passed (${testCount} tests${elapsed}). ${staticTotal} static switch(es) (${detail})...`;
      }
      return `Baseline passed (${testCount} tests${elapsed}). Planning ${expectedCount} mutant(s)...`;
    };
    let totalExpected = baseRunnableCount;

    writeFileSync(manifest, JSON.stringify({
      workspace,
      originalRoot: root,
      config: options.config,
      projects: options.project ?? [],
      tests: options.test ?? [],
      subjectFiles: sources.map((s: { file: string }) => s.file),
      pidsFile,
      output,
      temporary: temp,
      deadlineExtensionFile,
      awaitsExtras: typeof options.onBaselineRecorded === 'function',
      deterministic: Boolean(options.deterministic),
      isolatedTrials: options['isolated-trials'] === true,
      locatorHints: options['playwright-locator-hints'] === true,
      verifyTrials: options['verify-trials'] ?? 0,
      runTimeout: runTimeoutMs,
      baselineTimeout: baselineTimeoutMs,
      ...(options['after-failed-trial'] ? { afterFailedTrial: options['after-failed-trial'] } : {}),
      mutants: sessionRunnable.map(({ id, parametric, targeted, fullDiagnostic }) => ({
        id,
        ...(parametric ? { parametric } : {}),
        ...(targeted?.evidence ? { evidence: true } : {}),
        // The session leaves the edit out when every observation is marked as none of the rule's business.
        ...(inapplicableReason(targeted) ? { sequenceIndex: true } : {}),
        ...(targeted ? { effects: true } : {}),
        ...((fullDiagnostic?.kind === 'optional-chaining' && fullDiagnostic.wrapSafe) ||
            (fullDiagnostic?.kind === 'condition' && fullDiagnostic.pureBoolean && fullDiagnostic.truthMode === 1)
          ? { predictableFull: true }
          : {}),
      })),
    }));

    // The supervising spawn adds five seconds to this limit for its own timer. The session extends both by the
    // server restarts and hooks it measures and by the trials it adds later (see session-deadline.mjs).
    const limit = clampTimerMs(90_000 + baselineTimeoutMs * (options.deterministic ? 2 : 1) + runTimeoutMs * Math.max(4, sessionRunnable.length * 2), 5_000);
    const sessionAbort = new AbortController();
    const onAbort = () => sessionAbort.abort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) sessionAbort.abort();

    let finished = false;
    let baselineDispatched = false;
    let extrasReady = typeof options.onBaselineRecorded !== 'function';
    let extraLocations: unknown[] = [];
    let extrasError: unknown = null;
    let checkpointError: unknown = null;
    let lastDone = -1;
    const progressIntervalMs = options.progressIntervalMs ?? 5_000;
    const baselineStartedAt = Date.now();
    let baselineDoneAt = baselineStartedAt;
    let baselineElapsedMs = 0;
    let lastReportAt = baselineStartedAt;
    let planReported = false;
    let trialsStartedAt = 0;

    let warnedControlFallback = false;
    const pollSession = ({ final = false } = {}) => {
      if (finished && !final) return;
      const now = Date.now();
      const current = readJsonlEvents(output);
      if (options.onProgress && !warnedControlFallback && current.some(event => event.controlFallback)) {
        warnedControlFallback = true;
        options.onProgress('Warm session trials fell back to isolated runs (control-differs); consider --isolated-trials.');
      }
      try {
        syncLiveCheckpoint(current);
      } catch (writeError) {
        if (!finished && !sessionAbort.signal.aborted) {
          checkpointError = writeError;
          sessionAbort.abort();
        }
        return;
      }
      if (!baselineDispatched) {
        const baseEvent = current.find(event => event.baseline !== undefined);
        const base = baseEvent?.baseline;
        if (baseEvent && base) {
          baselineDispatched = true;
          baselineDoneAt = now;
          baselineElapsedMs = typeof base.elapsedMs === 'number' && Number.isFinite(base.elapsedMs) && base.elapsedMs >= 0
            ? base.elapsedMs
            : Math.max(0, baselineDoneAt - baselineStartedAt);
          lastReportAt = now;
          if (base.status === 'passed') {
            const testCount = base.tests?.length ?? 0;
            const onBaselineRecorded = options.onBaselineRecorded;
            if (typeof onBaselineRecorded === 'function') {
              Promise.resolve()
                .then(() => onBaselineRecorded({ ...baseEvent, sampledPriorKeys, sampledPriorCount: sampledPriorIds.size }))
                .then(list => list ?? [])
                .then(list => {
                  if (finished || sessionAbort.signal.aborted) return;
                  extraLocations = list;
                  totalExpected = baseRunnableCount + list.length;
                  extrasReady = true;
                  lastReportAt = Date.now();
                  options.onProgress?.(formatStartProgress(testCount, totalExpected, baselineElapsedMs));
                  writeFileSync(extrasPath + '.part', JSON.stringify(list));
                  renameSync(extrasPath + '.part', extrasPath);
                })
                .catch(err => {
                  if (!finished && !sessionAbort.signal.aborted) {
                    extrasError = err;
                    sessionAbort.abort();
                  }
                });
            } else {
              options.onProgress?.(formatStartProgress(testCount, totalExpected, baselineElapsedMs));
            }
          }
        } else if (options.onProgress && now - lastReportAt >= progressIntervalMs) {
          lastReportAt = now;
          const elapsed = Math.max(1, Math.round((now - baselineStartedAt) / 1000));
          options.onProgress(`Running baseline tests... (${elapsed}s elapsed)`);
        }
      }
      if (options.onProgress && baselineDispatched && extrasReady && totalExpected > 0) {
        const sessionComplete = current.some(event => event.complete === true);
        const planEvent = current.find(event => event.plan);
        const detail = latestTrialDetail(current, mutantsBySessionId, extraLocations);
        const doneEvents = current.filter(event => event.id !== undefined || event.extra !== undefined).length;
        let latestProgress = 0;
        for (const event of current) {
          if (typeof event.progress?.completed === 'number' && event.progress.completed > latestProgress) {
            latestProgress = event.progress.completed;
          }
        }
        const provisionalCap = Math.max(0, totalExpected - 1);
        const done = Math.min(totalExpected, Math.max(doneEvents, Math.min(latestProgress, provisionalCap)));
        if (planEvent?.plan) {
          const settled = planEvent.plan.baselineSettled ?? 0;
          const extrasCount = Math.max(0, totalExpected - baseRunnableCount);
          const activeTotal = Math.max(0, (planEvent.plan.pendingTrials ?? Math.max(0, baseRunnableCount - settled)) + extrasCount);
          const activeDone = Math.max(0, Math.min(activeTotal, doneEvents - settled));
          if (!planReported) {
            planReported = true;
            trialsStartedAt = current.find(event => event.trialsStartedAt !== undefined)?.trialsStartedAt ?? now;
            lastReportAt = now;
            lastDone = doneEvents;
            // Derived edits are not in the session's plan; each is taken to cost as much as a planned one.
            const { reachedMs, warmReachedMs, staticMs = 0, pendingTrials, fixedMs = 0, warmCount = 0 } = planEvent.plan;
            // A warm trial includes a control pass and can exceed a single baseline; server-static trials run once without a control pass.
            const est = reachedMs !== undefined && pendingTrials && activeTotal
              ? formatDurationEstimate(warmTrialMs(warmReachedMs ?? Math.max(0, reachedMs - staticMs), warmCount, fixedMs, staticMs) * activeTotal / pendingTrials)
              : '';
            const activeEta = est ? ` (est. ${est})` : formatInitialEta(baselineElapsedMs, activeTotal);
            options.onProgress(`Settled ${settled} edit(s) from baseline coverage; running ${activeTotal} active trial(s)${activeEta}...`);
            if (activeTotal > 0 && (final || activeDone > 0)) {
              const elapsedSec = Math.max(1, Math.round((now - trialsStartedAt) / 1000));
              options.onProgress(`Trials: ${activeDone}/${activeTotal} completed${detail} (${elapsedSec}s elapsed${formatRemainingEta(now - trialsStartedAt, activeDone, activeTotal)})`);
            }
          } else if (activeTotal > 0) {
            const throttleMs = options.progressIntervalMs !== undefined
              ? progressIntervalMs
              : (process.stderr.isTTY ? 5_000 : 15_000);
            const prevActiveDone = Math.max(0, lastDone - settled);
            const isBoundary = final || activeDone === activeTotal || (activeDone === 1 && prevActiveDone === 0);
            if ((activeDone > prevActiveDone && (isBoundary || now - lastReportAt >= throttleMs)) ||
                (!sessionComplete && !final && now - lastReportAt >= throttleMs)) {
              lastDone = doneEvents;
              lastReportAt = now;
              const elapsedSec = Math.max(1, Math.round((now - trialsStartedAt) / 1000));
              const etaPart = formatRemainingEta(now - trialsStartedAt, activeDone, activeTotal);
              options.onProgress(`Trials: ${activeDone}/${activeTotal} completed${detail} (${elapsedSec}s elapsed${etaPart})`);
            }
          }
        } else if (done > lastDone && done > 0) {
          lastDone = done;
          lastReportAt = now;
          options.onProgress(`Mutants: ${done}/${totalExpected} completed${detail}`);
        } else if (!sessionComplete && now - lastReportAt >= progressIntervalMs) {
          lastReportAt = now;
          const elapsed = Math.max(1, Math.round((now - baselineDoneAt) / 1000));
          options.onProgress(`Mutants: ${Math.max(0, done)}/${totalExpected} completed${detail} (${elapsed}s elapsed)`);
        }
      }
    };

    const pollTimer = setInterval(pollSession, 40);
    pollTimer.unref?.();
    options.onProgress?.('Running baseline tests...');

    let run: Awaited<ReturnType<typeof supervisePlaywrightSession>>;
    try {
      run = await supervisePlaywrightSession(workspace, temp, manifest, limit, sessionAbort.signal, deadlineExtensionFile);
      pollSession({ final: true });
    } finally {
      clearInterval(pollTimer);
      finished = true;
      liveSessionFinished = true;
      options.signal?.removeEventListener('abort', onAbort);
      terminateRecordedPids(pidsFile);
    }
    if (extrasError) throw extrasError;
    if (checkpointError) throw checkpointError;

    const events = readJsonlEvents(output);
    const interrupted = Boolean(options.signal?.aborted);
    const unsupported = events.find(event => event.unsupportedSession)?.unsupportedSession;
    if (unsupported) {
      return { ...report, evaluation: 'unsupported_session', unsupportedReason: unsupported };
    }

    const completed = !interrupted && run.status === 0 && events.at(-1)?.complete === true;
    const sessionFailure = completed ? undefined : formatSessionFailure({ runnerLabel: 'Playwright', events, run });
    const error = events.findLast(event => event.error?.trim())?.error || run.error?.message ||
      (run.stderr?.trim() || `Playwright session stopped (exit ${run.status ?? run.signal})`);
    const summary = summarizePlaywrightSession(events, Date.now(), error, sessionFailure);
    Object.assign(timings, summary.timings);
    const baseline = summary.baseline ?? { status: 'error', output: error, errors: [error] };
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
          unevaluatedCount: partialMutants.filter((m) => m.status === 'unevaluated').length,
          ...(sessionFailure ? { sessionFailure } : {}),
          mutants: partialMutants,
          diagnostics: [] as DiagnosticRecord[],
        };
      }
      const hints = baseline.status === 'failed' ? [] : browserStartupHints(root, options.config ? dirname(resolve(root, options.config)) : root,
        [run.stderr, baseline.output, ...(baseline.errors ?? [])].join('\n'), baseline.status === 'timeout' && baseline.startedTests === 0, { runner: 'playwright', config: options.config });
      return { ...report, evaluation: 'baseline_error', ...(sessionFailure?.exitCode || sessionFailure?.signal ? { sessionFailure } : {}), baseline: hints.length ? { ...baseline, hints } : baseline };
    }

    const results = new Map<string, PlaywrightSessionEvent>(events.filter((event): event is PlaywrightSessionEvent & { id: string } => event.id !== undefined).map(event => [event.id, event]));
    const observed = events.find(event => event.observed)?.observed ?? {};

    const judged: PlaywrightMutant[] = mutants.map((mutant) => {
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
        : (sessionFailure?.reason || 'Playwright session ended early');
      return mutant.status ? mutant : { ...mutant, status: 'unevaluated', statusReason: unevaluatedReason };
    });

    const diagnostics: DiagnosticRecord[] = [];
    for (const mutant of judged) {
      if (mutant.status === 'ignored' || mutant.evidence === 'prior-report') continue;
      const gap = mutant._cachedDiagnostic ??
        withEffects(targetedGap(mutant, observed[mutant.id]) ?? fullBuiltinGap(mutant, observed[mutant.id]), mutant) ??
        (mutant.status === 'survived' && mutant.targeted ? {
          kind: 'SURVIVED',
          site: mutant.id,
          location: mutant.location,
          rule: mutant.mutatorName ?? mutant.rule,
          ...(mutant.original !== undefined ? { expression: mutant.original } : {}),
          mutations: [{ rule: mutant.mutatorName ?? mutant.rule, edit: mutant.edit, replacement: mutant.replacement, evidence: mutant.evidence }],
        } : null);
      if (gap) diagnostics.push(gap);
      const sessionKey = mutant.sharedWith && runnableIds.has(mutant.sharedWith) ? mutant.sharedWith : mutant.id;
      if (ckpt && !cachedById.has(mutant.id) && !persistedSessionIds.has(sessionKey) &&
          (results.has(mutant.id) || (mutant.sharedWith && results.has(mutant.sharedWith)))) {
        ckpt.record(checkpointKeyForTrial(mutant), mutant, gap ?? undefined);
      }
    }

    const sessionTrials = summary.trials;
    if ((sessionTrials?.afterFailedTrialFailures ?? 0) > 0) {
      warnAfterFailedTrialFailureOnce(options, `${sessionTrials?.afterFailedTrialFailures} failure(s) in Playwright session`);
    }
    const unevaluatedCount = judged.filter((m) => m.status === 'unevaluated').length;
    const out = {
      ...report,
      baseline: { status: 'passed', tests: baseline.tests?.length ?? 0 },
      baselineSnapshot: baseline,
      baselineEvent: summary.baseEvent,
      evaluation: completed ? 'evaluated' : 'incomplete',
      ...(interrupted ? { interrupted: true, unevaluatedCount } : {}),
      ...(sessionFailure ? { sessionFailure } : {}),
      trials: sessionTrials,
      extras: events.filter(event => event.extra !== undefined),
      mutants: judged.map(({ targeted: _rule, fullDiagnostic: _fd, effects: _effects, _cachedDiagnostic: _cd, auditIgnoreReason: _air, ...mutant }) => mutant),
      diagnostics,
    };
    if (sampledPriorKeys.size) {
      Object.defineProperty(out, sampledPriorKeysSymbol, { value: sampledPriorKeys, enumerable: false, configurable: true });
    }
    return out;
  }, {
    exclude: options['copy-exclude'],
    include: options['copy-include'],
    onProgress: options.onProgress,
    onBeforeCleanup: () => {
      if (!liveSessionFinished && liveOutputPath) syncLiveCheckpoint(readJsonlEvents(liveOutputPath));
    },
  });
}
