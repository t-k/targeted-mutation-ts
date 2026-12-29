import { editDistance } from './cli-output.mjs';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { existsSync, globSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { filterExcludedFiles, unsupportedSources, listSource, normalizeExcludePattern, withoutTestFiles } from './scope.mjs';
import { canonicalPath, inside, nestedWorktreeOf, resolveCopyExclusions, resolveCopyInclusions } from './vitest.mjs';
import { assertValidConfig, isPlainObject, RUNNER_SECTION_KEYS, sanitizeText, typeName } from './config-schema.mjs';
import { workerEnvFromConfig } from './worker-env.mjs';

const GLOB_CHARS = /[*?[\]{]/;
const CONFIG_TOML = 'tmt.toml';
const CONFIG_JSON = 'targeted-mutation.config.json';
const CONFIG_MJS = 'targeted-mutation.config.mjs';
const CONFIG_PACKAGE = 'package.json#targetedMutation';

interface BaselineLike {
  fileErrors?: Array<{ message?: unknown }>;
  errors?: unknown[];
  failedTests?: Array<{ failures?: unknown[] }>;
  output?: unknown;
}

type ProjectConfigRecord = Record<string, unknown>;
type CliValuesRecord = Record<string, unknown>;

const isNegated = (entry: unknown): entry is string => typeof entry === 'string' && entry.startsWith('!') && entry.length > 1;

function splitNegated(entries: string[]): { positive: string[]; negated: string[] } {
  return {
    positive: entries.filter(entry => !isNegated(entry)),
    negated: entries.filter(isNegated).map(entry => entry.slice(1)),
  };
}

export function hasGlobPattern(pattern: unknown): boolean {
  return GLOB_CHARS.test(String(pattern ?? ''));
}

// Expand a project-relative glob pattern using Node's built-in fs.globSync.
export function expandProjectGlob(root: string, pattern: string): string[] {
  if (!hasGlobPattern(pattern)) return [pattern];
  const matches = globSync(pattern, {
    cwd: root,
    exclude: ['node_modules/**', '.git/**', '.worktree/**', '.worktrees/**'],
  })
    .filter(match => {
      const full = resolve(root, match);
      return statSync(full, { throwIfNoEntry: false })?.isFile();
    })
    .map(match => (sep === '/' ? match : match.replaceAll('/', sep)))
    .sort();
  return matches;
}

const SOURCE_FILE_EXT = /\.(?:[cm]?[jt]sx?)$/i;
const SHELL_SPECIAL = /[\s*?[\]{}"'`$\\|&;<>()!#~]/;

const formatCliArg = (value: unknown): string => {
  const clean = sanitizeText(value);
  if (!clean) return process.platform === 'win32' ? '""' : "''";
  if (!SHELL_SPECIAL.test(clean)) return clean;
  if (process.platform === 'win32') return JSON.stringify(clean);
  return `'${clean.replaceAll("'", "'\\''")}'`;
};
const formatCurrentProjectHint = (firstArg: string, extraFiles: string[] = []): string => {
  const fileArgs = [firstArg, ...extraFiles];
  const needsDoubleDash = fileArgs.some(arg => String(arg ?? '').startsWith('-'));
  const allArgs = needsDoubleDash ? ['.', '--', ...fileArgs] : ['.', ...fileArgs];
  return `targeted-mutation analyze ${allArgs.map(formatCliArg).join(' ')}`;
};

function isRelativeInsideCurrentDir(rawPath: unknown): boolean {
  const text = String(rawPath ?? '');
  if (!text || isAbsolute(text)) return false;
  const rel = relative(resolve('.'), resolve('.', text));
  return Boolean(rel) && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

const PROJECT_CONFIG_FILE_RE = /^(?:vite|vitest|playwright|e2e|stryker)(?:\.[^.]+)*\.config\.[cm]?[jt]s$/i;
const TEST_FILE_RE = /\.(?:test|spec|e2e)\.[cm]?[jt]sx?$/i;

function hasProjectConfigMarkers(dir: string, noConfig = false): boolean {
  for (const marker of ['package.json', 'tsconfig.json', CONFIG_JSON, CONFIG_MJS]) {
    if (existsSync(resolve(dir, marker))) return true;
  }
  const toml = resolve(dir, CONFIG_TOML);
  if (!noConfig && existsSync(toml)) {
    try {
      if (Object.keys(projectTomlDocument(readFileSync(toml, 'utf8'))).length) return true;
    } catch {
      // Let the loader report invalid TOML unless --no-config bypasses it.
      return true;
    }
  }
  try {
    for (const entry of readdirSync(dir)) {
      if (PROJECT_CONFIG_FILE_RE.test(entry)) return true;
    }
  } catch {}
  // A standalone directory with both `src/` and a sibling test root (`test/`, `tests/`, `e2e/`, `__tests__/`)
  // is a self-contained project layout (e.g., fixture projects without package.json), unlike a colocated source
  // feature directory such as `src/features/tags` containing `*.test.tsx`.
  if (existsSync(resolve(dir, 'src')) &&
      ['test', 'tests', 'e2e', '__tests__'].some(testDir => existsSync(resolve(dir, testDir)))) {
    return true;
  }
  return false;
}

function hasProjectMarkers(dir: string, noConfig = false): boolean {
  if (hasProjectConfigMarkers(dir, noConfig)) return true;
  for (const marker of ['test', 'tests', 'e2e', '__tests__']) {
    if (existsSync(resolve(dir, marker))) return true;
  }
  try {
    for (const entry of readdirSync(dir)) {
      if (TEST_FILE_RE.test(entry)) return true;
    }
  } catch {}
  return false;
}

function lexicalRelativeInsideRoot(root: string, rawPath: string): string | null {
  const abs = resolve(root, rawPath);
  const parent = dirname(abs);
  const parentCanonical = existsSync(parent) ? canonicalPath(parent) : parent;
  const candidate = join(parentCanonical, basename(abs));
  const rel = relative(root, candidate);
  if (Boolean(rel) && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) {
    return rel;
  }
  return null;
}

// Resolve `analyze [PROJECT] [FILE...]` positionals so file paths, globs, negated patterns,
// and non-project subdirectories inside the current project automatically default PROJECT to ".".
export function resolveAnalyzePositionals(positionals: string[] = [], cwd = '.', noConfig = false): { project: string; files: string[] } {
  if (!positionals.length) return { project: '.', files: [] };
  const [first, ...rest] = positionals;
  if (first === '.' || first === './' || first === '.\\') {
    return { project: first, files: rest };
  }
  const cwdRoot = canonicalPath(cwd);
  const isInsideCwd = (rawPath: unknown): boolean => {
    const text = String(rawPath ?? '');
    if (!text || isAbsolute(text)) return false;
    const rel = relative(cwdRoot, resolve(cwdRoot, text));
    return Boolean(rel) && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
  };
  if (first.startsWith('!') && first.length > 1 && isInsideCwd(first.slice(1))) {
    return { project: '.', files: positionals };
  }
  const firstCandidate = resolve(cwdRoot, first);
  const st = statSync(firstCandidate, { throwIfNoEntry: false });
  if (st) {
    if (!st.isDirectory()) {
      const targetAbs = canonicalPath(firstCandidate);
      const relFromCwd = relative(cwdRoot, targetAbs);
      const insideCwd = Boolean(relFromCwd) && !isAbsolute(relFromCwd) && relFromCwd !== '..' && !relFromCwd.startsWith('..' + sep);
      if (insideCwd) {
        const lexicalRel = isAbsolute(first) ? lexicalRelativeInsideRoot(cwdRoot, first) : null;
        const preserved = isAbsolute(first) ? (lexicalRel ?? relFromCwd) : first;
        return { project: '.', files: [preserved, ...rest] };
      }
      return { project: first, files: rest };
    }
    // Existing directory: if it is a subdirectory inside cwd without its own project config markers
    // (package.json, tsconfig.json, or runner/tool config) while cwd itself is a project root,
    // treat it as a FILE/directory target inside "." even if it contains colocated test files,
    // unless trailing args explicitly resolve inside that directory (preserving `analyze DIR FILE|GLOB`).
    const firstCanonical = canonicalPath(firstCandidate);
    const relFromCwd = relative(cwdRoot, firstCanonical);
    const canonicalInsideCwd = Boolean(relFromCwd) && !isAbsolute(relFromCwd) && relFromCwd !== '..' && !relFromCwd.startsWith('..' + sep);
    // For relative paths, keep lexical inside-cwd detection so symlinks escaping the project root are
    // still routed through `inside()` validation rather than accepted as standalone project roots.
    const dirInsideCwd = isAbsolute(first) ? canonicalInsideCwd : isInsideCwd(first);
    if (dirInsideCwd && !hasProjectConfigMarkers(firstCanonical, noConfig) && hasProjectMarkers(cwdRoot, noConfig)) {
      const isInsideFirst = (candidatePath: string): boolean => {
        const relToFirst = relative(firstCanonical, candidatePath);
        return Boolean(relToFirst) && !isAbsolute(relToFirst) && relToFirst !== '..' && !relToFirst.startsWith('..' + sep);
      };
      const restResolvesInsideFirst = rest.length > 0 && rest.some(arg => {
        const clean = typeof arg === 'string' && arg.startsWith('!') && arg.length > 1 ? arg.slice(1) : String(arg ?? '');
        if (!clean || isAbsolute(clean)) return false;
        if (hasGlobPattern(clean)) {
          return expandProjectGlob(firstCandidate, clean).some(match => isInsideFirst(resolve(firstCanonical, match)));
        }
        const resolvedArg = resolve(firstCanonical, clean);
        return isInsideFirst(resolvedArg) && existsSync(resolvedArg);
      });
      if (!restResolvesInsideFirst) {
        const lexicalRel = isAbsolute(first) ? lexicalRelativeInsideRoot(cwdRoot, first) : null;
        const preserved = isAbsolute(first) ? (lexicalRel ?? relFromCwd) : first;
        return { project: '.', files: [preserved, ...rest] };
      }
    }
    return { project: first, files: rest };
  }
  if (isInsideCwd(first) && (hasGlobPattern(first) || (SOURCE_FILE_EXT.test(first) && hasProjectMarkers(cwdRoot, noConfig)))) {
    return { project: '.', files: positionals };
  }
  return { project: first, files: rest };
}

const IMPORT_RESOLUTION_RE = [
  /Failed to resolve import\s+["']([^"']+)["']/gi,
  /Cannot find (?:module|package)\s+["']([^"']+)["']/gi,
  /Could not resolve\s+["']([^"']+)["']/gi,
  /ENOENT:[^'"\n]*["']([^"']+)["']/gi,
];

function stripSpecifierPrefix(specifier: unknown): string {
  let clean = String(specifier ?? '').trim().replaceAll('\\', '/').replace(/\?.*$/, '').replace(/(?!^)#.*$/, '');
  if (!clean) return '';
  // Strip alias prefixes like `@/`, `~/`, `#` (Node subpath imports), or relative `./` / `../`.
  clean = clean.replace(/^(?:[@~][^/]*\/|#|(?:(?:\.\.?)\/)+)/, '');
  clean = clean.replace(/^\/+/, '');
  return clean;
}

function stripKnownExtension(path: string): string {
  return path.replace(/\.(?:[cm]?[jt]sx?|json)$/i, '');
}

function importMatchesExcludedPath(specifier: unknown, excludedPath: unknown, { requireFullSuffix = false }: { requireFullSuffix?: boolean } = {}): boolean {
  const normSpec = stripSpecifierPrefix(specifier);
  if (!normSpec) return false;
  const normExcluded = String(excludedPath ?? '').replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  if (!normExcluded) return false;
  const specNoExt = stripKnownExtension(normSpec);
  const exclNoExt = stripKnownExtension(normExcluded);
  const parts = normExcluded.split('/');
  const candidates = new Set<string>();
  const maxStart = requireFullSuffix ? Math.max(0, parts.length - 2) : parts.length - 1;
  for (let i = 0; i <= maxStart; i++) {
    const suffix = parts.slice(i).join('/');
    if (suffix && suffix !== '.' && suffix !== '..') {
      candidates.add(suffix);
      candidates.add(stripKnownExtension(suffix));
    }
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (normSpec === candidate || normSpec.startsWith(candidate + '/') ||
        specNoExt === candidate || specNoExt.startsWith(candidate + '/')) {
      return true;
    }
  }
  if (normSpec.endsWith('/' + normExcluded) || specNoExt.endsWith('/' + exclNoExt) ||
      normSpec.includes('/' + normExcluded + '/') || specNoExt.includes('/' + exclNoExt + '/')) {
    return true;
  }
  return false;
}

// Check baseline failure messages for unresolved imports that match paths excluded by copyExcludeGitignore.
export function detectGitignoreBaselineHints(baseline: BaselineLike | null | undefined, gitignoredExclusions: string[] = [], copyInclusions: string[] = []): string[] {
  if (!baseline || !gitignoredExclusions?.length) return [];
  const texts: string[] = [];
  for (const err of baseline.fileErrors ?? []) {
    if (err?.message) texts.push(String(err.message));
  }
  for (const err of baseline.errors ?? []) {
    if (err) texts.push(String(err));
  }
  for (const failed of baseline.failedTests ?? []) {
    for (const failure of failed?.failures ?? []) {
      if (failure) texts.push(String(failure));
    }
  }
  if (baseline.output) texts.push(String(baseline.output));
  if (!texts.length) return [];

  const specifiers = new Set<string>();
  for (const text of texts) {
    for (const re of IMPORT_RESOLUTION_RE) {
      re.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = re.exec(text)) !== null) {
        if (match[1]) specifiers.add(match[1]);
      }
    }
  }
  if (!specifiers.size) return [];

  const normalizedInclusions = (copyInclusions ?? []).map(p => String(p).replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')).filter(Boolean);
  const hints: string[] = [];
  const seenPaths = new Set<string>();
  for (const ignoredPath of gitignoredExclusions) {
    const cleanPath = String(ignoredPath).replaceAll('\\', '/');
    if (seenPaths.has(cleanPath)) continue;
    for (const spec of specifiers) {
      if (normalizedInclusions.some(inc => importMatchesExcludedPath(spec, inc, { requireFullSuffix: true }))) continue;
      if (importMatchesExcludedPath(spec, cleanPath)) {
        seenPaths.add(cleanPath);
        hints.push(
          `"${sanitizeText(cleanPath)}" was excluded by --copy-exclude-gitignore ("copyExcludeGitignore": true) and matches unresolved import "${sanitizeText(spec)}". ` +
          `Keep it in temporary copies with --copy-include ${formatCliArg(cleanPath)} (or "copyInclude": [${JSON.stringify(cleanPath)}]).`,
        );
        break;
      }
    }
  }
  return hints;
}

// Check baseline failure messages for unresolved imports when an explicit subdirectory without
// project config markers was copied as a standalone project inside a parent project root.
export function detectSubdirProjectBaselineHints(baseline: BaselineLike | null | undefined, project: string, files: string[] = [], cwd = '.'): string[] {
  if (!baseline || !project || project === '.' || project === './' || project === '.\\') return [];
  const cwdRoot = canonicalPath(cwd);
  const projectAbs = resolve(cwdRoot, project);
  const rel = relative(cwdRoot, projectAbs);
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return [];
  if (hasProjectConfigMarkers(projectAbs) || !hasProjectConfigMarkers(cwdRoot)) return [];
  const texts: string[] = [];
  for (const err of baseline.fileErrors ?? []) {
    if (err?.message) texts.push(String(err.message));
  }
  for (const err of baseline.errors ?? []) {
    if (err) texts.push(String(err));
  }
  for (const failed of baseline.failedTests ?? []) {
    for (const failure of failed?.failures ?? []) {
      if (failure) texts.push(String(failure));
    }
  }
  if (baseline.output) texts.push(String(baseline.output));
  const hasImportError = texts.some(text => IMPORT_RESOLUTION_RE.some(re => {
    re.lastIndex = 0;
    return re.test(text);
  }));
  if (!hasImportError) return [];
  const hintedFiles = files.length
    ? files.map(f => {
      const raw = String(f ?? '');
      if (raw.startsWith('!') && raw.length > 1) {
        const inner = raw.slice(1);
        return isAbsolute(inner) ? raw : `!${join(rel, inner).replaceAll('\\', '/')}`;
      }
      return isAbsolute(raw) ? raw : join(rel, raw).replaceAll('\\', '/');
    })
    : [rel.replaceAll('\\', '/')];
  return [
    `"${sanitizeText(rel.replaceAll('\\', '/'))}" was copied as a standalone project, but has no package.json or config file. ` +
    `If you meant to analyze it inside the current project, run: ${formatCurrentProjectHint(hintedFiles[0], hintedFiles.slice(1))}`,
  ];
}

// A named source file (or `--since` changed scope) with a baseline that fails in some test file: other tests
// of the project are the usual cause, and the run needs only the tests of that source. A suite that never
// started is not helped by a smaller selection.
export function detectTestSelectionBaselineHints(
  baseline: (BaselineLike & { status?: string; statusReason?: string }) | null | undefined,
  files: string[] = [],
  options: { runner?: string; related?: boolean; test?: string[]; since?: string; 'undo-changes'?: boolean; [key: string]: unknown } = {},
  relatedTests?: { files: number; wholeSuite?: string },
): string[] {
  if (relatedTests && !relatedTests.wholeSuite) return [];
  if (options.runner === 'e2e' && baseline?.status === 'timeout') return [];
  const hasScopedSource = files.some(file => !isNegated(file)) || options.since !== undefined;
  if (!baseline || !hasScopedSource || options.related || options.test?.length) return [];
  const oomError = /heap limit|out of memory|memory limit|ENOMEM/i.test(
    [baseline.statusReason, ...(baseline.errors ?? [])].filter(Boolean).join('\n'),
  );
  if (baseline.status !== 'timeout' && !baseline.failedTests?.length && !baseline.fileErrors?.length && !oomError) return [];
  const related = options.runner === undefined || options.runner === 'vitest'
    ? '--related (the Vitest test files that import the selected source) or '
    : '';
  return [`The whole test suite ran for the selected source. If the failure is unrelated to it, narrow the run with ${related}--test <file|glob>.`];
}

// Another command can follow or precede the runner in a script, and `--test` is a flag of its own (not `--test-reporter`).
const NODE_TEST_SCRIPT = /(?<![^\s;&|/])node(?:\s+[^\s;&|]+)*\s+--test(?![^\s;&|])/;
const BORP_SCRIPT = /(?<![^\s;&|/])borp(?![^\s;&|])/;

// The name of the first package.json script that runs `node:test`.
export function nodeTestScript(scripts: unknown): string | undefined {
  if (!scripts || typeof scripts !== 'object') return undefined;
  return Object.entries(scripts).find(([, script]) =>
    typeof script === 'string' && (NODE_TEST_SCRIPT.test(script) || BORP_SCRIPT.test(script)))?.[0];
}

// The runner to pass when Vitest is missing because the project's own scripts use `node:test`.
export function missingVitestHint(root: string): string | undefined {
  let scripts: unknown;
  try {
    scripts = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))?.scripts;
  } catch {
    return undefined;
  }
  const found = nodeTestScript(scripts);
  if (found === undefined) return undefined;
  return `The "${sanitizeText(found)}" script in package.json runs node:test. To use that runner, pass --runner node (or set "runner": "node" in ${CONFIG_JSON}).`;
}

function nearbySourceHint(root: string, candidate: string): string {
  const parent = dirname(candidate);
  const rel = relative(root, parent);
  if (!candidate.startsWith(join(root, sep))) return '';
  const name = basename(candidate);
  const sourceExtension = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
  const sourceOnly = sourceExtension.test(name);
  let best = '';
  let limit = 2;
  try {
    const directory = inside(root, parent);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || (sourceOnly && !sourceExtension.test(entry.name))) continue;
      if (Math.abs(name.length - entry.name.length) > limit) continue;
      const distance = editDistance(name, entry.name);
      if (distance < limit || (distance === limit && (!best || entry.name < best))) {
        best = entry.name;
        limit = distance;
      }
    }
  } catch {
    // Keep the missing-file diagnostic for inaccessible or external directories.
  }
  return best ? ` (Did you mean ${JSON.stringify(sanitizeText(join(rel, best)))}?)` : '';
}

// Validate CLI/config source, test, config, and spec paths on the real project root
// BEFORE copying the project to a temporary directory.
export function validateAndExpandInputs(project: string, files: string[] = [], options: {
  config?: string;
  spec?: string;
  test?: string[];
  related?: boolean;
  exclude?: string[];
  'copy-exclude'?: string[];
  'copy-include'?: string[];
  'copy-exclude-gitignore'?: boolean;
  [key: string]: unknown;
} = {}): {
  root: string;
  files: string[];
  emptyScope?: boolean;
  exclude: string[];
  tests?: string[];
  // Exclusions given with `--related` alone: they narrow the test files Vitest names later.
  testExclude?: string[];
} {
  const projectStat = statSync(project, { throwIfNoEntry: false });
  if (!projectStat) {
    const cleanProject = sanitizeText(project);
    if (hasGlobPattern(project) || SOURCE_FILE_EXT.test(project)) {
      if (isRelativeInsideCurrentDir(project)) {
        const verb = hasGlobPattern(project) ? 'select source files' : 'analyze files';
        throw new Error(
          `Project directory not found: ${cleanProject}\n` +
          `To ${verb} in the current project, pass "." first: ${formatCurrentProjectHint(project, files)}`,
        );
      }
      throw new Error(
        `Project directory not found: ${cleanProject}\n` +
        'Pass the project root directory first: targeted-mutation analyze <PROJECT> <FILE...>',
      );
    }
    throw new Error(`Project directory not found: ${cleanProject}`);
  }
  if (!projectStat.isDirectory()) {
    const cleanProject = sanitizeText(project);
    const cwd = canonicalPath('.');
    const targetAbs = canonicalPath(project);
    const relFromCwd = relative(cwd, targetAbs);
    const insideCwd = Boolean(relFromCwd) && !isAbsolute(relFromCwd) && relFromCwd !== '..' && !relFromCwd.startsWith('..' + sep);
    if (insideCwd) {
      const displayFile = isAbsolute(project) ? relFromCwd : project;
      throw new Error(
        `Project path is a file, not a directory: ${cleanProject}\n` +
        `To analyze files in the current project, pass "." first: ${formatCurrentProjectHint(displayFile, files)}`,
      );
    }
    throw new Error(
      `Project path is a file, not a directory: ${cleanProject}\n` +
      'Pass the project root directory first: targeted-mutation analyze <PROJECT> <FILE...>',
    );
  }
  const root = canonicalPath(project);
  const noConfig = options['no-config'] === true;
  if (!files.length && isRelativeInsideCurrentDir(project) && !hasProjectMarkers(root, noConfig) && hasProjectMarkers(canonicalPath('.'), noConfig)) {
    const cleanProject = sanitizeText(project);
    throw new Error(
      `Directory "${cleanProject}" has no package.json, runner config, or test directory.\n` +
      `To analyze files in "${cleanProject}" within the current project, pass "." first: ${formatCurrentProjectHint(project)}`,
    );
  }

  const hintDash = (p: unknown): string => (String(p).startsWith('-') ? ' (did an extra "--" treat an option as a file path?)' : '');

  if (options.config !== undefined) {
    const candidate = resolve(root, options.config);
    if (!existsSync(candidate)) {
      throw new Error(`Config file not found: ${options.config}`);
    }
    inside(root, options.config);
  }

  if (options.spec !== undefined) {
    const candidate = resolve(root, options.spec);
    if (!existsSync(candidate)) {
      throw new Error(`Spec file not found: ${options.spec}`);
    }
    inside(root, options.spec);
    const name = basename(options.spec);
    if (!/\.json$/i.test(name) && /\.(?:(?:spec|test|e2e)\..+|[cm]?[jt]sx?)$/i.test(name)) {
      const contents = readFileSync(candidate, 'utf8');
      try {
        JSON.parse(contents);
      } catch {
        throw new Error(`--spec expects a JSON specification file, not a test file (${options.spec}); to select Playwright/E2E test files, use --test ${options.spec}`);
      }
    }
  }

  let dirExclusions: string[] | null = null;
  let dirInclusions: string[] | null = null;
  const getDirFilters = (): { exclusions: string[]; inclusions: string[] } => {
    if (dirExclusions !== null) return { exclusions: dirExclusions, inclusions: dirInclusions! };
    const rawExcludes = [
      ...(options['copy-exclude'] ?? []),
      ...(options['copy-exclude-gitignore'] ? gitignoredCopyExclusions(root) : []),
    ];
    dirExclusions = rawExcludes.length
      ? resolveCopyExclusions(root, [...new Set(rawExcludes)], { onMissing: () => {} })
      : [];
    const rawIncludes = options['copy-include'] ?? [];
    dirInclusions = rawIncludes.length
      ? resolveCopyInclusions(root, [...new Set(rawIncludes)], { onMissing: () => {} })
      : [];
    return { exclusions: dirExclusions!, inclusions: dirInclusions! };
  };

  const { positive: positiveFiles, negated: negatedExcludes } = splitNegated(files);
  const combinedExcludes = [...new Set([...(options.exclude ?? []), ...negatedExcludes])];
  for (const pattern of combinedExcludes) {
    normalizeExcludePattern(root, pattern);
  }

  // A pattern does not reach into a git worktree nested in the project, which is not in the trial copy (a path
  // written out is refused later, with a message that says why).
  const outsideNestedWorktrees = (matched: string[]): string[] => {
    if (!matched.length) return matched;
    const { inclusions } = getDirFilters();
    return matched.filter(file => !nestedWorktreeOf(root, dirname(resolve(root, file)), inclusions));
  };

  // `src/app/[id]/page.tsx` is a file name before it is a pattern: an entry that exists is taken as written.
  const isPattern = (entry: string): boolean => hasGlobPattern(entry) && !existsSync(resolve(root, entry));

  const { positive: positiveTests, negated: testExclude } = splitNegated(options.test ?? []);
  for (const pattern of testExclude) normalizeExcludePattern(root, pattern);
  if (testExclude.length && !positiveTests.length && !options.related) {
    throw new Error(`--test exclusions need a --test <file|glob> to select from, or --related: ${testExclude.map(pattern => `!${pattern}`).join(', ')}`);
  }
  let expandedTests: string[] | undefined;
  if (positiveTests.length) {
    expandedTests = [];
    for (const entry of positiveTests) {
      if (isPattern(entry)) {
        const matched = outsideNestedWorktrees(expandProjectGlob(root, entry));
        if (!matched.length) throw new Error(`Test file pattern matched no files: ${entry}`);
        for (const m of matched) inside(root, m);
        expandedTests.push(...matched);
      } else {
        const st = statSync(resolve(root, entry), { throwIfNoEntry: false });
        if (!st) {
          throw new Error(`Test file not found: ${entry}${hintDash(entry)}`);
        }
        inside(root, entry);
        if (testExclude.length && st.isDirectory()) {
          throw new Error(`--test exclusions cannot narrow the directory ${entry}: pass a glob of its test files instead`);
        }
        if (st.isDirectory()) {
          let hint = '';
          if (!hasGlobPattern(entry) && !/[()!+@\\}]/.test(entry)) {
            try {
              const suffixes = new Set<string>();
              for (const file of readdirSync(resolve(root, entry), { withFileTypes: true })) {
                const suffix = file.isFile() && file.name.match(/\.(?:test|spec|e2e)\.[cm]?[jt]sx?$/)?.[0];
                if (suffix) suffixes.add(suffix);
              }
              if (suffixes.size) {
                const prefix = entry.replace(/\/+$/, '') + '/**/*';
                const globs = [...suffixes].sort().slice(0, 2).map(suffix => JSON.stringify(prefix + suffix));
                hint = ` (try ${globs.join(' or ')})`;
              }
            } catch {
              // An unreadable directory still gets the general diagnostic.
            }
          }
          throw new Error(`--test expects file paths or globs, not a directory: ${JSON.stringify(entry)}${hint}`);
        }
        expandedTests.push(entry);
      }
    }
    expandedTests = [...new Set(expandedTests)].filter(entry =>
      filterExcludedFiles(root, [lexicalRelativeInsideRoot(root, entry) ?? entry], testExclude).length > 0);
    if (!expandedTests.length) throw new Error('All selected test files were excluded by --test exclusions');
  }

  const expandedFiles: string[] = [];
  const unsupported = new Set<string>();
  const sourcesOf = (entry: string, matched: string[]): string[] => {
    const sources = withoutTestFiles(root, matched, expandedTests, options);
    if (matched.length && !sources.length) throw new Error(`Source file pattern matched only test files: ${entry} (name a file exactly to analyze it)`);
    return sources;
  };
  for (const entry of positiveFiles) {
    if (isPattern(entry)) {
      const matched = outsideNestedWorktrees(expandProjectGlob(root, entry));
      if (!matched.length) throw new Error(`Source file pattern matched no files: ${entry}`);
      for (const m of matched) inside(root, m);
      expandedFiles.push(...sourcesOf(entry, matched));
    } else {
      const candidate = resolve(root, entry);
      const st = statSync(candidate, { throwIfNoEntry: false });
      if (!st) {
        throw new Error(`Source file not found: ${sanitizeText(entry)}${hintDash(entry) || nearbySourceHint(root, candidate)}`);
      }
      const targetDirOrFile = inside(root, entry);
      if (st.isDirectory()) {
        const { exclusions, inclusions } = getDirFilters();
        const matched = listSource(root, exclusions, targetDirOrFile, inclusions, unsupported).sort();
        expandedFiles.push(...sourcesOf(entry, matched));
      } else {
        const normalizedEntry = isAbsolute(entry) ? (lexicalRelativeInsideRoot(root, entry) ?? relative(root, targetDirOrFile)) : entry;
        expandedFiles.push(normalizedEntry);
      }
    }
  }

  const filteredFiles = filterExcludedFiles(root, [...new Set(expandedFiles)], combinedExcludes);
  if (unsupported.size) {
    unsupportedSources.set(filteredFiles, filterExcludedFiles(root, [...unsupported], combinedExcludes));
  }
  if (positiveFiles.length > 0 && expandedFiles.length > 0 && filteredFiles.length === 0) {
    throw new Error('All selected source files were excluded by exclude patterns');
  }

  return {
    root,
    files: filteredFiles,
    ...(positiveFiles.length > 0 && expandedFiles.length === 0 ? { emptyScope: true } : {}),
    exclude: combinedExcludes,
    tests: expandedTests,
    ...(testExclude.length && !expandedTests ? { testExclude } : {}),
  };
}

// Discover top-level gitignored paths (excluding node_modules and already-excluded dirs)
// so temporary project copies skip build outputs and test artifacts like dist/ or test-results/.
export function gitignoredCopyExclusions(root: string): string[] {
  try {
    const raw = execFileSync('git', ['-C', root, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], {
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).toString('utf8');
    const skipBuiltIn = new Set(['.git', '.worktree', '.worktrees', 'docs.local', 'node_modules', 'reports', '.stryker-tmp']);
    const out: string[] = [];
    for (const entry of raw.split('\0')) {
      if (!entry) continue;
      const cleaned = entry.replace(/\/+$/, '');
      if (!cleaned) continue;
      const firstPart = cleaned.split('/')[0];
      if (skipBuiltIn.has(firstPart)) continue;
      if (cleaned.split('/').includes('node_modules')) continue;
      const candidate = resolve(root, cleaned);
      if (!existsSync(candidate)) continue;
      // Only include entries inside root without symlink parent traversal.
      const rel = relative(root, candidate);
      if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) continue;
      out.push(sep === '/' ? cleaned : cleaned.replaceAll('/', sep));
    }
    return [...new Set(out)];
  } catch {
    return [];
  }
}

// The message of `JSON.parse` quotes the text around the error, which may be a secret in `workerEnv`. Only the position
// at its end, which some of the messages have, is used.
function parseConfigJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    const position = / in JSON at position \d+ \(line (\d+) column (\d+)\)$/.exec(error instanceof Error ? error.message : '');
    const where = position ? ` (line ${position[1]}, column ${position[2]})` : '';
    throw new Error(`Invalid configuration in ${CONFIG_JSON}: the file is not valid JSON${where}`);
  }
}

const FOREIGN_TABLES = new Set(['rust', 'go', 'c', 'kotlin', 'swift', 'python', 'fstar']);

function projectTomlDocument(text: string): ProjectConfigRecord {
  // The published CLI carries the parser privately alongside TypeScript.
  const bundled = new URL('../build/smol-toml/index.cjs', import.meta.url);
  const require = createRequire(import.meta.url);
  const { parse, TomlError } = require(existsSync(bundled) ? '../build/smol-toml/index.cjs' : 'smol-toml') as typeof import('smol-toml');
  let document: ProjectConfigRecord;
  try {
    document = parse(text);
  } catch (error) {
    // Parser diagnostics may quote worker environment values.
    const where = error instanceof TomlError ? ` (line ${error.line}, column ${error.column})` : '';
    throw new Error(`Invalid configuration in ${CONFIG_TOML}: invalid TOML${where}`);
  }
  for (const name of FOREIGN_TABLES) {
    if (isPlainObject(document[name])) delete document[name];
  }
  return document;
}

function parseProjectToml(text: string): ProjectConfigRecord | null {
  const { ts = {}, ...shared } = projectTomlDocument(text);
  if (!isPlainObject(ts)) throw new Error(`Invalid configuration in ${CONFIG_TOML}: expected a [ts] table`);
  function settings(table: ProjectConfigRecord, section: 'shared' | 'ts' | 'runner'): ProjectConfigRecord {
    const result: ProjectConfigRecord = Object.create(null);
    for (const [name, value] of Object.entries(table)) {
      const key = name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
      if (Object.hasOwn(result, key)) throw new Error(`Invalid configuration in ${CONFIG_TOML}: duplicate key "${sanitizeText(name)}"`);
      if (section === 'ts' && RUNNER_SECTION_KEYS.has(key) && isPlainObject(value)) {
        result[key] = settings(value, 'runner');
      } else if (isPlainObject(value) && key !== 'workerEnv') {
        throw new Error(`Invalid configuration in ${CONFIG_TOML}: unknown section [${sanitizeText(name)}]`);
      } else {
        result[key] = value;
      }
    }
    if (section !== 'runner') assertValidConfig(result, CONFIG_TOML, toolVersion());
    return result;
  }
  const config = { ...settings(shared, 'shared'), ...settings(ts, 'ts') };
  return Object.keys(config).length ? config : null;
}

// Only data files are eligible when executable project configuration is disabled.
export async function loadProjectConfig(project: string, { allowCodeConfig = true }: { allowCodeConfig?: boolean } = {}): Promise<{ source: string | null; config: ProjectConfigRecord | null; skippedCodeConfig?: string | null } | null> {
  const st = statSync(project, { throwIfNoEntry: false });
  if (!st?.isDirectory()) return null;
  const root = canonicalPath(project);
  const tomlPath = resolve(root, CONFIG_TOML);
  const toml = existsSync(tomlPath) ? parseProjectToml(readFileSync(tomlPath, 'utf8')) : null;
  function checkConflict(source: string) {
    if (toml) throw new Error(`Duplicate project configuration in ${CONFIG_TOML} and ${source}. Configure TypeScript in only one file.`);
  }
  const jsonPath = resolve(root, CONFIG_JSON);
  if (existsSync(jsonPath)) {
    checkConflict(CONFIG_JSON);
    const data = parseConfigJson(readFileSync(jsonPath, 'utf8'));
    if (!isPlainObject(data)) {
      throw new Error(`Invalid configuration in ${CONFIG_JSON}: expected a JSON object`);
    }
    return { source: CONFIG_JSON, config: data };
  }
  const mjsPath = resolve(root, CONFIG_MJS);
  const mjsExists = existsSync(mjsPath);
  if (allowCodeConfig && mjsExists) {
    checkConflict(CONFIG_MJS);
    const mod = await import(pathToFileURL(mjsPath).href);
    const data = mod.default;
    if (!isPlainObject(data)) {
      const type = typeName(data);
      const hint = type === 'Promise' ? ' (use `export default await ...`)' : '';
      throw new Error(`Invalid configuration in ${CONFIG_MJS}: expected default export object, got ${type}${hint}`);
    }
    return { source: CONFIG_MJS, config: data };
  }
  const skippedCodeConfig = (!allowCodeConfig && mjsExists) ? CONFIG_MJS : null;
  const pkgPath = resolve(root, 'package.json');
  if (existsSync(pkgPath)) {
    let pkgConfig: unknown;
    try {
      pkgConfig = JSON.parse(readFileSync(pkgPath, 'utf8'))?.targetedMutation;
    } catch {
      // Ignore invalid package.json here; downstream runner will report if needed.
    }
    if (pkgConfig !== undefined) {
      checkConflict(CONFIG_PACKAGE);
      if (!isPlainObject(pkgConfig)) {
        throw new Error(`Invalid configuration in ${CONFIG_PACKAGE}: expected an object`);
      }
      return {
        source: CONFIG_PACKAGE,
        config: pkgConfig as ProjectConfigRecord,
        ...(skippedCodeConfig ? { skippedCodeConfig } : {}),
      };
    }
  }
  if (toml) return { source: CONFIG_TOML, config: toml, ...(skippedCodeConfig ? { skippedCodeConfig } : {}) };
  return skippedCodeConfig ? { source: null, config: null, skippedCodeConfig } : null;
}

const RUNNER_SCOPED_TOP_LEVEL_KEYS = new Set(['config', 'projects', 'tests', 'related', 'concurrency']);

let cachedToolVersion: string | undefined;
function toolVersion(): string {
  if (cachedToolVersion === undefined) {
    try {
      cachedToolVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? '';
    } catch {
      cachedToolVersion = '';
    }
  }
  return cachedToolVersion!;
}

export interface MergeProjectConfigOptions {
  sourceName?: string | null;
  onWarning?: (message: string) => void;
  version?: string;
}

export function mergeProjectConfig(configObj: ProjectConfigRecord | null | undefined, cliValues: CliValuesRecord, cliFiles: string[], { sourceName = CONFIG_JSON, onWarning, version = toolVersion() }: MergeProjectConfigOptions = {}): { files: string[]; values: CliValuesRecord; configSourcedKeys: Set<string>; sourceName: string | null } {
  if (!configObj) return { files: cliFiles, values: cliValues, configSourcedKeys: new Set(), sourceName };
  assertValidConfig(configObj, sourceName ?? CONFIG_JSON, version);

  const effectiveRunner = typeof cliValues.runner === 'string'
    ? cliValues.runner
    : (typeof configObj.runner === 'string' ? configObj.runner : 'vitest');
  const rawSection = RUNNER_SECTION_KEYS.has(effectiveRunner) ? configObj[effectiveRunner] : undefined;
  const activeSection = rawSection && typeof rawSection === 'object' && !Array.isArray(rawSection)
    ? rawSection as ProjectConfigRecord
    : null;
  const runnerOverridden = cliValues.runner !== undefined && typeof configObj.runner === 'string' && cliValues.runner !== configObj.runner;

  const effectiveConfig: ProjectConfigRecord = Object.create(null);
  for (const [key, val] of Object.entries(configObj)) {
    if (RUNNER_SECTION_KEYS.has(key) || val === undefined) continue;
    if (runnerOverridden && RUNNER_SCOPED_TOP_LEVEL_KEYS.has(key) && activeSection?.[key] === undefined) {
      const cliAlreadySet = (key === 'config' && cliValues.config !== undefined) ||
        (key === 'projects' && Array.isArray(cliValues.project) && cliValues.project.length > 0) ||
        (key === 'tests' && Array.isArray(cliValues.test) && cliValues.test.some(entry => !isNegated(entry))) ||
        (key === 'related' && (cliValues.related !== undefined || cliValues['no-related'] !== undefined)) ||
        (key === 'concurrency' && cliValues.concurrency !== undefined);
      if (!cliAlreadySet && onWarning) {
        onWarning(
          `Ignoring top-level "${key}" from ${sourceName} because --runner ${sanitizeText(effectiveRunner)} overrides runner "${sanitizeText(configObj.runner)}"; ` +
          `configure it under "${sanitizeText(effectiveRunner)}" or pass the CLI flag`,
        );
      }
      continue;
    }
    effectiveConfig[key] = val;
  }
  if (activeSection) {
    // A section's `tests` replace an inherited `related`. A section's `related` needs no such step: where it applies
    // (Vitest) it is preferred to the configured tests below, and elsewhere it is ignored and the tests stay.
    if (Array.isArray(activeSection.tests) && activeSection.related !== true) {
      delete effectiveConfig.related;
    }
    for (const [key, val] of Object.entries(activeSection)) {
      if (val !== undefined) effectiveConfig[key] = val;
    }
  }

  const values: CliValuesRecord = { ...cliValues };
  const configSourcedKeys = new Set<string>();
  const assignFromConfig = (flag: string, value: unknown): void => {
    values[flag] = value;
    configSourcedKeys.add(flag);
  };
  const hasItems = (value: unknown): boolean => Array.isArray(value) && value.length > 0;
  // `--test '!pattern'` alone narrows the configured selection instead of replacing it.
  const selectsTests = (value: unknown): boolean => Array.isArray(value) && value.some(entry => !isNegated(entry));
  if (values.runner === undefined && typeof effectiveConfig.runner === 'string') assignFromConfig('runner', effectiveConfig.runner);
  if (values.mutators === undefined && typeof effectiveConfig.mutators === 'string') assignFromConfig('mutators', effectiveConfig.mutators);
  if (values.timeout === undefined && effectiveConfig.timeout !== undefined) assignFromConfig('timeout', String(effectiveConfig.timeout));
  if (values['baseline-timeout'] === undefined && effectiveConfig.baselineTimeout !== undefined) assignFromConfig('baseline-timeout', String(effectiveConfig.baselineTimeout));
  if (values['baseline-workers'] === undefined && effectiveConfig.baselineWorkers !== undefined) assignFromConfig('baseline-workers', String(effectiveConfig.baselineWorkers));
  if (values.concurrency === undefined && effectiveConfig.concurrency !== undefined) assignFromConfig('concurrency', String(effectiveConfig.concurrency));
  if (values.config === undefined && typeof effectiveConfig.config === 'string') assignFromConfig('config', effectiveConfig.config);
  if (values.tsconfig === undefined && typeof effectiveConfig.tsconfig === 'string') assignFromConfig('tsconfig', effectiveConfig.tsconfig);
  if (values.spec === undefined && typeof effectiveConfig.spec === 'string') assignFromConfig('spec', effectiveConfig.spec);
  if (values.baseline === undefined && typeof effectiveConfig.baseline === 'string') assignFromConfig('baseline', effectiveConfig.baseline);
  if (!hasItems(values.project) && Array.isArray(effectiveConfig.projects)) assignFromConfig('project', effectiveConfig.projects.map(String));
  // Says no to the selection `--since` makes by itself as well.
  if (values.related === undefined && effectiveConfig.related === false) assignFromConfig('no-related', true);
  if (values.related === undefined && values['no-related'] !== true && !selectsTests(values.test) && effectiveConfig.related === true) {
    // `related` only works with Vitest; under another runner it is dropped here, so the configured tests still apply
    // instead of giving way to a selection that never happens.
    const runner = values.runner ?? 'vitest';
    if (runner !== 'vitest') {
      onWarning?.(`Ignoring "related" from ${sourceName}: --related requires Vitest`);
    } else {
      assignFromConfig('related', true);
    }
  }
  if (!selectsTests(values.test) && !values.related && Array.isArray(effectiveConfig.tests)) {
    const configured = effectiveConfig.tests.map(String);
    if (hasItems(values.test)) values.test = [...configured, ...values.test as string[]];
    else assignFromConfig('test', configured);
  }
  if (!hasItems(values['copy-exclude']) && Array.isArray(effectiveConfig.copyExclude)) assignFromConfig('copy-exclude', effectiveConfig.copyExclude.map(String));
  if (!hasItems(values['copy-include']) && Array.isArray(effectiveConfig.copyInclude)) assignFromConfig('copy-include', effectiveConfig.copyInclude.map(String));
  if (values['copy-exclude-gitignore'] === undefined && values['no-copy-exclude-gitignore'] !== true && typeof effectiveConfig.copyExcludeGitignore === 'boolean') {
    assignFromConfig('copy-exclude-gitignore', effectiveConfig.copyExcludeGitignore);
  }
  if (!hasItems(values.exclude) && Array.isArray(effectiveConfig.exclude)) assignFromConfig('exclude', effectiveConfig.exclude.map(String));
  if (!hasItems(values['exclude-rule']) && Array.isArray(effectiveConfig.excludeRules)) assignFromConfig('exclude-rule', effectiveConfig.excludeRules.map(String));
  if (values['type-check'] === undefined && values['no-type-check'] !== true && typeof effectiveConfig.typeCheck === 'boolean') {
    assignFromConfig('type-check', effectiveConfig.typeCheck);
  }
  if (values.deterministic === undefined && effectiveConfig.deterministic === true) assignFromConfig('deterministic', true);
  if (values['displace-thresholds'] === undefined && effectiveConfig.displaceThresholds === true) assignFromConfig('displace-thresholds', true);
  if (values['isolated-trials'] === undefined && effectiveConfig.isolatedTrials === true) assignFromConfig('isolated-trials', true);
  if (values['verify-trials'] === undefined && effectiveConfig.verifyTrials !== undefined) assignFromConfig('verify-trials', String(effectiveConfig.verifyTrials));
  if (values.progress === undefined && effectiveConfig.progress === true) assignFromConfig('progress', true);
  // Gaps fail the run unless something says otherwise, so `false` carries a decision here.
  if (values['fail-on-gaps'] === undefined && values['no-fail-on-gaps'] !== true && typeof effectiveConfig.failOnGaps === 'boolean') {
    assignFromConfig('fail-on-gaps', effectiveConfig.failOnGaps);
  }
  if (values['require-exercised'] === undefined && effectiveConfig.requireExercised === true) assignFromConfig('require-exercised', true);
  if (values['compact-json'] === undefined && effectiveConfig.compactJson === true) assignFromConfig('compact-json', true);
  if (values.verbose === undefined && values['only-gaps'] !== true && effectiveConfig.verbose === true) assignFromConfig('verbose', true);
  if (values['only-gaps'] === undefined && values.verbose !== true && effectiveConfig.onlyGaps === true) assignFromConfig('only-gaps', true);
  if (values['after-failed-trial'] === undefined && typeof effectiveConfig.afterFailedTrial === 'string') assignFromConfig('after-failed-trial', effectiveConfig.afterFailedTrial);
  if (values['audit-ignores'] === undefined && effectiveConfig.auditIgnores === true) assignFromConfig('audit-ignores', true);
  if (!hasItems(values['skip-killed-from']) && Array.isArray(effectiveConfig.skipKilledFrom)) assignFromConfig('skip-killed-from', effectiveConfig.skipKilledFrom.map(String));
  if (!hasItems(values['checkpoint-file']) && Array.isArray(effectiveConfig.checkpointFiles)) assignFromConfig('checkpoint-file', effectiveConfig.checkpointFiles.map(String));
  if (!hasItems(values['checkpoint-env']) && Array.isArray(effectiveConfig.checkpointEnv)) assignFromConfig('checkpoint-env', effectiveConfig.checkpointEnv.map(String));
  if (!hasItems(values['worker-env']) && effectiveConfig.workerEnv !== undefined) assignFromConfig('worker-env', workerEnvFromConfig(effectiveConfig.workerEnv, sourceName ?? undefined));
  const configFiles = Array.isArray(effectiveConfig.files) ? effectiveConfig.files.map(String) : [];
  const hasPositiveCliFile = cliFiles.some(entry => !(typeof entry === 'string' && entry.startsWith('!') && entry.length > 1));
  const files = hasPositiveCliFile ? cliFiles : [...configFiles, ...cliFiles];
  return { files, values, configSourcedKeys, sourceName };
}
