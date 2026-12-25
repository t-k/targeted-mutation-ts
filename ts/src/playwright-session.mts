import childProcess, { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { comparisonRecordsToTrace, createEmptyBucket, drainSpoolDirectory, writeAtomicJson } from './playwright-bridge.mjs';
import { decideIsolatedTrial, decideWarmTrial, type ResetOutcome } from './playwright-confirm.mjs';
import {
  assessIsolatedPlaywrightPass,
  classifyIsolatedStartupFailure,
  controlFallbackWarning,
  playwrightSessionEndEvent,
  diffLocatorSnapshots,
  effectsFromPlaywrightRecords,
  expectTimeoutCapMs,
  extractPlaywrightTimeoutMs,
  formatPlaywrightTimeoutReason,
  indexPlaywrightBaseline,
  isExpectWait,
  isMaxFailuresNotice,
  isolatedTrialSelection,
  checkPlaywrightTestSelection,
  resolvePlaywrightTestTimeout,
  resolveTimedOutTestBudget,
  sampleWarmVerdicts,
  webServerStartAllowanceMs,
} from './playwright-plan.mjs';
import { loadPlaywrightRunner } from './playwright-config.mjs';
import { createPlaywrightConfigWrapper, exactTestFilters, playwrightCollectionReason, readPidStartSignature, readProcProcessTable, serverRuntimeFallback } from './playwright.mjs';
import { combinedTrialMs, createDeadlineGrant } from './session-deadline.mjs';
import { reachedTestsMs, runAfterFailedTrialHookAsync } from './standard-plan.mjs';
import { sameObservations } from './trace-buffer.mjs';
import { failedTests } from './vitest-reporter.mjs';
import type { ThresholdShift } from './value-threshold.mjs';

interface PlaywrightSessionMutant {
  id: string;
  active?: string;
  index?: number;
  shift?: ThresholdShift;
  parametric?: { file: string; at: number };
  sequenceIndex?: boolean;
  predictableFull?: boolean;
  effects?: boolean;
}

interface PlaywrightProjectEntry {
  name?: string;
  repeatEach?: number;
  dependencies?: unknown[];
  teardown?: unknown;
  metadata?: { tmtBrowser?: string; tmtConfigTimeoutMs?: number };
  use?: {
    browserName?: string;
    defaultBrowserType?: string;
    channel?: unknown;
    connectOptions?: unknown;
    launchOptions?: Record<string, unknown>;
  };
  project?: PlaywrightProjectEntry;
}

interface PlaywrightLoadedConfig {
  timeout?: number;
  globalTimeout?: number;
  repeatEach?: number;
  webServers?: unknown;
  config?: {
    timeout?: number;
    globalTimeout?: number;
    repeatEach?: number;
    metadata?: { tmtConfigTimeoutMs?: number };
  };
  projects?: PlaywrightProjectEntry[];
}

interface PlaywrightReporterError {
  message?: unknown;
  location?: { file?: string };
}

interface PlaywrightTestCase {
  id: string;
  title?: string;
  timeout?: number;
  location?: { file?: string };
  titlePath?: () => string[];
  outcome?: () => string;
  parent?: {
    title?: string;
    parent?: PlaywrightTestCase['parent'];
    project?: () => PlaywrightProjectEntry | undefined;
  };
}

interface PlaywrightTestResult {
  status?: string;
  duration?: number;
  workerIndex?: number;
  parallelIndex?: number;
  retry?: number;
  errors?: PlaywrightReporterError[];
}

interface PlaywrightTestStep {
  category?: string;
  title?: string;
  duration?: number;
}

interface PlaywrightCollectedTest {
  id: string;
  file: string;
  project: string;
  browser: string;
  name: string;
  status: string;
  duration: number;
  worker?: number;
  parallelIndex?: number;
  retry: number;
  failures: string[];
}

interface PlaywrightRecord {
  testId?: string;
  hitCount?: number;
  observed?: Record<string, { tests?: Record<string, unknown> }>;
  locatorSnapshot?: Record<string, unknown>;
  [key: string]: unknown;
}

interface PlaywrightAgreementEntry {
  agreeing: Set<string>;
  differing: Set<string>;
  unsure: Set<string>;
  outside: boolean;
  outsideUnsure: boolean;
  differ?: unknown;
  agree?: unknown;
  unknown?: unknown;
  realCopy?: boolean;
  nonArray?: boolean;
  nonPlain?: boolean;
  absorbed?: boolean;
  sameValueSkip?: boolean;
  valueDiffer?: boolean;
  sequence?: boolean;
  nonSequence?: boolean;
  threw?: boolean;
}

interface PlaywrightPlan {
  hits: number;
  hitLimit?: number;
  serverStatic?: boolean;
  staticActivation?: boolean;
  orderedTestIds: string[];
  perTestHits: Map<string, number>;
  [key: string]: unknown;
}

interface PlaywrightExtraEntry {
  file: string;
  at: number;
  shift: ThresholdShift;
}

interface PlaywrightRunnerInstance {
  initialize: (opts: { watchTestDirs: boolean }) => Promise<void>;
  loadConfig: () => Promise<PlaywrightLoadedConfig>;
  runGlobalSetup: (reporters: unknown[]) => Promise<{ status: string }>;
  runGlobalTeardown: () => Promise<{ status?: string } | undefined>;
  stopTests: () => Promise<void>;
  closeGracefully?: () => Promise<void>;
  runTests: (reporter: unknown, opts: Record<string, unknown>) => Promise<void>;
}

interface PlaywrightBrowserServer {
  process?: () => { pid?: number } | null;
  wsEndpoint: () => string;
  close: () => Promise<void>;
}

type PlaywrightTrialOutcome = {
  status: string;
  statusReason?: string;
  warmServer?: boolean;
  [key: string]: unknown;
};

const workerPreloadUrl = pathToFileURL(fileURLToPath(new URL('./playwright-worker-preload.mjs', import.meta.url))).href;

const input = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const {
  workspace,
  originalRoot,
  config,
  projects = [],
  tests = [],
  subjectFiles = [],
  pidsFile,
  output,
  temporary,
  awaitsExtras = false,
  deterministic = false,
  isolatedTrials = false,
  verifyTrials = 0,
  runTimeout = 60_000,
  baselineTimeout = runTimeout,
  afterFailedTrial,
  locatorHints = false,
  mutants = [],
  deadlineExtensionFile,
} = input;

// Grants the supervisor more time for work its estimate leaves out: managed server restarts and hooks as measured,
// and trials added after the estimate (derived edits, fresh runs after a warm attempt).
const grantDeadline = createDeadlineGrant(deadlineExtensionFile);

const record = (event: Record<string, unknown>) => appendFileSync(output, JSON.stringify(event) + '\n');
const shiftSwitches = new Map<string, string>(
  (mutants as PlaywrightSessionMutant[]).filter((mutant) => mutant.parametric).map((mutant) => [`${mutant.parametric!.file}:${mutant.parametric!.at}`, mutant.id]),
);

async function waitExtrasFromParent(): Promise<PlaywrightExtraEntry[]> {
  const path = resolve(temporary, 'extras.json');
  for (let waited = 0; waited < 600_000 && !existsSync(path); waited += 25) {
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as PlaywrightExtraEntry[];
  } catch {
    return [];
  }
}

function readRecordsFile(path: string): PlaywrightRecord[] {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, 'utf8').trim();
  if (!raw) return [];
  return raw.split('\n').filter(Boolean).map(line => JSON.parse(line) as PlaywrightRecord);
}

