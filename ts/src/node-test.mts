import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canonicalPath, copyEnvironment, inside } from './vitest.mjs';

const supervisor = fileURLToPath(new URL('./runner-process.mjs', import.meta.url));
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
  const errorLine = lines.find(line =>
    /^(?:[A-Z]\w*Error|Error|ERR_[A-Z0-9_]+)(?:\s*\[[^\]]+\])?:/.test(line) ||
    /\bERR_MODULE_NOT_FOUND\b/.test(line),
  );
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
interface NodeTestEvent {
  type?: string;
  file?: unknown;
  name?: unknown;
  nesting?: unknown;
  testType?: string;
  line?: number;
  column?: number;
  skip?: unknown;
  todo?: unknown;
  error?: { failureType?: string; message?: string; code?: string };
}

export interface NodeTestReport {
  events?: NodeTestEvent[];
  error?: unknown;
  fileStderr?: Record<string, string>;
  summary?: { success?: boolean } | null;
}

export type NodeTestCaseOutcome = {
  id: string;
  project: string;
  file: string;
  name: string;
  status: string;
  failures: string[];
  timeout: boolean;
};

// One snapshot of the preload (`node-test-preload.mts`), or the mark a Worker without one left behind.
export type NodeObservation = {
  file?: string;
  isChildProcess?: boolean;
  isWorker?: boolean;
  untrackedChildSpawned?: boolean;
  concurrentTestsDetected?: boolean;
  coverage?: { static: Record<string, number>; perTest: Record<string, Record<string, number>> };
  observed?: Record<string, unknown>;
  comparisons?: Record<string, unknown>;
  loadedComparisons?: string[];
  loadedFiles?: string[];
};

export type NodeTestOutcome = {
  status: string;
  statusReason?: string;
  tests: NodeTestCaseOutcome[];
  files: string[];
  errors: string[];
  moduleErrors: string[];
  fileErrors: Array<{ file: string; message: string }>;
  output?: string;
  observations?: NodeObservation[];
};

export interface NodeTestSettings {
  testFiles?: string[];
  timeout?: number;
  recordObservations?: boolean;
  signal?: AbortSignal;
}

