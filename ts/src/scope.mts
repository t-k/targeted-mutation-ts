import { loadTypeScript } from './typescript-compiler.mjs';
import { execFileSync } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, posix, relative, resolve, sep } from 'node:path';
import { canonicalPath, copyPathIsExcluded, inside, isLinkedWorktree, nestedWorktreeOf, resolveCopyExclusions, resolveCopyInclusions } from './vitest.mjs';

const sourceName = /(?<!\.d|\.test|\.e2e|\.spec|\.test-d|\.spec-d)\.(?:[cm]?[jt]s|[jt]sx)$/i;
const testFileName = /\.(?:test|spec|e2e)(?:-d)?\.(?:[cm]?[jt]s|[jt]sx)$/i;
const runnerConfig = /^(?:build|vite|vitest|playwright|e2e|astro|next|nuxt|svelte|tailwind|postcss|eslint|prettier|webpack|rollup|tsup|babel|jest|remix|react-router)(?:\.[^.]+)*\.config\.[cm]?[jt]s$/i;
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

type StaticConfig = { [key: string]: StaticValue };
type StaticValue = string | boolean | StaticConfig | StaticValue[] | undefined;
const isConfig = (value: StaticValue): value is StaticConfig => !!value && typeof value === 'object' && !Array.isArray(value);

// Vite merges nested objects and concatenates arrays. Object spreads instead replace whole properties.
function mergeConfig(base: StaticValue, next: StaticValue): StaticValue {
  if (Array.isArray(base) && Array.isArray(next)) return [...base, ...next];
  if (!isConfig(base) || !isConfig(next)) return next;
  const merged: StaticConfig = { ...base };
  for (const key of Object.keys(next)) merged[key] = mergeConfig(base[key], next[key]);
  return merged;
}

type TestMatcher = (path: string) => boolean;

const MAX_PROJECT_CONFIGS = 128;
const MAX_PROJECT_WALK_ENTRIES = 4096;
const VITEST_WORKSPACE_FILE = /^vitest\.workspace\.(?:[cm]?[jt]s|json)$/i;

function isWithinRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

function canonicalConfigKey(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return resolve(file);
  }
}

const PROJECT_GLOB_CHARS = /[*?[\]{()]/;
type ProjectCoverage = { configs: Set<string>; incomplete: boolean };

function projectTarget(canonicalRoot: string, file: string) {
  try {
    const real = realpathSync(file);
    return isWithinRoot(canonicalRoot, real) ? statSync(real) : undefined;
  } catch {
    return undefined;
  }
}

function expandProjectPattern(
  root: string,
  projectRoot: string,
  rawPattern: string,
  negatedPatterns: string[],
  maxResults: number,
  coverage?: ProjectCoverage,
): string[] {
  if (maxResults <= 0) return [];
  const norm = rawPattern.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!norm || norm === '.' || norm.includes('\0')) return [];
  const canonicalRoot = canonicalConfigKey(root);
  const isNegated = (relPosix: string): boolean => negatedPatterns.some(neg =>
    relPosix === neg || relPosix.startsWith(neg + '/') || (PROJECT_GLOB_CHARS.test(neg) && posix.matchesGlob(relPosix, neg)));
  const configFromTarget = (targetPath: string): string | undefined => {
    if (!isWithinRoot(root, targetPath)) return undefined;
    const st = projectTarget(canonicalRoot, targetPath);
    if (!st) return undefined;
    if (st.isFile()) {
      const name = basename(targetPath);
      return /^(?:vite|vitest)(?:\.[^.]+)*\.config\.[cm]?[jt]s$/i.test(name) || VITEST_WORKSPACE_FILE.test(name)
        ? targetPath : undefined;
    }
    if (st.isDirectory()) {
      try {
        const cfg = defaultVitestConfig(readdirSync(targetPath));
        const file = cfg && resolve(targetPath, cfg);
        if (!file || isNegated(relative(projectRoot, file).split(sep).join('/'))) return undefined;
        return projectTarget(canonicalRoot, file)?.isFile() ? file : undefined;
      } catch {
        return undefined;
      }
    }
    return undefined;
  };
  if (!PROJECT_GLOB_CHARS.test(norm)) {
    if (isNegated(norm)) return [];
    const cfg = configFromTarget(resolve(projectRoot, norm));
    return cfg ? [cfg] : [];
  }
  const segments = norm.split('/');
  const staticPrefix: string[] = [];
  for (const seg of segments) {
    if (PROJECT_GLOB_CHARS.test(seg)) break;
    staticPrefix.push(seg);
  }
  const startDir = staticPrefix.length ? resolve(projectRoot, ...staticPrefix) : projectRoot;
  if (!isWithinRoot(root, startDir) || !projectTarget(canonicalRoot, startDir)?.isDirectory()) return [];
  const hasGlobstar = segments.some(seg => seg.includes('**'));
  const maxDepth = hasGlobstar ? 16 : segments.length;
  const allowDotSegment = segments.some(seg => seg.startsWith('.'));
  const configs: string[] = [];
  let walked = 0;
  const queue = [{ dir: startDir, depth: staticPrefix.length + 1 }];
  for (const { dir, depth } of queue) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch {
      if (coverage) coverage.incomplete = true;
      continue;
    }
    for (const entry of entries) {
      if (configs.length >= maxResults || walked >= MAX_PROJECT_WALK_ENTRIES) {
        if (coverage) coverage.incomplete = true;
        return configs;
      }
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      if (!allowDotSegment && entry.name.startsWith('.')) continue;
      walked++;
      const entryPath = resolve(dir, entry.name);
      const relPosix = relative(projectRoot, entryPath).split(sep).join('/');
      if (isNegated(relPosix)) continue;
      if (posix.matchesGlob(relPosix, norm)) {
        const cfg = configFromTarget(entryPath);
        if (cfg) configs.push(cfg);
      }
      if (entry.isDirectory() && depth < maxDepth) {
        queue.push({ dir: entryPath, depth: depth + 1 });
      } else if (entry.isDirectory() && hasGlobstar && coverage) {
        coverage.incomplete = true;
      }
    }
  }
  return configs;
}

