import { trialNodeOptions, oomReason } from './trial-memory.mjs';
import { environmentError, lateTestError, runtimeFailureTypes, timeoutRecorder, type SerializedError } from './node-test-events.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canonicalPath, copyEnvironment, inside } from './vitest.mjs';

const supervisor = fileURLToPath(new URL('./runner-process.mjs', import.meta.url));
const trialScript = fileURLToPath(new URL('./node-test-events.mjs', import.meta.url));
const runnerScript = fileURLToPath(new URL('./node-test-runner.mjs', import.meta.url));
const preloadScriptUrl = pathToFileURL(fileURLToPath(new URL('./node-test-preload.mjs', import.meta.url))).href;

function toPosix(path: string): string {
  return sep === '/' ? path : path.replaceAll(sep, '/');
}

function isSameFileName(name: unknown, relFile: unknown): boolean {
  if (!name || !relFile) return false;
  const normName = String(name).replaceAll('\\', '/').replace(/^\.\//, '');
  const normFile = String(relFile).replaceAll('\\', '/').replace(/^\.\//, '');
  return normName === normFile || normName.endsWith('/' + normFile);
}

function extractStderrDetail(stderrText: unknown): string {
  if (!stderrText) return '';
  const lines = String(stderrText).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  // Node prints the source line that threw (`throw new ERR_MODULE_NOT_FOUND(`) before the error itself.
  const headings = lines.filter(line => /^(?:[A-Z]\w*Error|Error|ERR_[A-Z0-9_]+)(?:\s*\[[^\]]+\])?:/.test(line));
  const errorLine = headings.find(line => /\bCannot find (?:module|package)\b/.test(line)) ??
    headings[0] ??
    lines.find(line => /\bERR_MODULE_NOT_FOUND\b/.test(line));
  const appFrame = lines.find(line =>
    /^at\s+/.test(line) &&
    !/\bnode:(?:internal|test|diagnostics_channel)\b/.test(line) &&
    !/\(\s*node:/.test(line),
  );
  const summary = errorLine ?? lines[0] ?? '';
  if (summary && appFrame && !summary.includes(appFrame)) {
    return `${summary} (${appFrame})`;
  }
  return summary;
}

// What `node-test-runner.mts` writes: the `node:test` events it kept, and the final summary.
export interface NodeTestEvent {
  message?: string;
  type?: string;
  file?: unknown;
  name?: unknown;
  nesting?: unknown;
  testType?: string;
  line?: number;
  column?: number;
  skip?: unknown;
  todo?: unknown;
  error?: Partial<SerializedError>;
  durationMs?: unknown;
}

export interface NodeTestReport {
  bailed?: boolean;
  events?: NodeTestEvent[];
  error?: unknown;
  environmentFiles?: string[];
  fileStderr?: Record<string, string>;
  summary?: { success?: boolean } | null;
  // Selected files that a run with `bail` did not start, because an earlier file failed.
  notRun?: string[];
}

export type NodeTestCaseOutcome = {
  id: string;
  project: string;
  file: string;
  name: string;
  status: string;
  failures: string[];
  timeout: boolean;
  // The selected test file whose process ran the test. `file` names the helper when a helper registered it.
  testFile?: string;
  nodeAncestorIds?: string[];
  // Preserve the file-specific key when the parent has no result to align later.
  nodeFileInventoryId?: string;
};

// One snapshot of the preload (`node-test-preload.mts`), or the mark a Worker without one left behind.
export type NodeObservation = {
  file?: string;
  isChildProcess?: boolean;
  isWorker?: boolean;
  untrackedChildSpawned?: boolean;
  childSpawned?: boolean;
  // The process ran code in a `vm` context of its own, whose coverage is not recorded.
  foreignContext?: boolean;
  concurrentTestsDetected?: boolean;
  coverage?: { static: Record<string, number>; perTest: Record<string, Record<string, number>> };
  observed?: Record<string, unknown>;
  comparisons?: Record<string, unknown>;
  loadedComparisons?: string[];
  loadedFiles?: string[];
};

export type NodeTestOutcome = {
  bailedFile?: string;
  bailed?: boolean;
  suiteTimedOut?: boolean;
  status: string;
  statusReason?: string;
  tests: NodeTestCaseOutcome[];
  files: string[];
  errors: string[];
  moduleErrors: string[];
  failedLoadFiles?: string[];
  fileErrors: Array<{ file: string; message: string }>;
  output?: string;
  observations?: NodeObservation[];
  fileDurations?: Record<string, number>;
};

export interface NodeTestSettings {
  concurrency?: number;
  testFiles?: string[];
  timeout?: number;
  recordObservations?: boolean;
  signal?: AbortSignal;
  // The run has an edit in place, so what its tests throw outside their own body counts as a failed suite.
  trial?: boolean;
  // Run the files one by one in the given order and stop after the first that fails.
  bail?: boolean;
}

// A structured test can deliberately exercise missing paths or refused connections.
const ENVIRONMENT_ERRORS = new Set(['EADDRINUSE', 'EMFILE', 'ENFILE', 'ENOSPC', 'ENOMEM', 'EAGAIN']);

function timeoutReason(failed: boolean, runtime: boolean): string {
  if (failed) return 'after a test failure, likely open handles or unresolved promises';
  if (runtime) return 'after a hook failure or async runtime error such as uncaughtException/unhandledRejection';
  return 'without a test failure, likely an infinite loop or hanging test';
}

// Classify structured events emitted by `node:test`'s `run()` into TMT's standard run outcome shape.
export function classifyNodeTestEvents(report: NodeTestReport | null | undefined, exitCode: number | null, expectedFiles: string[] = [], { trial = false }: { trial?: boolean } = {}): NodeTestOutcome {
  const outcome = classifyReport(report, exitCode, expectedFiles, trial);
  if (outcome.status === 'error' && exitCode !== 0) {
    const oom = oomReason(Object.values(report?.fileStderr ?? {}).join('\n'));
    if (oom) return { ...outcome, statusReason: oom, errors: [oom] };
  }
  return outcome;
}

function classifyReport(report: NodeTestReport | null | undefined, exitCode: number | null, expectedFiles: string[], trial: boolean): NodeTestOutcome {
  if (!report || typeof report !== 'object' || !Array.isArray(report.events)) {
    return {
      status: 'error',
      statusReason: 'Malformed Node test report',
      tests: [],
      files: [],
      errors: ['Malformed Node test report'],
      moduleErrors: [],
      fileErrors: [],
    };
  }
  const errors: string[] = [];
  const moduleErrors: string[] = [];
  const failedLoadFiles: string[] = [];
  const runtimeFailures: string[] = [];
  const lateErrors = new Map<string, string>();
  const fileDurations: Record<string, number> = {};
  const fileErrors: Array<{ file: string; message: string }> = [];
  const tests: NodeTestCaseOutcome[] = [];
  const executedFiles = new Set<string>();
  const registeredFiles = new Set<string>();
  const fileStderr: Record<string, string> = report.fileStderr ?? {};
  const environmentFiles = new Set(report.environmentFiles);
  for (const [file, stderr] of Object.entries(fileStderr)) {
    if (environmentError.test(stderr)) environmentFiles.add(file);
  }
  // Because `concurrency: 1` runs one test file at a time, a single nesting stack keeps
  // helper-registered subtests attached to their enclosing suite even when `data.file` points to the helper.
  let stack: Array<{ file: string; suite: boolean; name: string; nesting: number; firstChild: number; hasChildren: boolean }> = [];
  const evidence = timeoutRecorder();
  // Tests seen since the last file summary: they belong to the file that the next one names.
  let unowned: NodeTestCaseOutcome[] = [];

  if (report.error) errors.push(String(report.error));

  const openParents: NodeTestCaseOutcome[] = [];
  for (const event of report.events) {
    const file = event.file ? String(event.file) : '';
    if (event.type === 'test:diagnostic') {
      if (event.message && lateTestError.test(event.message)) {
        evidence();
        if (!file) continue;
        lateErrors.set(file, event.message);
        const exception = /This activity created the error "([\s\S]*)" (?:and would have|which triggered)/.exec(event.message)?.[1];
        if (exception && environmentError.test(exception)) {
          environmentFiles.add(file);
          errors.push(event.message);
          fileErrors.push({ file, message: event.message });
        }
      }
      continue;
    }
    if (event.type === 'test:file-summary') {
      evidence.resetFile();
      if (file) {
        executedFiles.add(file);
        if (typeof event.durationMs === 'number') fileDurations[file] = event.durationMs;
        for (const test of unowned) test.testFile = file;
      }
      // The synthetic final summary can arrive before enclosing tests have a result.
      if (report.bailed && event === report.events.at(-1)) {
        while (stack.length) {
          const parent = stack.pop()!;
          if (parent.suite) continue;
          const id = String(tests.length + openParents.length);
          for (const child of tests.slice(parent.firstChild)) child.nodeAncestorIds!.push(id);
          for (const child of openParents) child.nodeAncestorIds!.push(id);
          openParents.push({
            id, file: parent.file, testFile: file, project: '', nodeAncestorIds: [],
            name: [...stack.map(frame => frame.name), parent.name].join(' > '),
            status: 'pending', failures: [], timeout: false,
          });
        }
      }
      unowned = [];
      stack = [];
      continue;
    }
    if (file) registeredFiles.add(file);
    const nesting = Number(event.nesting ?? 0);

    if (event.type === 'test:start') {
      while (stack.length && stack.at(-1)!.nesting >= nesting) stack.pop();
      if (stack.length) stack.at(-1)!.hasChildren = true;
      stack.push({ file, suite: event.testType === 'suite', name: String(event.name ?? ''), nesting, firstChild: tests.length, hasChildren: false });
      continue;
    }

    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;

    while (stack.length && stack.at(-1)!.nesting > nesting) stack.pop();
    const frame = stack.length && stack.at(-1)!.nesting === nesting ? stack.pop() : null;
    const hasChildren = Boolean(frame?.hasChildren);
    const ancestors = stack.map(entry => entry.name);
    let fullName = [...ancestors, String(event.name ?? '')].join(' > ');
    const failureType = event.error?.failureType;
    const errorMessage = event.error?.message ?? '';

    if (event.type === 'test:fail') evidence(event);

    // A file-level load error in `node:test` (`isolation: 'process'`) emits a top-level `test:fail`
    // named after the file at line 1, column 1 with no child tests and no assertion error code.
    const isNamedAfterFile = nesting === 0 && isSameFileName(event.name, file);
    const fileResult = isNamedAfterFile && !hasChildren &&
      event.testType !== 'suite' && failureType !== 'hookFailed' &&
      event.line === 1 && (event.column === 1 || event.column === undefined) && event.error?.code !== 'ERR_ASSERTION';

    // Node names a file-only result after the absolute path of each temporary copy.
    if (fileResult) {
      fullName = file;
      executedFiles.add(file);
    }
    const environmentStderr = environmentFiles.has(file) || environmentFiles.has('');
    if (fileResult && event.type === 'test:fail') {
      const stderr = [fileStderr[file], fileStderr['']].filter(Boolean).join('\n');
      const stderrDetail = extractStderrDetail(stderr);
      const generic = !errorMessage || errorMessage === 'test failed';
      const message = (generic && stderrDetail) ? stderrDetail : (errorMessage || stderrDetail || `Failed to load ${file}`);
      const diagnostic = [event.error?.code, errorMessage, stderr].join('\n');
      const trialFailure = trial && exitCode === 1 && report.summary?.success === false &&
        failureType === 'testCodeFailure' && !event.error?.signal && Number.isInteger(event.error?.exitCode) &&
        event.error?.exitCode !== 0 && !environmentStderr && !environmentError.test(diagnostic);
      // The file failed after its tests finished. Keep the entire test inventory for verdict().
      const lateError = lateErrors.get(file);
      if (trialFailure && lateError && tests.some(test => test.testFile === file)) {
        runtimeFailures.push(lateError);
        continue;
      }
      const errorHeadings = [...diagnostic.matchAll(/^\s*((?:\w*Error|ERR_\w+)(?: \[[^\]]+\])?:.*)$/gm)].map(m => m[1]);
      const terminalError = errorHeadings.at(-1) ?? '';
      if (trialFailure && /^\w*Error(?: \[(?:ERR_ASSERTION|[A-Za-z_]\w*Error)\])?:/.test(terminalError)) {
        failedLoadFiles.push(file);
        runtimeFailures.push(message);
        continue;
      }
      // A file-only suite can report failure solely through its exit status.
      if (!(trialFailure && generic && !/^\s*(?:\w*Error|ERR_\w+)(?: \[[^\]]+\])?:/m.test(stderr) && event.error?.code === 'ERR_TEST_FAILURE')) {
        moduleErrors.push(message);
        fileErrors.push({ file, message });
        errors.push(message);
        continue;
      }
    }

    const isRuntimeFailure = failureType !== undefined && runtimeFailureTypes.has(failureType);
    const isEnvironmentError = event.type === 'test:fail' && event.todo === undefined && event.skip === undefined &&
      ENVIRONMENT_ERRORS.has(event.error?.code ?? '');
    if (isRuntimeFailure && trial) {
      // A failure in a todo test does not fail the suite.
      if (event.todo === undefined && event.skip === undefined) {
        const message = errorMessage || `${failureType} in ${fullName}`;
        if (isEnvironmentError) {
          if (file) fileErrors.push({ file, message });
          errors.push(message);
        } else {
          // The baseline passed without it, so the edit caused it.
          runtimeFailures.push(message);
        }
      }
      // A hook of the file itself is reported as an entry named after the file, which is not a test.
      if (isNamedAfterFile && event.testType === undefined) continue;
    } else if (isRuntimeFailure) {
      const message = errorMessage || `${failureType} in ${fullName}`;
      if (file) fileErrors.push({ file, message });
      errors.push(message);
      if (hasChildren || event.testType === 'suite') continue;
    } else if (isEnvironmentError && trial) {
      const message = errorMessage || `${event.error?.code ?? 'environment error'} in ${fullName}`;
      if (file) fileErrors.push({ file, message });
      errors.push(message);
    }

    // A test can make its own assertions after awaiting subtests. Keep it in both inventories.
    if (event.testType === 'suite') {
      // A suite inside one whose hook failed is cancelled with it; the hook is what failed the trial.
      const followsParent = trial && failureType === 'cancelledByParent';
      if (event.type === 'test:fail' && failureType && failureType !== 'subtestsFailed' && !isRuntimeFailure && !followsParent) {
        const message = errorMessage || `Suite failed: ${fullName}`;
        if (file) fileErrors.push({ file, message });
        errors.push(message);
      }
      continue;
    }

    const status = event.skip !== undefined ? 'skipped'
      : event.todo !== undefined ? 'todo'
        : event.type === 'test:pass' ? 'passed'
          : 'failed';
    const outcome: NodeTestCaseOutcome = {
      // Temporary references until all enclosing tests have finished.
      id: String(tests.length),
      project: '',
      file,
      name: fullName,
      nodeAncestorIds: [],
      status,
      failures: status === 'failed' ? [errorMessage || 'Test failed'] : [],
      timeout: failureType === 'testTimeoutFailure',
    };
    // Children finish before the parent gets its occurrence-specific ID.
    if (frame) {
      for (let i = frame.firstChild; i < tests.length; i++) tests[i].nodeAncestorIds!.push(outcome.id);
    }
    tests.push(outcome);
    // A file that registered no test is reported as one test named after it, without a file summary.
    if (isNamedAfterFile && event.line === 1 && event.column === 1) outcome.testFile = file;
    else unowned.push(outcome);
  }

  const inventory = openParents.length ? [...tests, ...openParents] : tests;
  const ids = inventoryIds(inventory, false);
  const fileIds = openParents.length ? inventoryIds(inventory, true) : undefined;
  for (const test of tests) {
    if (fileIds) test.nodeFileInventoryId = fileIds.get(test.id);
    test.id = ids.get(test.id)!;
    test.nodeAncestorIds = test.nodeAncestorIds!.map(id => ids.get(id)!);
  }

  const effectiveFiles = executedFiles.size > 0 ? executedFiles : registeredFiles;
  const files = [...effectiveFiles].sort();
  const failed = tests.filter(test => test.status === 'failed');
  const passed = tests.filter(test => test.status === 'passed');
  if (expectedFiles.length) {
    const expected = new Set(expectedFiles.map(file => toPosix(file)));
    // Only a failure explains files that were not started: a run without one has to cover them all.
    const stoppedEarly = failed.length > 0 || runtimeFailures.length > 0 || errors.length > 0;
    const notRun = new Set(stoppedEarly ? report.notRun ?? [] : []);
    const missing = [...expected].filter(file => !effectiveFiles.has(file) && !notRun.has(file));
    const unexpected = files.filter(file => !expected.has(file));
    if (missing.length || unexpected.length) {
      const message = `Node test selection mismatch (missing: ${missing.join(', ') || 'none'}; unexpected: ${unexpected.join(', ') || 'none'})`;
      errors.push(message);
      return { status: 'error', statusReason: message, tests, files, errors, moduleErrors, fileErrors };
    }
  }

  const hasSummary = Boolean(report.summary);

  const { timedOut, priorFailure, priorRuntimeError } = evidence.snapshot();
  if (timedOut) {
    return { status: 'timeout', statusReason: `Node test timeout ${timeoutReason(priorFailure, priorRuntimeError)}`, tests, files, errors, moduleErrors, fileErrors };
  }
  if (!hasSummary || errors.length || moduleErrors.length) {
    return {
      status: 'error',
      ...(errors.length ? { statusReason: errors[0] } : { statusReason: 'Node test runner did not report a final summary' }),
      tests,
      files,
      errors,
      moduleErrors,
      fileErrors,
    };
  }
  if (exitCode === 0 && report.summary!.success === true && passed.length > 0 && !failed.length) {
    if (!runtimeFailures.length) return { status: 'passed', tests, files, errors, moduleErrors, fileErrors, fileDurations };
  }
  if (exitCode === 1 && report.summary!.success === false && failed.length > 0) {
    return { status: 'failed', ...(failedLoadFiles.length ? { failedLoadFiles } : {}), tests, files, errors, moduleErrors, fileErrors };
  }
  // A failed hook need not fail a test, and Node 22 and 24 even exit with 0 after one in a suite's `after`.
  if (runtimeFailures.length && (exitCode === 0 || exitCode === 1)) {
    return { status: 'failed', ...(failedLoadFiles.length ? { failedLoadFiles } : {}), ...(failed.length ? {} : { statusReason: runtimeFailures[0] }), tests, files, errors, moduleErrors, fileErrors };
  }
  return {
    status: 'error',
    statusReason: passed.length === 0 && failed.length === 0 ? 'Node test runner executed no tests' : `Unexpected Node test exit status (${exitCode})`,
    tests,
    files,
    errors,
    moduleErrors,
    fileErrors,
  };
}

