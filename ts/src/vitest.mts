import { environmentError } from './node-test-events.mjs';
import { workspaceName } from './vitest-reporter.mjs';
import { trialNodeOptions, oomReason } from './trial-memory.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, chmodSync, constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expandWorkerEnv } from './worker-env.mjs';
import type { Dirent } from 'node:fs';
import type { TestCaseResult } from './types.mjs';

interface ModuleEntry {
  entry: Dirent;
  name: string;
  baseDir: string;
}

// A test file named together with the Vitest project that runs it.
interface TestSpecSelection {
  project?: string;
  file: string;
  [key: string]: unknown;
}

interface VitestSpecification {
  project: { name?: string };
  moduleId: string;
}

interface FsModuleCacheConfig {
  fsModuleCache?: boolean;
  fsModuleCachePath?: string;
}

interface InlineTestConfig extends FsModuleCacheConfig {
  experimental?: FsModuleCacheConfig & { viteModuleRunner?: boolean };
  projects?: unknown;
}

interface VitestServerCacheOptions extends FsModuleCacheConfig {
  cache: false;
  experimental?: FsModuleCacheConfig;
}

// The fields of a resolved Vitest project config that decide whether a session can run it.
interface SessionProjectConfig {
  globalSetup?: string | unknown[];
  browser?: { enabled?: boolean };
  typecheck?: { enabled?: boolean };
  runner?: unknown;
  experimental?: { viteModuleRunner?: boolean };
}

interface MemoryCachePathOwner {
  getMemoryCachePath: () => null;
}

interface FsCacheOwner {
  _fsCache?: MemoryCachePathOwner;
  cache?: { _modules?: MemoryCachePathOwner };
}

interface ViteServerModules {
  moduleGraph?: { invalidateAll?(): void };
  environments?: Record<string, { moduleGraph?: { invalidateAll?(): void } } | undefined>;
}

interface InvalidatableVitest {
  invalidateFile?(file: string): void;
  vite?: ViteServerModules;
  projects?: readonly unknown[];
}

export interface VitestRunSettings {
  project?: string[];
  trace?: string;
  config?: string;
  testFiles?: string[];
  testProjects?: string[];
  testSpecs?: readonly unknown[];
  product?: boolean;
  trial?: boolean;
  active?: string;
  probePreload?: string;
  synchronousTrace?: boolean;
  timeout?: number;
  workers?: number;
  concurrency?: number;
  // End the run at its first failing test. A baseline needs every test and leaves this out.
  bail?: boolean;
  signal?: AbortSignal;
  [key: string]: unknown;
}

export interface VitestTestResult extends TestCaseResult {
  file: string;
  name: string;
  failures: string[];
}

export interface VitestRunOutcome {
  status: string;
  statusReason?: string;
  tests?: VitestTestResult[];
  files?: string[];
  errors?: unknown[];
  moduleErrors?: unknown[];
  fileErrors?: unknown[];
  // The run was to end at its first failing test and one failed, so other tests may not have run.
  bailed?: boolean;
  output?: string;
  [key: string]: unknown;
}

interface SupervisedCommand {
  args: string[];
  options: { cwd: string; env: NodeJS.ProcessEnv; encoding: 'utf8'; timeout: number; maxBuffer: number };
}

export interface SupervisedResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error & { code?: string };
}

interface RelatedTestsOptions {
  project?: string[];
  config?: string;
  copyExclude?: string[];
  copyInclude?: string[];
  timeout?: number;
  onProgress?: CopyOptions['onProgress'];
  onLargeCopy?: CopyOptions['onLargeCopy'];
  copy?: Partial<ProjectCopy> | null;
}

// The rows of Vitest's own JSON report.
interface JsonTestFile {
  name: string;
  status: string;
  assertionResults: Array<{ fullName: string; status: string; failureMessages: string[] }>;
}

const reporter = fileURLToPath(new URL('./vitest-reporter.mjs', import.meta.url));
const supervisor = fileURLToPath(new URL('./runner-process.mjs', import.meta.url));
const relatedWorker = fileURLToPath(new URL('./vitest-related-worker.mjs', import.meta.url));
const specWorker = fileURLToPath(new URL('./vitest-spec-worker.mjs', import.meta.url));
const toolDependencies = [
  { name: 'vitest', bin: 'vitest.mjs', command: 'vitest' },
  { name: '@playwright/test', bin: 'cli.js', command: 'playwright' },
  { name: 'typescript' },
];
// Names that never hold project source are left out at any depth. `reports` and `docs.local` are ordinary names
// for source directories (`src/reports`), so only the ones directly under the project root are tool output.
const excluded = new Set(['.git', '.worktree', '.worktrees', 'node_modules', '.stryker-tmp']);
const excludedAtRoot = new Set(['docs.local', 'reports']);

export function isReservedCopyPath(components: string[]): boolean {
  return excludedAtRoot.has(components[0]) || components.some(part => excluded.has(part));
}
const toolRequire = createRequire(import.meta.url);

export function resolveOptional(require: NodeRequire, id: string): string | undefined {
  try {
    return require.resolve(id);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error;
  }
}

export function canonicalPath(path: string): string {
  const resolved = realpathSync(path);
  if (process.platform !== 'win32') return resolved;
  try {
    const native = realpathSync.native(resolved);
    return !resolved.startsWith('\\\\') && native.startsWith('\\\\') ? resolved : native;
  } catch {
    return resolved;
  }
}

export function runnerPackage(root: string, runner: string, configPath?: string): string {
  const name = runner === 'e2e' ? 'e2e' : runner === 'vitest' ? 'vitest' : '@playwright/test';
  const config = configPath && resolve(root, configPath);
  const bases = config ? [dirname(existsSync(config) ? canonicalPath(config) : config), root] : [root];
  for (const base of new Set(bases)) {
    const require = createRequire(resolve(base, 'package.json'));
    // A CLI-only package may expose neither its manifest nor an importable entry point.
    const manifest = runner === 'e2e'
      ? require.resolve.paths(name)?.map(dir => join(dir, name, 'package.json')).find(path => existsSync(path))
      : resolveOptional(require, name + '/package.json');
    if (manifest) return canonicalPath(manifest);
  }
  const label = runner === 'e2e' ? 'e2e' : runner === 'vitest' ? 'Vitest' : 'Playwright';
  throw new Error(`Install ${label} in the project or its workspace: npm install -D ${name}`);
}

// A copy of a dependency-free project gets Vitest from the tool installation via toolLinks.
export function checkRunnerBeforeCopy(root: string, runner: string, config?: string): void {
  const pkg = runner === 'vitest' ? 'vitest/package.json' : runner === 'playwright' ? '@playwright/test/package.json' : null;
  if (pkg && !existsSync(resolve(root, 'node_modules')) && !findAncestorModulesList(root).length &&
      resolveOptional(toolRequire, pkg)) return;
  runnerPackage(root, runner, config);
}

export function inside(root: string, path: string): string {
  const canonicalRoot = canonicalPath(root);
  const target = canonicalPath(resolve(canonicalRoot, path));
  const fromRoot = relative(canonicalRoot, target);
  if (fromRoot === '..' || fromRoot.startsWith('..' + sep) || isAbsolute(fromRoot)) {
    throw new Error(`Path escapes the project: ${path}`);
  }
  return target;
}

const normalizeExclusionKey = (value: string): string => (process.platform === 'win32' ? value.toLowerCase() : value);

function resolveCopyPaths(rawSource: string, paths: string[] = [], { onMissing, label = 'Copy exclusion', rejectBuiltIns = false }: { onMissing?: (path: string, candidate: string) => void; label?: string; rejectBuiltIns?: boolean } = {}): string[] {
  const source = canonicalPath(rawSource);
  const resolved: string[] = [];
  const seenResolved = new Set<string>();
  const seenMissing = new Set<string>();
  const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
  for (const path of paths) {
    const candidate = resolve(source, path);
    const fromRoot = relative(source, candidate);
    if (!fromRoot || isAbsolute(path) || isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith('..' + sep)) {
      throw new Error(`${label} must be inside the project: ${path}`);
    }
    const components = fromRoot.split(sep);
    const dependency = components.findIndex(part => (caseInsensitive ? part.toLowerCase() : part) === 'node_modules');
    if (dependency === 0) throw new Error(`${label} cannot target node_modules: ${path}`);
    if (dependency > 0 && dependency !== components.length - 1) {
      throw new Error(`${label} cannot target node_modules contents: ${path}`);
    }
    if (rejectBuiltIns && isReservedCopyPath(components)) {
      throw new Error(`${label} cannot target reserved directory: ${path}`);
    }
    let cursor = source;
    let parentMissing = false;
    for (let i = 0; i < components.length - 1; i++) {
      cursor = resolve(cursor, components[i]);
      const stat = lstatSync(cursor, { throwIfNoEntry: false });
      if (!stat) {
        parentMissing = true;
        break;
      }
      if (stat.isSymbolicLink() || normalizeExclusionKey(canonicalPath(cursor)) !== normalizeExclusionKey(cursor)) {
        throw new Error(`${label} must not traverse a symbolic link: ${path}`);
      }
      if (!stat.isDirectory()) {
        parentMissing = true;
        break;
      }
    }
    const key = normalizeExclusionKey(candidate);
    if (parentMissing || !lstatSync(candidate, { throwIfNoEntry: false })) {
      if (!seenMissing.has(key)) {
        seenMissing.add(key);
        onMissing?.(path, candidate);
      }
      continue;
    }
    if (!seenResolved.has(key)) {
      seenResolved.add(key);
      resolved.push(candidate);
    }
  }
  return resolved;
}