function collectVitestConfig(
  file: string,
  root: string,
  baseDir: string,
  onProject: ((pattern: string) => void) | undefined,
  visited: Set<string>,
  state: { count: number; hasProjects: boolean; expandChildren: boolean; coverage?: ProjectCoverage },
  matchers: TestMatcher[],
): void {
  if (!projectTarget(canonicalConfigKey(root), file)?.isFile()) return;
  const key = canonicalConfigKey(file);
  if (visited.has(key) || state.count >= MAX_PROJECT_CONFIGS) return;
  visited.add(key);
  state.count++;

  let text: string;
  try {
    text = readFileSync(key, 'utf8');
  } catch {
    return;
  }
  if (text.length > 256 * 1024) return;
  const configDir = dirname(file);
  const VITEST_DEFAULT_EXCLUDES = ['**/node_modules/**', '**/.git/**'];
  const UNKNOWN_COMPUTED = Symbol('unknownComputed');

  function collectProjects(projects: StaticValue[], projectRoot: string, parentSuite?: StaticConfig): void {
    const coverage = state.coverage;
    if (coverage && projects.some(item => typeof item !== 'string' || item.includes('\0'))) coverage.incomplete = true;
    const negatedPatterns = projects
      .filter((item): item is string => typeof item === 'string' && item.startsWith('!') && !item.startsWith('!('))
      .map(item => item.slice(1).replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').replace(/\/+$/, ''))
      .filter(Boolean);
    for (const project of projects) {
      if (typeof project === 'string') {
        if (project.startsWith('!') && !project.startsWith('!(')) continue;
        onProject?.(resolve(projectRoot, project));
        if (state.expandChildren && state.count < MAX_PROJECT_CONFIGS) {
          const children = expandProjectPattern(root, projectRoot, project, negatedPatterns, MAX_PROJECT_CONFIGS - state.count, coverage);
          for (const childConfig of children) {
            if (coverage) {
              coverage.configs.add(canonicalConfigKey(childConfig));
              if (++state.count >= MAX_PROJECT_CONFIGS) coverage.incomplete = true;
              continue;
            }
            collectVitestConfig(childConfig, root, dirname(childConfig), onProject, visited, state, matchers);
          }
        }
      } else {
        collect(project, projectRoot, true, parentSuite);
      }
    }
  }

  function collect(value: StaticValue, parent: string, projectEntry = false, inheritedSuite?: StaticConfig): void {
    if (Array.isArray(value)) {
      state.hasProjects = true;
      collectProjects(value, parent, inheritedSuite);
      return;
    }
    if (!isConfig(value)) return;
    if ((value as StaticConfig & { [UNKNOWN_COMPUTED]?: boolean })[UNKNOWN_COMPUTED]) return;
    if (!projectEntry && !isConfig(value.test)) return;
    const rawSuite = isConfig(value.test) ? value.test : value;
    if ((rawSuite as StaticConfig & { [UNKNOWN_COMPUTED]?: boolean })[UNKNOWN_COMPUTED]) return;
    const suite: StaticConfig = projectEntry && value.extends === true && inheritedSuite
      ? { ...inheritedSuite, ...rawSuite }
      : rawSuite;
    const base = 'root' in suite ? suite.root : 'root' in value ? value.root : '.';
    const dir = 'dir' in suite ? suite.dir : 'dir' in value ? value.dir : '.';
    if (typeof base !== 'string' || typeof dir !== 'string') return;
    const projectRoot = resolve(parent, base);
    if ('projects' in suite) {
      state.hasProjects = true;
      if (Array.isArray(suite.projects)) {
        const parentSuite: StaticConfig = { ...suite };
        delete parentSuite.projects;
        collectProjects(suite.projects, projectRoot, parentSuite);
      }
      return;
    }
    if (!Array.isArray(suite.include)) return;
    const include = suite.include.filter((item): item is string => typeof item === 'string');
    const exclude = 'exclude' in suite ? suite.exclude : [];
    if (!Array.isArray(exclude) || !exclude.every(item => typeof item === 'string')) return;
    const directory = resolve(projectRoot, dir);
    matchers.push(path => {
      const name = relative(directory, path).split(sep).join('/');
      const matches = (pattern: string) => posix.matchesGlob(name, pattern.replace(/^\.\//, ''));
      return !name.startsWith('../') && name !== '..' && !isAbsolute(name) && include.some(matches) && !exclude.some(matches);
    });
  }

  if (/\.json$/i.test(file)) {
    try {
      collect(JSON.parse(text) as StaticValue, baseDir);
    } catch {
      // Ignore invalid JSON workspace config.
    }
    return;
  }

  const ts: typeof import('typescript') = loadTypeScript();
  const config = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const constants = new Map<string, import('typescript').Expression>();
  const resolved = new Map<string, StaticValue>();
  function readFunctionBody(fn: import('typescript').ArrowFunction | import('typescript').FunctionExpression): StaticValue {
    if (!ts.isBlock(fn.body)) return read(fn.body);
    const returns = fn.body.statements.filter(ts.isReturnStatement);
    return returns.length === 1 && returns[0].expression ? read(returns[0].expression) : undefined;
  }
  function read(node: import('typescript').Expression): StaticValue {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return node.kind === ts.SyntaxKind.TrueKeyword;
    if (ts.isIdentifier(node)) {
      if (node.text === '__dirname') return configDir;
      const init = constants.get(node.text);
      if (init && !resolved.has(node.text)) {
        resolved.set(node.text, undefined);
        resolved.set(node.text, read(init));
      }
      return resolved.get(node.text);
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (ts.isMetaProperty(node.expression) && node.name.text === 'dirname') return configDir;
      if (ts.isIdentifier(node.expression) && node.expression.text === 'configDefaults' && node.name.text === 'exclude') {
        return [...VITEST_DEFAULT_EXCLUDES];
      }
      const target = read(node.expression);
      return isConfig(target) ? target[node.name.text] : undefined;
    }
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) return read(node.expression);
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return readFunctionBody(node);
    if (ts.isConditionalExpression(node)) {
      const condition = read(node.condition);
      return typeof condition === 'boolean' ? read(condition ? node.whenTrue : node.whenFalse) : undefined;
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const [first, second] = node.arguments;
      if ((node.expression.text === 'defineConfig' || node.expression.text === 'defineWorkspace' || node.expression.text === 'defineProject') && first) return read(first);
      if (node.expression.text === 'mergeConfig' && first && second) return mergeConfig(read(first), read(second));
    }
    if (ts.isArrayLiteralExpression(node)) {
      const items: StaticValue[] = [];
      for (const el of node.elements) {
        if (ts.isSpreadElement(el)) {
          const spread = read(el.expression);
          if (Array.isArray(spread)) items.push(...spread);
          else items.push(undefined);
        } else {
          items.push(read(el));
        }
      }
      return items;
    }
    if (!ts.isObjectLiteralExpression(node)) return undefined;
    const result: StaticConfig & { [UNKNOWN_COMPUTED]?: boolean } = Object.create(null);
    for (const prop of node.properties) {
      if (ts.isSpreadAssignment(prop)) {
        const value = read(prop.expression);
        if (isConfig(value)) Object.assign(result, value);
        else {
          // An unresolvable spread may override earlier properties, but later explicit properties still win.
          for (const key of Object.keys(result)) delete result[key];
        }
      } else if (ts.isShorthandPropertyAssignment(prop)) {
        result[prop.name.text] = read(prop.name);
      } else if (ts.isPropertyAssignment(prop)) {
        if (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) {
          result[prop.name.text] = read(prop.initializer);
        } else if (ts.isComputedPropertyName(prop.name)) {
          const key = read(prop.name.expression);
          if (typeof key === 'string') result[key] = read(prop.initializer);
          else result[UNKNOWN_COMPUTED] = true;
        }
      }
    }
    return result;
  }

  for (const statement of config.statements) {
    if (ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const)) {
      for (const decl of statement.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) constants.set(decl.name.text, decl.initializer);
      }
    }
  }
  for (const statement of config.statements) {
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      collect(read(statement.expression), baseDir);
    } else if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const spec of statement.exportClause.elements) {
        if (spec.name.text === 'default') collect(read(spec.propertyName ?? spec.name), baseDir);
      }
    } else if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression) &&
        statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(statement.expression.left) &&
        ts.isIdentifier(statement.expression.left.expression) &&
        statement.expression.left.expression.text === 'module' &&
        statement.expression.left.name.text === 'exports') {
      collect(read(statement.expression.right), baseDir);
    }
  }
}