// Count siblings within their actual parent registration. The temporary parent reference is
// local to this run, so replace it with the ancestor path before comparing inventories.
function inventoryIds(tests: NodeTestCaseOutcome[], byTestFile: boolean): Map<string, string> {
  const occurrences = new Map<string, number>();
  const segments = new Map<string, (string | number)[]>();
  for (const test of tests) {
    const segment = [test.file, test.name];
    if (byTestFile) segment.unshift(test.testFile ?? '');
    if (test.status === 'skipped' || test.status === 'todo') segment.push(test.status);
    const key = JSON.stringify([test.nodeAncestorIds?.[0], segment]);
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
    segments.set(test.id, [...segment, occurrence]);
  }
  const ids = new Map<string, string>();
  for (const test of tests) {
    const segment = segments.get(test.id)!;
    const ancestors = test.nodeAncestorIds ?? [];
    ids.set(test.id, JSON.stringify(ancestors.length ? [segment, ...ancestors.map(id => segments.get(id))] : segment));
  }
  return ids;
}

function keyedByTestFile(tests: NodeTestCaseOutcome[]): Array<[string, NodeTestCaseOutcome]> {
  const ids = inventoryIds(tests, true);
  return tests.map(test => [test.nodeFileInventoryId ?? ids.get(test.id)!, test]);
}