// Classify structured events emitted by `node:test`'s `run()` into TMT's standard run outcome shape.
export function classifyNodeTestEvents(report: NodeTestReport | null | undefined, exitCode: number | null, expectedFiles: string[] = []): NodeTestOutcome {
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
  const fileErrors: Array<{ file: string; message: string }> = [];
  const tests: NodeTestCaseOutcome[] = [];
  const executedFiles = new Set<string>();
  const registeredFiles = new Set<string>();
  const fileStderr: Record<string, string> = report.fileStderr ?? {};
  // Because `concurrency: 1` runs one test file at a time, a single nesting stack keeps
  // helper-registered subtests attached to their enclosing suite even when `data.file` points to the helper.
  let stack: Array<{ name: string; nesting: number; hasChildren: boolean }> = [];
  const occurrences = new Map<string, number>();
  let timedOut = false;

  if (report.error) errors.push(String(report.error));

  for (const event of report.events) {
    const file = event.file ? String(event.file) : '';
    if (event.type === 'test:file-summary') {
      if (file) executedFiles.add(file);
      stack = [];
      continue;
    }
    if (file) registeredFiles.add(file);
    const nesting = Number(event.nesting ?? 0);

    if (event.type === 'test:start') {
      while (stack.length && stack.at(-1)!.nesting >= nesting) stack.pop();
      if (stack.length) stack.at(-1)!.hasChildren = true;
      stack.push({ name: String(event.name ?? ''), nesting, hasChildren: false });
      continue;
    }

    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;

    while (stack.length && stack.at(-1)!.nesting > nesting) stack.pop();
    const frame = stack.length && stack.at(-1)!.nesting === nesting ? stack.pop() : null;
    const hasChildren = Boolean(frame?.hasChildren);
    const ancestors = stack.map(entry => entry.name);
    const fullName = [...ancestors, String(event.name ?? '')].join(' > ');
    const failureType = event.error?.failureType;
    const errorMessage = event.error?.message ?? '';

    if (failureType === 'testTimeoutFailure') timedOut = true;

    // A file-level load error in `node:test` (`isolation: 'process'`) emits a top-level `test:fail`
    // named after the file at line 1, column 1 with no child tests and no assertion error code.
    const isModuleLoadFailure = event.type === 'test:fail' && nesting === 0 && !hasChildren &&
      event.testType !== 'suite' && isSameFileName(event.name, file) &&
      event.line === 1 && (event.column === 1 || event.column === undefined) && event.error?.code !== 'ERR_ASSERTION';

    if (isModuleLoadFailure) {
      if (file) executedFiles.add(file);
      const stderrDetail = extractStderrDetail(fileStderr[file] ?? fileStderr['']);
      const generic = !errorMessage || errorMessage === 'test failed';
      const message = (generic && stderrDetail) ? stderrDetail : (errorMessage || stderrDetail || `Failed to load ${file}`);
      moduleErrors.push(message);
      fileErrors.push({ file, message });
      errors.push(message);
      continue;
    }

    if (failureType === 'hookFailed' || failureType === 'uncaughtException' || failureType === 'unhandledRejection') {
      const message = errorMessage || `${failureType} in ${fullName}`;
      if (file) fileErrors.push({ file, message });
      errors.push(message);
      if (hasChildren || event.testType === 'suite') continue;
    }

    // A test can make its own assertions after awaiting subtests. Keep it in both inventories.
    if (event.testType === 'suite') {
      if (event.type === 'test:fail' && failureType && failureType !== 'subtestsFailed' &&
          failureType !== 'hookFailed' && failureType !== 'uncaughtException' && failureType !== 'unhandledRejection') {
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
    const isExecuted = status !== 'skipped' && status !== 'todo';
    const occKey = isExecuted ? JSON.stringify([file, fullName]) : JSON.stringify([file, fullName, status]);
    const occurrence = occurrences.get(occKey) ?? 0;
    occurrences.set(occKey, occurrence + 1);

    tests.push({
      id: isExecuted ? JSON.stringify([file, fullName, occurrence]) : JSON.stringify([file, fullName, status, occurrence]),
      project: '',
      file,
      name: fullName,
      status,
      failures: status === 'failed' ? [errorMessage || 'Test failed'] : [],
      timeout: failureType === 'testTimeoutFailure',
    });
  }

  const effectiveFiles = executedFiles.size > 0 ? executedFiles : registeredFiles;
  const files = [...effectiveFiles].sort();
  if (expectedFiles.length) {
    const expected = new Set(expectedFiles.map(file => toPosix(file)));
    const missing = [...expected].filter(file => !effectiveFiles.has(file));
    const unexpected = files.filter(file => !expected.has(file));
    if (missing.length || unexpected.length) {
      const message = `Node test selection mismatch (missing: ${missing.join(', ') || 'none'}; unexpected: ${unexpected.join(', ') || 'none'})`;
      errors.push(message);
      return { status: 'error', statusReason: message, tests, files, errors, moduleErrors, fileErrors };
    }
  }

  const failed = tests.filter(test => test.status === 'failed');
  const passed = tests.filter(test => test.status === 'passed');
  const hasSummary = Boolean(report.summary);

  if (timedOut) {
    return { status: 'timeout', statusReason: 'Node test timeout', tests, files, errors, moduleErrors, fileErrors };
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
    return { status: 'passed', tests, files, errors, moduleErrors, fileErrors };
  }
  if (exitCode === 1 && report.summary!.success === false && failed.length > 0) {
    return { status: 'failed', tests, files, errors, moduleErrors, fileErrors };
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

export function nodeTestCommand(
  rawRoot: string,
  temp: string,
  { testFiles = [], timeout = 60_000, recordObservations = false }: NodeTestSettings = {},
) {
  const root = canonicalPath(rawRoot);
  const testsToRun = [...new Set(testFiles.map(file => inside(root, file)))];
  const expectedFiles = testsToRun.map(file => toPosix(relative(root, file)));
  const manifest = resolve(temp, 'node-test-manifest.json');
  const report = resolve(temp, 'node-test-report.json');
  const pid = resolve(temp, 'node-test.pid');
  const obsDir = recordObservations ? resolve(temp, 'node-obs') : null;
  rmSync(report, { force: true });
  if (obsDir) {
    rmSync(obsDir, { recursive: true, force: true });
    mkdirSync(obsDir, { recursive: true });
  }
  writeFileSync(manifest, JSON.stringify({
    workspace: root,
    files: testsToRun,
    report,
    timeout: Math.max(100, timeout - 1_000),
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
    ...(obsDir ? { TMT_WORKSPACE: root, TMT_NODE_OBS_DIR: obsDir, NODE_OPTIONS: mergedNodeOptions } : {}),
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
    args: [supervisor, pid, String(timeout), runnerScript, manifest],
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
  { report, obsDir, expectedFiles, timeout }: ReturnType<typeof nodeTestCommand>,
  result: { status: number | null; stdout?: string; stderr?: string; error?: (Error & { code?: string }) | undefined },
): NodeTestOutcome {
  const output = result.error?.message ?? ((result.stderr ?? '') + (result.stdout ?? ''));
  if (result.status === 124 || result.error?.code === 'ETIMEDOUT') {
    return {
      status: 'timeout',
      statusReason: `Node test runner timed out after ${Math.round(timeout / 1000)}s`,
      output,
      tests: [],
      files: expectedFiles,
      errors: [],
      moduleErrors: [],
      fileErrors: [],
    };
  }
  if (result.error || !existsSync(report)) {
    return {
      status: 'error',
      statusReason: result.error?.message ?? 'Node test runner did not produce a report',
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
    const classified = classifyNodeTestEvents(parsed, result.status, expectedFiles);
    const observations = obsDir ? readNodeObservations(obsDir) : undefined;
    return { ...classified, output, ...(observations !== undefined ? { observations } : {}) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: 'error',
      statusReason: `Invalid Node test report JSON: ${message}`,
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