export function vitestIncludes(file: string, root: string, onProject?: (pattern: string) => void): TestMatcher[] {
  const matchers: TestMatcher[] = [];
  const state = { count: 0, hasProjects: false, expandChildren: true };
  collectVitestConfig(file, root, root, onProject, new Set<string>(), state, matchers);
  return matchers;
}

export function workspaceVitestCoversPackage(root: string, pkgDir: string, major: number): boolean {
  try {
    const names = readdirSync(root);
    const workspace = major < 4 ? names.find(name => VITEST_WORKSPACE_FILE.test(name)) : undefined;
    const parent = workspace ?? defaultVitestConfig(names);
    const child = defaultVitestConfig(readdirSync(pkgDir));
    if (!parent || !child) return false;
    const coverage: ProjectCoverage = { configs: new Set(), incomplete: false };
    collectVitestConfig(resolve(root, parent), root, root, undefined, new Set(),
      { count: 0, hasProjects: false, expandChildren: true, coverage }, []);
    return !coverage.incomplete && coverage.configs.has(canonicalConfigKey(resolve(pkgDir, child)));
  } catch {
    return false;
  }
}

export function hasVitestProjects(file: string, root: string): boolean {
  if (VITEST_WORKSPACE_FILE.test(basename(file))) return Boolean(projectTarget(canonicalConfigKey(root), file)?.isFile());
  const state = { count: 0, hasProjects: false, expandChildren: false };
  collectVitestConfig(file, root, root, undefined, new Set<string>(), state, []);
  return state.hasProjects;
}