// A trial that ran only some of the test files, in its own order, against the baseline of all of them: the trial's
// tests under their baseline IDs, and the baseline tests of the files that the trial ran. A test the baseline does
// not have gets an ID of its own, so that `verdict` finds the difference.
export function alignNodeTrial(run: { tests?: unknown[]; files?: unknown[] }, baseline: { tests?: unknown[] }): { tests: NodeTestCaseOutcome[]; baselineTests: NodeTestCaseOutcome[] } {
  const executed = new Set(run.files ?? []);
  const baselineTests = keyedByTestFile((baseline.tests ?? []) as NodeTestCaseOutcome[]).filter(([, test]) => executed.has(test.testFile));
  const baselineIds = new Map(baselineTests.map(([key, test]) => [key, test.id]));
  return {
    tests: keyedByTestFile((run.tests ?? []) as NodeTestCaseOutcome[]).map(([key, test]) => ({ ...test, id: baselineIds.get(key) ?? `not in baseline: ${key}` })),
    baselineTests: baselineTests.map(([, test]) => test),
  };
}

export function nodeTestCommand(
  rawRoot: string,
  temp: string,
  { testFiles = [], timeout = 60_000, recordObservations = false, concurrency, trial = false, bail = false }: NodeTestSettings = {},
) {
  const root = canonicalPath(rawRoot);
  const testsToRun = [...new Set(testFiles.map(file => inside(root, file)))];
  const expectedFiles = testsToRun.map(file => toPosix(relative(root, file)));
  const manifest = resolve(temp, 'node-test-manifest.json');
  const report = resolve(temp, 'node-test-report.json');
  const pid = resolve(temp, 'node-test.pid');
  const obsDir = recordObservations ? resolve(temp, 'node-obs') : null;
  for (const path of [report, report + '.failure', report + '.runtime']) rmSync(path, { force: true });
  if (obsDir) {
    rmSync(obsDir, { recursive: true, force: true });
    mkdirSync(obsDir, { recursive: true });
  }
  writeFileSync(manifest, JSON.stringify({
    workspace: root,
    files: testsToRun,
    report,
    // Only the supervisor enforces the baseline budget. Explicit test timeouts remain local.
    ...(trial ? { timeout: Math.max(100, timeout - 1_000) } : {}),
    ...(bail ? { bail } : {}),
    ...(recordObservations ? { execArgv: ['--import', preloadScriptUrl] } : {}),
  }), 'utf8');
  // `--worker-env NODE_OPTIONS=...` is the copy's own value; the preload is added to it, not put in its place.
  const baseNodeOptions = String((copyEnvironment(temp) as Record<string, unknown>).NODE_OPTIONS ?? process.env.NODE_OPTIONS ?? '').trim();
  const preloadOpt = `--import ${preloadScriptUrl}`;
  const mergedNodeOptions = recordObservations
    ? (baseNodeOptions.includes(preloadScriptUrl) ? baseNodeOptions : (baseNodeOptions ? `${baseNodeOptions} ${preloadOpt}` : preloadOpt))
    : undefined;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...copyEnvironment(temp),
    CI: 'true',
    NODE_ENV: 'test',
    ...(obsDir ? { TMT_WORKSPACE: root, TMT_NODE_OBS_DIR: obsDir } : {}),
    NODE_OPTIONS: trialNodeOptions(mergedNodeOptions ?? baseNodeOptions, concurrency),
  };
  delete env.NODE_TEST_CONTEXT;
  // Marks the processes that `node:test` starts for the selected test files; the preload consumes it there.
  if (obsDir) env.TMT_NODE_TEST_FILE = '1';
  else delete env.TMT_NODE_TEST_FILE;
  return {
    report,
    obsDir,
    expectedFiles,
    timeout,
    trial,
    args: [supervisor, pid, String(timeout), trial ? trialScript : runnerScript, manifest],
    options: {
      cwd: root,
      env,
      encoding: 'utf8' as const,
      timeout: timeout + 5_000,
      maxBuffer: 4 * 1024 * 1024,
    },
  };
}

