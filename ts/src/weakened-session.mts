import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { TestCaseResult } from './types.mjs';
import { snapshotVitestRun } from './vitest-reporter.mjs';
import {
  canonicalPath,
  classifyVitestSessionSupport,
  disableProjectFsModuleCache,
  inside,
  invalidateVitestSessionModules,
  runnerPackage,
  selectExactVitestFiles,
  selectVitestSpecs,
  vitestDisableFsCachePlugin,
  vitestServerCacheOptions,
} from './vitest.mjs';

interface VitestProjectLike {
  config: unknown;
}

interface VitestStateLike {
  filesMap?: { clear?: () => void };
  idMap?: { clear?: () => void };
  taskFileMap?: { clear?: () => void };
  reportedTasksMap?: { clear?: () => void };
  clearErrors?: () => void;
}

interface VitestInstanceLike {
  state?: VitestStateLike;
  config: { globalSetup?: unknown[] };
  projects: VitestProjectLike[];
  globTestSpecifications(filters?: string[]): Promise<unknown[]>;
  runTestSpecifications(specs: unknown[]): Promise<unknown>;
  start(filters?: string[]): Promise<unknown>;
  close(): Promise<void>;
}

interface SnapshotTestEntry extends TestCaseResult {
  timeout?: boolean;
}

interface VitestSnapshot {
  tests?: SnapshotTestEntry[];
  modules?: string[];
  errors?: unknown[];
  moduleErrors?: unknown[];
  fileErrors?: unknown[];
  reason?: string;
  timeout?: boolean;
}

interface WarmRunResult {
  status: 'passed' | 'failed' | 'timeout' | 'error';
  statusReason?: string;
  tests: SnapshotTestEntry[];
  files?: string[];
  errors: unknown[];
  moduleErrors?: unknown[];
  fileErrors?: unknown[];
}

interface WeakenedSessionRequest {
  close?: boolean;
  id?: string | number;
  testFiles?: string[];
  testSpecs?: Array<{ project?: string; file: string }>;
  file?: string;
  edit?: [number, number];
  replacement?: string;
}

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

// Warm Vitest 4/5 child process for `--since` weakened-test detection: runs with `cwd: workspace`
// in an isolated process communicating over Node IPC so multiple survivors reuse one Vitest boot.
const [, , rawWorkspace, configArg, projectsArg] = process.argv;
// The Vitest projects `--related` resolved the specs to: the fresh runs are given the same.
const testProjects: string[] = projectsArg ? JSON.parse(projectsArg) : [];
const applyEdit = (input: Buffer, [start, end]: [number, number], replacement: string): Buffer =>
  Buffer.concat([input.subarray(0, start), Buffer.from(replacement), input.subarray(end)]);

function reply(message: Record<string, unknown>): void {
  if (typeof process.send === 'function' && process.connected) {
    try { process.send(message); } catch {}
  }
}

function clearWarmVitestState(instance: VitestInstanceLike): void {
  const vitestState = instance.state;
  if (!vitestState) return;
  vitestState.filesMap?.clear?.();
  vitestState.idMap?.clear?.();
  vitestState.taskFileMap?.clear?.();
  vitestState.reportedTasksMap?.clear?.();
  vitestState.clearErrors?.();
}

function classifyWarmRun(workspace: string, data: VitestSnapshot | null, testFiles?: string[]): WarmRunResult {
  if (!data) return { status: 'error', tests: [], errors: ['No test report emitted'] };
  if (Array.isArray(testFiles) && testFiles.length) {
    const expected = new Set<string>(testFiles.map(file => relative(workspace, inside(workspace, file))));
    const actual = new Set<string>(data.modules ?? []);
    const missing = [...expected].filter(file => !actual.has(file));
    const unexpected = [...actual].filter(file => !expected.has(file));
    if (missing.length || unexpected.length) {
      return {
        status: 'error',
        tests: data.tests ?? [],
        files: data.modules ?? [],
        errors: [`Vitest test selection mismatch (missing: ${missing.join(', ') || 'none'}; unexpected: ${unexpected.join(', ') || 'none'})`],
      };
    }
  }
  const tests = data.tests ?? [];
  const failed = tests.filter(test => test.status === 'failed');
  const passedCount = tests.filter(test => test.status === 'passed').length;
  const complete = data.reason === 'passed' || data.reason === 'failed';
  const isTimeout = Boolean(data.timeout || failed.some(test => test.timeout));
  const status: WarmRunResult['status'] = isTimeout ? 'timeout'
    : !complete || (data.errors?.length ?? 0) > 0 ? 'error'
      : failed.length > 0 ? 'failed'
        : passedCount > 0 ? 'passed' : 'error';
  return {
    status,
    ...(isTimeout ? { statusReason: 'Vitest test timeout' } : {}),
    tests,
    files: data.modules ?? [],
    errors: data.errors ?? [],
    moduleErrors: data.moduleErrors ?? [],
    fileErrors: data.fileErrors ?? [],
  };
}