// A linked git worktree has a `.git` file that points into the main repository's `worktrees` directory. A submodule's
// `.git` file points into `modules` and is project source.
export function isLinkedWorktree(directory: string): boolean {
  const pointer = resolve(directory, '.git');
  try {
    // ENOTDIR when `directory` is a file.
    if (!lstatSync(pointer, { throwIfNoEntry: false })?.isFile()) return false;
    const line = readFileSync(pointer, 'utf8').split('\n', 1)[0];
    const named = /^gitdir:\s*(.*[\\/]worktrees[\\/][^\\/]+)[\\/]?\s*$/.exec(line);
    if (!named) return false;
    // A submodule can sit at a path that ends the same way (`.git/modules/vendor/worktrees/x`). Where the git
    // directory can be read, a linked worktree is told by its `commondir` file, which a submodule does not have.
    const gitDirectory = resolve(directory, named[1]);
    return existsSync(gitDirectory) ? existsSync(resolve(gitDirectory, 'commondir')) : true;
  } catch {
    return false;
  }
}

// The git worktree checked out below `source` that holds `path`, unless `--copy-include` names it or something in it.
// Such a worktree is a second checkout of the repository, with its own dependencies and build output, and is not
// part of the project the tests run in. `source` itself may be a worktree: that is the project.
export function nestedWorktreeOf(source: string, path: string, inclusions: string[] = []): string | null {
  for (let directory = path; directory.startsWith(source + sep); directory = dirname(directory)) {
    if (!isLinkedWorktree(directory)) continue;
    const normalized = normalizeExclusionKey(directory);
    const asked = inclusions.some(inclusion => {
      const wanted = normalizeExclusionKey(inclusion);
      return wanted === normalized || wanted.startsWith(normalized + sep);
    });
    if (!asked) return directory;
  }
  return null;
}

export function resolveCopyExclusions(rawSource: string, exclude: string[] = [], { onMissing }: { onMissing?: (path: string, candidate: string) => void } = {}): string[] {
  return resolveCopyPaths(rawSource, exclude, { onMissing, label: 'Copy exclusion', rejectBuiltIns: false });
}

export function resolveCopyInclusions(rawSource: string, include: string[] = [], { onMissing }: { onMissing?: (path: string, candidate: string) => void } = {}): string[] {
  return resolveCopyPaths(rawSource, include, { onMissing, label: 'Copy inclusion', rejectBuiltIns: true });
}

export function copyPathIsExcluded(source: string, path: string, exclusions: string[], inclusions: string[] = []): boolean {
  if (isReservedCopyPath(relative(source, path).split(sep))) return true;
  const normalizedPath = normalizeExclusionKey(path);
  if (inclusions.length) {
    const keptByInclude = inclusions.some(inclusion => {
      const normalizedInclusion = normalizeExclusionKey(inclusion);
      return normalizedPath === normalizedInclusion ||
        normalizedPath.startsWith(normalizedInclusion + sep) ||
        normalizedInclusion.startsWith(normalizedPath + sep);
    });
    if (keptByInclude) return false;
  }
  return exclusions.some(exclusion => {
    const normalizedExclusion = normalizeExclusionKey(exclusion);
    return normalizedPath === normalizedExclusion || normalizedPath.startsWith(normalizedExclusion + sep);
  });
}

function collectModuleEntries(modulesDir: string, mergedDirectories: Set<string>): ModuleEntry[] {
  return readdirSync(modulesDir, { withFileTypes: true }).flatMap(entry => {
    const fullEntry = resolve(modulesDir, entry.name);
    const expandDir = (entry.name.startsWith('@') || mergedDirectories.has(entry.name)) &&
      statSync(fullEntry, { throwIfNoEntry: false })?.isDirectory();
    return expandDir
      ? readdirSync(fullEntry, { withFileTypes: true })
        .map(child => ({ entry: child, name: join(entry.name, child.name), baseDir: modulesDir }))
      : [{ entry, name: entry.name, baseDir: modulesDir }];
  });
}

// Directories a tool writes into below `node_modules`. Vite keeps its prebundled dependencies there under a hash that
// includes the project root: in a copy the hash never matches, and Vite deletes the directory before it writes its own.
const MODULE_CACHE_DIRECTORIES = new Set(['.vite', '.cache', '.vite-temp']);
const OPTIONAL_MODULE_CACHES = new Set([
  '.slidev', '.astro', '.nuxt', '.docusaurus', '.turbo', '.parcel-cache', '.vitest',
  '.rspack', '.rsbuild', '.rollup.cache', '.swc', '.esbuild', '.next',
]);

function copyBinFile(original: string, destination: string, root: string): void {
  // A standalone package copy may omit the workspace store used by a pnpm shim.
  if (statSync(original).size <= 64 * 1024) {
    const script = readFileSync(original, 'utf8');
    if (script.startsWith('#!')) {
      const paths: string[] = [];
      for (const line of script.split(/\r?\n/)) {
        if (/^\s*(?:#|(?:export\s+)?\w+=)/.test(line)) continue;
        const references = /"\$basedir(?:_abs)?\/([^"$]+)"|\$basedir(?:_abs)?["']?\/(?:'([^']+)'|"([^"$]+)"|([^\s"':;$]+))/g;
        for (const [, joined, single, double, bare] of line.matchAll(references)) {
          const ref = joined ?? single ?? double ?? bare;
          if (ref !== 'node') paths.push(ref);
        }
      }
      if (!paths.length) {
        const target = /^[ \t]*#[ \t]*cmd-shim-target=(.+)$/m.exec(script)?.[1].trim();
        if (target) paths.push(isAbsolute(target) ? relative(dirname(original), target) : target);
      }
      for (const path of paths) {
        const target = resolve(dirname(destination), path);
        const rel = relative(root, target);
        if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) {
          const escaped = original.replaceAll("'", "'\\''");
          writeFileSync(destination, `#!/bin/sh\nexec '${escaped}' "$@"\n`, { mode: 0o755 });
          return;
        }
      }
    }
  }
  copyFileSync(original, destination);
}

function linkInstalledModules(source: string, root: string, projectModules: string | null, installed: string, tools: { name: string; target: string; type: string }[], ancestorModulesList: string[] = []): void {
  const mergedDirectories = new Set(tools.map(({ name }) => dirname(name)));
  mergedDirectories.add('.bin');
  mkdirSync(resolve(installed, '.bin'), { recursive: true });
  const seenNames = new Set(tools.map(({ name }) => name));
  const cacheDirectories = new Set(MODULE_CACHE_DIRECTORIES);
  const rawEntries: ModuleEntry[] = [];
  for (const dir of [projectModules, ...ancestorModulesList].filter((d): d is string => Boolean(d))) {
    for (const item of collectModuleEntries(dir, mergedDirectories)) {
      if (item.name === '.bin' || seenNames.has(item.name)) continue;
      seenNames.add(item.name);
      if (OPTIONAL_MODULE_CACHES.has(item.name)) {
        if (item.entry.isDirectory()) cacheDirectories.add(item.name);
        else if (item.entry.isSymbolicLink()) {
          try {
            if (statSync(resolve(dir, item.name), { throwIfNoEntry: false })?.isDirectory()) cacheDirectories.add(item.name);
          } catch {
            // Preserve inaccessible or cyclic links like other unresolved module entries.
          }
        }
      }
      // pnpm 12 refuses to use a symlink for its versioned task run state.
      if (item.name === '.pnpm-task-run-state' || item.name.startsWith('.pnpm-task-run-state-')) cacheDirectories.add(item.name);
      if (!cacheDirectories.has(item.name)) rawEntries.push(item);
    }
  }
  const modules = rawEntries.flatMap(({ entry, name, baseDir }) => {
    const original = resolve(baseDir, name);
    const bin = dirname(name) === '.bin';
    // pnpm shims locate the package relative to the script directory.
    if (bin && entry.isFile()) {
      copyBinFile(original, resolve(installed, name), root);
      return [];
    }
    const target = entry.isSymbolicLink() && existsSync(original) ? canonicalPath(original) : null;
    const within = target === null ? '..' : relative(source, target);
    const local = within !== '..' && !within.startsWith('..' + sep) && !isAbsolute(within) &&
      !within.split(sep).includes('node_modules');
    const linkType = bin || entry.isFile() ? 'file' : 'dir';
    return { name, target: local ? resolve(root, within) : (bin && target) || original, local, type: linkType };
  });
  linkModules(installed, [...modules, ...tools]);
  // Always give the copy its own cache directories so a dev server or bundler never creates or rewrites
  // `.vite` or `.cache` inside the original checkout, even when those directories do not exist yet.
  for (const name of cacheDirectories) mkdirSync(resolve(installed, name), { recursive: true });
}

function linkModules(installed: string, modules: { name: string; target: string; type: string }[]): void {
  for (const { name, target, type } of modules) {
    const destination = resolve(installed, name);
    mkdirSync(dirname(destination), { recursive: true });
    symlinkSync(target, destination, type as 'file' | 'dir');
  }
}

