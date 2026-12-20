import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { snapshotVitestRun } from './vitest-reporter.mjs';
import {
  canonicalPath,
  classifyVitestSessionSupport,
  disableProjectFsModuleCache,
  inside,
  invalidateVitestSessionModules,
  selectVitestSpecs,
  vitestDisableFsCachePlugin,
  vitestServerCacheOptions,
} from './vitest.mjs';

// Warm Vitest 4/5 child process for `--since` weakened-test detection: runs with `cwd: workspace`
// in an isolated process communicating over Node IPC so multiple survivors reuse one Vitest boot.
const [, , rawWorkspace, configArg, projectsArg] = process.argv;
// The Vitest projects `--related` resolved the specs to: the fresh runs are given the same.
const testProjects: string[] = projectsArg ? JSON.parse(projectsArg) : [];
const applyEdit = (input: Buffer, [start, end]: [number, number], replacement: string): Buffer =>
  Buffer.concat([input.subarray(0, start), Buffer.from(replacement), input.subarray(end)]);

function reply(message: any): void {
  if (typeof process.send === 'function' && process.connected) {
    try { process.send(message); } catch {}
  }
}

function clearWarmVitestState(instance: any): void {
  const vitestState = instance.state;
  if (!vitestState) return;
  vitestState.filesMap?.clear?.();
  vitestState.idMap?.clear?.();
  vitestState.taskFileMap?.clear?.();
  vitestState.reportedTasksMap?.clear?.();
  vitestState.clearErrors?.();
}

function classifyWarmRun(workspace: string, data: any, testFiles?: string[]): any {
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
  const failed = (data.tests ?? []).filter((test: any) => test.status === 'failed');
  const passedCount = (data.tests ?? []).filter((test: any) => test.status === 'passed').length;
  const complete = data.reason === 'passed' || data.reason === 'failed';
  const isTimeout = Boolean(data.timeout || failed.some((test: any) => test.timeout));
  const status = isTimeout ? 'timeout'
    : !complete || (data.errors?.length ?? 0) > 0 ? 'error'
      : failed.length > 0 ? 'failed'
        : passedCount > 0 ? 'passed' : 'error';
  return {
    status,
    ...(isTimeout ? { statusReason: 'Vitest test timeout' } : {}),
    tests: data.tests ?? [],
    files: data.modules ?? [],
    errors: data.errors ?? [],
    moduleErrors: data.moduleErrors ?? [],
    fileErrors: data.fileErrors ?? [],
  };
}

let vitest: any;
try {
  const workspace = canonicalPath(rawWorkspace);
  const config = configArg ? inside(workspace, configArg) : undefined;
  const req = createRequire(resolve(workspace, 'package.json'));
  const version: string = req('vitest/package.json').version;
  const versionSupport = classifyVitestSessionSupport(version);
  if (!versionSupport.supported) {
    reply({ ready: false, reason: versionSupport.reason });
    process.exit(0);
  }
  const fsModuleCacheDir = process.env.VITEST_FS_MODULE_CACHE_PATH;
  const { createVitest } = await import(pathToFileURL(req.resolve('vitest/node')).href);
  let lastSnapshot: any = null;
  const reporter = {
    onTestRunEnd(modules: any, unhandled: any, reason: any) {
      lastSnapshot = snapshotVitestRun(workspace, modules, unhandled, reason);
    },
  };
  vitest = await createVitest('test', {
    root: workspace, config, watch: false, api: false, ui: false,
    ...(testProjects.length ? { project: testProjects } : {}),
    ...vitestServerCacheOptions(version, fsModuleCacheDir),
    pool: 'threads', isolate: true, maxConcurrency: 1, maxWorkers: 1, fileParallelism: false,
    coverage: { enabled: false }, onConsoleLog: () => false,
    reporters: [reporter],
  }, { plugins: [vitestDisableFsCachePlugin(version, fsModuleCacheDir)] });
  disableProjectFsModuleCache(version, null, vitest);
  const configSupport = classifyVitestSessionSupport(version, vitest.projects.map((project: any) => project.config), {
    allowGlobalSetup: false,
    rootGlobalSetup: vitest.config.globalSetup,
  } as any);
  if (!configSupport.supported) {
    reply({ ready: false, reason: configSupport.reason });
    await vitest.close();
    process.exit(0);
  }
  for (const project of vitest.projects) {
    disableProjectFsModuleCache(version, project.config, vitest);
  }
  let queue: Promise<void> = Promise.resolve();
  let broken = false;
  let doneResolve: () => void = () => {};
  const done = new Promise<void>(resolveDone => { doneResolve = resolveDone; });
  process.on('disconnect', () => doneResolve());
  process.on('message', (reqMsg: any) => {
    if (!reqMsg || typeof reqMsg !== 'object') return;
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
      let runResult: any = null;
      let runError: string | null = null;
      try {
        if (file) {
          absSubject = inside(workspace, file);
          origSubject = readFileSync(absSubject);
          if (edit) {
            writeFileSync(absSubject, applyEdit(origSubject, edit, replacement));
            edited = true;
          }
        }
        invalidateVitestSessionModules(vitest, (absSubject ? [absSubject] : []) as any);
        clearWarmVitestState(vitest);
        lastSnapshot = null;
        const filters = Array.isArray(testFiles) && testFiles.length ? testFiles : undefined;
        if (testSpecs?.length) {
          const specs = await vitest.globTestSpecifications(filters);
          await vitest.runTestSpecifications(selectVitestSpecs(workspace, specs, testSpecs));
        } else {
          await vitest.start(filters);
        }
        runResult = classifyWarmRun(workspace, lastSnapshot, testFiles);
      } catch (error: any) {
        runError = error?.message ?? String(error);
      }
      // Always restore and invalidate BEFORE replying so the next request never observes dirty bytes.
      if (edited && absSubject && origSubject) {
        try {
          writeFileSync(absSubject, origSubject);
          invalidateVitestSessionModules(vitest, [absSubject] as any);
        } catch (restoreErr: any) {
          broken = true;
          reply({ id, error: `Failed to restore ${file}: ${restoreErr?.message ?? String(restoreErr)}`, broken: true });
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
  await vitest.close();
  if (process.connected) process.disconnect();
} catch (error: any) {
  try { await vitest?.close(); } catch {}
  reply({ ready: false, reason: error?.message ?? String(error) });
  if (process.connected) process.disconnect();
}