export function readNodeObservations(obsDir: string | null | undefined): NodeObservation[] {
  if (!obsDir || !existsSync(obsDir)) return [];
  const records: NodeObservation[] = [];
  for (const name of readdirSync(obsDir).sort()) {
    // A Worker ended with unpublished observations, possibly before its first message.
    if (name.endsWith('.json.pending')) {
      records.push({ isChildProcess: true, isWorker: true, untrackedChildSpawned: true });
      continue;
    }
    if (!name.endsWith('.json')) continue;
    try {
      records.push(JSON.parse(readFileSync(resolve(obsDir, name), 'utf8')));
    } catch {
      // Ignore corrupt/partial files; completeness check will trigger safe fallback.
    }
  }
  return records;
}

function nodeTestOutcome(
  { report, obsDir, expectedFiles, timeout, trial }: ReturnType<typeof nodeTestCommand>,
  result: { status: number | null; stdout?: string; stderr?: string; error?: (Error & { code?: string }) | undefined },
): NodeTestOutcome {
  const output = result.error?.message ?? ((result.stderr ?? '') + (result.stdout ?? ''));
  if (result.status === 124 || result.error?.code === 'ETIMEDOUT') {
    return {
      status: 'timeout',
      suiteTimedOut: true,
      statusReason: `Node test runner timed out after ${Math.round(timeout / 1000)}s (${timeoutReason(existsSync(report + '.failure'), existsSync(report + '.runtime'))})`,
      output,
      tests: [],
      files: expectedFiles,
      errors: [],
      moduleErrors: [],
      fileErrors: [],
    };
  }
  const oom = () => result.status !== 0 && oomReason(output);
  if (result.error || !existsSync(report)) {
    return {
      status: 'error',
      statusReason: oom() || result.error?.message || 'Node test runner did not produce a report',
      output,
      tests: [],
      files: expectedFiles,
      errors: [],
      moduleErrors: [],
      fileErrors: [],
    };
  }
  try {
    const parsed = JSON.parse(readFileSync(report, 'utf8'));
    const classified = classifyNodeTestEvents(parsed, result.status, expectedFiles, { trial });
    const reason = classified.status === 'error' && oom();
    if (reason) classified.statusReason = reason;
    const observations = obsDir ? readNodeObservations(obsDir) : undefined;
    const cut = trial && parsed.bailed ? { bailed: true, bailedFile: parsed.events.at(-1)?.file } : {};
    return { ...classified, ...cut, output, ...(observations !== undefined ? { observations } : {}) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: 'error',
      statusReason: oom() || `Invalid Node test report JSON: ${message}`,
      output: output + '\n' + message,
      tests: [],
      files: expectedFiles,
      errors: [message],
      moduleErrors: [],
      fileErrors: [],
    };
  }
}

