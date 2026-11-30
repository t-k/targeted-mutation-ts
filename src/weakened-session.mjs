import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import TmtReporter from './vitest-reporter.mjs';
import {
  canonicalPath,
  classifyVitestSessionSupport,
  disableProjectFsModuleCache,
  inside,
  invalidateVitestSessionModules,
  vitestDisableFsCachePlugin,
  vitestServerCacheOptions,
} from './vitest.mjs';

// Warm Vitest 4/5 child process for `--since` weakened-test detection: runs with `cwd: workspace`
// in an isolated process communicating over Node IPC so multiple survivors reuse one Vitest boot.
const [, , rawWorkspace, configArg] = process.argv;
const applyEdit = (input, [start, end], replacement) =>
  Buffer.concat([input.subarray(0, start), Buffer.from(replacement), input.subarray(end)]);

function reply(message) {
  if (typeof process.send === 'function' && process.connected) process.send(message);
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
  let lastReport = null;
  const reporter = new TmtReporter({
    root: workspace,
    onResult(report) { lastReport = report; },
  });
  vitest = await createVitest('test', {
    root: workspace, config, watch: false, api: false, ui: false,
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
  let doneResolve;
  const done = new Promise(resolveDone => { doneResolve = resolveDone; });
  process.on('disconnect', () => doneResolve());
  process.on('message', reqMsg => {
    if (!reqMsg || typeof reqMsg !== 'object') return;
    if (reqMsg.close) { doneResolve(); return; }
    queue = queue.then(async () => {
      const { id, testFiles, file, edit, replacement } = reqMsg;
      const absSubject = file ? inside(workspace, file) : null;
      const origSubject = absSubject ? readFileSync(absSubject) : null;
      try {
        if (absSubject && origSubject && edit) {
          writeFileSync(absSubject, applyEdit(origSubject, edit, replacement));
        }
        invalidateVitestSessionModules(vitest, absSubject ? [absSubject] : []);
        clearWarmVitestState(vitest);
        lastReport = null;
        const filters = Array.isArray(testFiles) && testFiles.length ? testFiles : undefined;
        await vitest.start(filters);
        const result = lastReport ?? { status: 'error', tests: [], errors: ['No test report emitted'] };
        reply({ id, result });
      } catch (error) {
        reply({ id, error: error?.message ?? String(error) });
      } finally {
        if (absSubject && origSubject) {
          try { writeFileSync(absSubject, origSubject); } catch {}
          invalidateVitestSessionModules(vitest, [absSubject]);
        }
      }
    });
  });
  reply({ ready: true });
  await done;
  await queue;
  await vitest.close();
} catch (error) {
  try { await vitest?.close(); } catch {}
  reply({ ready: false, reason: error?.message ?? String(error) });
}
