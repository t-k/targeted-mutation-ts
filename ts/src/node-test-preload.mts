import cp from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import vm from 'node:vm';
import workerThreads from 'node:worker_threads';
import { createObservationFlusher } from './node-observation-flush.mjs';
import { workspaceName } from './vitest-reporter.mjs';
import type { RuntimeNamespace } from './playwright-bridge.mjs';

const obsDir = process.env.TMT_NODE_OBS_DIR;
const rawWorkspace = process.env.TMT_WORKSPACE;
const { isMainThread, threadId } = workerThreads;

// The runner puts this marker in its own environment, and `node:test` starts each test file from there with
// NODE_TEST_CONTEXT set. The test file takes the marker away at once, so processes and Workers that its tests
// start do not inherit it: they still record coverage, but they do not boot a `node:test` harness of their own
// (which wrote binary frames to their stdout and reported their script as an unexpected test file).
// The runner and its supervisor have no NODE_TEST_CONTEXT and pass the marker on untouched.
const isTestFile = isMainThread && Boolean(process.env.NODE_TEST_CONTEXT) && process.env.TMT_NODE_TEST_FILE === '1';
if (isMainThread && process.env.NODE_TEST_CONTEXT) delete process.env.TMT_NODE_TEST_FILE;

const g = globalThis as typeof globalThis & { __stryker__?: RuntimeNamespace; [key: symbol]: unknown };

function canonicalPath(p: string): string {
  try {
    const resolved = realpathSync(p);
    if (process.platform !== 'win32') return resolved;
    const native = realpathSync.native(resolved);
    return !resolved.startsWith('\\\\') && native.startsWith('\\\\') ? resolved : native;
  } catch {
    return p;
  }
}

function normalizeFile(workspace: string, file: unknown): string {
  if (typeof file !== 'string' || !file || !workspace) return '';
  const resolved = canonicalPath(resolve(workspace, file));
  const rel = relative(workspace, resolved);
  return sep === '/' ? rel : rel.replaceAll(sep, '/');
}