function toolLinks(source: string, projectModules: string, hasLocalModules: boolean): { name: string; target: string; type: string }[] {
  const projectRequire = createRequire(resolve(source, 'package.json'));
  const links: { name: string; target: string; type: string }[] = [];
  const canLink = (name: string): boolean => {
    const destination = resolve(projectModules, name);
    const parent = dirname(destination);
    return (!lstatSync(parent, { throwIfNoEntry: false }) || Boolean(statSync(parent, { throwIfNoEntry: false })?.isDirectory())) &&
      !lstatSync(destination, { throwIfNoEntry: false });
  };
  for (const { name, bin, command } of toolDependencies) {
    if (!canLink(name)) continue;
    const id = name + '/package.json';
    const manifest = resolveOptional(projectRequire, id) ?? (!hasLocalModules ? resolveOptional(toolRequire, id) : undefined);
    if (!manifest) continue;
    const target = dirname(manifest);
    links.push({ name, target, type: 'dir' });
    if (bin && command && canLink(join('.bin', command))) {
      links.push({ name: join('.bin', command), target: resolve(target, bin), type: 'file' });
    }
  }
  return links;
}

function rebaseCopiedLinks(source: string, workspace: string): void {
  for (const entry of readdirSync(workspace, { withFileTypes: true, recursive: true })) {
    if (!entry.isSymbolicLink()) continue;
    const path = resolve(entry.parentPath, entry.name);
    const target = resolve(entry.parentPath, readlinkSync(path));
    let within = relative(source, target);
    const outside = (value: string): boolean => isAbsolute(value) || value === '..' || value.startsWith('..' + sep);
    if (outside(within) && existsSync(target)) within = relative(source, canonicalPath(target));
    if (outside(within)) continue;
    unlinkSync(path);
    symlinkSync(resolve(workspace, within), path);
  }
}

const activeCopies = new Map<string, ((root?: string, temp?: string) => void) | null>();
let signalHandlersRegistered = false;

function stopCopyProcesses(dir: string): void {
  try {
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith('.pid')) continue;
      const pid = Number(readFileSync(resolve(dir, entry), 'utf8').trim());
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      for (const sig of ['SIGTERM', 'SIGKILL'] as const) {
        try {
          if (process.platform === 'win32') process.kill(pid, sig);
          else process.kill(-pid, sig);
        } catch {
          // Process already exited or unreachable.
        }
      }
    }
  } catch {
    // Best-effort process stop during shutdown.
  }
}

function restoreDirectoryPermissions(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isDirectory() || (process.getuid && info.uid !== process.getuid())) return;
  chmodSync(path, 0o700);
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.isDirectory()) restoreDirectoryPermissions(resolve(path, entry.name));
  }
}

function removeCopy(dir: string, retryDelay = 100) {
  const remove = () => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay });
  try {
    remove();
  } catch (error) {
    // Node can report ENOTEMPTY on the parent when a nested directory denies deletion.
    if (!['EACCES', 'EPERM', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    restoreDirectoryPermissions(dir);
    remove();
  }
}

function cleanupActiveCopies() {
  for (const [dir, onBeforeCleanup] of [...activeCopies.entries()]) {
    activeCopies.delete(dir);
    stopCopyProcesses(dir);
    if (typeof onBeforeCleanup === 'function') {
      try {
        onBeforeCleanup();
      } catch {
        // Best-effort flush before removing the temporary directory.
      }
    }
    try {
      removeCopy(dir, 50);
    } catch {
      // Best-effort cleanup during shutdown.
    }
  }
}

// `true` takes the signal over. A number is the code for the forced exit, in place of the code of this signal.
type GracefulSignalHandler = (signal: NodeJS.Signals, code: number) => boolean | number | void;
let gracefulSignalHandler: GracefulSignalHandler | null = null;

export function setGracefulSignalHandler(handler: GracefulSignalHandler | null): () => void {
  const prev = gracefulSignalHandler;
  gracefulSignalHandler = typeof handler === 'function' ? handler : null;
  return () => {
    gracefulSignalHandler = prev;
  };
}

function handleSignal(signal: NodeJS.Signals, ownCode: number): void {
  let code = ownCode;
  if (gracefulSignalHandler) {
    try {
      const answer = gracefulSignalHandler(signal, code);
      if (answer === true) return;
      if (typeof answer === 'number') code = answer;
    } catch {
      // Fall through to forced cleanup on handler error.
    }
  }
  if (activeCopies.size === 0) {
    process.off(signal, signal === 'SIGINT' ? handleSigint : handleSigterm);
    try {
      process.kill(process.pid, signal);
    } catch {
      process.exit(code);
    }
    return;
  }
  cleanupActiveCopies();
  process.exit(code);
}

function handleSigint() {
  handleSignal('SIGINT', 130);
}

function handleSigterm() {
  handleSignal('SIGTERM', 143);
}

function registerActiveCopy(dir: string, onBeforeCleanup: ((root?: string, temp?: string) => void) | null = null): void {
  activeCopies.set(dir, onBeforeCleanup);
  if (!signalHandlersRegistered) {
    signalHandlersRegistered = true;
    process.on('exit', cleanupActiveCopies);
    process.on('SIGINT', handleSigint);
    process.on('SIGTERM', handleSigterm);
  }
}

function setActiveCopyCleanupHook(dir: string, onBeforeCleanup: ((root?: string, temp?: string) => void) | null): void {
  if (activeCopies.has(dir)) activeCopies.set(dir, onBeforeCleanup);
}

function unregisterActiveCopy(dir: string): void {
  activeCopies.delete(dir);
  // Defer listener removal to the next turn so a signal queued during a synchronous
  // `withCopy` call (e.g. `spawnSync`) is still delivered and exits with 130/143.
  if (signalHandlersRegistered && activeCopies.size === 0) {
    setImmediate(() => {
      if (signalHandlersRegistered && activeCopies.size === 0) {
        signalHandlersRegistered = false;
        process.off('exit', cleanupActiveCopies);
        process.off('SIGINT', handleSigint);
        process.off('SIGTERM', handleSigterm);
      }
    }).unref?.();
  }
}

// Every active copy holds a distinct worker index, the lowest one free, so that suites which
// bind fixed ports or shared resources can tell concurrently running copies apart (TMT_WORKER_INDEX).
const copySlots = new Map<string, number>();
let workerEnvTemplates: Array<[string, string]> = [];

function releaseCopySlot(temp: string) {
  try {
    if (copySlots.has(temp)) lastCopyEnv = hookEnvironment(temp);
  } finally {
    copySlots.delete(temp);
  }
}

function acquireCopySlot(temp: string): number {
  const used = new Set(copySlots.values());
  let slot = 0;
  while (used.has(slot)) slot++;
  copySlots.set(temp, slot);
  return slot;
}

// The parsed `--worker-env` templates (see worker-env.mjs) applied to every copy made from now on.
export function setWorkerEnv(templates: Array<[string, string]> = []): void {
  workerEnvTemplates = templates;
}

// Whether `--worker-env` (or `"workerEnv"`) gave any variable: the suite then holds per-copy resources.
export function workerEnvGiven(): boolean {
  return workerEnvTemplates.length > 0;
}

// Variables for processes started in the copy at `temp`: its worker index, a temporary directory of its own
// (TMT_WORKER_TMPDIR), and the `--worker-env` values for that index. Empty for a directory that is not a live copy.
// TMPDIR itself is left alone unless `--worker-env TMPDIR={tmpdir}` asks for it: on macOS a nested TMPDIR pushes
// the Unix socket paths browsers create there past the 104-byte limit. Callers put these before their own
// variables, so the ones the tool needs always win.
export function copyEnvironment(temp: string): Record<string, string> {
  const slot = copySlots.get(temp);
  if (slot === undefined) return {};
  const scratch = resolve(temp, 'tmp');
  return { TMT_WORKER_INDEX: String(slot), TMT_WORKER_TMPDIR: scratch, ...expandWorkerEnv(workerEnvTemplates, slot, scratch) };
}

// The variables of the copy released last: a source-rewrite trial's copy is gone when its `--after-failed-trial`
// hook runs, and the hook must reach the same per-copy resources (a database named by `--worker-env`) as the trial.
// Trials that run beside each other (`--runner node`) take theirs from the trial result instead (`hookEnvironment`).
let lastCopyEnv: Record<string, string> = {};
export function lastCopyEnvironment(): Record<string, string> {
  return lastCopyEnv;
}

// The variables of the copy at `temp` for a hook that runs once the copy is removed: those that name a path in the
// copy's own temporary directory (TMT_WORKER_TMPDIR, `TMPDIR={tmpdir}`) are left out, so the hook keeps tmt's own.
export function hookEnvironment(temp: string): Record<string, string> {
  const scratch = resolve(temp, 'tmp');
  return Object.fromEntries(Object.entries(copyEnvironment(temp)).filter(([, value]) => !String(value).includes(scratch)));
}

// Where copies are made: TMT_TMPDIR (set by --temp-dir) when given, else the system temporary directory.
export function copyParentDirectory(): string {
  return process.env.TMT_TMPDIR || tmpdir();
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)}GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(0)}MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)}KB`;
  return `${bytes}B`;
}

export const DEFAULT_LARGE_COPY_BYTES = 500 * 1024 * 1024;
export const DEFAULT_LARGE_COPY_FILES = 10_000;
const MAX_TOP_COPIED_PATHS = 3;
// Deduplicate default stderr large-copy warnings per module instance (one CLI session) and copy configuration.
const warnedUnreadableEnv = new Set<string>();
const warnedLargeCopies = new Set();

export function resetLargeCopyWarnings() {
  warnedLargeCopies.clear();
}

function recordCopyStats(statsByKey: Map<string, { bytes: number; files: number; topDir: string }>, dirsWithSubdirs: Set<string>, source: string, filePath: string, size: number): void {
  const parts = relative(source, filePath).split(sep).filter(Boolean);
  const key = parts.slice(0, 2).join('/');
  if (parts.length >= 3) dirsWithSubdirs.add(parts[0]);
  let entry = statsByKey.get(key);
  if (!entry) {
    entry = { bytes: 0, files: 0, topDir: parts[0] };
    statsByKey.set(key, entry);
  }
  entry.bytes += size;
  entry.files++;
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function selectTopCopiedPaths(statsByKey: Map<string, { bytes: number; files: number; topDir: string }>, dirsWithSubdirs: Set<string>, prioritizeFiles: boolean) {
  const merged = new Map<string, { path: string; bytes: number; files: number }>();
  for (const [key, stats] of statsByKey) {
    // Roll up direct files of a top-level directory only when it has no deeper subdirectories,
    // so every reported path reflects the true total of everything under that path.
    const bucket = !dirsWithSubdirs.has(stats.topDir) ? stats.topDir : key;
    let entry = merged.get(bucket);
    if (!entry) {
      entry = { path: bucket, bytes: 0, files: 0 };
      merged.set(bucket, entry);
    }
    entry.bytes += stats.bytes;
    entry.files += stats.files;
  }
  const entries = [...merged.values()];
  entries.sort((a, b) => {
    if (prioritizeFiles) {
      if (b.files !== a.files) return b.files - a.files;
      if (b.bytes !== a.bytes) return b.bytes - a.bytes;
    } else {
      if (b.bytes !== a.bytes) return b.bytes - a.bytes;
      if (b.files !== a.files) return b.files - a.files;
    }
    return compareCodeUnit(a.path, b.path);
  });
  return entries.slice(0, MAX_TOP_COPIED_PATHS);
}

function formatWarningPath(value: string): string {
  return value.replace(/[\\\x00-\x1f\x7f]/g, ch => {
    if (ch === '\\') return '\\\\';
    if (ch === '\n') return '\\n';
    if (ch === '\r') return '\\r';
    if (ch === '\t') return '\\t';
    return `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`;
  });
}

function formatLargeCopyWarning(copiedBytes: number, copiedFiles: number, topPaths: { path: string; bytes: number; files: number }[]): string {
  const topSummary = ` Top copied paths: ${topPaths.map(entry => `${formatWarningPath(entry.path)} (${formatBytes(entry.bytes)}, ${entry.files === 1 ? '1 file' : `${entry.files} files`})`).join(', ')}.`;
  return `Warning: Copying a large project (${formatBytes(copiedBytes)}, ${copiedFiles} files) into a temporary directory. ` +
    'Consider passing --copy-exclude-gitignore (or setting "copyExcludeGitignore": true), excluding large directories with --copy-exclude <PATH>, or setting "copyExclude" in targeted-mutation.config.json.' +
    topSummary;
}

function largeCopyWarningKey(source: string, exclusions: string[], inclusions: string[], largeCopyBytes: number, largeCopyFiles: number): string {
  return JSON.stringify([
    normalizeExclusionKey(source),
    exclusions.map(normalizeExclusionKey).sort(compareCodeUnit),
    inclusions.map(normalizeExclusionKey).sort(compareCodeUnit),
    String(largeCopyBytes),
    String(largeCopyFiles),
  ]);
}

function workspaceSignature(st: import('node:fs').BigIntStats): string {
  return st.isDirectory() ? `d:${st.mode}:${st.ino}` : `${st.mode}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

