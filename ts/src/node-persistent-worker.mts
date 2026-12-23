import childProcess from 'node:child_process';
import dgram from 'node:dgram';
import fs, { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { resolve, sep } from 'node:path';
import nodeTest, { mock } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';
import workerThreads from 'node:worker_threads';
import { addHits, exceedsIdle, type HitCounts, type WorkerFileRun, type WorkerReply, type WorkerRequest } from './node-persistent-protocol.mjs';
import { onTestEvent } from './node-persistent-reporter.mjs';
import type { NodeTestEvent } from './node-test.mjs';
import { canonicalPath, isTestEvent, serializeTestEvent } from './node-test-events.mjs';
import type { RuntimeNamespace } from './playwright-bridge.mjs';

// A process that runs test files again and again. Each run loads the files of the project anew (their URLs get a
// number of their own, and CommonJS modules leave the cache), below a test of its own, with at most one switch on.
// Installed packages are loaded once. Requests and answers are lines of JSON on file descriptor 3.

type Namespace = RuntimeNamespace & { hitCount?: number; hitLimit?: number; shift?: number };

const { workspace: rawWorkspace, parentPid } = JSON.parse(readFileSync(process.argv[2], 'utf8')) as { workspace: string; parentPid: number };
const workspace = canonicalPath(rawWorkspace);
const projectUrl = pathToFileURL(workspace + sep).href;
const DRAIN_MS = 1_000;

// The tests may put their own clock or timers in place.
const { setTimeout, setImmediate } = globalThis;
const now = performance.now.bind(performance);
const openResources = process.getActiveResourcesInfo.bind(process);
const moduleCache = createRequire(import.meta.url).cache;

// Also ends a process that spins in an edited loop, where nothing on this thread would run any more.
new workerThreads.Worker(`
  const { workerData } = require('node:worker_threads');
  setInterval(() => { try { process.kill(workerData, 0); } catch (error) { if (error.code === 'ESRCH') process.kill(process.pid, 'SIGKILL'); } }, 500);
`, { eval: true, workerData: parentPid, execArgv: [], env: {} }).unref();

const channel = new net.Socket({ fd: 3, readable: true, writable: true });
channel.setEncoding('utf8');
// Without its session the process has nothing left to do, and listeners of the tests must not run now.
for (const event of ['error', 'close']) channel.on(event, () => process.kill(process.pid, 'SIGKILL'));
const send = (message: object): void => { channel.write(JSON.stringify(message) + '\n'); };

let generation = 0;
let problems = new Set<string>();
let usesSharedModule = false;

const isProjectUrl = (url: string): boolean => url.startsWith(projectUrl) && !url.slice(projectUrl.length).includes('node_modules/');

registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    if (result.url.startsWith('node:')) return result;
    if (!isProjectUrl(result.url)) {
      usesSharedModule = true;
      return result;
    }
    if (/[?&]tmt=\d+/.test(result.url)) return { ...result, url: result.url.replace(/([?&]tmt=)\d+/, `$1${generation}`) };
    const [path, hash = ''] = result.url.split('#');
    return { ...result, url: `${path}${path.includes('?') ? '&' : '?'}tmt=${generation}${hash && `#${hash}`}` };
  },
});

function forgetProjectModules(): void {
  for (const file of Object.keys(moduleCache)) {
    if (file.startsWith(workspace + sep) && !file.slice(workspace.length).includes(`${sep}node_modules${sep}`)) delete moduleCache[file];
  }
}

// What only a process of its own can be trusted with. The call goes on, but the run no longer counts.
function noting<F extends object>(original: F, problem: string): F {
  const note = () => { problems.add(problem); };
  return new Proxy(original, {
    apply(target, self, args) { note(); return Reflect.apply(target as unknown as (...a: unknown[]) => unknown, self, args); },
    construct(target, args, newTarget) { note(); return Reflect.construct(target as unknown as new (...a: unknown[]) => object, args, newTarget) as object; },
  });
}

// `promisify(exec)` finds its own version of the function on the original, where the property cannot be replaced.
function notingPromised(original: (...args: unknown[]) => unknown, promised: PropertyDescriptor, problem: string): object {
  const wrapped = noting(function (this: unknown, ...args: unknown[]) { return original.apply(this, args); }, problem);
  Object.defineProperty(wrapped, 'name', { value: original.name, configurable: true });
  return Object.defineProperty(wrapped, promisify.custom, { ...promised, value: noting(promised.value as object, problem) });
}