export function defaultVitestConfig(names: string[]): string | undefined {
  return names.find(name => /^vitest\.config\.[cm]?[jt]s$/i.test(name))
    ?? names.find(name => /^vite\.config\.[cm]?[jt]s$/i.test(name));
}

function parseVitestMajor(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const spec = raw.trim();
  if (!spec || spec.includes('||') || spec.includes('<')) return undefined;
  const match = /^(?:[~^]|>=?)?\s*(\d+)(?:\.|\b)/.exec(spec);
  if (!match) return undefined;
  const major = Number(match[1]);
  return Number.isFinite(major) ? major : undefined;
}

function detectVitestMajor(root: string): number | undefined {
  try {
    const req = createRequire(resolve(root, 'package.json'));
    const pkg = req('vitest/package.json') as { version?: unknown };
    const major = parseVitestMajor(pkg?.version);
    if (major !== undefined) return major;
  } catch {
    // Vitest is not installed in node_modules; fall back to package.json range.
  }
  try {
    const pkgPath = resolve(root, 'package.json');
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        devDependencies?: Record<string, unknown>;
        dependencies?: Record<string, unknown>;
        peerDependencies?: Record<string, unknown>;
      };
      return parseVitestMajor(pkg.devDependencies?.vitest ?? pkg.dependencies?.vitest ?? pkg.peerDependencies?.vitest);
    }
  } catch {
    // Ignore unreadable or invalid package.json.
  }
  return undefined;
}