if (obsDir && rawWorkspace) {
  const workspace = canonicalPath(rawWorkspace);
  const sessionKey = Symbol.for('targeted-mutation-ts/session');
  g[sessionKey] = { phase: 'baseline' };
  const ns: RuntimeNamespace = g.__stryker__ || (g.__stryker__ = {});
  ns.activeMutant = undefined;
  ns.currentTestId = undefined;
  ns.mutantCoverage = ns.mutantCoverage || { static: {}, perTest: {} };
  ns.observed = ns.observed || {};
  ns.comparisons = ns.comparisons || {};
  ns.loadedComparisons = ns.loadedComparisons || [];
  ns.loadedFiles = ns.loadedFiles || [];

  let untrackedChildSpawned = false;
  // A child can end without leaving a record (SIGKILL), so the file that started it may reach more than is recorded.
  let childSpawned = false;
  const noteUntrackedChild = () => {
    ns.tmtBeforeObservation?.();
    untrackedChildSpawned = true;
  };
  const preloadName = 'node-test-preload.mjs';
  const checkSpawnArgs = (args: unknown[]) => {
    // Skip the executable or module URL. argv may be omitted, null, undefined or an array.
    const opts = args.slice(1).find(arg => arg && typeof arg === 'object' && !Array.isArray(arg)) as { env?: NodeJS.ProcessEnv } | undefined;
    if (opts && Object.hasOwn(opts, 'env') && opts.env) {
      if (!opts.env.TMT_NODE_OBS_DIR || !String(opts.env.NODE_OPTIONS ?? '').includes(preloadName)) {
        noteUntrackedChild();
      }
    }
  };
  type ChildProcessFunction = (this: unknown, ...args: unknown[]) => unknown;
  const withSpawnCheck = (orig: ChildProcessFunction): ChildProcessFunction => function wrappedChildProcess(this: unknown, ...args: unknown[]) {
    childSpawned = true;
    try { checkSpawnArgs(args); } catch {}
    return orig.apply(this, args);
  };
  // `exec` and `execFile` carry their own promise version (`{ stdout, stderr }`, `promise.child`) under
  // `util.promisify.custom`. It calls the original function, so it needs the check as well.
  const carryProperties = (from: ChildProcessFunction, to: ChildProcessFunction) => {
    for (const key of Reflect.ownKeys(from)) {
      if (key === 'prototype') continue;
      const descriptor = Object.getOwnPropertyDescriptor(from, key)!;
      if (key === promisify.custom && typeof descriptor.value === 'function') descriptor.value = withSpawnCheck(descriptor.value as ChildProcessFunction);
      Object.defineProperty(to, key, descriptor);
    }
  };
  const cpRecord = cp as unknown as Record<string, unknown>;
  for (const fnName of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
    const orig = cpRecord[fnName];
    if (typeof orig !== 'function') continue;
    const wrapped = withSpawnCheck(orig as ChildProcessFunction);
    try { carryProperties(orig as ChildProcessFunction, wrapped); } catch {}
    cpRecord[fnName] = wrapped;
  }
  // A Worker reads TMT_NODE_OBS_DIR from the environment it is given and loads this preload through its
  // execArgv. One given an environment or execArgv without them, or started from inline code (`eval: true`),
  // records nothing, like a child with a clean env.
  const OriginalWorker = workerThreads.Worker;
  if (typeof OriginalWorker === 'function') {
    const checkWorkerOptions = (opts: unknown) => {
      if (!opts || typeof opts !== 'object') return;
      const o = opts as { env?: NodeJS.ProcessEnv; execArgv?: unknown; eval?: unknown };
      if (o.env && typeof o.env === 'object' && !o.env.TMT_NODE_OBS_DIR) noteUntrackedChild();
      if (Array.isArray(o.execArgv) && !o.execArgv.some((arg: unknown) => String(arg).includes(preloadName))) noteUntrackedChild();
      // Node does not run `--import` preloads in a Worker started from a string of code.
      if (o.eval === true) noteUntrackedChild();
    };
    workerThreads.Worker = class Worker extends OriginalWorker {
      constructor(filename: string | URL, opts?: workerThreads.WorkerOptions) {
        childSpawned = true;
        try { checkWorkerOptions(opts); } catch {}
        super(filename, opts);
      }
    };
  }
  // Code in another `vm` context has globals of its own, so what it covers is not recorded here. The probe of the
  // regular expression rules (builtin-switches.mts) tries its patterns in one, which runs no code of the project.
  const probeCode = '(function(p,f,s){return new RegExp(p,f).test(s);})';
  let foreignContext = false;
  let isProbing = false;
  const noteForeignContext = <F extends object>(original: F): F => new Proxy(original, {
    apply(target, self, args) {
      const run = () => Reflect.apply(target as unknown as (...a: unknown[]) => unknown, self, args);
      if (args[0] === probeCode) {
        // `vm.runInNewContext` goes through the other wrapped functions.
        isProbing = true;
        try { return run(); } finally { isProbing = false; }
      }
      if (!foreignContext && !isProbing) {
        ns.tmtBeforeObservation?.();
        foreignContext = true;
      }
      return run();
    },
  });
  try {
    vm.createContext = noteForeignContext(vm.createContext);
    vm.runInNewContext = noteForeignContext(vm.runInNewContext);
    vm.Script.prototype.runInNewContext = noteForeignContext(vm.Script.prototype.runInNewContext);
  } catch {}
  try { syncBuiltinESMExports(); } catch {}

  const activeTests: string[] = [];
  let concurrentTestsDetected = false;
  const occurrences = new Map<string, number>();
  let observedFile = normalizeFile(workspace, process.argv[1] ?? '');

  // Only register node:test hooks in the main thread of a test file (not in processes or Workers its tests start).
  if (isTestFile) {
    const { afterEach, beforeEach } = await import('node:test');
    beforeEach((t: { filePath?: string; fullName?: string; name?: string } | undefined) => {
      const relFile = normalizeFile(workspace, t?.filePath) || observedFile;
      if (relFile && !observedFile) observedFile = relFile;
      const fullName = workspaceName(String(t?.fullName ?? t?.name ?? ''), rawWorkspace, workspace);
      const occKey = JSON.stringify([relFile, fullName]);
      const occ = occurrences.get(occKey) ?? 0;
      occurrences.set(occKey, occ + 1);
      const testId = JSON.stringify([relFile, fullName, occ]);
      activeTests.push(testId);
      if (activeTests.length > 1) {
        concurrentTestsDetected = true;
        ns.currentTestId = '__tmt_concurrent__';
      } else {
        ns.currentTestId = testId;
      }
    });
    afterEach(() => {
      if (activeTests.length) activeTests.pop();
      ns.currentTestId = activeTests.length > 1 ? '__tmt_concurrent__'
        : activeTests.length === 1 ? (concurrentTestsDetected ? '__tmt_concurrent__' : activeTests[0])
          : undefined;
    });
  }

  // One file per process or thread, replaced as a whole each time it is written: a reader sees the latest complete
  // snapshot, and a `.part` left by an interrupted write is ignored.
  const outPath = join(obsDir, `${process.pid}-${isMainThread ? 'main' : `w${threadId}`}-${randomUUID()}.json`);
  let written = '';
  const flush = () => {
    try {
      const text = JSON.stringify({
        file: observedFile,
        isChildProcess: !isTestFile,
        ...(isMainThread ? {} : { isWorker: true }),
        ...(untrackedChildSpawned ? { untrackedChildSpawned: true } : {}),
        ...(childSpawned ? { childSpawned: true } : {}),
        ...(foreignContext ? { foreignContext: true } : {}),
        ...(concurrentTestsDetected ? { concurrentTestsDetected: true } : {}),
        coverage: ns.mutantCoverage ?? { static: {}, perTest: {} },
        observed: ns.observed ?? {},
        comparisons: ns.comparisons ?? {},
        loadedComparisons: ns.loadedComparisons ?? [],
        loadedFiles: ns.loadedFiles ?? [],
      });
      if (text === written) return true;
      writeFileSync(outPath + '.part', text, 'utf8');
      renameSync(outPath + '.part', outPath);
      written = text;
      return true;
    } catch {
      // A Worker can already have an older snapshot. Keep its pending marker until publication succeeds.
      return false;
    }
  };
  process.on('exit', flush);

  // `worker.terminate()` ends a Worker without an `exit` event. What the Worker covered before it answered is
  // written before each message leaves it, so whatever the test could see survives a later terminate(). A Worker
  // that sends faster than that can be written leaves a `.pending` marker instead until its next write, and the
  // runner then takes its coverage as incomplete.
  if (!isMainThread) {
    const pendingPath = outPath + '.pending';
    // A test can read shared memory and terminate this Worker without waiting for another message.
    // Arm the callback once per snapshot, so a hot loop only writes one marker.
    const flusher = createObservationFlusher({
      write: flush,
      markPending: () => {
        try {
          writeFileSync(pendingPath, '');
          ns.tmtBeforeObservation = undefined;
          return true;
        } catch { return false; }
      },
      clearPending: () => {
        ns.tmtBeforeObservation = flusher.markDirty;
        try { rmSync(pendingPath, { force: true }); } catch {}
      },
    });
    ns.tmtBeforeObservation = flusher.markDirty;
    process.removeListener('exit', flush);
    process.on('exit', flusher.flush);
    for (const Port of [workerThreads.MessagePort, globalThis.BroadcastChannel]) {
      const original = Port?.prototype?.postMessage;
      if (typeof original !== 'function') continue;
      Port.prototype.postMessage = function postMessageAfterFlush(this: unknown, ...args: unknown[]) {
        flusher.beforeSend();
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      };
    }
  }

  // A server that a test starts and then stops with a signal ends without an `exit` event, and what it covered
  // would be lost: its mutations would read as unreached. Where the program handles the signal itself nothing
  // changes; otherwise the record is written and the signal is delivered again, so the exit looks the same.
  // Signals reach the main thread only.
  for (const signal of isMainThread ? (['SIGTERM', 'SIGINT', 'SIGHUP'] as const) : []) {
    const onSignal = () => {
      if (process.listenerCount(signal) > 1) return;
      flush();
      process.removeListener(signal, onSignal);
      process.kill(process.pid, signal);
    };
    try { process.on(signal, onSignal); } catch {}
  }
}