function formatTestName(testCase: PlaywrightTestCase): string {
  const parts = typeof testCase.titlePath === 'function' ? testCase.titlePath() : [];
  if (parts.length >= 4) return parts.slice(3).join(' > ');
  const titles: string[] = [];
  for (let cur: { title?: string; parent?: PlaywrightTestCase['parent'] } | undefined = testCase; cur && cur.parent && cur.parent.parent; cur = cur.parent) {
    if (cur.title && cur.parent.parent.parent) titles.unshift(cur.title);
    else if (cur === testCase && cur.title) titles.unshift(cur.title);
  }
  return titles.join(' > ') || testCase.title || '';
}

function inspectServerRuntime() {
  if (process.platform === 'linux') {
    const reason = serverRuntimeFallback(process.pid, readProcProcessTable('/proc'));
    if (reason !== 'server-process-inspection-unavailable') return reason;
  }
  const options = { encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024 } as const;
  const snapshot = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.Name)" }'], options)
    : spawnSync('ps', ['-Aww', '-o', 'pid=,ppid=,comm='], options);
  return serverRuntimeFallback(process.pid, snapshot.status === 0 ? snapshot.stdout : '');
}

function recordManagedPid(kind: string, pid: unknown): void {
  if (!pidsFile || !Number.isInteger(pid) || (pid as number) <= 1) return;
  try {
    const lstart = readPidStartSignature(pid as number);
    appendFileSync(pidsFile, JSON.stringify({ kind, pid, ...(lstart ? { lstart } : {}) }) + '\n', 'utf8');
  } catch {}
}

let exitStatus = 1;
let runner: PlaywrightRunnerInstance | null = null;
let browserServer: PlaywrightBrowserServer | null = null;
let cleaningUp = false;

async function cleanupResources() {
  if (cleaningUp) return;
  cleaningUp = true;
  if (runner) {
    await Promise.race([runner.stopTests().catch(() => {}), new Promise(r => setTimeout(r, 2_000))]);
    await Promise.race([runner.runGlobalTeardown().catch(() => {}), new Promise(r => setTimeout(r, 5_000))]);
    await Promise.race([runner.closeGracefully?.().catch?.(() => {}), new Promise(r => setTimeout(r, 2_000))]);
  }
  if (browserServer) {
    await Promise.race([browserServer.close().catch(() => {}), new Promise(r => setTimeout(r, 3_000))]);
  }
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => {
    void cleanupResources().catch(() => {}).finally(() => process.exit(124));
  });
}