function snapshotWorkspaceTree(root: string): Map<string, string> {
  const entries = new Map<string, string>();
  entries.set('', workspaceSignature(lstatSync(root, { bigint: true })));
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = resolve(dir, name);
      const st = lstatSync(full, { bigint: true });
      entries.set(relative(root, full), workspaceSignature(st));
      // Include private module caches but never descend into linked dependencies.
      if (st.isDirectory()) walk(full);
    }
  };
  walk(root);
  return entries;
}

function workspaceTreeChanged(before: Map<string, string>, root: string): boolean {
  const after = snapshotWorkspaceTree(root);
  if (after.size !== before.size) return true;
  for (const [rel, sig] of before) {
    if (after.get(rel) !== sig) return true;
  }
  return false;
}

function findAncestorModulesList(source: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let cursor = dirname(source);
  for (;;) {
    const candidate = resolve(cursor, 'node_modules');
    if (statSync(candidate, { throwIfNoEntry: false })?.isDirectory()) {
      const real = canonicalPath(candidate);
      if (!seen.has(real)) {
        seen.add(real);
        out.push(real);
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) return out;
    cursor = parent;
  }
}

export interface CopyOptions {
  requiredFiles?: string[];
  exclude?: string[];
  include?: string[];
  onProgress?: (message: string) => void;
  onLargeCopy?: (info: { bytes: number; files: number; topPaths: { path: string; bytes: number; files: number }[]; message: string }) => void;
  largeCopyBytes?: number;
  largeCopyFiles?: number;
}

export type ProjectCopy = ReturnType<typeof createCopy>;

export interface WithCopyOptions extends CopyOptions {
  // A `ProjectCopy` made earlier. It is used once; a copy that is already claimed is ignored.
  reuseCopy?: unknown;
  onBeforeCleanup?: (root: string, temp: string) => void;
}

export function createCopy(project: string, {
  exclude = [],
  include = [],
  requiredFiles = [],
  onProgress,
  onLargeCopy,
  largeCopyBytes = DEFAULT_LARGE_COPY_BYTES,
  largeCopyFiles = DEFAULT_LARGE_COPY_FILES,
}: CopyOptions = {}) {
  const source = canonicalPath(project);
  const exclusions = resolveCopyExclusions(source, exclude);
  const inclusions = resolveCopyInclusions(source, include);
  const required = new Set(requiredFiles.map(file => resolve(source, file)));
  const parent = copyParentDirectory();
  // A copy made below the project would have to contain itself.
  const parentFromSource = relative(source, canonicalPath(parent));
  if (parentFromSource === '' || (parentFromSource !== '..' && !parentFromSource.startsWith('..' + sep) && !isAbsolute(parentFromSource))) {
    throw new Error(`The directory for project copies (${parent}) is inside the project; pass --temp-dir (or TMT_TMPDIR) a directory outside ${source}`);
  }
  const temp = canonicalPath(mkdtempSync(resolve(parent, 'tmt-')));
  registerActiveCopy(temp);
  acquireCopySlot(temp);
  let removed = false;
  let claimed = false;
  let busy = false;
  const dispose = () => {
    if (removed) return;
    try {
      removeCopy(temp);
      removed = true;
      busy = false;
      unregisterActiveCopy(temp);
    } finally {
      releaseCopySlot(temp);
    }
  };
  const claim = () => {
    if (claimed || removed || busy) return false;
    claimed = true;
    return true;
  };
  const beginUse = () => {
    if (claimed || removed || busy) return false;
    busy = true;
    return true;
  };
  const endUse = () => {
    busy = false;
  };
  try {
    const root = resolve(temp, 'project');
    mkdirSync(resolve(temp, 'tmp'));
    const moduleTrees: string[] = [];
    const statsByKey = new Map<string, { bytes: number; files: number; topDir: string }>();
    const dirsWithSubdirs = new Set<string>();
    let copiedFiles = 0;
    let copiedBytes = 0;
    const copyStarted = Date.now();
    let lastProgressAt = copyStarted;
    onProgress?.('Copying project to temporary workspace...');
    cpSync(source, root, {
      recursive: true,
      // Copy-on-write where the file system offers it (APFS, Btrfs, XFS); an ordinary copy elsewhere.
      mode: constants.COPYFILE_FICLONE,
      filter(path) {
        if (path !== source && basename(path) === 'node_modules' && !exclusions.includes(path) &&
            !copyPathIsExcluded(source, dirname(path), exclusions, inclusions) &&
            statSync(path, { throwIfNoEntry: false })?.isDirectory()) moduleTrees.push(path);
        // The filter sees a directory before its entries, so a worktree is recognized at its own root.
        const keep = !copyPathIsExcluded(source, path, exclusions, inclusions) &&
          !(isLinkedWorktree(path) && nestedWorktreeOf(source, path, inclusions));
        if (keep && path !== source) {
          const st = lstatSync(path, { throwIfNoEntry: false });
          if (st?.isFile()) {
            const name = basename(path);
            const env = (name === '.env' || name.startsWith('.env.')) && !/\.(?:[cm]?[jt]sx?|vue|svelte)$/i.test(path) &&
              !required.has(path) && !inclusions.includes(path);
            if (env) {
              try {
                accessSync(path, constants.R_OK);
              } catch (error) {
                const { code } = error as NodeJS.ErrnoException;
                if (code !== 'EACCES' && code !== 'EPERM') throw error;
                const key = JSON.stringify([source, relative(source, path)]);
                if (warnedUnreadableEnv.has(key)) return false;
                warnedUnreadableEnv.add(key);
                const warning = `Warning: skipping unreadable ${JSON.stringify(relative(source, path))} (${code})`;
                if (onProgress) onProgress(warning);
                else process.stderr.write(warning + '\n');
                return false;
              }
            }
            copiedFiles++;
            copiedBytes += st.size;
            recordCopyStats(statsByKey, dirsWithSubdirs, source, path, st.size);
            if (onProgress) {
              const now = Date.now();
              if (now - lastProgressAt >= 2_000) {
                lastProgressAt = now;
                onProgress(`Copying project (${copiedFiles} files, ${formatBytes(copiedBytes)})...`);
              }
            }
          }
        }
        return keep;
      },
    });
    if (copiedFiles > 0 && (copiedBytes >= largeCopyBytes || copiedFiles >= largeCopyFiles)) {
      const topPaths = selectTopCopiedPaths(statsByKey, dirsWithSubdirs, copiedBytes < largeCopyBytes);
      const message = formatLargeCopyWarning(copiedBytes, copiedFiles, topPaths);
      if (onLargeCopy) {
        onLargeCopy({ bytes: copiedBytes, files: copiedFiles, topPaths, message });
      } else {
        const key = largeCopyWarningKey(source, exclusions, inclusions, largeCopyBytes, largeCopyFiles);
        if (!warnedLargeCopies.has(key)) {
          warnedLargeCopies.add(key);
          process.stderr.write(message + '\n');
        }
      }
    }
    if (onProgress && (Date.now() - copyStarted >= 500 || copiedFiles >= 1_000)) {
      onProgress(`Copied ${copiedFiles} files (${formatBytes(copiedBytes)}).`);
    }
    rebaseCopiedLinks(source, root);
    const projectModules = resolve(source, 'node_modules');
    const hasLocalModules = moduleTrees.includes(projectModules);
    const ancestorModulesList = findAncestorModulesList(source);
    const tools = toolLinks(source, projectModules, Boolean(hasLocalModules || ancestorModulesList.length));
    for (const modules of moduleTrees) {
      linkInstalledModules(
        source,
        root,
        modules,
        resolve(root, relative(source, modules)),
        modules === projectModules ? tools : [],
        modules === projectModules ? ancestorModulesList : [],
      );
    }
    if (!hasLocalModules) {
      if (ancestorModulesList.length) {
        linkInstalledModules(source, root, null, resolve(root, 'node_modules'), tools, ancestorModulesList);
      } else {
        linkModules(resolve(root, 'node_modules'), tools);
        for (const name of MODULE_CACHE_DIRECTORIES) mkdirSync(resolve(root, 'node_modules', name), { recursive: true });
      }
    }
    return { root, temp, dispose, claim, beginUse, endUse };
  } catch (error) {
    dispose();
    throw error;
  }
}

export function withCopy<T>(project: string, action: (root: string, temp: string) => T, {
  reuseCopy,
  exclude = [],
  include = [],
  requiredFiles = [],
  onProgress,
  onLargeCopy,
  onBeforeCleanup,
  largeCopyBytes = DEFAULT_LARGE_COPY_BYTES,
  largeCopyFiles = DEFAULT_LARGE_COPY_FILES,
}: WithCopyOptions = {}): T {
  const copy = (reuseCopy as Partial<ProjectCopy> | null | undefined)?.claim?.()
    ? reuseCopy as ProjectCopy
    : createCopy(project, { exclude, include, requiredFiles, onProgress, onLargeCopy, largeCopyBytes, largeCopyFiles });
  if (typeof onBeforeCleanup === 'function') {
    setActiveCopyCleanupHook(copy.temp, () => onBeforeCleanup(copy.root, copy.temp));
  }
  let pending = false;
  try {
    const result = action(copy.root, copy.temp);
    // An action that is still running keeps its copy until it settles.
    pending = typeof (result as Partial<PromiseLike<unknown>> | null | undefined)?.then === 'function';
    return pending ? (result as Promise<unknown>).finally(copy.dispose) as T : result;
  } finally {
    if (!pending) copy.dispose();
  }
}

export function vitestVersionString(manifestPath: string): string {
  return JSON.parse(readFileSync(manifestPath, 'utf8')).version ?? '';
}

export function vitestMajorVersion(manifestPath: string): number {
  return Number.parseInt(vitestVersionString(manifestPath).split('.')[0], 10);
}

function parseVitestVersion(versionOrMajor: string | number | undefined) {
  if (typeof versionOrMajor === 'number') {
    return { major: versionOrMajor, minor: versionOrMajor === 4 ? 1 : 0, patch: 0 };
  }
  const [major = NaN, minor = 0, patch = 0] = String(versionOrMajor ?? '')
    .split('-')[0]
    .split('.')
    .map(part => Number.parseInt(part, 10));
  return { major, minor, patch };
}

function hasExperimentalFsModuleCache(major: number, minor: number, patch: number): boolean {
  return major === 4 && (minor > 0 || patch >= 11);
}

export function vitestCacheCliArgs(versionOrMajor: string | number | undefined, fsModuleCacheDir?: string): string[] {
  const { major, minor, patch } = parseVitestVersion(versionOrMajor);
  if (major >= 5) {
    return [
      '--no-cache',
      '--no-fsModuleCache',
      ...(fsModuleCacheDir ? [`--fsModuleCachePath=${fsModuleCacheDir}`] : []),
    ];
  }
  if (hasExperimentalFsModuleCache(major, minor, patch)) {
    return [
      '--no-cache',
      '--experimental.fsModuleCache=false',
      ...(fsModuleCacheDir ? [`--experimental.fsModuleCachePath=${fsModuleCacheDir}`] : []),
    ];
  }
  return ['--no-cache'];
}

export function vitestServerCacheOptions(versionOrMajor: string | number | undefined, fsModuleCacheDir?: string): VitestServerCacheOptions {
  const { major, minor, patch } = parseVitestVersion(versionOrMajor);
  if (major >= 5) {
    return {
      cache: false,
      fsModuleCache: false,
      ...(fsModuleCacheDir ? { fsModuleCachePath: fsModuleCacheDir } : {}),
    };
  }
  if (hasExperimentalFsModuleCache(major, minor, patch)) {
    return {
      cache: false,
      experimental: {
        fsModuleCache: false,
        ...(fsModuleCacheDir ? { fsModuleCachePath: fsModuleCacheDir } : {}),
      },
    };
  }
  return { cache: false };
}

function sanitizeInlineTestConfig(major: number, minor: number, patch: number, testConfig: InlineTestConfig | null | undefined, fsModuleCacheDir?: string): void {
  if (!testConfig || typeof testConfig !== 'object') return;
  if (major >= 5) {
    testConfig.fsModuleCache = false;
    if (fsModuleCacheDir) testConfig.fsModuleCachePath = fsModuleCacheDir;
  } else if (hasExperimentalFsModuleCache(major, minor, patch)) {
    testConfig.experimental = {
      ...testConfig.experimental,
      fsModuleCache: false,
      ...(fsModuleCacheDir ? { fsModuleCachePath: fsModuleCacheDir } : {}),
    };
  }
}

export function vitestDisableFsCachePlugin(versionOrMajor: string | number | undefined, fsModuleCacheDir?: string) {
  const { major, minor, patch } = parseVitestVersion(versionOrMajor);
  return {
    name: 'tmt:disable-fs-module-cache',
    enforce: 'post',
    config(userConfig: { test?: InlineTestConfig } | null | undefined) {
      if (!userConfig || typeof userConfig !== 'object') return;
      sanitizeInlineTestConfig(major, minor, patch, userConfig.test, fsModuleCacheDir);
      if (Array.isArray(userConfig.test?.projects)) {
        for (const entry of userConfig.test!.projects) {
          if (entry && typeof entry === 'object') {
            sanitizeInlineTestConfig(major, minor, patch, entry.test, fsModuleCacheDir);
          }
        }
      }
    },
  };
}

export function disableProjectFsModuleCache(versionOrMajor: string | number | undefined, projectConfig: unknown, vitestInstance: unknown): void {
  const { major, minor, patch } = parseVitestVersion(versionOrMajor);
  if (projectConfig) {
    if (major >= 5) (projectConfig as InlineTestConfig).fsModuleCache = false;
    else if (hasExperimentalFsModuleCache(major, minor, patch) && (projectConfig as InlineTestConfig).experimental) {
      (projectConfig as InlineTestConfig).experimental!.fsModuleCache = false;
    }
  }
  if ((vitestInstance as FsCacheOwner | null)?._fsCache) (vitestInstance as FsCacheOwner)._fsCache!.getMemoryCachePath = () => null;
  if ((vitestInstance as FsCacheOwner | null)?.cache?._modules) (vitestInstance as FsCacheOwner).cache!._modules!.getMemoryCachePath = () => null;
}

export function invalidateVitestSessionModules(instance: InvalidatableVitest | null | undefined, files: string[] = []): void {
  for (const file of files) {
    if (file) instance?.invalidateFile?.(file.replaceAll('\\', '/'));
  }
  instance?.vite?.moduleGraph?.invalidateAll?.();
  for (const environment of Object.values(instance?.vite?.environments ?? {})) {
    environment?.moduleGraph?.invalidateAll?.();
  }
  for (const project of (instance?.projects ?? []) as ReadonlyArray<{ vite?: ViteServerModules }>) {
    project.vite?.moduleGraph?.invalidateAll?.();
    for (const environment of Object.values(project.vite?.environments ?? {})) {
      environment?.moduleGraph?.invalidateAll?.();
    }
  }
}

export function resolveVitestRunnerEntry(vitestManifestPath: string): string {
  const version = vitestVersionString(vitestManifestPath);
  const vitestRequire = createRequire(vitestManifestPath);
  const resolved = version.startsWith('4.')
    ? vitestRequire.resolve('@vitest/runner')
    : vitestRequire.resolve('vitest/internal/browser');
  return pathToFileURL(canonicalPath(resolved)).href;
}

export const typecheckAdvice = 'Use --config extending your config with test: { typecheck: { enabled: false } } for a warm session, or --test to narrow source-rewrite.';

export function classifyVitestSessionSupport(version: unknown, projectConfigs: readonly unknown[] = [], { allowGlobalSetup = true, rootGlobalSetup }: { allowGlobalSetup?: boolean; rootGlobalSetup?: string | readonly unknown[] } = {}) {
  if (typeof version !== 'string' || !/^[45]\./.test(version)) {
    return { supported: false, supportsIds: false, reason: `The Vitest session requires Vitest 4 or 5, found ${version}` };
  }
  const supportsIds = !version.startsWith('4.0.');
  if (!allowGlobalSetup && (rootGlobalSetup?.length || (projectConfigs as readonly SessionProjectConfig[]).some(config => config?.globalSetup?.length))) {
    return {
      supported: false,
      supportsIds,
      reason: 'Warm Vitest session does not support globalSetup',
    };
  }
  for (const config of projectConfigs as readonly SessionProjectConfig[]) {
    if (config?.typecheck?.enabled) {
      return { supported: false, supportsIds, reason: `Vitest typecheck.enabled prevents warm sessions. ${typecheckAdvice}` };
    }
    if (config?.browser?.enabled || config?.runner ||
        config?.experimental?.viteModuleRunner === false) {
      return {
        supported: false,
        supportsIds,
        reason: 'The Vitest session requires the default Vitest runner with the Vite module runner and without browser mode or type checking',
      };
    }
  }
  return { supported: true, supportsIds, reason: null };
}

// Filtering project names and filenames separately can run their entire Cartesian product.
export function selectVitestSpecs<T>(workspace: string, specs: T[], selected?: readonly unknown[]): T[] {
  if (!selected?.length) return specs;
  const key = (project: string | undefined, file: string) => JSON.stringify([project ?? '', inside(workspace, file)]);
  const missing = new Set((selected as readonly TestSpecSelection[]).map(({ project, file }) => key(project, file)));
  const chosen = specs.filter(spec => missing.delete(key((spec as VitestSpecification).project.name, (spec as VitestSpecification).moduleId)));
  if (missing.size) throw new Error(`Vitest test selection mismatch (missing: ${[...missing].join(', ')})`);
  return chosen;
}

// Vitest's CLI and `globTestSpecifications` match filters by case-insensitive substring, which can pull in
// sibling files whose paths contain the requested path (e.g. `intlFormatDistance/test.ts` for `formatDistance/test.ts`).
// Filter specifications by exact canonical path instead.
export function selectExactVitestFiles<T>(
  workspace: string,
  specs: T[],
  testFiles?: readonly string[],
  testProjects?: readonly string[],
): T[] {
  if (!testFiles?.length) return specs;
  const order = new Map<string, number>();
  for (const file of testFiles) {
    const resolved = inside(workspace, file);
    if (!order.has(resolved)) order.set(resolved, order.size);
  }
  const allowedProjects = testProjects?.length ? new Set(testProjects.filter(Boolean)) : null;
  const matched = new Set<string>();
  const chosen: Array<{ spec: T; index: number }> = [];
  for (const spec of specs) {
    const typed = spec as VitestSpecification;
    let resolved: string;
    try {
      resolved = inside(workspace, typed.moduleId);
    } catch {
      continue;
    }
    const index = order.get(resolved);
    if (index === undefined) continue;
    if (allowedProjects && !allowedProjects.has(typed.project.name ?? '')) continue;
    matched.add(resolved);
    chosen.push({ spec, index });
  }
  const missing = [...order.keys()]
    .filter(file => !matched.has(file))
    .map(file => relative(workspace, file).replaceAll('\\', '/'));
  if (missing.length) {
    throw new Error(`Vitest test selection mismatch (missing: ${missing.join(', ')}; unexpected: none)`);
  }
  chosen.sort((a, b) => a.index - b.index);
  return chosen.map(entry => entry.spec);
}

// How one Vitest run is started, shared by the blocking and the concurrent form.
function vitestCommand(root: string, temp: string, { trace, config, testFiles = [], project, testProjects = project ?? [], testSpecs, product = false, trial = false, active, probePreload, synchronousTrace, timeout = 60_000, workers = 1, concurrency = 1, bail = false }: VitestRunSettings = {}) {
  const manifestPath = runnerPackage(root, 'vitest', config);
  const vitest = resolve(dirname(manifestPath), 'vitest.mjs');
  const vitestVersion = vitestVersionString(manifestPath);
  const testsToRun = [...new Set<string>(testFiles.map(file => inside(root, file)))];
  const cliTestsToRun = testsToRun.map(file => relative(root, file).replaceAll('\\', '/'));
  const projectArgs = [...new Set<string>(testProjects.filter(Boolean))].flatMap(name => ['--project', name]);
  const configuration = config === undefined ? [] : ['--config', inside(root, config)];
  const report = resolve(temp, 'vitest.json');
  rmSync(report, { force: true });
  const cache = resolve(temp, 'vite-cache');
  const fsModuleCacheDir = resolve(temp, 'vitest-fs-cache');
  mkdirSync(cache, { recursive: true });
  const workerArgs = workers > 1
    ? [`--maxWorkers=${workers}`, '--maxConcurrency=1']
    : ['--maxWorkers=1', '--maxConcurrency=1', '--no-file-parallelism'];
  const cacheArgs = vitestCacheCliArgs(vitestVersion, fsModuleCacheDir);
  const useExactSpecWorker = product && (Boolean(testSpecs?.length) || (testsToRun.length > 0 && parseVitestVersion(vitestVersion).major >= 3));
  // Vite-node in Vitest 3 can reject a reporter outside the workspace's filesystem allowlist.
  const localReporter = product && !useExactSpecWorker && vitestVersion.startsWith('3.')
    ? resolve(root, `.tmt-reporter-${randomUUID()}.mjs`) : undefined;
  let runner;
  if (useExactSpecWorker) {
    const input = resolve(temp, 'vitest-specs.json');
    writeFileSync(input, JSON.stringify({
      workspace: root,
      config,
      testSpecs,
      testFiles: cliTestsToRun,
      testProjects: [...new Set<string>(testProjects.filter(Boolean))],
      workers,
      bail,
    }));
    runner = [specWorker, input];
  } else {
    // A project's coverage thresholds would fail a run whose tests all pass, and its provider costs time in every run.
    const reporterArg = process.platform === 'win32' ? (localReporter ?? reporter).replaceAll('\\', '/') : (localReporter ?? reporter);
    runner = [vitest, 'run', '--coverage.enabled=false', ...workerArgs, ...(bail ? ['--bail=1'] : []), ...cacheArgs, ...configuration, ...projectArgs,
      ...(product ? ['--reporter', reporterArg] : ['--reporter=json', '--outputFile', report]), ...cliTestsToRun];
  }
  return { report, testsToRun, product, trial, timeout, bail, vitestVersion, localReporter, args: [supervisor, resolve(temp, 'vitest.pid'), String(timeout), ...runner], options: {
    cwd: root,
    env: {
      ...process.env,
      ...(useExactSpecWorker ? { TEST: 'true', VITEST: 'true', NODE_ENV: process.env.NODE_ENV ?? 'test' } : {}),
      ...copyEnvironment(temp), CI: 'true', VITE_CACHE_DIR: cache,
      VITEST_FS_MODULE_CACHE: 'false', VITEST_FS_MODULE_CACHE_PATH: fsModuleCacheDir,
      TMT_WORKSPACE: root, TMT_REPORT: report, TMT_VITEST_MANIFEST: manifestPath,
      TMT_TRACE: trace ?? '', TMT_ACTIVE_SITE: active ?? '', TMT_TRACE_SYNC: synchronousTrace ? '1' : '',
      NODE_OPTIONS: trialNodeOptions([copyEnvironment(temp).NODE_OPTIONS ?? process.env.NODE_OPTIONS,
        probePreload && '--require=' + JSON.stringify(probePreload)].filter(Boolean).join(' '), workers * concurrency),
    },
    encoding: 'utf8' as const,
    timeout: timeout + 5000,
    maxBuffer: 4 * 1024 * 1024,
  } };
}

export function vitestOutcome(root: string, { report, testsToRun, product, trial, timeout, bail, vitestVersion }: ReturnType<typeof vitestCommand>, result: Pick<SupervisedResult, 'status' | 'stdout' | 'stderr' | 'error'>): VitestRunOutcome {
  // Keep stderr after stdout so tail-truncated CLI diagnostics retain the actual failure message.
  const diagnostic = (reason: string) => [
    result.stdout, result.stderr, result.error?.message,
    `Vitest ${vitestVersion} (exit code ${result.status ?? 'unknown'}): ${reason}`,
  ].filter(Boolean).join('\n');
  if (result.status === 124 || result.error?.code === 'ETIMEDOUT') {
    return { status: 'timeout', statusReason: `Vitest timed out after ${Math.round(timeout / 1000)}s`, output: diagnostic('timed out') };
  }
  const runnerError = (reason: string): VitestRunOutcome => {
    const oom = result.status !== 0 && oomReason(result.stderr + '\n' + result.stdout);
    return oom ? { status: 'error', statusReason: oom, output: diagnostic(oom) } : { status: 'error', output: diagnostic(reason) };
  };
  if (result.error || !existsSync(report)) {
    const selectionMismatch = /^(?:Error: )?(Vitest test selection mismatch \(missing: [^\r\n]*\))$/m.exec(`${result.stderr}\n${result.stdout}`)?.[1];
    if (selectionMismatch) {
      return { status: 'error', statusReason: selectionMismatch, output: diagnostic('test selection mismatch') };
    }
    const missingWithoutCrash = !result.error && !existsSync(report);
    const hint = product && missingWithoutCrash && parseVitestVersion(vitestVersion).major < 3
      ? ' The TMT reporter requires onTestRunEnd (Vitest 3 or later); upgrading Vitest may resolve a missing report.' : '';
    return runnerError((existsSync(report) ? 'runner failed' : 'missing vitest.json report') + hint);
  }
  let data;
  try {
    data = JSON.parse(readFileSync(report, 'utf8'));
  } catch (error) {
    return runnerError(`cannot read vitest.json: ${error}`);
  }
  if (result.status === null || result.status === 134) return runnerError('runner terminated');
  if (product) {
    const workerFailure = trial ? oomReason(result.stderr + '\n' + result.stdout) : undefined;
    let missingWorkerError: string | undefined = trial && !data.errors?.length ? workerFailure : undefined;
    const failed = (data.tests as TestCaseResult[]).filter(test => test.status === 'failed');
    const hasWorkerError = Boolean(workerFailure) || (data.errors ?? []).some((e: unknown) =>
      /heap limit|out of memory|ENOMEM|ERR_WORKER|SIG(?:KILL|TERM|ABRT|SEGV)|allocation failed|worker (?:exited|terminated)/i.test(String(e)));
    if (testsToRun.length) {
      const expected = new Set<string>(testsToRun.map(file => relative(root, file)));
      const actual = new Set<string>(data.modules);
      const missing = [...expected].filter(file => !actual.has(file));
      const unexpected = [...actual].filter(file => !expected.has(file));
      const partialFailure = trial && result.status !== 0 && hasWorkerError &&
        failed.length > 0 && failed.every(test => test.file !== undefined && actual.has(test.file));
      if (unexpected.length || (missing.length && !partialFailure)) {
        const mismatchSummary = `Vitest test selection mismatch (missing: ${missing.join(', ') || 'none'}; unexpected: ${unexpected.join(', ') || 'none'})`;
        const detail = diagnostic('test selection mismatch');
        return {
          status: 'error',
          statusReason: mismatchSummary,
          output: `${mismatchSummary}${detail ? '\n' + detail : ''}`,
          files: data.modules ?? [], errors: data.errors, fileErrors: data.fileErrors ?? [],
        };
      }
    }
    const passedCount = (data.tests as TestCaseResult[]).filter(test => test.status === 'passed').length;
    const skippedCount = (data.tests as TestCaseResult[]).filter(test => ['skipped', 'skip', 'todo', 'pending'].includes(test.status)).length;
    // Vitest calls a run that bailed `interrupted`, like one that was cancelled for another reason.
    const bailed = bail && failed.length > 0;
    const complete = data.reason === 'passed' || data.reason === 'failed' || (bailed && data.reason === 'interrupted');
    const isTimeout = Boolean(data.timeout || failed.some(test => test.timeout));
    const nonMutationErrorPattern = /heap limit|ERR_WORKER|SIG(?:KILL|TERM|ABRT|SEGV)|unexpected token|invalid config(?:uration)?\b|failed to load config|failed to (?:resolve|parse|transform)|worker (?:exited|terminated)/i;
    // Only a completed mutation run with runnable tests can attribute an unhandled exception to the edit.
    const runtimeFailure = trial && complete && result.status === 1 && passedCount + failed.length > 0 &&
      data.errors.length > 0 && data.unhandledDetails?.length === data.errors.length &&
      !oomReason(result.stderr + '\n' + result.stdout) &&
      data.errors.every((message: unknown, i: number) =>
        data.unhandledDetails[i].name !== 'SyntaxError' &&
        typeof message === 'string' &&
        !environmentError.test(message) && !environmentError.test(data.unhandledDetails[i].code ?? '') &&
        !nonMutationErrorPattern.test(message));
    // A mutation that throws synchronously while loading a previously-passing test file (e.g. inside describe())
    // is a runtime kill in both warm sessions and source-rewrite / --audit runs.
    const fileRuntimeFailure = trial && complete && result.status === 1 &&
      !oomReason(result.stderr + '\n' + result.stdout) &&
      Array.isArray(data.fileErrors) && data.fileErrors.length > 0 &&
      data.fileErrors.length === data.errors.length &&
      data.fileErrors.every((entry: { name?: unknown; code?: unknown; message?: unknown; hook?: unknown }) =>
        !entry.hook &&
        entry.name !== 'SyntaxError' &&
        typeof entry.message === 'string' &&
        !environmentError.test(entry.message) && !environmentError.test(String(entry.code ?? '')) &&
        !nonMutationErrorPattern.test(entry.message));
    const status = isTimeout ? 'timeout'
      : (runtimeFailure || fileRuntimeFailure) ? 'failed'
      : trial && result.status !== 0 && failed.length > 0 && (complete || hasWorkerError || Boolean(data.errors?.length)) ? 'failed'
      : !complete || data.errors.length ? 'error'
        : result.status === 1 && failed.length ? 'failed'
          : result.status === 0 && passedCount > 0 && !failed.length ? 'passed' : 'error';
    if (status === 'error') {
      const failure = runnerError('unexpected run result');
      if (failure.statusReason) return failure;
    }
    const errors = [...(data.errors ?? [])];
    if (missingWorkerError) errors.push(missingWorkerError);
    if (status === 'error' && !errors.length && !failed.length && passedCount === 0) {
      if (skippedCount > 0) {
        errors.push(`No runnable tests were executed (0 passed, ${skippedCount} skipped).`);
      } else if (data.tests.length === 0) {
        errors.push('No tests were collected.');
      }
    }
    return {
      status,
      ...(isTimeout ? { statusReason: 'Vitest test timeout' } : {}),
      // A test the bail kept from starting stays `pending`; it has no result.
      tests: bailed ? (data.tests as VitestTestResult[]).filter(test => test.status !== 'pending') : data.tests,
      ...(bailed ? { bailed } : {}),
      ...(fileRuntimeFailure ? { failedLoadFiles: [...new Set((data.fileErrors as Array<{ file?: string }>).map(e => e.file).filter((f): f is string => typeof f === 'string'))] } : {}),
      files: data.modules ?? [],
      errors,
      moduleErrors: data.moduleErrors ?? [],
      fileErrors: data.fileErrors ?? [],
      output: status === 'error' ? diagnostic(`unexpected run result (reason: ${data.reason})`) : result.stderr + result.stdout,
    };
  }
  const canonicalRoot = canonicalPath(root);
  const tests = (data.testResults as JsonTestFile[]).flatMap(file => file.assertionResults.map(assertion => ({
    file: relative(root, file.name),
    name: workspaceName(assertion.fullName, root, canonicalRoot),
    status: assertion.status,
    failures: assertion.failureMessages,
  })));
  const failed = tests.filter(test => test.status === 'failed');
  const status = result.status === 0 && data.success && data.numPassedTests > 0 ? 'passed'
    : result.status === 1 && !data.success && failed.length > 0 &&
      (data.testResults as JsonTestFile[]).every(file => file.status !== 'failed' || file.assertionResults.some(test => test.status === 'failed'))
      ? 'failed' : 'error';
  return status === 'error' ? { ...runnerError('unexpected JSON report result'), tests } : { status, tests, output: result.stderr + result.stdout };
}

export async function resolveRelatedVitestSpecs(project: string, targetFiles: string[] = [], { config, project: projects, copyExclude = [], copyInclude = [], timeout = 60_000, onProgress, onLargeCopy, copy }: RelatedTestsOptions = {}): Promise<{ tests: string[]; specs: TestSpecSelection[]; total?: number; durationMs?: number }> {
  const root = canonicalPath(project);
  const relTargets = [...new Set(targetFiles.map(file => relative(root, inside(root, file))))];
  if (!relTargets.length) return { tests: [], specs: [], durationMs: 0 };
  // Validate Vitest availability up front before copying.
  runnerPackage(root, 'vitest', config);
  const resolveInWorkspace = async (workspace: string, temp: string) => {
    const startedAt = Date.now();
    onProgress?.('Resolving related Vitest test files...');
    const cache = resolve(temp, 'vite-cache');
    mkdirSync(cache, { recursive: true });
    const manifestPath = resolve(temp, 'related-request.json');
    const outputPath = resolve(temp, 'related-output.json');
    const pidPath = resolve(temp, 'related.pid');
    writeFileSync(manifestPath, JSON.stringify({
      workspace,
      config,
      project: projects,
      targets: relTargets,
      output: outputPath,
    }), 'utf8');
    const maxBuffer = 4 * 1024 * 1024;
    let run: SupervisedResult;
    try {
      run = await new Promise<SupervisedResult>(settle => {
        const child = spawn(process.execPath, [
          supervisor, pidPath, String(timeout),
          relatedWorker, manifestPath,
        ], {
          cwd: workspace,
          env: {
            ...process.env, ...copyEnvironment(temp), CI: 'true', VITEST: '1', NODE_ENV: 'test', VITE_CACHE_DIR: cache,
            VITEST_FS_MODULE_CACHE: 'false', VITEST_FS_MODULE_CACHE_PATH: resolve(temp, 'vitest-fs-cache'),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const out = { stdout: '', stderr: '' };
        for (const stream of ['stdout', 'stderr'] as const) {
          child[stream].setEncoding('utf8');
          child[stream].on('data', (chunk: string) => { if (out[stream].length < maxBuffer) out[stream] += chunk; });
        }
        const killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }, timeout + 5_000);
        killTimer.unref?.();
        let failure: Error | undefined;
        child.once('error', error => { failure = error; });
        child.once('close', (status, signal) => {
          clearTimeout(killTimer);
          settle({
            status,
            signal,
            ...out,
            error: failure ?? (signal && status === null ? Object.assign(new Error('Vitest related discovery did not finish in time'), { code: 'ETIMEDOUT' }) : undefined),
          });
        });
      });
    } finally {
      // Remove the finished worker PID file so a reused copy's signal handler never targets a recycled PID.
      rmSync(pidPath, { force: true });
    }
    if (run.status === 124 || run.error?.code === 'ETIMEDOUT') {
      throw Object.assign(
        new Error(`Vitest related test discovery timed out after ${Math.round(timeout / 1000)}s. Try increasing --timeout or specifying --test <FILE>.`),
        { relatedResolutionFailure: true, isTimeout: true },
      );
    }
    if (run.status !== 0 || !existsSync(outputPath)) {
      const detail = (run.stderr || run.stdout || run.error?.message || '').trim();
      throw Object.assign(
        new Error(detail || 'Failed to resolve related Vitest tests'),
        { relatedResolutionFailure: true },
      );
    }
    const { specs = [], total } = JSON.parse(readFileSync(outputPath, 'utf8')) as { specs?: TestSpecSelection[]; total?: number };
    const tests = [...new Set<string>(specs.map(spec => spec.file))].sort();
    if (!tests.length) {
      const shown = targetFiles.slice(0, 5).join(', ') + (targetFiles.length > 5 ? `, ... (${targetFiles.length} files)` : '');
      throw new Error(`No Vitest test files are related to ${shown}. Specify test files explicitly with --test <FILE>.`);
    }
    return { tests, specs, ...(total === undefined ? {} : { total }), durationMs: Math.max(0, Date.now() - startedAt) };
  };
  if (copy?.beginUse?.()) {
    try {
      const before = snapshotWorkspaceTree(copy.root!);
      const result = await resolveInWorkspace(copy.root!, copy.temp!);
      if (workspaceTreeChanged(before, copy.root!)) {
        // Vitest config or plugins modified the workspace during discovery; discard so analysis gets a clean copy.
        copy.dispose!();
      }
      return result;
    } finally {
      copy.endUse!();
    }
  }
  return withCopy(root, resolveInWorkspace, { exclude: copyExclude, include: copyInclude, onProgress, onLargeCopy });
}

export async function resolveRelatedVitestTests(project: string, targetFiles: string[] = [], options: RelatedTestsOptions = {}) {
  const { tests } = await resolveRelatedVitestSpecs(project, targetFiles, options);
  return tests;
}

export function runVitest(root: string, temp: string, settings?: VitestRunSettings) {
  const command = vitestCommand(root, temp, settings);
  if (command.localReporter) copyFileSync(reporter, command.localReporter, constants.COPYFILE_EXCL);
  try {
    return vitestOutcome(root, command, spawnSync(process.execPath, command.args, command.options));
  } finally {
    if (command.localReporter) {
      try { rmSync(command.localReporter, { force: true }); } catch { /* copy is disposed afterwards */ }
    }
  }
}

// The same run without blocking, so several project copies can run their suites side by side.
export async function runVitestAsync(root: string, temp: string, settings?: VitestRunSettings) {
  if (settings?.signal?.aborted) {
    return { status: 'error', tests: [], output: 'aborted' };
  }
  const command = vitestCommand(root, temp, settings);
  if (command.localReporter) copyFileSync(reporter, command.localReporter, constants.COPYFILE_EXCL);
  try {
    const result = await runSupervisedCommand(command, settings?.signal, 'Vitest');
    return vitestOutcome(root, command, result);
  } finally {
    if (command.localReporter) {
      try { rmSync(command.localReporter, { force: true }); } catch { /* copy is disposed afterwards */ }
    }
  }
}

// Both source-rewrite runners start runner-process.mjs. Let it shut down the runner's process
// group and flush the output before the caller disposes the copy.
export function runSupervisedCommand(command: SupervisedCommand, abortSignal: AbortSignal | undefined, label: string): Promise<SupervisedResult> {
  return new Promise(settle => {
    const child = spawn(process.execPath, command.args, { ...command.options, stdio: ['ignore', 'pipe', 'pipe'] });
    const output = { stdout: '', stderr: '' };
    for (const stream of ['stdout', 'stderr'] as const) {
      child[stream].setEncoding('utf8');
      child[stream].on('data', (chunk: string) => { if (output[stream].length < command.options.maxBuffer) output[stream] += chunk; });
    }
    let failure: Error | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (killTimer) return;
      try { child.kill('SIGTERM'); } catch {}
      killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1500);
      killTimer.unref?.();
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    if (abortSignal?.aborted) onAbort();
    child.once('error', error => { failure = error; });
    child.once('close', (status, signal) => {
      clearTimeout(killTimer);
      abortSignal?.removeEventListener('abort', onAbort);
      settle({ status, signal, ...output,
        error: failure ?? (signal && status === null ? Object.assign(new Error(label + ' did not finish in time'), { code: 'ETIMEDOUT' }) : undefined) });
    });
  });
}

// Only one outstanding attempt per lane. A changed tree, broken runner or lost copy is never lent again.
export class RewriteLane {
  private copy?: ProjectCopy;
  private clean?: Map<string, string>;

  dispose() {
    const copy = this.copy;
    this.copy = undefined;
    this.clean = undefined;
    try {
      copy?.dispose();
    } catch {
      // Disposal retries transient errors. Leave a stubborn directory registered for exit cleanup.
    }
  }

  async run<T extends { status: string; suiteTimedOut?: boolean }>(project: string, options: CopyOptions, file: string,
    execute: (root: string, temp: string, fresh: boolean) => T | Promise<T>): Promise<T> {
    const fresh = !this.copy;
    const copy = this.copy ??= createCopy(project, options);
    // createCopy already acquired the first lease.
    if (!fresh) acquireCopySlot(copy.temp);
    let restore: (() => boolean) | undefined;
    let result: T | undefined;
    try {
      restore = this.prepareRestore(copy, file);
      result = await execute(copy.root, copy.temp, fresh);
      return result;
    } finally {
      let reusable = false;
      try {
        if (result && !result.suiteTimedOut && ['passed', 'failed'].includes(result.status) && restore?.()) {
          reusable = this.reset(copy);
        }
      } catch {
        // Missing files or failed scratch cleanup invalidate the copy, not the verdict.
      }
      if (reusable) releaseCopySlot(copy.temp);
      else this.dispose();
    }
  }

  private prepareRestore(copy: ProjectCopy, file: string) {
    const path = inside(copy.root, file);
    const original = readFileSync(path);
    const identity = lstatSync(path, { bigint: true });
    const clean = this.clean ??= snapshotWorkspaceTree(copy.root);
    return () => {
      // Never follow a replacement link when restoring the source.
      const current = lstatSync(path, { bigint: true });
      if (current.ino !== identity.ino || current.dev !== identity.dev || current.nlink !== 1n ||
          current.mode !== identity.mode || canonicalPath(path) !== path) return false;
      writeFileSync(path, original);
      clean.set(relative(copy.root, path), workspaceSignature(lstatSync(path, { bigint: true })));
      return true;
    };
  }

  private reset(copy: ProjectCopy) {
    if (workspaceTreeChanged(this.clean!, copy.root)) return false;
    for (const name of readdirSync(copy.temp)) {
      if (name !== 'project') rmSync(resolve(copy.temp, name), { recursive: true, force: true });
    }
    mkdirSync(resolve(copy.temp, 'tmp'));
    return true;
  }
}