function watch(owner: object, names: string[], problem: string): void {
  const record = owner as Record<string, unknown>;
  for (const name of names) {
    const original = record[name];
    if (typeof original !== 'function') continue;
    const promised = Object.getOwnPropertyDescriptor(original, promisify.custom);
    record[name] = promised ? notingPromised(original as (...args: unknown[]) => unknown, promised, problem) : noting(original, problem);
  }
}

watch(childProcess, ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork'], 'child-process');
watch(workerThreads, ['Worker'], 'child-process');
watch(net.Server.prototype, ['listen'], 'port');
watch(dgram.Socket.prototype, ['bind'], 'port');
watch(vm, ['createContext', 'runInNewContext'], 'vm-context');
watch(vm.Script.prototype, ['runInNewContext'], 'vm-context');
syncBuiltinESMExports();
for (const event of ['uncaughtException', 'unhandledRejection'] as const) process.on(event, () => { problems.add('late-error'); });

const scope = globalThis as typeof globalThis & { __stryker__?: Namespace };
Object.defineProperty(scope, '__stryker__', { value: {}, enumerable: false, writable: true, configurable: true });
const namespace = scope.__stryker__!;

let events: NodeTestEvent[] = [];
let endOfRun: ((failed: boolean) => void) | undefined;
onTestEvent((type, data) => {
  if (!isTestEvent(type)) return;
  const nesting = Number(data.nesting ?? 0);
  if (nesting === 0) {
    if (data.name !== runName()) problems.add('test-outside-run');
    else if (type !== 'test:start') endOfRun?.(type === 'test:fail');
  } else if (nesting > 1 || data.name !== endName()) {
    events.push(serializeTestEvent(workspace, type, { ...data, nesting: nesting - 1 }) as NodeTestEvent);
  }
});
const runName = (): string => `tmt:run:${generation}`;
const endName = (): string => `tmt:end:${generation}`;

const exitListeners = (): number => process.listenerCount('exit') + process.listenerCount('beforeExit');

// The own properties of the global object and of the objects that every program has.
const builtIns: object[] = [globalThis, ...[
  Object, Function, Array, String, Number, Boolean, Symbol, BigInt, Date, Promise, Error, TypeError, RangeError, Map, Set, WeakMap, WeakSet,
  ArrayBuffer, Uint8Array, URL, URLSearchParams, Buffer, EventTarget, AbortSignal,
].flatMap(type => [type, type.prototype as object]), RegExp.prototype, Math, JSON, Reflect, Intl, console, performance, fs];

const MAX_SNAPSHOT_FILES = 10_000;
function snapshotWorkspaceFiles(root: string): Map<string, string> | null {
  const entries = new Map<string, string>();
  const stack: Array<{ dir: string; prefix: string }> = [{ dir: root, prefix: '' }];
  while (stack.length) {
    const { dir, prefix } = stack.pop()!;
    let list;
    try { list = readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const entry of list) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        entries.set(rel + '/', 'dir');
        stack.push({ dir: full, prefix: rel });
      } else {
        const stat = lstatSync(full, { throwIfNoEntry: false });
        if (!stat) return null;
        entries.set(rel, `${stat.size}:${stat.mtimeMs}`);
      }
      if (entries.size > MAX_SNAPSHOT_FILES) return null;
    }
  }
  return entries;
}

function workspaceFilesChanged(before: Map<string, string> | null, after: Map<string, string> | null): boolean {
  if (!before || !after || before.size !== after.size) return true;
  for (const [key, value] of before) if (after.get(key) !== value) return true;
  return false;
}

type GlobalState = Map<PropertyKey, unknown>[];
function globalState(): GlobalState {
  return builtIns.map(owner => new Map(Reflect.ownKeys(owner).map(key => {
    const property = Object.getOwnPropertyDescriptor(owner, key)!;
    return [key, property.get ?? (property.value as unknown)];
  })));
}
// Node registers its own fetch client when it first strips the types of a file.
const isOwnClient = (key: PropertyKey): boolean => typeof key === 'symbol' && key.description?.startsWith('undici.globalDispatcher.') === true;
// Node puts some globals in place of a getter when they are first used. The getter still answers with Node's own.
function isLoaded(getter: unknown, value: unknown): boolean {
  if (typeof getter !== 'function') return false;
  try { return Object.is(getter.call(globalThis), value); } catch { return false; }
}
const differs = (before: GlobalState, after: GlobalState): boolean => before.some((known, index) => {
  const current = after[index];
  return [...known.keys()].some(key => !current.has(key)) ||
    [...current].some(([key, value]) => (known.has(key) ? !Object.is(known.get(key), value) && !isLoaded(known.get(key), value) : !isOwnClient(key)));
});

