import { execFileSync } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { canonicalPath, copyPathIsExcluded, inside, isLinkedWorktree, nestedWorktreeOf, resolveCopyExclusions, resolveCopyInclusions } from './vitest.mjs';

const sourceName = /(?<!\.d|\.test|\.spec|\.test-d|\.spec-d)\.(?:[cm]?[jt]s|[jt]sx)$/i;
const testFileName = /\.(?:test|spec)(?:-d)?\.(?:[cm]?[jt]s|[jt]sx)$/i;
const runnerConfig = /^(?:vite|vitest|playwright)(?:\.[^.]+)*\.config\.[cm]?[jt]s$/i;
const EXCLUDE_GLOB_CHARS = /[*?[\]{]/;

export function normalizeExcludePattern(root: string, rawPattern: unknown): string {
  const text = String(rawPattern ?? '').trim();
  if (!text || text.includes('\0')) {
    throw new Error(`Invalid exclude pattern: ${rawPattern}`);
  }
  const slashNorm = text.replaceAll('\\', '/');
  if (isAbsolute(text) || slashNorm.startsWith('/')) {
    throw new Error(`Exclude pattern must be inside the project: ${rawPattern}`);
  }
  const collapsed = slashNorm.replace(/\/+/g, '/');
  const stripped = collapsed.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!stripped || stripped === '.') {
    throw new Error(`Exclude pattern must be inside the project: ${rawPattern}`);
  }
  const segments = stripped.split('/');
  if (segments.some(part => part === '..')) {
    throw new Error(`Exclude pattern must be inside the project: ${rawPattern}`);
  }
  if (!EXCLUDE_GLOB_CHARS.test(stripped)) {
    const candidate = resolve(root, stripped);
    const fromRoot = relative(root, candidate);
    if (!fromRoot || isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith('..' + sep)) {
      throw new Error(`Exclude pattern must be inside the project: ${rawPattern}`);
    }
    return fromRoot.replaceAll('\\', '/');
  }
  return stripped;
}

export function matchesExcludePattern(relFile: string, normalizedPattern: string, { literal = false }: { literal?: boolean } = {}): boolean {
  const relPosix = String(relFile).replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
  if (relPosix === normalizedPattern || relPosix.startsWith(normalizedPattern + '/')) return true;
  return !literal && EXCLUDE_GLOB_CHARS.test(normalizedPattern) && posix.matchesGlob(relPosix, normalizedPattern);
}

export function filterExcludedFiles(root: string, files: string[], excludePatterns: string[] = []): string[] {
  if (!excludePatterns?.length) return files;
  // A pattern character can also be part of a real name (`src/app/[id]`): an entry that exists excludes itself
  // and what is under it, not what its pattern reading would match (`src/app/i`).
  const normalized = excludePatterns.map(pattern => normalizeExcludePattern(root, pattern)).map(pattern => {
    const literal = EXCLUDE_GLOB_CHARS.test(pattern) && existsSync(resolve(root, pattern));
    // A literal is compared as text, so `src/app/./[id]` is brought to the spelling the file list uses.
    return { pattern: literal ? posix.normalize(pattern).replace(/\/$/, '') : pattern, literal };
  });
  return files.filter(file => !normalized.some(({ pattern, literal }) => matchesExcludePattern(file, pattern, { literal })));
}

const outputDirectoryNames = new Set(['build', 'dist', 'coverage']);

// `build`, `dist` and `coverage` are generated output where a package keeps them: beside its package.json, or
// directly under the project root. Elsewhere (`src/build`) the same names are ordinary source directories.
export function isPackageOutputDirectory(root: string, dir: string, name: string): boolean {
  return outputDirectoryNames.has(name) && (dir === root || existsSync(resolve(dir, 'package.json')));
}

const testDirectoryNames = new Set(['test', 'tests', 'e2e']);

// Like output directories, `test`, `tests` and `e2e` hold a package's tests beside its package.json or directly under
// the project root, and can be ordinary source elsewhere (`src/commands/test`). `__tests__` has one meaning anywhere.
function isTestDirectory(root: string, dir: string, name: string): boolean {
  return name === '__tests__' || (testDirectoryNames.has(name) && (dir === root || existsSync(resolve(dir, 'package.json'))));
}