// Drops the files a directory, a glob or project discovery found that are tests: by name, by directory, or because
// `--test` selects them. A file written out on the command line does not pass through here.
export function withoutTestFiles(root: string, files: string[], tests: string[] = [], { runner, config }: { runner?: unknown; config?: string } = {}): string[] {
  let patterns: TestMatcher[] = [];
  if (!runner || runner === 'vitest') {
    const names = readdirSync(root);
    const active = config ?? defaultVitestConfig(names);
    const vitestMajor = !config ? detectVitestMajor(root) : undefined;
    const workspaceConfigs = !config && (vitestMajor === undefined || vitestMajor < 4)
      ? names.filter(name => VITEST_WORKSPACE_FILE.test(name))
      : [];
    const configFiles = [...(active ? [active] : []), ...workspaceConfigs];
    patterns = configFiles.flatMap(file => vitestIncludes(resolve(root, file), root));
  }
  const selected = new Set(tests.map(file => resolve(root, file)));
  return files.filter(file => {
    const path = resolve(root, file);
    if (patterns.some(matches => matches(path))) return false;
    if (selected.has(path) || testFileName.test(path)) return false;
    for (let dir = dirname(path); dir !== root && dir !== dirname(dir); dir = dirname(dir)) {
      if (isTestDirectory(root, dirname(dir), basename(dir))) return false;
    }
    return true;
  });
}

export const frontendExtension = /\.(astro|vue|svelte)$/i;
export const supportedExtensions = 'Supported extensions: .ts, .tsx, .mts, .cts, .js, .jsx, .mjs, .cjs.';
// Keep directory expansion evidence tied to its validated file list, outside the source selection.
export const unsupportedSources = new WeakMap<string[], string[]>();

export function listSource(root: string, exclusions: string[] = [], dir: string = root, inclusions: string[] = [], unsupported?: Set<string>): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || isPackageOutputDirectory(root, dir, entry.name)) continue;
    const path = resolve(dir, entry.name);
    if (copyPathIsExcluded(root, path, exclusions, inclusions)) continue;
    // A nested git worktree is not in the copy, so its files are not candidates either.
    if (entry.isDirectory() && isLinkedWorktree(path) && nestedWorktreeOf(root, path, inclusions)) continue;
    if (entry.isDirectory() && isTestDirectory(root, dir, entry.name)) continue;
    if (entry.isDirectory()) result.push(...listSource(root, exclusions, path, inclusions, unsupported));
    if (unsupported && entry.isFile() && frontendExtension.test(entry.name)) unsupported.add(relative(root, path));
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
  config?: string;
  runner?: string;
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

export function selectScope(rawRoot: string, files: string[] = [], { config, runner, lines = [], since, 'copy-exclude': copyExclude, 'copy-include': copyInclude, exclude = [], test = [], emptyScope = false, keepDeletionOnly = false, onChangedScope }: SelectScopeOptions = {}): ScopeEntry[] {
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
    const commaHint = `Invalid --lines ${JSON.stringify(entry)}: specify one FILE:LINE or FILE:FROM-TO per flag. Repeat --lines for multiple ranges.`;
    if (!match && /:\d+(?:-\d+)?,/.test(entry)) throw new Error(commaHint);
    if (match) match[3] ??= match[2];
    if (!match || !Number.isSafeInteger(+match[2]) || !Number.isSafeInteger(+match[3]) || +match[2] < 1 || +match[2] > +match[3]) {
      throw new Error(`Invalid --lines ${JSON.stringify(entry)}: expected FILE:N or FILE:FROM-TO`);
    }
    let file: string;
    try {
      file = sourceFile(match[1]);
    } catch (error) {
      if (/:\d+(?:-\d+)?,.+/.test(match[1]) && ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        throw new Error(commaHint, { cause: error });
      }
      throw error;
    }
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
  const unsupported = new Set<string>();
  const selection = emptyScope === true
    ? []
    : files.length ? files : lines.length ? [...ranges.keys()] : withoutTestFiles(root, listSource(root, exclusions, root, inclusions, unsupported), test, { config, runner });
  if (!emptyScope && !files.length && !lines.length) {
    unsupportedSources.set(files, filterExcludedFiles(root, [...unsupported], exclude));
  }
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