export function runNodeTest(root: string, temp: string, settings?: NodeTestSettings): NodeTestOutcome {
  const command = nodeTestCommand(root, temp, settings);
  return nodeTestOutcome(command, spawnSync(process.execPath, command.args, command.options));
}

export async function runNodeTestAsync(root: string, temp: string, settings?: NodeTestSettings): Promise<NodeTestOutcome> {
  const command = nodeTestCommand(root, temp, settings);
  const result = await new Promise<{ status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; error?: Error & { code?: string } }>(settle => {
    const child = spawn(process.execPath, command.args, {
      ...command.options,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(settings?.signal ? { signal: settings.signal } : {}),
    });
    const output: { stdout: string; stderr: string } = { stdout: '', stderr: '' };
    for (const stream of ['stdout', 'stderr'] as const) {
      child[stream].setEncoding('utf8');
      child[stream].on('data', (chunk: string) => { if (output[stream].length < command.options.maxBuffer) output[stream] += chunk; });
    }
    let failure: (Error & { code?: string }) | undefined;
    child.once('error', error => { failure = error; });
    child.once('close', (status, signal) => settle({
      status,
      signal,
      ...output,
      error: failure ?? (signal && status === null ? Object.assign(new Error('Node test runner did not finish in time'), { code: 'ETIMEDOUT' }) : undefined),
    }));
  });
  return nodeTestOutcome(command, result);
}