// Drops the files a directory, a glob or project discovery found that are tests: by name, by directory, or because
// `--test` selects them. A file written out on the command line does not pass through here.
export function withoutTestFiles(root: string, files: string[], tests: string[] = []): string[] {
  const selected = new Set(tests.map(file => resolve(root, file)));
  return files.filter(file => {
    const path = resolve(root, file);
    if (selected.has(path) || testFileName.test(path)) return false;
    for (let dir = dirname(path); dir !== root && dir !== dirname(dir); dir = dirname(dir)) {
      if (isTestDirectory(root, dirname(dir), basename(dir))) return false;
    }
    return true;
  });
}

export function listSource(root: string, exclusions: string[] = [], dir: string = root, inclusions: string[] = []): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || isPackageOutputDirectory(root, dir, entry.name)) continue;
    const path = resolve(dir, entry.name);
    if (copyPathIsExcluded(root, path, exclusions, inclusions)) continue;
    // A nested git worktree is not in the copy, so its files are not candidates either.
    if (entry.isDirectory() && isLinkedWorktree(path) && nestedWorktreeOf(root, path, inclusions)) continue;
    if (entry.isDirectory() && isTestDirectory(root, dir, entry.name)) continue;
    if (entry.isDirectory()) result.push(...listSource(root, exclusions, path, inclusions));
    if (entry.isFile() && sourceName.test(entry.name) && !runnerConfig.test(entry.name)) result.push(relative(root, path));
  }
  return result;
}

function git(root: string, args: string[], stdout: 'pipe' | number = 'pipe'): string {
  return execFileSync('git', ['--literal-pathspecs', '-C', root, ...args], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', stdout, 'pipe'],
  });
}

const gitEscapes: Record<string, string> = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '"': '"', '\\': '\\' };