async function runSession() {
  const trialFile = resolve(temporary, 'pw-trial.json');
  const stateFile = resolve(temporary, 'pw-state.json');
  const recordsFile = resolve(temporary, 'pw-records.jsonl');
  const spoolDir = resolve(temporary, 'pw-spool');
  const originsFile = resolve(temporary, 'pw-origins.json');
  const token = randomBytes(32).toString('hex');
  mkdirSync(spoolDir, { recursive: true });

  process.env.CI = 'true';
  process.env.TMT_WORKSPACE = workspace;
  process.env.TMT_PW_CONFIG = config ?? '';
  process.env.TMT_ORIGINAL = originalRoot ?? '';
  process.env.TMT_PW_TRIAL_FILE = trialFile;
  process.env.TMT_PW_STATE_FILE = stateFile;
  process.env.TMT_PW_RECORDS_FILE = recordsFile;
  process.env.TMT_PW_SPOOL_DIR = spoolDir;
  process.env.TMT_PW_ORIGINS_FILE = originsFile;
  if (pidsFile) process.env.TMT_PW_PIDS_FILE = pidsFile;
  process.env.TMT_PW_TOKEN = token;
  if (locatorHints) process.env.TMT_PW_LOCATOR_HINTS = '1';
  const baseNodeOptions = process.env.NODE_OPTIONS ?? '';
  if (!baseNodeOptions.includes(workerPreloadUrl)) {
    process.env.NODE_OPTIONS = `${baseNodeOptions} --import ${workerPreloadUrl}`.trim();
  }

  const bridgeEnv = {
    TMT_WORKSPACE: workspace,
    TMT_PW_STATE_FILE: stateFile,
    TMT_PW_SPOOL_DIR: spoolDir,
    ...(pidsFile ? { TMT_PW_PIDS_FILE: pidsFile } : {}),
    TMT_PW_TOKEN: token,
  };

  let wrapperPath: string;
  try {
    wrapperPath = createPlaywrightConfigWrapper(workspace, config, {
      injectServerPreload: true,
      originsFile,
      bridgeEnv,
    });
  } catch (configErr: unknown) {
    const message = configErr instanceof Error ? configErr.message : String(configErr);
    record({ baseline: { status: 'error', output: message, errors: [message] } });
    exitStatus = 0;
    return;
  }

  const { TestRunner: RunnerClass, library } = loadPlaywrightRunner(workspace, config);
  const TestRunner = RunnerClass as (new (config: Record<string, unknown>, opts: Record<string, unknown>) => PlaywrightRunnerInstance) | null;
  const playwrightLib = library as Record<string, { launchServer?: (opts: { headless: boolean }) => Promise<PlaywrightBrowserServer> }> | null;
  if (!TestRunner) {
    record({ unsupportedSession: 'playwright-runner-api-unavailable' });
    exitStatus = 0;
    return;
  }

  runner = new TestRunner(
    { resolvedConfigFile: wrapperPath, configDir: dirname(wrapperPath) },
    { workers: 1, retries: 0 },
  );
  await runner.initialize({ watchTestDirs: false });

  let loadedConfig: PlaywrightLoadedConfig;
  try {
    loadedConfig = await runner.loadConfig();
  } catch (loadErr: unknown) {
    const message = loadErr instanceof Error ? loadErr.message : String(loadErr);
    record({ baseline: { status: 'error', output: message, errors: [message] } });
    exitStatus = 0;
    return;
  }

  const origins = existsSync(originsFile) ? JSON.parse(readFileSync(originsFile, 'utf8')) : [];
  const projectBrowserMap = new Map<string, string>();
  const topConfigTimeout = loadedConfig.config?.metadata?.tmtConfigTimeoutMs ?? loadedConfig.config?.timeout ?? loadedConfig.timeout;
  const configuredProjects: PlaywrightProjectEntry[] = loadedConfig.projects ?? [];
  const matchesProjectFilter = (projectName: string, filter: unknown) => {
    const pattern = String(filter ?? '');
    if (!pattern.includes('*')) return String(projectName ?? '').toLowerCase() === pattern.toLowerCase();
    const regex = new RegExp('^' + pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
    return regex.test(String(projectName ?? ''));
  };
  const activeProjects = configuredProjects.filter((proj) =>
    !projects.length || projects.some((filter: unknown) => matchesProjectFilter(proj.project?.name ?? proj.name ?? '', filter)));
  if (projects.length) {
    const availableNames = configuredProjects.map((proj) => proj.project?.name ?? proj.name ?? '');
    const missingExact = projects.filter((filter: unknown) => !String(filter).includes('*') && !availableNames.some((name: string) => matchesProjectFilter(name, filter)));
    if (missingExact.length || !activeProjects.length) {
      const missing = missingExact.length ? missingExact : projects;
      const missingList = missing.map((name: unknown) => `"${name}"`).join(', ');
      const namedAvailable = availableNames.filter(Boolean);
      const availableList = namedAvailable.length ? namedAvailable.map((name: string) => `"${name}"`).join(', ') : '(default unnamed project)';
      const message = `Project(s) ${missingList} not found. Available projects: ${availableList}.`;
      record({ baseline: { status: 'error', output: message, errors: [message] } });
      exitStatus = 0;
      return;
    }
  }
  const topRepeatEach = Number(loadedConfig.config?.repeatEach ?? loadedConfig.repeatEach ?? 1);
  if (topRepeatEach > 1 || activeProjects.some((proj) => Number((proj.project ?? proj)?.repeatEach ?? 1) > 1)) {
    record({ unsupportedSession: 'repeat-each-configured' });
    exitStatus = 0;
    return;
  }
  for (const proj of loadedConfig.projects ?? []) {
    const pObj = proj.project ?? proj;
    const name = pObj.name ?? '';
    const bName = pObj.metadata?.tmtBrowser ?? pObj.use?.browserName ?? pObj.use?.defaultBrowserType ?? 'chromium';
    projectBrowserMap.set(name, bName);
  }

  const distinctBrowsers = new Set<string>(activeProjects.map((proj) => {
    const pObj = proj.project ?? proj;
    return pObj.metadata?.tmtBrowser ?? pObj.use?.browserName ?? pObj.use?.defaultBrowserType ?? 'chromium';
  }));
  const hasCustomLaunch = activeProjects.some((proj) => {
    const use = (proj.project ?? proj).use ?? {};
    return Boolean(use.channel || use.connectOptions || (use.launchOptions && Object.keys(use.launchOptions).length > 0));
  });
  let connectWsEndpoint: string | undefined;
  if (distinctBrowsers.size === 1 && !hasCustomLaunch) {
    const [singleBrowser] = [...distinctBrowsers];
    const launchServer = playwrightLib?.[singleBrowser]?.launchServer;
    if (['chromium', 'firefox', 'webkit'].includes(singleBrowser) && typeof launchServer === 'function') {
      try {
        browserServer = await launchServer({ headless: true });
        recordManagedPid('browserServer', browserServer.process?.()?.pid);
        connectWsEndpoint = browserServer.wsEndpoint();
      } catch {
        browserServer = null;
      }
    }
  }

  let stateSeq = 1;
  const setSessionMode = ({ phase, activeMutant, shift = 0, hitLimit }: { phase: string; activeMutant?: string; shift?: ThresholdShift; hitLimit?: number }) => {
    stateSeq++;
    writeAtomicJson(trialFile, { phase, activeMutant, shift, hitLimit, origins });
    writeAtomicJson(stateFile, { seq: stateSeq, phase, currentTestId: undefined, activeMutant, shift, hitLimit });
  };

  setSessionMode({ phase: 'boot' });

  const collectSetupReporter = () => {
    const setupErrors: string[] = [];
    const setupFileErrors: Array<{ file: string; message: string }> = [];
    let stdOutText = '';
    return {
      setupErrors,
      setupFileErrors,
      getOutput: () => stdOutText,
      reporter: {
        version: () => 'v2',
        printsToStdio: () => false,
        onStdOut: (chunk: unknown) => { if (stdOutText.length < 262_144) stdOutText += String(chunk); },
        onStdErr: (chunk: unknown) => { if (stdOutText.length < 262_144) stdOutText += String(chunk); },
        onError: (error: PlaywrightReporterError) => {
          const msg = String(error?.message ?? error);
          setupErrors.push(msg);
          if (error?.location?.file) {
            setupFileErrors.push({ file: relative(workspace, error.location.file), message: msg });
          }
        },
      },
    };
  };

  let serverRunning = false;
  const startManagedServer = async () => {
    const startedAt = Date.now();
    // Reserved before the start, not measured after it: a slow start must not run into the limit it would extend.
    const allowance = webServerStartAllowanceMs(loadedConfig.webServers);
    grantDeadline(allowance);
    try {
      return await startManagedServerOnce();
    } finally {
      // What the start took beyond the servers' own allowance (a global setup, for example).
      grantDeadline(Date.now() - startedAt - allowance);
    }
  };
  const startManagedServerOnce = async () => {
    const collector = collectSetupReporter();
    const mutableChildProcess = childProcess as { spawn: (...args: unknown[]) => ReturnType<typeof childProcess.spawn> };
    const origSpawn = mutableChildProcess.spawn;
    mutableChildProcess.spawn = function trackedSpawn(this: unknown, ...args: unknown[]) {
      const child = origSpawn.apply(this, args);
      if (child?.pid) recordManagedPid('webServerSpawn', child.pid);
      return child;
    };
    let res: { status: string };
    try {
      res = await runner!.runGlobalSetup([collector.reporter]);
    } finally {
      mutableChildProcess.spawn = origSpawn;
    }
    serverRunning = res.status === 'passed';
    return { status: res.status, errors: collector.setupErrors, fileErrors: collector.setupFileErrors, output: collector.getOutput() };
  };

  const stopManagedServer = async () => {
    if (!serverRunning) return true;
    const stoppingAt = Date.now();
    try {
      const res = await runner!.runGlobalTeardown();
      if (res?.status && res.status !== 'passed') return false;
      serverRunning = false;
      return true;
    } catch {
      return false;
    } finally {
      grantDeadline(Date.now() - stoppingAt);
    }
  };

  const setupStarted = performance.now();
  const initialSetup = await startManagedServer();
  if (Array.isArray(loadedConfig.webServers) && loadedConfig.webServers.length) {
    record({ serverStartupMs: Math.max(0, Math.round(performance.now() - setupStarted)) });
  }
  if (initialSetup.status !== 'passed') {
    const message = initialSetup.errors[0] ?? 'Playwright webServer / globalSetup failed to start';
    record({
      baseline: {
        status: 'error',
        errors: initialSetup.errors.length ? initialSetup.errors : [message],
        ...(initialSetup.fileErrors.length ? { fileErrors: initialSetup.fileErrors } : {}),
        output: initialSetup.output || message,
      },
    });
    exitStatus = 0;
    return;
  }

  const initialLocations = exactTestFilters(workspace, tests);

  // The longest wait for an assertion in the unmodified suite. Undefined until one was seen.
  let longestExpectMs: number | undefined;
  // Warm trials and their control runs wait less for an assertion and record no artifacts. Isolated runs and the
  // baseline keep the project's own settings: they are what the shortened runs are checked against.
  const shortcutsEnabled = process.env.TMT_PLAYWRIGHT_TRIAL_SHORTCUTS !== '0';
  const warmRunEnvironment = (): Record<string, string> => {
    if (!shortcutsEnabled) return {};
    const cap = expectTimeoutCapMs(longestExpectMs);
    return { TMT_PW_ARTIFACTS_OFF: '1', ...(cap === undefined ? {} : { TMT_PW_EXPECT_TIMEOUT_CAP_MS: String(cap) }) };
  };

  const executePass = async ({ phase, activeMutant, shift = 0, hitLimit, testIds, locations, maxFailures, timeoutMs = runTimeout, warm = false }: {
    phase: string;
    activeMutant?: string;
    shift?: ThresholdShift;
    hitLimit?: number;
    testIds?: string[];
    locations?: string[];
    maxFailures?: number;
    timeoutMs?: number;
    warm?: boolean;
  }) => {
    rmSync(recordsFile, { force: true });
    setSessionMode({ phase, activeMutant, shift, hitLimit });

    const collectedTests: PlaywrightCollectedTest[] = [];
    const errors: string[] = [];
    const fileErrors: Array<{ file: string; message: string }> = [];
    let stdioLog = '';
    let timedOut = false;
    let trialTimedOut = false;
    let testTimedOut = false;
    let timedOutTest: string | null = null;
    let timedOutTestTimeoutMs: number | null = null;
    let timedOutProjectConfigTimeoutMs: number | undefined = undefined;
    let unstable = false;
    let endStatus = 'passed';
    const passStartedAt = Date.now();
    let startedTests = 0;
    let activeTest: string | null = null;

    const reporter = {
      version: () => 'v2',
      printsToStdio: () => false,
      onStdOut(chunk: unknown) {
        if (stdioLog.length < 262_144) stdioLog += String(chunk);
      },
      onStdErr(chunk: unknown) {
        if (stdioLog.length < 262_144) stdioLog += String(chunk);
      },
      onError(error: PlaywrightReporterError) {
        const msg = String(error?.message ?? error);
        if (isMaxFailuresNotice(msg)) return;
        errors.push(msg);
        if (error?.location?.file) {
          fileErrors.push({ file: relative(workspace, error.location.file), message: msg });
        }
      },
      onTestBegin(testCase: PlaywrightTestCase) {
        startedTests++;
        activeTest = formatTestName(testCase);
      },
      onStepEnd(_testCase: PlaywrightTestCase, _result: PlaywrightTestResult, step: PlaywrightTestStep) {
        if (phase === 'baseline' && isExpectWait(step)) longestExpectMs = Math.max(longestExpectMs ?? 0, step.duration!);
      },
      onTestEnd(testCase: PlaywrightTestCase, result: PlaywrightTestResult) {
        activeTest = null;
        const outcome = typeof testCase.outcome === 'function' ? testCase.outcome() : undefined;
        const rawStatus = result?.status;
        if (rawStatus === 'timedOut') {
          timedOut = true;
          if (!testTimedOut) {
            testTimedOut = true;
            timedOutTest = formatTestName(testCase);
            const reportedMs = extractPlaywrightTimeoutMs(result?.errors);
            const tTimeout = reportedMs ?? Number(testCase?.timeout);
            if (Number.isFinite(tTimeout) && tTimeout > 0) timedOutTestTimeoutMs = tTimeout;
            const projObj = testCase.parent?.project?.();
            timedOutProjectConfigTimeoutMs = projObj?.metadata?.tmtConfigTimeoutMs ?? topConfigTimeout;
          }
        }
        if (outcome === 'flaky' || rawStatus === 'interrupted') unstable = true;
        const status = outcome === 'flaky' ? 'unstable'
          : (outcome === 'skipped' || rawStatus === 'skipped') ? 'skipped'
            : (outcome === 'expected' || rawStatus === 'passed') ? 'passed'
              : 'failed';
        const projectName = testCase.parent?.project?.()?.name ?? '';
        const relFile = testCase.location?.file ? relative(workspace, testCase.location.file) : '';
        collectedTests.push({
          id: testCase.id,
          file: relFile,
          project: projectName,
          browser: projectBrowserMap.get(projectName) ?? 'chromium',
          name: formatTestName(testCase),
          status,
          duration: result?.duration ?? 0,
          worker: result?.workerIndex,
          parallelIndex: result?.parallelIndex,
          retry: result?.retry ?? 0,
          failures: (result?.errors ?? []).map((err) => String(err?.message ?? err)),
        });
      },
      onEnd(result: { status?: string } | undefined) {
        endStatus = result?.status ?? 'passed';
        if (endStatus === 'timedout') timedOut = true;
      },
    };

    const timeoutPlan = resolvePlaywrightTestTimeout(loadedConfig, activeProjects, timeoutMs);
    const trialCeilingMs = Math.max(500, timeoutMs - 2_000);
    // Read by the config wrapper, which Playwright evaluates again for every run and in every worker.
    const passEnvironment = { TMT_PW_TEST_TIMEOUT_CAP_MS: String(trialCeilingMs), ...(warm ? warmRunEnvironment() : {}) };
    const previousEnvironment = Object.keys(passEnvironment).map(name => [name, process.env[name]] as const);
    Object.assign(process.env, passEnvironment);
    let watchTimer: ReturnType<typeof setTimeout> | null = null;
    const deadlineFired = new Promise(resolveTimeout => {
      watchTimer = setTimeout(async () => {
        timedOut = true;
        trialTimedOut = true;
        await runner!.stopTests().catch(() => {});
        resolveTimeout('timedout');
      }, timeoutMs);
    });

    try {
      await Promise.race([
        runner!.runTests(reporter, {
          locations: locations?.length ? locations : undefined,
          projects: projects.length ? projects : undefined,
          testIds: testIds?.length ? testIds : undefined,
          workers: 1,
          maxFailures,
          disableConfigReporters: true,
          failOnLoadErrors: true,
          ...(connectWsEndpoint ? { connectWsEndpoint } : {}),
        }),
        deadlineFired,
      ]);
    } finally {
      if (watchTimer !== null) clearTimeout(watchTimer);
      for (const [name, value] of previousEnvironment) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }

    const records = readRecordsFile(recordsFile);
    const totalHits = records.reduce((sum, item) => sum + Number(item.hitCount ?? 0), 0);
    const failed = collectedTests.some(t => t.status === 'failed');
    const anyPassed = collectedTests.some(t => t.status === 'passed');
    const files = [...new Set(collectedTests.map(t => t.file).filter(Boolean))].sort();

    const status = timedOut
      ? 'timeout'
      : (errors.length || !collectedTests.length)
        ? 'error'
        : unstable
          ? 'unstable'
          : (!failed && anyPassed && endStatus === 'passed')
            ? 'passed'
            : failed
              ? 'failed'
              : 'error';

    const testMs = Date.now() - passStartedAt;
    const timeoutSource = !timedOut
      ? undefined
      : trialTimedOut
        ? 'trial'
        : testTimedOut
          ? 'test'
          : 'global';
    const testBudget = (timeoutSource === 'test' || (timeoutSource === 'trial' && testTimedOut))
      ? resolveTimedOutTestBudget({
        timedOutTestTimeoutMs,
        projectConfigTimeoutMs: timedOutProjectConfigTimeoutMs,
        trialCeilingMs,
        timeoutPlan,
      })
      : {
        testTimeoutMs: timeoutPlan.effectiveTestTimeoutMs,
        ...(timeoutPlan.configTimeoutMs !== undefined ? { configTestTimeoutMs: timeoutPlan.configTimeoutMs } : {}),
        ...(timeoutPlan.cappedFromConfig ? { testTimeoutCapped: true } : {}),
      };
    const rawGlobalTimeout = Number(loadedConfig?.config?.globalTimeout ?? loadedConfig?.globalTimeout);
    const globalTimeoutMs = timeoutSource === 'global' && Number.isFinite(rawGlobalTimeout) && rawGlobalTimeout > 0
      ? rawGlobalTimeout
      : undefined;
    const timing = {
      testMs,
      startedTests,
      completedTests: collectedTests.length,
      ...(timeoutSource ? { timeoutSource } : {}),
      ...(timeoutSource === 'trial' && testTimedOut ? { afterTestTimeout: true } : {}),
      ...testBudget,
      ...(globalTimeoutMs !== undefined ? { globalTimeoutMs } : {}),
      ...(timedOutTest ? { timedOutTest } : {}),
      ...(activeTest ? { activeTest } : {}),
    };
    return {
      status,
      ...(timedOut ? { statusReason: formatPlaywrightTimeoutReason(timeoutMs, timing) } : {}),
      timedOut,
      timing,
      unstable,
      tests: collectedTests,
      files,
      errors,
      fileErrors,
      output: stdioLog,
      records,
      totalHits,
    };
  };

  // A Node launcher can answer harvest requests while a separate runtime renders the page.
  const checkRuntime = () => {
    const reason = inspectServerRuntime();
    if (reason === 'server-process-inspection-unavailable' && !(Array.isArray(loadedConfig.webServers) && loadedConfig.webServers.length)) return false;
    if (!reason) return false;
    record({ unsupportedSession: reason });
    exitStatus = 0;
    return true;
  };
  if (checkRuntime()) return;
  const baselineStartedAt = Date.now();
  const baselinePass = await executePass({
    phase: 'baseline',
    locations: initialLocations,
    timeoutMs: baselineTimeout,
  });
  const baselineElapsed = Date.now() - baselineStartedAt;

  if (baselinePass.status !== 'passed') {
    record({
      baseline: {
        status: baselinePass.status,
        elapsedMs: baselineElapsed,
        ...(baselinePass.status === 'timeout' ? {
          timeoutSeconds: Math.round(baselineTimeout / 1000),
          statusReason: baselinePass.statusReason,
          startedTests: baselinePass.timing.startedTests,
        } : {}),
        ...(baselinePass.files.length ? { files: baselinePass.files } : {}),
        ...(baselinePass.fileErrors.length ? { fileErrors: baselinePass.fileErrors } : {}),
        ...(baselinePass.status === 'error' && !baselinePass.errors.length
          ? { statusReason: playwrightCollectionReason(baselinePass.tests) } : {}),
        errors: baselinePass.errors,
        output: baselinePass.output || baselinePass.tests.flatMap(t => t.failures).join('\n'),
        failedTests: failedTests(baselinePass),
      },
    });
    exitStatus = 0;
    return;
  }

  if (tests.length) {
    const selection = checkPlaywrightTestSelection({
      expectedFiles: [...new Set<string>(tests.map((f: string) => relative(workspace, resolve(workspace, f))))],
      tests: baselinePass.tests,
      projects: configuredProjects.map((proj) => {
        const pObj = proj.project ?? proj;
        return { name: pObj.name ?? '', dependencies: pObj.dependencies ?? [], teardown: pObj.teardown };
      }),
    });
    if (!selection.ok) {
      const msg = selection.message;
      record({ baseline: { status: 'error', files: baselinePass.files, errors: [msg], output: msg } });
      exitStatus = 0;
      return;
    }
  }

  const passedTests = new Map<string, PlaywrightCollectedTest>(baselinePass.tests.filter(t => t.status === 'passed').map(t => [t.id, t]));
  const timingByTest = new Map<string, number>(baselinePass.tests.map(t => [t.id, t.duration ?? 0]));
  const indexed = indexPlaywrightBaseline(baselinePass.records, passedTests, [], timingByTest);

  // Some adapters launch the renderer lazily on the first request.
  if (checkRuntime()) return;

  // Soundness gate: every passed test must have a corresponding worker harvest record, and if `webServer` is NOT
  // a cooperating Node server (`!indexed.serverCooperating`), then EVERY instrumented subject file must have been
  // observed loading in the browser; otherwise server-side code could execute unobserved and be misclassified as `unreached`.
  if ([...passedTests.keys()].some(id => !indexed.recordedTestIds.has(id))) {
    record({ unsupportedSession: 'missing-test-records' });
    exitStatus = 0;
    return;
  }
  if (!indexed.anySwitchActivity && mutants.length > 0) {
    record({ unsupportedSession: 'no-runtime-switch-observations' });
    exitStatus = 0;
    return;
  }
  if (!indexed.serverCooperating && subjectFiles.some((file: string) => !indexed.loadedFiles.has(file))) {
    record({ unsupportedSession: 'non-cooperating-server-with-unloaded-files' });
    exitStatus = 0;
    return;
  }

  const serverStaticComparisonKeys: string[] = [];
  for (const [cmpKey, switchId] of shiftSwitches) {
    if (indexed.planMutant(switchId).serverStatic) serverStaticComparisonKeys.push(cmpKey);
  }

  let deterministicStable: boolean | undefined;
  let deterministicCoverageByKey: Record<string, Record<string, number>> | undefined;
  let replayIndexed: ReturnType<typeof indexPlaywrightBaseline> | null = null;
  if (deterministic) {
    const replayPass = await executePass({
      phase: 'baseline',
      locations: initialLocations,
      timeoutMs: baselineTimeout,
    });
    if (replayPass.status === 'passed') {
      replayIndexed = indexPlaywrightBaseline(replayPass.records, passedTests, [], timingByTest);
      const t1 = comparisonRecordsToTrace(indexed.normalized, passedTests, []);
      const t2 = comparisonRecordsToTrace(replayIndexed.normalized, passedTests, []);
      const observationRows = (rows: typeof t1.rows) => rows.filter(row => !('loadedFiles' in row));
      deterministicStable = JSON.stringify(indexed.normalized.map(r => r.comparisons)) ===
        JSON.stringify(replayIndexed.normalized.map(r => r.comparisons)) && sameObservations(observationRows(t1.rows), observationRows(t2.rows));
      if (deterministicStable) {
        // Record independent `__tmtCover` per-test switch hits from the 2nd replay pass for `matchesFocusedCoverage`.
        deterministicCoverageByKey = {};
        for (const [cmpKey, switchId] of shiftSwitches) {
          const replayPlan = replayIndexed.planMutant(switchId);
          if (replayPlan.serverStatic || replayPlan.staticActivation) continue;
          const byTestIdentity: Record<string, number> = {};
          for (const [tId, cnt] of replayPlan.perTestHits) {
            const tObj = passedTests.get(tId);
            if (tObj) byTestIdentity[JSON.stringify([tObj.project, tObj.file, tObj.id])] = cnt;
          }
          deterministicCoverageByKey[cmpKey] = byTestIdentity;
        }
      }
    } else {
      deterministicStable = false;
    }
  }

  if (indexed.agreement.size) {
    const named = (ids: Iterable<string>) => [...ids]
      .map(id => passedTests.get(id))
      .filter((t): t is PlaywrightCollectedTest => Boolean(t))
      .map(({ id, project, file, name }) => ({ id, project, file, name }));
    record({
      observed: Object.fromEntries([...indexed.agreement].map(([id, seen]: [string, PlaywrightAgreementEntry]) => [id, {
        agreeing: seen.agreeing.size,
        differing: named(seen.differing),
        unsure: named(seen.unsure),
        outside: seen.outside,
        outsideUnsure: seen.outsideUnsure,
        differ: seen.differ,
        agree: seen.agree,
        unknown: seen.unknown,
        ...(seen.realCopy ? { realCopy: true } : {}),
        ...(seen.nonArray ? { nonArray: true } : {}),
        ...(seen.nonPlain ? { nonPlain: true } : {}),
        ...(seen.absorbed ? { absorbed: true } : {}),
        ...(seen.sameValueSkip ? { sameValueSkip: true } : {}),
        ...(seen.valueDiffer ? { valueDiffer: true } : {}),
      }])),
    });
  }

  record({
    baseline: {
      status: 'passed',
      tests: baselinePass.tests,
      elapsedMs: baselineElapsed,
    },
    comparisonRecords: indexed.normalized.map(r => ({
      comparisons: r.comparisons,
      loadedComparisons: r.loadedComparisons,
      loadedFiles: r.loadedFiles,
    })),
    runtimeComparisonKeys: [...shiftSwitches.keys()],
    runtimeSwitchFiles: subjectFiles,
    ...(serverStaticComparisonKeys.length ? { serverStaticComparisonKeys } : {}),
    ...(deterministicStable !== undefined ? { deterministicStable } : {}),
    ...(deterministicCoverageByKey ? { deterministicCoverageByKey } : {}),
  });

  const sumObservedByTest = (normRecords: PlaywrightRecord[], mutantId: string) => {
    const map = new Map<string, [number, number, number]>();
    for (const rec of normRecords) {
      const byTest = rec.observed?.[mutantId]?.tests;
      if (!byTest) continue;
      for (const [testId, tuple] of Object.entries(byTest)) {
        const t = tuple as unknown[];
        const cur = map.get(testId) ?? [0, 0, 0];
        cur[0] += Number(t?.[0] ?? 0);
        cur[1] += Number(t?.[1] ?? 0);
        cur[2] += Number(t?.[2] ?? 0);
        map.set(testId, cur);
      }
    }
    return map;
  };
  const canPredictFullSurvivor = (mutantId: string, plan: PlaywrightPlan, seen: PlaywrightAgreementEntry | undefined) => {
    if (!deterministic || !deterministicStable || !replayIndexed) return false;
    if (plan.serverStatic || plan.staticActivation || !plan.perTestHits?.size) return false;
    if (!seen || !seen.agreeing.size || seen.differing.size || seen.unsure.size || seen.outside || seen.outsideUnsure) return false;
    const replayPlan = replayIndexed.planMutant(mutantId);
    if (replayPlan.serverStatic || replayPlan.staticActivation || replayPlan.perTestHits.size !== plan.perTestHits.size) return false;
    const obs1 = sumObservedByTest(indexed.normalized, mutantId);
    const obs2 = sumObservedByTest(replayIndexed.normalized, mutantId);
    if (obs1.size !== plan.perTestHits.size || obs2.size !== plan.perTestHits.size) return false;
    for (const [testId, expectedHits] of plan.perTestHits) {
      if (!passedTests.has(testId) || expectedHits <= 0) return false;
      if (replayPlan.perTestHits.get(testId) !== expectedHits) return false;
      const t1 = obs1.get(testId);
      const t2 = obs2.get(testId);
      if (!t1 || !t2) return false;
      if (t1[0] !== expectedHits || t1[1] !== 0 || t1[2] !== 0) return false;
      if (t2[0] !== expectedHits || t2[1] !== 0 || t2[2] !== 0) return false;
    }
    return true;
  };

  const reachedTestsForPlan = (plan: PlaywrightPlan) => {
    const ids: string[] = plan.orderedTestIds ?? [];
    return ids
      .map(testId => passedTests.get(testId))
      .filter((t): t is PlaywrightCollectedTest => Boolean(t))
      .map(({ id, project, file, name }) => ({ id, project, file, name }));
  };

  const trialsStartedAt = Date.now();
  record({ trialsStartedAt });
  let completedCount = 0;
  const pending: Array<{ mutant: PlaywrightSessionMutant; plan: PlaywrightPlan }> = [];
  for (const mutant of (mutants as PlaywrightSessionMutant[]).filter((candidate) => !candidate.parametric)) {
    const { id } = mutant;
    const plan = indexed.planMutant(id);
    if (!plan.hits && !plan.serverStatic) {
      record({ id, status: 'unreached', evidence: 'coverage' });
      completedCount++;
      continue;
    }
    const seen = indexed.agreement.get(id);
    if (mutant.sequenceIndex && seen && !seen.sequence && seen.nonSequence && !seen.threw && !seen.differing.size && !seen.outside) {
      record({
        id,
        status: 'ignored',
        statusReason: 'No test passes a sequence (array, string, or typed array) to this index expression',
      });
      completedCount++;
      continue;
    }
    if (mutant.predictableFull && canPredictFullSurvivor(id, plan, seen)) {
      const reachedTests = reachedTestsForPlan(plan);
      record({ id, status: 'survived', evidence: 'predicted', ...(reachedTests.length ? { reachedTests } : {}) });
      completedCount++;
      continue;
    }
    pending.push({ mutant, plan });
  }
  // For the parent's estimate. An edit the server ran while it started needs a server restart and counts as a whole
  // baseline; an isolated trial starts Playwright again, which the test durations leave out.
  const warm = pending.filter(({ plan }) => !plan.serverStatic);
  const suiteMs = [...timingByTest.values()].reduce((sum, ms) => sum + ms, 0);
  const fixedMs = Math.max(0, baselineElapsed - suiteMs);
  const staticMs = (pending.length - warm.length) * baselineElapsed;
  const warmReachedMs = isolatedTrials ? undefined :
    reachedTestsMs(warm.map(({ plan }) => ({ covered: plan.orderedTestIds, everyTest: plan.staticActivation })), timingByTest);
  const reachedMs = warmReachedMs === undefined ? undefined : staticMs + warmReachedMs;
  record({ plan: { baselineSettled: completedCount, pendingTrials: pending.length, ...(reachedMs === undefined ? {} : { reachedMs, warmReachedMs, staticMs, fixedMs, warmCount: warm.length }) } });

  let serverRestarts = 0;
  let unavailableReason = 'worker-stopped';
  const MAX_SERVER_RESTARTS = 4;
  const totals: {
    inWorker: number;
    isolated: number;
    sampled: number;
    mismatches: Array<{ id: string; worker: unknown; fresh: unknown }>;
    fallbackReasons: Record<string, number>;
    afterFailedTrialRuns: number;
    afterFailedTrialFailures: number;
  } = { inWorker: 0, isolated: 0, sampled: 0, mismatches: [], fallbackReasons: Object.create(null), afterFailedTrialRuns: 0, afterFailedTrialFailures: 0 };

  const invokeAfterFailedTrial = async (reason: string, mutantId: string): Promise<ResetOutcome> => {
    if (!afterFailedTrial) return { ran: false, ok: true };
    const hookStartedAt = Date.now();
    const res = await runAfterFailedTrialHookAsync(afterFailedTrial, {
      cwd: originalRoot || workspace,
      reason,
      mutantId,
      workspace,
      originalRoot,
      timeoutMs: runTimeout,
    }) as { ran?: boolean; status?: number | null; error?: unknown };
    grantDeadline(Date.now() - hookStartedAt);
    if (res.ran) {
      totals.afterFailedTrialRuns++;
      const ok = res.status === 0 && !res.error;
      if (!ok) totals.afterFailedTrialFailures++;
      return { ran: true, ok };
    }
    return { ran: false, ok: true };
  };

  // Managed-server breakdowns of isolated trials, for `playwrightSessionEndEvent`.
  const serverBreakdowns: Array<{ id: string; outcome: PlaywrightTrialOutcome }> = [];
  const noteRunnerBreakdown = (mutant: PlaywrightSessionMutant, outcome: PlaywrightTrialOutcome) => {
    if (outcome.status === 'error') serverBreakdowns.push({ id: mutant.id, outcome });
    return outcome;
  };
  const testFilters = (testIds: string[]) =>
    exactTestFilters(workspace, testIds.map(id => passedTests.get(id)?.file).filter((f): f is string => Boolean(f)));

  // The tests that decided an isolated kill, on a freshly booted webServer without the edit.
  const runIsolatedControl = async (testIds: string[]): Promise<{ ok: boolean; reason?: string }> => {
    if (!await stopManagedServer()) return { ok: false, reason: 'the webServer did not stop, so the tests could not run without the edit' };
    drainSpoolDirectory(spoolDir, createEmptyBucket());
    setSessionMode({ phase: 'control' });
    const started = await startManagedServer();
    if (started.status !== 'passed') return { ok: false, reason: 'the webServer did not start without the edit either' };
    // The server itself did not start with the edit: that it starts without the edit is the whole check.
    if (!testIds.length) return { ok: true };
    grantDeadline(runTimeout);
    const pass = await executePass({ phase: 'control', testIds, locations: testFilters(testIds), maxFailures: 1 });
    const passed = new Set(pass.tests.filter(t => t.status === 'passed').map(t => t.id));
    return { ok: pass.status === 'passed' && testIds.every(id => passed.has(id)) };
  };

  const runIsolatedTrial = async (mutant: PlaywrightSessionMutant, plan: PlaywrightPlan, fallbackReason?: string): Promise<PlaywrightTrialOutcome> => {
    totals.isolated++;
    if (fallbackReason) {
      totals.fallbackReasons[fallbackReason] = (totals.fallbackReasons[fallbackReason] ?? 0) + 1;
    }
    let runs = 0;
    return decideIsolatedTrial({
      runTrial: () => {
        if (runs++ > 0) grantDeadline(runTimeout);
        return runIsolatedOnce(mutant, plan, fallbackReason);
      },
      runControl: runIsolatedControl,
      reset: reason => invokeAfterFailedTrial(reason, mutant.id),
    });
  };

  // One run with a freshly booted webServer (activating the mutant BEFORE webServer boot so `serverStatic` bindings
  // evaluate with the mutant active) and full worker preload + inventory verification.
  const runIsolatedOnce = async (mutant: PlaywrightSessionMutant, plan: PlaywrightPlan, fallbackReason?: string): Promise<{
    outcome: PlaywrightTrialOutcome;
    ranTestIds: string[];
    reset: ResetOutcome;
  }> => {
    let reset: ResetOutcome = { ran: false, ok: true };
    const activeId = mutant.active ?? mutant.id;
    const stopStartedAt = Date.now();
    const stopped = await stopManagedServer();
    const serverStopMs = Date.now() - stopStartedAt;
    if (!stopped) {
      const outcome = noteRunnerBreakdown(mutant, {
        status: 'error',
        statusReason: 'Playwright webServer failed to stop cleanly before isolated trial',
        ...(fallbackReason ? { fallback: fallbackReason } : {}),
      });
      return { outcome, ranTestIds: [], reset };
    }

    drainSpoolDirectory(spoolDir, createEmptyBucket());
    setSessionMode({
      phase: 'trial',
      activeMutant: activeId,
      shift: mutant.shift ?? 0,
      hitLimit: plan.hitLimit,
    });

    const startStartedAt = Date.now();
    const started = await startManagedServer();
    const serverStartMs = Date.now() - startStartedAt;
    if (started.status !== 'passed') {
      const startupBucket = createEmptyBucket();
      drainSpoolDirectory(spoolDir, startupBucket);
      reset = await invokeAfterFailedTrial('startup-failed', mutant.id);
      const outcome = noteRunnerBreakdown(mutant, classifyIsolatedStartupFailure({
        plan,
        started,
        startupHitCount: startupBucket.hitCount,
        passedTests,
        fallbackReason,
        serverStartMs,
      }));
      return { outcome, ranTestIds: [], reset };
    }

    const { expectedTestIds, locations: targetLocations, testIds: isolatedTestIds } =
      isolatedTrialSelection(plan, passedTests, initialLocations, files => exactTestFilters(workspace, files));

    const isoPass = await executePass({
      phase: 'trial',
      activeMutant: activeId,
      shift: mutant.shift ?? 0,
      hitLimit: plan.hitLimit,
      testIds: isolatedTestIds,
      locations: targetLocations,
      maxFailures: 1,
      timeoutMs: runTimeout,
    });

    const cleanupStartedAt = Date.now();
    const stoppedAfterTrial = await stopManagedServer();
    const cleanupMs = Date.now() - cleanupStartedAt;

    if (isoPass.status !== 'passed') {
      reset = await invokeAfterFailedTrial(isoPass.status, mutant.id);
    }
    const ranTestIds = isoPass.tests.filter(t => t.status !== 'skipped' && passedTests.has(t.id)).map(t => t.id);

    const enrichedIsoPass = isoPass.timedOut
      ? {
        ...isoPass,
        statusReason: formatPlaywrightTimeoutReason(runTimeout, {
          ...(isoPass.timing ?? {}),
          serverStopMs,
          serverStartMs,
          cleanupMs,
        }),
      }
      : isoPass;

    const assessed = assessIsolatedPlaywrightPass({
      isoPass: enrichedIsoPass,
      plan,
      expectedTestIds,
      passedTests,
      activeId,
    });

    // A kill is still checked against a run without the edit. Any other reading of a trial whose server then did not stop is not
    // trusted: the server may have been in that state while the tests ran.
    if (!stoppedAfterTrial) {
      const breakdown = {
        status: 'error',
        statusReason: 'Playwright webServer failed to stop cleanly after isolated trial',
        ...(fallbackReason ? { fallback: fallbackReason } : {}),
      };
      noteRunnerBreakdown(mutant, breakdown);
      // The session is reported as broken down whatever becomes of the kill.
      if (assessed.status !== 'killed') return { outcome: breakdown, ranTestIds, reset };
    }

    let effectsObj = {};
    if (mutant.effects && assessed.status === 'survived' && isoPass.records.length) {
      effectsObj = {
        effects: effectsFromPlaywrightRecords(indexed.reach, isoPass.records, expectedTestIds, passedTests),
      };
    }
    let uiDiffsObj = {};
    if (locatorHints && assessed.status === 'survived') {
      const baseSnap = {};
      for (const rec of baselinePass.records ?? []) {
        if (rec?.locatorSnapshot && rec.testId && expectedTestIds.includes(rec.testId)) {
          Object.assign(baseSnap, rec.locatorSnapshot);
        }
      }
      const trialSnap = {};
      for (const rec of isoPass.records ?? []) {
        if (rec?.locatorSnapshot) Object.assign(trialSnap, rec.locatorSnapshot);
      }
      const uiDiffs = diffLocatorSnapshots(baseSnap, trialSnap);
      if (uiDiffs.length) uiDiffsObj = { uiDiffs };
    }
    const reachedTests = reachedTestsForPlan(plan);
    const outcome = {
      ...assessed,
      ...effectsObj,
      ...uiDiffsObj,
      ...(reachedTests.length ? { reachedTests } : {}),
      ...(fallbackReason ? { fallback: fallbackReason } : {}),
    };
    return { outcome, ranTestIds, reset };
  };

  const warnOnFallback = controlFallbackWarning();
  const decideList = async (items: Array<{ mutant: PlaywrightSessionMutant; plan: PlaywrightPlan }>, emitResult: (mutant: PlaywrightSessionMutant, result: PlaywrightTrialOutcome) => void) => {
    const warmSettledMap = new Map<string, PlaywrightTrialOutcome>();
    const warmDurations = new Map<string, number>();
    const alreadyEmitted = new Set<string>();
    const fallbackQueue: Array<{ mutant: PlaywrightSessionMutant; plan: PlaywrightPlan; reason: string }> = [];

    if (!isolatedTrials && serverRestarts <= MAX_SERVER_RESTARTS) {
      if (!serverRunning) {
        setSessionMode({ phase: 'control' });
        const restarted = await startManagedServer();
        if (restarted.status !== 'passed') serverRestarts = MAX_SERVER_RESTARTS + 1;
      }
    }

    if (!isolatedTrials && serverRunning && serverRestarts <= MAX_SERVER_RESTARTS) {
      for (const item of items) {
        const { mutant, plan } = item;
        if (plan.serverStatic || !plan.orderedTestIds.length || !serverRunning || serverRestarts > MAX_SERVER_RESTARTS) {
          warnOnFallback(undefined);
          fallbackQueue.push({ ...item, reason: plan.serverStatic ? 'server-static' : unavailableReason });
          continue;
        }
        const activeId = mutant.active ?? mutant.id;
        const warmStarted = performance.now();
        // The estimate covers one trial and one control run per edit; a hook can ask for one more of each.
        const runs = { trial: 0, control: 0 };
        const grantRepeat = (kind: 'trial' | 'control') => { if (runs[kind]++ > 0) grantDeadline(runTimeout); };
        const { decision: classified, trialPass, executedTestIds } = await decideWarmTrial({
          activeId,
          plan,
          passedTests,
          runTrial: () => {
            grantRepeat('trial');
            return executePass({
              phase: 'trial',
              activeMutant: activeId,
              shift: mutant.shift ?? 0,
              hitLimit: plan.hitLimit,
              testIds: plan.orderedTestIds,
              locations: testFilters(plan.orderedTestIds),
              maxFailures: 1,
              warm: true,
            });
          },
          runControl: testIds => {
            grantRepeat('control');
            return executePass({ phase: 'control', testIds, locations: testFilters(testIds), maxFailures: 1, warm: true });
          },
          reset: reason => invokeAfterFailedTrial(reason, mutant.id),
        });

        if (warnOnFallback(classified.verdict === 'settled' ? undefined : classified.reason)) {
          record({ controlFallback: true });
        }
        if (classified.verdict === 'settled') {
          let effectsObj = {};
          if (mutant.effects && classified.result.status === 'survived') {
            effectsObj = {
              effects: effectsFromPlaywrightRecords(indexed.reach, trialPass.records, executedTestIds, passedTests),
            };
          }
          let uiDiffsObj = {};
          if (locatorHints && classified.result.status === 'survived') {
            const baseSnap = {};
            for (const rec of baselinePass.records ?? []) {
              if (rec?.locatorSnapshot && rec.testId && executedTestIds.includes(rec.testId)) {
                Object.assign(baseSnap, rec.locatorSnapshot);
              }
            }
            const trialSnap = {};
            for (const rec of trialPass.records ?? []) {
              if (rec?.locatorSnapshot) Object.assign(trialSnap, rec.locatorSnapshot);
            }
            const uiDiffs = diffLocatorSnapshots(baseSnap, trialSnap);
            if (uiDiffs.length) uiDiffsObj = { uiDiffs };
          }
          const reachedTests = reachedTestsForPlan(plan);
          const durationMs = Math.max(0, Math.round(performance.now() - warmStarted));
          warmDurations.set(mutant.id, durationMs);
          const settledResult = { ...classified.result, durationMs, ...effectsObj, ...uiDiffsObj, ...(reachedTests.length ? { reachedTests } : {}) };
          warmSettledMap.set(mutant.id, settledResult);
          totals.inWorker++;
          if (!verifyTrials) {
            alreadyEmitted.add(mutant.id);
            completedCount++;
            emitResult(mutant, settledResult);
          } else {
            record({ progress: { completed: completedCount + warmSettledMap.size } });
          }
        } else {
          warmDurations.set(mutant.id, Math.max(0, Math.round(performance.now() - warmStarted)));
          if (classified.needsServerRestart) {
            serverRestarts++;
            if (serverRestarts > MAX_SERVER_RESTARTS) unavailableReason = 'server-restart-limit';
            const stoppedOk = await stopManagedServer();
            if (stoppedOk && serverRestarts <= MAX_SERVER_RESTARTS) {
              setSessionMode({ phase: 'control' });
              const restarted = await startManagedServer();
              if (restarted.status !== 'passed') serverRestarts = MAX_SERVER_RESTARTS + 1;
            } else {
              serverRestarts = MAX_SERVER_RESTARTS + 1;
            }
          }
          fallbackQueue.push({ ...item, reason: classified.reason });
        }
      }
    } else {
      for (const item of items) {
        fallbackQueue.push({ ...item, reason: isolatedTrials ? 'isolated-trials' : unavailableReason });
      }
    }

    const sampled = new Set(
      sampleWarmVerdicts(
        items.filter(({ mutant }) => warmSettledMap.has(mutant.id))
          .map(({ mutant }) => ({ id: mutant.id, warmServer: warmSettledMap.get(mutant.id)?.warmServer === true })),
        Math.max(0, verifyTrials - totals.sampled),
      ),
    );
    totals.sampled += sampled.size;
    const fallbackById = new Map(fallbackQueue.map(entry => [entry.mutant.id, entry]));

    for (const { mutant, plan } of items) {
      if (alreadyEmitted.has(mutant.id)) continue;
      const warmSettled = warmSettledMap.get(mutant.id);
      if (warmSettled && !sampled.has(mutant.id)) {
        completedCount++;
        emitResult(mutant, warmSettled);
        continue;
      }
      const fb = fallbackById.get(mutant.id);
      // The estimate counts a trial and a control run per edit; a fresh run after a warm attempt is a third.
      if (warmDurations.has(mutant.id)) grantDeadline(runTimeout);
      const freshStarted = performance.now();
      const freshOutcome = await runIsolatedTrial(mutant, plan, fb?.reason);
      freshOutcome.durationMs = combinedTrialMs(warmDurations.get(mutant.id), performance.now() - freshStarted);
      if (sampled.has(mutant.id) && warmSettled && freshOutcome.status !== warmSettled.status) {
        totals.mismatches.push({
          id: mutant.id,
          worker: warmSettled.status,
          fresh: freshOutcome.status,
        });
      }
      completedCount++;
      emitResult(mutant, freshOutcome);
    }
  };

  const emitPlanned = (mutant: PlaywrightSessionMutant, result: PlaywrightTrialOutcome) => record({ id: mutant.id, ...result });
  const emitDerived = (mutant: PlaywrightSessionMutant, result: PlaywrightTrialOutcome) => record({ extra: mutant.index, ...result });
  // Without sampling, stream completed edits while the parent plans the threshold shifts.
  if (!verifyTrials) await decideList(pending, emitPlanned);

  const extraItems: Array<{ mutant: PlaywrightSessionMutant; plan: PlaywrightPlan }> = [];
  if (awaitsExtras) {
    const extrasWaitStartedAt = Date.now();
    const rawExtras = await waitExtrasFromParent();
    grantDeadline(Date.now() - extrasWaitStartedAt);
    for (const [index, extra] of rawExtras.entries()) {
      const active = shiftSwitches.get(`${extra.file}:${extra.at}`);
      const plan = active === undefined ? null : indexed.planMutant(active);
      if (!plan) { record({ extra: index, status: 'unsupported' }); completedCount++; }
      else if (!plan.hits && !plan.serverStatic) { record({ extra: index, status: 'unreached', evidence: 'coverage' }); completedCount++; }
      else extraItems.push({ mutant: { id: `extra:${index}`, index, active, shift: extra.shift }, plan });
    }
    if (extraItems.length) {
      // Derived edits arrive after the estimate was made; each gets the same share as a planned edit.
      grantDeadline(2 * runTimeout * extraItems.length);
      if (!verifyTrials) await decideList(extraItems, emitDerived);
    }
  }
  if (verifyTrials) {
    // A derived server survivor has the same priority as one planned before the baseline.
    await decideList([...pending, ...extraItems], (mutant, result) =>
      (mutant.index === undefined ? emitPlanned : emitDerived)(mutant, result));
  }

  const fallbackReasons = Object.keys(totals.fallbackReasons).length ? { ...totals.fallbackReasons } : undefined;
  record({
    trialsMs: Date.now() - trialsStartedAt,
    trials: {
      workers: 1,
      inWorker: totals.inWorker,
      isolated: totals.isolated,
      ...(totals.inWorker && warmRunEnvironment().TMT_PW_EXPECT_TIMEOUT_CAP_MS
        ? { expectTimeoutCapMs: Number(warmRunEnvironment().TMT_PW_EXPECT_TIMEOUT_CAP_MS) }
        : {}),
      ...(fallbackReasons ? { fallbackReasons } : {}),
      ...(totals.afterFailedTrialRuns ? { afterFailedTrialRuns: totals.afterFailedTrialRuns } : {}),
      ...(totals.afterFailedTrialFailures ? { afterFailedTrialFailures: totals.afterFailedTrialFailures } : {}),
      ...(verifyTrials ? { verified: { sampled: totals.sampled, mismatches: totals.mismatches } } : {}),
    },
  });
  record(playwrightSessionEndEvent(serverBreakdowns));
  exitStatus = 0;
}

try {
  await runSession();
} catch (error: unknown) {
  record({ error: String(error instanceof Error ? error.message : error) });
} finally {
  await cleanupResources();
  process.exit(exitStatus);
}
