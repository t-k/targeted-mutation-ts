import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalPath, classifyVitestSessionSupport, disableProjectFsModuleCache, inside, invalidateVitestSessionModules, runnerPackage, selectExactVitestFiles, selectVitestSpecs, vitestDisableFsCachePlugin, vitestServerCacheOptions } from './vitest.mjs';

// Warm Vitest 4/5 child process for `--suggest-assertions`: runs with `cwd: workspace` in an isolated process
// communicating over a dedicated Node IPC channel (so config stdout cannot corrupt protocol messages, Vitest's
// `process.exitCode` mutations never leak to the CLI, and timeouts can terminate the entire process group).
const [, , rawWorkspace, configArg, ...project] = process.argv;
const applyEdit = (input: Buffer, [start, end]: [number, number], replacement: string): Buffer => Buffer.concat([input.subarray(0, start), Buffer.from(replacement), input.subarray(end)]);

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
  close(): Promise<void>;
}

interface AssertionSessionRequest {
  close?: boolean;
  id?: string | number;
  testFile: string;
  testSpecs?: Array<{ project?: string; file: string }>;
  rewriteContent: string;
  collect: string;
  trial?: { edit: [number, number]; replacement: string };
  subjectFile?: string;
  subjectDigest?: string;
}

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

function reply(message: Record<string, unknown>): void {
  if (typeof process.send === 'function' && process.connected) process.send(message);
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
  const instance: VitestInstanceLike = await createVitest('test', {
    ...(project.length ? { project } : {}),
    root: workspace, config, watch: false, api: false, ui: false,
    ...vitestServerCacheOptions(version, fsModuleCacheDir),
    pool: 'threads', isolate: true, maxConcurrency: 1, maxWorkers: 1, fileParallelism: false,
    coverage: { enabled: false }, onConsoleLog: () => false,
    reporters: [{ onInit() {} }],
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
  const specCache = new Map<string, unknown[]>();
  let queue: Promise<void> = Promise.resolve();
  let doneResolve: () => void = () => {};
  const done = new Promise<void>(resolveDone => { doneResolve = resolveDone; });
  process.on('disconnect', () => doneResolve());
  process.on('message', (rawMsg: unknown) => {
    if (!rawMsg || typeof rawMsg !== 'object') return;
    const reqMsg = rawMsg as AssertionSessionRequest;
    if (reqMsg.close) { doneResolve(); return; }
    queue = queue.then(async () => {
      const { id, testFile, testSpecs, rewriteContent, collect, trial, subjectFile, subjectDigest } = reqMsg;
      const absTest = inside(workspace, testFile);
      const origTest = readFileSync(absTest);
      const absSubject = subjectFile ? inside(workspace, subjectFile) : null;
      const origSubject = absSubject ? readFileSync(absSubject) : null;
      const absCollect = resolve(workspace, collect);
      try {
        if (absSubject && origSubject && subjectDigest && createHash('sha256').update(origSubject).digest('hex') !== subjectDigest) {
          reply({ id, error: `Source changed during analysis: ${subjectFile}` });
          return;
        }
        const specKey = testSpecs?.length
          ? JSON.stringify([absTest, ...testSpecs.map(spec => `${spec.project ?? ''}\0${inside(workspace, spec.file)}`).sort()])
          : absTest;
        if (!specCache.has(specKey)) {
          const allSpecs = await instance.globTestSpecifications([absTest]);
          const specs = testSpecs?.length
            ? selectVitestSpecs(workspace, allSpecs, testSpecs)
            : selectExactVitestFiles(workspace, allSpecs, [absTest]);
          if (!specs.length) {
            reply({ id, unsupported: true });
            return;
          }
          specCache.set(specKey, specs);
        }
        writeFileSync(absTest, rewriteContent);
        if (absSubject && origSubject && trial) writeFileSync(absSubject, applyEdit(origSubject, trial.edit, trial.replacement));
        clearWarmVitestState(instance);
        const filesToInvalidate = absSubject ? [absTest, absSubject] : [absTest];
        invalidateVitestSessionModules(instance, filesToInvalidate);
        await instance.runTestSpecifications(specCache.get(specKey) ?? []);
        const collected = existsSync(absCollect) ? readFileSync(absCollect, 'utf8') : '';
        reply({ id, collected });
      } catch (error: unknown) {
        reply({ id, error: errorMessage(error) });
      } finally {
        rmSync(absCollect, { force: true });
        writeFileSync(absTest, origTest);
        if (absSubject && origSubject) writeFileSync(absSubject, origSubject);
        const filesToInvalidate = absSubject ? [absTest, absSubject] : [absTest];
        invalidateVitestSessionModules(instance, filesToInvalidate);
      }
    });
  });
  reply({ ready: true });
  await done;
  await queue;
} catch (error: unknown) {
  reply({ ready: false, reason: errorMessage(error) });
} finally {
  if (vitest) await Promise.race([vitest.close().catch(() => {}), new Promise<void>(resolveClose => setTimeout(resolveClose, 5_000))]);
  process.exit(0);
}