function patchFile(header: string): string | undefined {
  // Renames and copies are disabled, so the two names differ only in their prefixes.
  const middle = (header.length - 1) / 2;
  if (!Number.isInteger(middle) || header[middle] !== ' ') return;
  const left = header.slice(0, middle);
  const right = header.slice(middle + 1);
  if (left.startsWith('a/') && right.startsWith('b/') && left.slice(2) === right.slice(2)) return left.slice(2);
  if (!left.startsWith('"a/') || !right.startsWith('"b/') || !left.endsWith('"') || left.slice(3) !== right.slice(3)) return;
  const path = left.slice(3, -1);
  const octets = path.replace(/\\([abfnrtv"\\]|[0-3][0-7]{2})/g, (_, escape) =>
    gitEscapes[escape] ?? String.fromCharCode(Number.parseInt(escape, 8)));
  const bytes = Buffer.from(octets, 'latin1');
  if (isUtf8(bytes)) return bytes.toString('utf8');
}

function fromGitPath(file: string): string {
  return sep === '/' ? file : file.replaceAll('/', sep);
}

function readPatchRanges(chunks: Iterable<string>, files: string[]): Map<string, Array<[number, number]>> | undefined {
  const ranges = new Map<string, Array<[number, number]>>(files.map(file => [file, []]));
  const seen = new Set<string>();
  let current: Array<[number, number]> | null | undefined = files.length === 1 ? ranges.get(files[0]) : null;
  for (const chunk of chunks) {
    for (const [, header, start, count] of chunk.matchAll(/(?:^|\n)(?:diff --git ([^\n]*)|@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@)/g)) {
      if (header !== undefined) {
        if (files.length === 1) continue;
        const path = patchFile(header);
        if (path === undefined) return;
        const file = fromGitPath(path);
        if (!ranges.has(file) || seen.has(file)) return;
        seen.add(file);
        current = ranges.get(file);
      } else {
        if (!current) return;
        const first = Number(start);
        const length = count === undefined ? 1 : Number(count);
        if (length) current.push([first, first + length - 1]);
      }
    }
  }
  return ranges;
}

function* patchLines(fd: number): Generator<string> {
  const block = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  let prefix = '';
  for (;;) {
    const length = readSync(fd, block, 0, block.length, position);
    if (!length) break;
    position += length;
    let from = 0;
    while (from < length) {
      const next = block.subarray(from, length).indexOf(10);
      const end = next === -1 ? length : from + next;
      // Git quotes non-ASCII paths. Line headers fit inside this prefix even in
      // patches with source lines larger than the in-memory output limit.
      if (prefix.length < block.length) {
        prefix += block.toString('latin1', from, Math.min(end, from + block.length - prefix.length));
      }
      if (next === -1) break;
      yield prefix;
      prefix = '';
      from = end + 1;
    }
  }
  if (prefix) yield prefix;
}

function diffRanges(root: string, revision: string, files: string[]): Map<string, Array<[number, number]>> | undefined {
  const pathspecs = sep === '/' ? files : files.map(file => file.replaceAll(sep, '/'));
  const args = ['-c', 'core.quotePath=true', 'diff', '--text', '--relative', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames',
    '--src-prefix=a/', '--dst-prefix=b/', '--unified=0', revision, '--', ...pathspecs];
  try {
    return readPatchRanges([git(root, args)], files);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOBUFS') throw error;
  }
  const directory = mkdtempSync(resolve(tmpdir(), 'tmt-diff-'));
  try {
    const fd = openSync(resolve(directory, 'patch'), 'wx+');
    try {
      git(root, args, fd);
      return readPatchRanges(patchLines(fd), files);
    } finally {
      closeSync(fd);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function changedRanges(root: string, revision: string, files: string[]): Map<string, Array<[number, number]> | undefined> {
  const ranges = new Map<string, Array<[number, number]> | undefined>();
  // Leave room for Git's fixed arguments, workspace path and quoting on Windows.
  const pathBudget = process.platform === 'win32' ? Math.min(16 * 1024, Math.max(0, 30_000 - root.length)) : 32 * 1024;
  let batch: string[] = [];
  let bytes = 0;
  function readBatch(): void {
    if (!batch.length) return;
    const result = diffRanges(root, revision, batch);
    if (result) {
      for (const [file, lines] of result) ranges.set(file, lines);
    } else {
      // Custom submodule diff formats can interleave nested file headers.
      for (const file of batch) ranges.set(file, diffRanges(root, revision, [file])?.get(file));
    }
    batch = [];
    bytes = 0;
  }
  for (const file of files) {
    const size = Buffer.byteLength(file) + 3;
    if (bytes + size > pathBudget) readBatch();
    batch.push(file);
    bytes += size;
  }
  readBatch();
  return ranges;
}

export interface SelectScopeOptions {
  lines?: string[];
  since?: string;
  'copy-exclude'?: string[];
  'copy-include'?: string[];
  exclude?: string[];
  test?: string[];
  emptyScope?: boolean;
  keepDeletionOnly?: boolean;
  onChangedScope?: (scope: ScopeEntry[]) => void;
  [key: string]: unknown;
}

export interface ScopeEntry {
  file: string;
  selected: (line: number) => boolean;
  changed?: Array<[number, number]>;
}

export function selectScope(rawRoot: string, files: string[] = [], { lines = [], since, 'copy-exclude': copyExclude, 'copy-include': copyInclude, exclude = [], test = [], emptyScope = false, keepDeletionOnly = false, onChangedScope }: SelectScopeOptions = {}): ScopeEntry[] {
  const root = canonicalPath(rawRoot);
  const exclusions = resolveCopyExclusions(root, copyExclude);
  const inclusions = resolveCopyInclusions(root, copyInclude);
  function sourceFile(file: string): string {
    const path = inside(root, file);
    if (copyPathIsExcluded(root, resolve(root, file), exclusions, inclusions) || copyPathIsExcluded(root, path, exclusions, inclusions) ||
        nestedWorktreeOf(root, dirname(path), inclusions)) {
      throw new Error(`Source is excluded from trial copies: ${file}`);
    }
    return relative(root, path);
  }

  const lineCounts = new Map<string, number>();
  const countLines = (file: string): number => {
    if (lineCounts.has(file)) return lineCounts.get(file)!;
    const full = resolve(root, file);
    const st = statSync(full, { throwIfNoEntry: false });
    if (!st?.isFile()) {
      throw new Error(`Expected --lines target to be a regular file: ${file.replaceAll('\\', '/')}`);
    }
    const text = readFileSync(full, 'utf8');
    let count = 0;
    if (text.length > 0) {
      const parts = text.split(/\r\n|[\n\r\u2028\u2029]/);
      count = /(?:\r\n|[\n\r\u2028\u2029])$/.test(text) ? parts.length - 1 : parts.length;
    }
    lineCounts.set(file, count);
    return count;
  };

  const ranges = new Map<string, Array<[number, number]>>();
  for (const entry of lines) {
    const match = /^(.*):(\d+)(?:-(\d+))?$/.exec(entry);
    if (match) match[3] ??= match[2];
    if (!match || !Number.isSafeInteger(+match[2]) || !Number.isSafeInteger(+match[3]) || +match[2] < 1 || +match[2] > +match[3]) {
      throw new Error('Expected --lines FILE:FROM-TO');
    }
    const file = sourceFile(match[1]);
    const fromLine = +match[2];
    const toLine = +match[3];
    const totalLines = countLines(file);
    if (fromLine > totalLines || toLine > totalLines) {
      const spec = fromLine === toLine ? `Line ${fromLine}` : `Line range ${fromLine}-${toLine}`;
      throw new Error(`${spec} is out of range for ${file.replaceAll('\\', '/')} (${totalLines} ${totalLines === 1 ? 'line' : 'lines'})`);
    }
    ranges.set(file, [...(ranges.get(file) ?? []), [fromLine, toLine]]);
  }

  if (emptyScope === true && !lines.length) return [];
  const selection = emptyScope === true
    ? []
    : files.length ? files : lines.length ? [...ranges.keys()] : withoutTestFiles(root, listSource(root, exclusions, root, inclusions), test);
  const filteredSelection = filterExcludedFiles(root, [...new Set(selection.map(sourceFile))].sort(), exclude);
  const filteredSet = new Set(filteredSelection);
  if (lines.length) {
    const lineKeys = [...ranges.keys()].sort();
    const unmatched = lineKeys.filter(file => !filteredSet.has(file));
    if (unmatched.length > 0) {
      const unexcludedUnmatched = new Set(filterExcludedFiles(root, unmatched, exclude));
      const excludedUnmatched = unmatched.filter(file => !unexcludedUnmatched.has(file)).map(file => file.replaceAll('\\', '/'));
      const nonSelectedUnmatched = unmatched.filter(file => unexcludedUnmatched.has(file)).map(file => file.replaceAll('\\', '/'));
      if (nonSelectedUnmatched.length > 0 && excludedUnmatched.length > 0) {
        throw new Error(
          `--lines target(s) did not match any selected source files: ${nonSelectedUnmatched.join(', ')}; ` +
          `excluded by exclude patterns: ${excludedUnmatched.join(', ')}`,
        );
      }
      if (nonSelectedUnmatched.length > 0) {
        throw new Error(`--lines target(s) did not match any selected source files: ${nonSelectedUnmatched.join(', ')}`);
      }
      if (unmatched.length === lineKeys.length) {
        throw new Error(`All --lines target files were excluded by exclude patterns: ${excludedUnmatched.join(', ')}`);
      }
      throw new Error(`--lines target(s) were excluded by exclude patterns: ${excludedUnmatched.join(', ')}`);
    }
  }
  const paths = filteredSelection.filter(file => !lines.length || ranges.has(file));
  let tracked: Set<string> | undefined;
  let patches: Map<string, Array<[number, number]> | undefined> | undefined;
  let discovered: ((file: string) => boolean) | undefined;
  let changedPaths: Set<string> | undefined;
  if (since !== undefined) {
    let revision: string;
    try {
      revision = git(root, ['rev-parse', '--verify', '--end-of-options', since + '^{commit}']).trim();
    } catch {
      throw new Error(`Cannot resolve Git revision: ${since}`);
    }
    tracked = new Set(git(root, ['ls-files', '-z']).split('\0').map(fromGitPath));
    changedPaths = new Set(git(root, ['diff', '--name-only', '-z', '--relative', '--no-ext-diff', '--no-renames', revision, '--']).split('\0').map(fromGitPath));
    patches = changedRanges(root, revision, paths.filter(file => tracked!.has(file) && changedPaths!.has(file)));
    // A new file counts as changed. A file Git ignores (generated code, build output) is not new work, so
    // discovery leaves it out; naming it on the command line still selects it.
    if (!files.length && !lines.length) {
      const added = new Set(git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').map(fromGitPath));
      discovered = file => tracked!.has(file) || added.has(file);
    }
  }
  const scope: ScopeEntry[] = paths.filter(file => !discovered || discovered(file)).map(file => {
    const changed = tracked?.has(file) ? patches?.get(file) ?? [] : undefined;
    return { file, selected: (line: number) =>
      (!changed || changed.some(([a, b]) => a <= line && line <= b)) &&
      (!ranges.has(file) || ranges.get(file)!.some(([a, b]) => a <= line && line <= b)), changed,
    };
  // A file whose diff only deletes lines has no changed line to mutate, but undoing the change still needs its tests.
  }).filter(({ file, changed }) => changed?.length !== 0 || (keepDeletionOnly && Boolean(changedPaths?.has(file))));
  if (since !== undefined) onChangedScope?.(scope);
  return scope;
}