function restoreProcess(env: NodeJS.ProcessEnv, directory: string, argv: string[]): void {
  for (const name of Object.keys(process.env)) if (!Object.hasOwn(env, name)) delete process.env[name];
  for (const [name, value] of Object.entries(env)) if (process.env[name] !== value) process.env[name] = value;
  if (process.cwd() !== directory) process.chdir(directory);
  process.argv = argv;
  process.exitCode = undefined;
}

// Waits for what a process of its own would wait for before it ends: open timers, sockets and files.
async function drain(idle: string[]): Promise<boolean> {
  const deadline = now() + DRAIN_MS;
  for (let turn = 0; ; turn++) {
    // Rejections that nothing handled are reported between turns.
    await new Promise<void>(done => setImmediate(done));
    if (turn < 2) continue;
    if (!exceedsIdle(openResources(), idle)) return true;
    if (now() > deadline) return false;
    await new Promise<void>(done => setTimeout(done, 2));
  }
}

async function runFile(file: string, { active, shift, hitLimit }: WorkerRequest): Promise<WorkerFileRun> {
  generation++;
  problems = new Set();
  usesSharedModule = false;
  events = [];
  forgetProjectModules();
  const path = resolve(workspace, file);
  const idle = openResources();
  const listeners = exitListeners();
  const globals = globalState();
  const filesBefore = snapshotWorkspaceFiles(workspace);
  const [env, directory, argv] = [{ ...process.env }, process.cwd(), process.argv];
  process.argv = [process.execPath, path];
  Object.assign(namespace, { activeMutant: active, shift: shift ?? 0, currentTestId: undefined, mutantCoverage: { static: {}, perTest: {} }, loadedFiles: [], loadedComparisons: [] });
  if (active === undefined) Object.assign(namespace, { hitCount: undefined, hitLimit: undefined });
  else namespace.hitLimit = hitLimit;

  const startedAt = now();
  const ended = new Promise<boolean>(done => { endOfRun = done; });
  void nodeTest(runName(), async t => {
    try {
      await import(pathToFileURL(path).href);
    } catch {
      problems.add('load-error');
    }
    // Node 22 cancels tests that nothing awaited when the test around them ends. This one starts after all of them.
    await t.test(endName(), { skip: true }, () => {});
  });
  const failed = await ended;
  const durationMs = now() - startedAt;

  if (!await drain(idle)) problems.add('open-handles');
  // The edit stays on until nothing of the run is left.
  namespace.activeMutant = undefined;
  mock.timers.reset();
  mock.reset();
  if (process.exitCode !== undefined && !failed) problems.add('exit-code');
  if (active !== undefined && (namespace.hitCount ?? 0) > hitLimit!) problems.add('hit-limit');
  if (workspaceFilesChanged(filesBefore, snapshotWorkspaceFiles(workspace))) problems.add('writes-files');
  restoreProcess(env, directory, argv);

  const coverage = namespace.mutantCoverage as { static: HitCounts; perTest: Record<string, HitCounts> } | undefined;
  return {
    file, events, failed, durationMs, problems: [...problems], exitListeners: Math.max(0, exitListeners() - listeners),
    sharesState: usesSharedModule, changesGlobals: differs(globals, globalState()),
    hits: Object.values(coverage?.perTest ?? {}).reduce<HitCounts>(addHits, { ...coverage?.static }),
  };
}

async function answer(request: WorkerRequest): Promise<WorkerReply> {
  const files: WorkerFileRun[] = [];
  if (request.active !== undefined) namespace.hitCount = 0;
  for (const file of request.files) {
    const result = await runFile(file, request);
    files.push(result);
    if (result.failed || result.problems.length) break;
  }
  return { files, activations: namespace.hitCount ?? 0, heapUsed: process.memoryUsage().heapUsed };
}

// The first test starts the harness, which must not take this process for one that a runner started.
const started = new Promise<boolean>(done => { endOfRun = done; });
void nodeTest(runName(), () => {});
await started;
process.env.NODE_TEST_CONTEXT = 'child-v8';

let pending = '';
let last: Promise<void> = Promise.resolve();
channel.on('data', (chunk: string) => {
  pending += chunk;
  for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
    const { id, ...request } = JSON.parse(pending.slice(0, end)) as WorkerRequest & { id: number };
    pending = pending.slice(end + 1);
    last = last.then(async () => send({ id, reply: await answer(request) }));
  }
});
send({ ready: true });