let vitest: VitestInstanceLike | undefined;
try {
  const workspace = canonicalPath(rawWorkspace);
  const config = configArg ? inside(workspace, configArg) : undefined;
  const req = createRequire(runnerPackage(workspace, 'vitest', config));
  const version: string = req('vitest/package.json').version;
  const versionSupport = classifyVitestSessionSupport(version);
  if (!versionSupport.supported) {
    reply({ ready: false, reason: versionSupport.reason });
    process.exit(0);
  }
  const fsModuleCacheDir = process.env.VITEST_FS_MODULE_CACHE_PATH;
  const { createVitest } = await import(pathToFileURL(req.resolve('vitest/node')).href);
  let lastSnapshot: VitestSnapshot | null = null;
  const reporter = {
    onTestRunEnd(modules: unknown, unhandled: unknown, reason: unknown) {
      lastSnapshot = snapshotVitestRun(workspace, modules as Iterable<unknown>, unhandled as Iterable<unknown>, reason as string) as VitestSnapshot;
    },
  };
  const instance: VitestInstanceLike = await createVitest('test', {
    root: workspace, config, watch: false, api: false, ui: false,
    ...(testProjects.length ? { project: testProjects } : {}),
    ...vitestServerCacheOptions(version, fsModuleCacheDir),
    pool: 'threads', isolate: true, maxConcurrency: 1, maxWorkers: 1, fileParallelism: false,
    coverage: { enabled: false }, onConsoleLog: () => false,
    reporters: [reporter],
  }, { plugins: [vitestDisableFsCachePlugin(version, fsModuleCacheDir)] });
  vitest = instance;
  disableProjectFsModuleCache(version, null, instance);
  const configSupport = classifyVitestSessionSupport(version, instance.projects.map(project => project.config), {
    allowGlobalSetup: false,
    rootGlobalSetup: instance.config.globalSetup,
  });
  if (!configSupport.supported) {
    reply({ ready: false, reason: configSupport.reason });
    await instance.close();
    process.exit(0);
  }
  for (const project of instance.projects) {
    disableProjectFsModuleCache(version, project.config, instance);
  }
  let queue: Promise<void> = Promise.resolve();
  let broken = false;
  let doneResolve: () => void = () => {};
  const done = new Promise<void>(resolveDone => { doneResolve = resolveDone; });
  process.on('disconnect', () => doneResolve());
  process.on('message', (rawMsg: unknown) => {
    if (!rawMsg || typeof rawMsg !== 'object') return;
    const reqMsg = rawMsg as WeakenedSessionRequest;
    if (reqMsg.close) { doneResolve(); return; }
    queue = queue.then(async () => {
      const { id, testFiles, testSpecs, file, edit, replacement } = reqMsg;
      if (broken) {
        reply({ id, error: 'Warm session is dirty after a prior restore failure', broken: true });
        return;
      }
      let absSubject: string | null = null;
      let origSubject: Buffer | null = null;
      let edited = false;
      let runResult: WarmRunResult | null = null;
      let runError: string | null = null;
      try {
        if (file) {
          absSubject = inside(workspace, file);
          origSubject = readFileSync(absSubject);
          if (edit && replacement !== undefined) {
            writeFileSync(absSubject, applyEdit(origSubject, edit, replacement));
            edited = true;
          }
        }
        invalidateVitestSessionModules(instance, absSubject ? [absSubject] : []);
        clearWarmVitestState(instance);
        lastSnapshot = null;
        const filters = Array.isArray(testFiles) && testFiles.length ? testFiles : undefined;
        if (testSpecs?.length || filters) {
          const specs = await instance.globTestSpecifications(filters);
          await instance.runTestSpecifications(testSpecs?.length
            ? selectVitestSpecs(workspace, specs, testSpecs)
            : selectExactVitestFiles(workspace, specs, filters));
        } else {
          await instance.start(filters);
        }
        runResult = classifyWarmRun(workspace, lastSnapshot, testFiles);
      } catch (error: unknown) {
        runError = errorMessage(error);
      }
      // Always restore and invalidate BEFORE replying so the next request never observes dirty bytes.
      if (edited && absSubject && origSubject) {
        try {
          writeFileSync(absSubject, origSubject);
          invalidateVitestSessionModules(instance, [absSubject]);
        } catch (restoreErr: unknown) {
          broken = true;
          reply({ id, error: `Failed to restore ${file}: ${errorMessage(restoreErr)}`, broken: true });
          doneResolve();
          return;
        }
      }
      if (runError !== null) {
        reply({ id, error: runError });
      } else {
        reply({ id, result: runResult });
      }
    });
  });
  reply({ ready: true });
  await done;
  await queue;
  await instance.close();
  if (process.connected) process.disconnect();
} catch (error: unknown) {
  try { await vitest?.close(); } catch {}
  reply({ ready: false, reason: errorMessage(error) });
  if (process.connected) process.disconnect();
}
