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
const testProjects = projectsArg ? JSON.parse(projectsArg) : [];
const applyEdit = (input, [start, end], replacement) =>
  Buffer.concat([input.subarray(0, start), Buffer.from(replacement), input.subarray(end)]);

function reply(message) {
  if (typeof process.send === 'function' && process.connected) {
    try { process.send(message); } catch {}
  }
}

function clearWarmVitestState(instance) {
  const vitestState = instance.state;
  if (!vitestState) return;
  vitestState.filesMap?.clear?.();
  vitestState.idMap?.clear?.();
  vitestState.taskFileMap?.clear?.();
  vitestState.reportedTasksMap?.clear?.();
  vitestState.clearErrors?.();
}

function classifyWarmRun(workspace, data, testFiles) {
  if (!data) return { status: 'error', tests: [], errors: ['No test report emitted'] };
  if (Array.isArray(testFiles) && testFiles.length) {
    const expected = new Set(testFiles.map(file => relative(workspace, inside(workspace, file))));
    const actual = new Set(data.modules ?? []);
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
  const failed = (data.tests ?? []).filter(test => test.status === 'failed');
  const passedCount = (data.tests ?? []).filter(test => test.status === 'passed').length;
  const complete = data.reason === 'passed' || data.reason === 'failed';
  const isTimeout = Boolean(data.timeout || failed.some(test => test.timeout));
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

let vitest;
try {
  const workspace = canonicalPath(rawWorkspace);
  const config = configArg ? inside(workspace, configArg) : undefined;
  const req = createRequire(resolve(workspace, 'package.json'));
  const version = req('vitest/package.json').version;
  const versionSupport = classifyVitestSessionSupport(version);
  if (!versionSupport.supported) {
    reply({ ready: false, reason: versionSupport.reason });
    process.exit(0);
  }
  const fsModuleCacheDir = process.env.VITEST_FS_MODULE_CACHE_PATH;
  const { createVitest } = await import(pathToFileURL(req.resolve('vitest/node')).href);
  let lastSnapshot = null;
  const reporter = {
    onTestRunEnd(modules, unhandled, reason) {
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
  const configSupport = classifyVitestSessionSupport(version, vitest.projects.map(project => project.config), {
    allowGlobalSetup: false,
    rootGlobalSetup: vitest.config.globalSetup,
  });
  if (!configSupport.supported) {
    reply({ ready: false, reason: configSupport.reason });
    await vitest.close();
    process.exit(0);
  }
  for (const project of vitest.projects) {
    disableProjectFsModuleCache(version, project.config, vitest);
  }
  let queue = Promise.resolve();
  let broken = false;
  let doneResolve;
  const done = new Promise(resolveDone => { doneResolve = resolveDone; });
  process.on('disconnect', () => doneResolve());
  process.on('message', reqMsg => {
    if (!reqMsg || typeof reqMsg !== 'object') return;
    if (reqMsg.close) { doneResolve(); return; }
    queue = queue.then(async () => {
      const { id, testFiles, testSpecs, file, edit, replacement } = reqMsg;
      if (broken) {
        reply({ id, error: 'Warm session is dirty after a prior restore failure', broken: true });
        return;
      }
      let absSubject = null;
      let origSubject = null;
      let edited = false;
      let runResult = null;
      let runError = null;
      try {
        if (file) {
          absSubject = inside(workspace, file);
          origSubject = readFileSync(absSubject);
          if (edit) {
            writeFileSync(absSubject, applyEdit(origSubject, edit, replacement));
            edited = true;
          }
        }
        invalidateVitestSessionModules(vitest, absSubject ? [absSubject] : []);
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
      } catch (error) {
        runError = error?.message ?? String(error);
      }
      // Always restore and invalidate BEFORE replying so the next request never observes dirty bytes.
      if (edited && absSubject && origSubject) {
        try {
          writeFileSync(absSubject, origSubject);
          invalidateVitestSessionModules(vitest, [absSubject]);
        } catch (restoreErr) {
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
} catch (error) {
  try { await vitest?.close(); } catch {}
  reply({ ready: false, reason: error?.message ?? String(error) });
  if (process.connected) process.disconnect();
}
