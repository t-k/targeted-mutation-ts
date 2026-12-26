import { implicitPlaywrightConfig } from './playwright-config.mjs';
import { stripVTControlCharacters } from 'node:util';
import { usesTurbopack, turbopackWarning, turbopackWorkaround } from './browser-diagnostics.mjs';
import { loadTypeScript } from './typescript-compiler.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, openSync, readSync, existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, matchesGlob, relative, resolve, sep } from 'node:path';
import { gitignoredCopyExclusions, nodeTestScript } from './project-config.mjs';
import { defaultVitestConfig, filterExcludedFiles, workspaceVitestCoversPackage, isPackageOutputDirectory, listSource, vitestIncludes, withoutTestFiles } from './scope.mjs';
import { listCandidates } from './shard.mjs';
import {
  canonicalPath, copyPathIsExcluded, DEFAULT_LARGE_COPY_BYTES, DEFAULT_LARGE_COPY_FILES, formatBytes, isLinkedWorktree,
  nestedWorktreeOf, resolveCopyExclusions, resolveCopyInclusions, runnerPackage, typecheckAdvice, vitestVersionString,
} from './vitest.mjs';

// Looks at a project before its first analysis: which runner it uses, how much there is to copy and to try, what is
// known to go wrong, and which command to start with. Everything is read as text. No configuration, test or package
// code of the project runs, and nothing is written.

type SupportedRunner = 'vitest' | 'node' | 'playwright' | 'e2e';
export type RunnerName = SupportedRunner | 'unknown';

export interface DoctorWarning {
  code: string;
  level: 'warning' | 'info';
  message: string;
  suggestion?: string;
}

export interface FileEdits {
  file: string;
  edits: number;
}

export interface EditEstimate {
  // Exact when `estimated` is false; otherwise scaled up from the files that were scanned, by their size.
  edits: number;
  estimated: boolean;
  scannedFiles: number;
  unparsedFiles: string[];
  perFile: FileEdits[];
}

export interface DoctorReport {
  schemaVersion: 1;
  command: 'doctor';
  project: string;
  runner: { name: RunnerName; version?: string; installed?: boolean; configFiles: string[]; evidence: string[]; others: RunnerName[] };
  size: { sourceFiles: number; testFiles: number; copy: { files: number; bytes: number; largest: Array<{ path: string; bytes: number; files: number }> } };
  scope: { files: number; edits: number; estimated: boolean; scannedFiles: number; largest: FileEdits[] };
  warnings: DoctorWarning[];
  recommended: { command: string; reason: string };
  next?: { command: string; reason: string };
}

export interface DoctorOptions {
  runner?: string;
  project?: string[];
  exclude?: string[];
  test?: string[];
  // Preserve shell globs in commands while counting the files they matched.
  testArguments?: string[];
  configFromProject?: boolean;
  config?: string;
  'copy-exclude'?: string[];
  'copy-exclude-gitignore'?: boolean;
  'copy-include'?: string[];
  // How the project is named in the commands: the argument it was given as.
  projectArgument?: string;
  scanBudgetMs?: number;
}

interface PackageManifest {
  name?: string;
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  main?: unknown;
  module?: unknown;
  exports?: unknown;
  workspaces?: unknown;
}

const VITEST_CONFIG = /^(?!.*\.bench(?:mark)?\.config\.)(?:vite|vitest)(?:\.[^.]+)*\.config\.[cm]?[jt]s$|^vitest\.workspace\.(?:[cm]?[jt]s|json)$/i;
const PLAYWRIGHT_CONFIG = /^playwright(?:\.[^.]+)*\.config\.[cm]?[jt]s$/i;
const STANDARD_PLAYWRIGHT_CONFIG = /^playwright\.config\.[cm]?[jt]s$/i;
const E2E_TEST = /\.e2e\.(?:m?[jt]s|[jt]sx)$/i;
const ROOT_TEST = /^test\.[cm]?[jt]s$/;
const NAMED_TEST = /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/i;
const SCRIPT_FILE = /(?<!\.d)\.(?:[cm]?[jt]s|[jt]sx)$/i;
const TEST_DIRECTORIES = new Set(['test', 'tests', '__tests__']);
const SUPPORT_DIRECTORIES = new Set(['fixture', 'fixtures', '__fixtures__', 'helper', 'helpers', 'util', 'utils', 'support', 'mock', 'mocks', '__mocks__']);
// Always output, against names that some projects write by hand and others generate.
const OUTPUT_DIRECTORIES = new Set(['dist', 'build', 'out']);
const MAYBE_OUTPUT_DIRECTORIES = new Set(['lib', 'esm', 'cjs', 'es']);
const isInside = (path: string, directories: ReadonlySet<string>): boolean => path.split('/').slice(0, -1).some(name => directories.has(name));
const IMPORT_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"])([^'"\n]+)\1/g;

const LARGE_SUITE_FILES = 100;
const SMALL_SUITE_FILES = 20;
const SMALL_SCOPE_EDITS = 300;
// Enough edits for a first look at one file, and few enough to read.
const FIRST_FILE_EDITS = 25;
const MAX_SCANNED_TESTS = 400;
const SCAN_BATCH = 20;

const posix = (path: string): string => (sep === '/' ? path : path.replaceAll(sep, '/'));
const plural = (count: number, noun: string): string => `${count.toLocaleString('en-US')} ${noun}${count === 1 ? '' : 's'}`;
// File names and package fields come from the project and can carry terminal control sequences.
const printable = (value: unknown): string => stripVTControlCharacters(String(value)).replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');

// One argument of a command that can be pasted into a POSIX shell (uses bash/zsh $'...' ANSI-C quoting for control characters).
export function shellArgument(value: string): string {
  if (printable(value) !== value) {
    const escaped = value.replace(/[\\'\u0000-\u001f\u007f-\u009f]/g, ch => {
      if (ch === "'" || ch === '\\') return '\\' + ch;
      return [...Buffer.from(ch, 'utf8')].map(b => '\\' + b.toString(8).padStart(3, '0')).join('');
    });
    return "$'" + escaped + "'";
  }
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

const command = (...args: string[]): string => ['npx targeted-mutation', ...args.map(shellArgument)].join(' ');

function readText(path: string, limit = 256 * 1024): string {
  try {
    const text = readFileSync(path, 'utf8');
    return text.length > limit ? text.slice(0, limit) : text;
  } catch {
    return '';
  }
}

function readManifest(root: string): PackageManifest {
  try {
    const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as unknown;
    return manifest && typeof manifest === 'object' ? manifest as PackageManifest : {};
  } catch {
    return {};
  }
}

const withoutComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(?<![:'"`])\/\/[^\n]*/g, '');

function detectRunner(root: string, manifest: PackageManifest, requested: string | undefined, config?: string): DoctorReport['runner'] {
  const names = readdirSync(root);
  const configs = { e2e: names.filter(name => /^e2e\.config\.m?[jt]s$/.test(name)).sort(), vitest: names.filter(name => VITEST_CONFIG.test(name)).sort(), playwright: names.filter(name => PLAYWRIGHT_CONFIG.test(name)).sort() };
  const depends = (name: string): boolean => Boolean(manifest.dependencies?.[name] ?? manifest.devDependencies?.[name]);
  const scripts = Object.entries(manifest.scripts ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
  const scriptWith = (pattern: RegExp): string | undefined => scripts.find(([, script]) => pattern.test(script))?.[0];
  const evidence: Record<SupportedRunner, string[]> = { vitest: [], node: [], playwright: [], e2e: [] };
  // What `npm test` runs says more than a configuration file, and a file more than an installed package.
  const strength: Record<SupportedRunner, number> = { vitest: 0, node: 0, playwright: 0, e2e: 0 };
  const testScript = typeof manifest.scripts?.test === 'string' ? manifest.scripts.test : '';
  if (/(?<![\w-])vitest(?![\w-])/.test(testScript)) strength.vitest += 4;
  if (nodeTestScript({ test: testScript })) strength.node += 4;
  if (/(?<![\w-])playwright\s+test(?![\w-])/.test(testScript)) strength.playwright += 4;

  // A plain Vite configuration belongs to a build as often as to tests, so it does not count by itself.
  for (const name of configs.vitest.filter(name => /^vitest/i.test(name))) evidence.vitest.push(name);
  if (depends('vitest')) evidence.vitest.push('vitest in package.json');
  const vitestScript = scriptWith(/(?<![\w-])vitest(?![\w-])/);
  if (vitestScript) evidence.vitest.push(`"${vitestScript}" script`);
  const nodeScript = nodeTestScript(manifest.scripts);
  if (nodeScript) evidence.node.push(`"${nodeScript}" script runs node:test`);
  for (const name of configs.playwright) evidence.playwright.push(name);
  if (depends('@playwright/test')) evidence.playwright.push('@playwright/test in package.json');

  if (configs.vitest.some(name => /^vitest/i.test(name))) strength.vitest += 2;
  if (configs.playwright.length) strength.playwright += 2;
  if (depends('e2e')) evidence.e2e.push('e2e in package.json');
  if (configs.e2e.length) {
    evidence.e2e.push(...configs.e2e);
    strength.e2e += 2;
  }
  if (/\be2e\s+run\b/.test(testScript)) {
    evidence.e2e.push('test script runs e2e');
    strength.e2e += 4;
  }
  const supported: SupportedRunner[] = ['vitest', 'node', 'playwright', 'e2e'];
  const found = supported.filter(name => evidence[name].length).sort((a, b) => strength[b] - strength[a]);
  const file = basename(config ?? '');
  const configured = PLAYWRIGHT_CONFIG.test(file) || /^pw\.config\./i.test(file) ? 'playwright'
    : /^vitest\./i.test(file) ? 'vitest' : /^e2e\.config\./i.test(file) ? 'e2e' : undefined;
  const chosen = supported.find(name => name === requested) ?? configured ?? found[0];
  if (!chosen) return { name: 'unknown', configFiles: [], evidence: [], others: [] };
  const runner: DoctorReport['runner'] = {
    name: chosen,
    configFiles: chosen === 'node' ? [] : configs[chosen],
    evidence: [...(chosen === requested ? ['selected by option or configuration'] : []), ...evidence[chosen]],
    others: found.filter(other => other !== chosen),
  };
  if (chosen === 'node') return { ...runner, version: process.versions.node, installed: true };
  try {
    return { ...runner, version: vitestVersionString(runnerPackage(root, chosen, config)), installed: true };
  } catch {
    return { ...runner, installed: false };
  }
}

function importsNodeTest(root: string, file: string): boolean {
  const text = readText(resolve(root, file));
  if (!text.includes('node:test')) return false;
  const ts: typeof import('typescript') = loadTypeScript();
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  function imports(node: import('typescript').Node): boolean {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly &&
        ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === 'node:test') return true;
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        ts.isIdentifier(node.expression) && node.expression.text === 'require') &&
        node.arguments.length && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === 'node:test') return true;
    return Boolean(ts.forEachChild(node, imports));
  }
  return imports(tree);
}

function externalTsconfig(root: string): boolean {
  const text = readText(resolve(root, 'tsconfig.json'));
  if (!text) return false;
  const config = loadTypeScript().parseConfigFileTextToJson('tsconfig.json', text).config;
  const paths = [config?.extends].flat();
  if (Array.isArray(config?.references)) for (const ref of config.references) paths.push(ref?.path);
  return paths.some(path => typeof path === 'string' && relative(root, resolve(root, path)).split(sep)[0] === '..');
}

function configuredOptionEnabled(file: string, option: 'browser' | 'typecheck', projects?: string[]): boolean {
  const text = readText(file);
  if (!text.includes(option)) return false;
  const ts: typeof import('typescript') = loadTypeScript();
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  function property(node: import('typescript').Node, name: string): node is import('typescript').PropertyAssignment {
    return ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && node.name.text === name;
  }
  function visit(node: import('typescript').Node): boolean {
    if (projects?.length && ts.isObjectLiteralExpression(node)) {
      // Only skip a locally named project. Computed names remain candidates.
      for (const field of node.properties) {
        if (!property(field, 'name')) continue;
        if (!ts.isStringLiteral(field.initializer)) continue;
        const name = field.initializer.text;
        const selected = (name: string) => {
          const matches = (pattern: string) => {
            const parts = pattern.split('*');
            const expression = parts.map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
            return new RegExp('^' + expression + '$', 'i').test(name);
          };
          const positive = projects.filter(pattern => !pattern.startsWith('!'));
          const excluded = projects.some(pattern => pattern.startsWith('!') && matches(pattern.slice(1)));
          return !excluded && (!positive.length || positive.some(matches));
        };
        if (selected(name)) continue;
        // Browser instances can be selected independently of their parent.
        return node.properties.some(p => {
          if (!property(p, option)) return visit(p);
          if (option !== 'browser' || !ts.isObjectLiteralExpression(p.initializer)) return false;
          const fields = p.initializer.properties;
          if (!fields.some(f => property(f, 'enabled') && f.initializer.kind === ts.SyntaxKind.TrueKeyword)) return false;
          return fields.some(f => {
            if (!property(f, 'instances')) return false;
            if (!ts.isArrayLiteralExpression(f.initializer)) return true;
            return f.initializer.elements.some(instance => {
              if (!ts.isObjectLiteralExpression(instance)) return true;
              let instanceName: string | undefined;
              let browser: string | undefined;
              for (const field of instance.properties) {
                if (ts.isSpreadAssignment(field) || (ts.isShorthandPropertyAssignment(field) && ['name', 'browser'].includes(field.name.text))) return true;
                const isName = property(field, 'name');
                if (!isName && !property(field, 'browser')) continue;
                if (!ts.isStringLiteralLike(field.initializer)) return true;
                const value = field.initializer.text;
                if (isName) instanceName = value;
                else browser = value;
              }
              return instanceName !== undefined ? selected(instanceName)
                : browser !== undefined && (selected(browser) || selected(name + ' (' + browser + ')'));
            });
          });
        });
      }
    }
    if (property(node, option) && ts.isObjectLiteralExpression(node.initializer) &&
        node.initializer.properties.some(p => property(p, 'enabled') && p.initializer.kind === ts.SyntaxKind.TrueKeyword)) return true;
    return Boolean(ts.forEachChild(node, visit));
  }
  return visit(tree);
}

type Expression = import('typescript').Expression;
type Patterns = { globs: string[]; unknown: boolean };
type SuiteRule = { dir: string | null; patterns?: Patterns; ignore?: Patterns; name?: string };

function staticConfig(file: string, text: string) {
  const ts: typeof import('typescript') = loadTypeScript();
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const constants = unmodifiedConstants(ts, tree);
  function unwrap(value: Expression): Expression {
    const seen = new Set<string>();
    while (true) {
      if (ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isParenthesizedExpression(value)) value = value.expression;
      else if (ts.isIdentifier(value) && constants.has(value.text) && !seen.has(value.text)) {
        seen.add(value.text);
        value = constants.get(value.text)!;
      } else return value;
    }
  }
  function option(object: Expression | null | undefined, key: string) {
    if (!object || !ts.isObjectLiteralExpression(object)) return undefined;
    for (let i = object.properties.length - 1; i >= 0; i--) {
      const property = object.properties[i];
      if (!property.name || ts.isComputedPropertyName(property.name)) return null;
      if ((ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text === key) {
        if (ts.isShorthandPropertyAssignment(property)) return unwrap(property.name);
        return ts.isPropertyAssignment(property) ? unwrap(property.initializer) : null;
      }
    }
    return undefined;
  }
  function definition(value: Expression) {
    const node = unwrap(value);
    return ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
      ['defineConfig', 'defineProject'].includes(node.expression.text) && node.arguments.length === 1
      ? unwrap(node.arguments[0]) : node;
  }
  const configs: Expression[] = [];
  for (const statement of tree.statements) {
    let config: import('typescript').Expression | undefined;
    if (ts.isExportAssignment(statement)) config = statement.expression;
    else if (ts.isFunctionDeclaration(statement) &&
        statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword) &&
        statement.modifiers?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword) &&
        statement.body) {
      for (const inner of statement.body.statements) {
        if (ts.isReturnStatement(inner) && inner.expression) configs.push(definition(inner.expression));
      }
      continue;
    } else if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression) &&
        statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        statement.expression.left.getText(tree) === 'module.exports') config = statement.expression.right;
    if (!config) continue;
    configs.push(definition(config));
  }
  return { ts, tree, configs, option, unwrap, definition };
}

// Playwright uses nocase and dot. Escape leading dots in both operands so Node's
// globstar also crosses hidden ancestors such as .worktree.
function globPath(path: string): string {
  return posix(path).toLowerCase().replaceAll('/.', '/\0');
}

function playwrightRules(file: string, missingServer: () => void, ciChannel: () => void): SuiteRule[] {
  const { ts, tree, configs, option, unwrap } = staticConfig(file, readText(file));
  function directory(object: Expression, fallback: string | null) {
    const value = option(object, 'testDir');
    if (value === undefined) return fallback;
    if (value && ts.isStringLiteralLike(value)) return resolve(dirname(file), value.text);
    if (value && ts.isCallExpression(value) && ['path.join', 'path.resolve'].includes(value.expression.getText(tree))) {
      const [base, ...parts] = value.arguments.map(unwrap);
      if (base && ts.isIdentifier(base) && base.text === '__dirname' && parts.every(ts.isStringLiteralLike)) {
        const combine = value.expression.getText(tree) === 'path.join' ? join : resolve;
        return resolve(combine(dirname(file), ...parts.map(part => part.text)));
      }
    }
    return null;
  }
  function patterns(object: Expression, key: string, fallback?: Patterns): Patterns | undefined {
    const match = option(object, key);
    if (match === undefined) return fallback;
    const values = !match ? [] : ts.isArrayLiteralExpression(match) ? match.elements.map(unwrap) : [match];
    const globs = values.filter(ts.isStringLiteralLike).map(value => {
      const pattern = value.text.replace(/^\.\//, '');
      return globPath(pattern.startsWith('**/') ? pattern : '**/' + pattern);
    });
    return { globs, unknown: !match || globs.length !== values.length };
  }
  for (const config of configs) {
    if (!ts.isObjectLiteralExpression(config)) return [{ dir: null }];
    const server = option(config, 'webServer');
    if (server === undefined || (server && (server.kind === ts.SyntaxKind.NullKeyword ||
        (ts.isIdentifier(server) && server.text === 'undefined') ||
        (ts.isArrayLiteralExpression(server) && !server.elements.length)))) missingServer();
    const base = { name: '', dir: directory(config, dirname(file)), patterns: patterns(config, 'testMatch'), ignore: patterns(config, 'testIgnore') };
    const projects = option(config, 'projects');
    // Doctor never executes the project's config. Recognize direct CI conditionals here.
    for (const entry of [config, ...(projects && ts.isArrayLiteralExpression(projects) ? projects.elements.map(unwrap) : [])]) {
      if (!ts.isObjectLiteralExpression(entry)) continue;
      const use = option(entry, 'use');
      const channel = use && ts.isObjectLiteralExpression(use) && option(use, 'channel');
      if (channel && ts.isConditionalExpression(channel) && /\bprocess\.env\.CI\b/.test(channel.condition.getText(tree)) &&
          channel.whenTrue.getText(tree) !== channel.whenFalse.getText(tree)) {
        ciChannel();
        break;
      }
    }
    if (projects === undefined) return [base];
    if (!projects || !ts.isArrayLiteralExpression(projects)) return [base, { dir: null }];
    if (!projects.elements.length) return [base];
    return projects.elements.map(unwrap).flatMap<SuiteRule>(project => {
      if (!ts.isObjectLiteralExpression(project)) return [base, { dir: null }];
      const name = option(project, 'name');
      return [{
        name: name === undefined ? '' : name && ts.isStringLiteralLike(name) ? name.text : undefined,
        dir: directory(project, base.dir),
        patterns: patterns(project, 'testMatch', base.patterns),
        ignore: patterns(project, 'testIgnore', base.ignore),
      }];
    });
  }
  return [{ dir: null }];
}

export function playwrightChromiumProject(file: string): string | undefined {
  const text = readText(file);
  if (!text) return undefined;
  const ts: typeof import('typescript') = loadTypeScript();
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const constants = new Map<string, import('typescript').Expression>();
  for (const statement of tree.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer) constants.set(declaration.name.text, declaration.initializer);
    }
  }
  const unwrap = (expr: import('typescript').Expression): import('typescript').Expression => {
    let current = expr;
    while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current)) {
      current = current.expression;
    }
    return current;
  };
  const option = (object: import('typescript').ObjectLiteralExpression, key: string): import('typescript').Expression | undefined => {
    for (let i = object.properties.length - 1; i >= 0; i--) {
      const property = object.properties[i];
      if (!property.name || ts.isComputedPropertyName(property.name)) continue;
      if ((ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text === key) {
        return ts.isPropertyAssignment(property) ? property.initializer : undefined;
      }
    }
    return undefined;
  };
  const stringLiterals = (expr: import('typescript').Expression | undefined): string[] => {
    if (!expr) return [];
    const inner = unwrap(expr);
    if (ts.isStringLiteralLike(inner)) return [inner.text];
    if (ts.isArrayLiteralExpression(inner)) {
      return inner.elements.map(el => unwrap(el)).filter(el => ts.isStringLiteralLike(el)).map(el => (el as import('typescript').StringLiteralLike).text);
    }
    return [];
  };
  for (const statement of tree.statements) {
    let config: import('typescript').Expression | undefined;
    if (ts.isExportAssignment(statement)) config = statement.expression;
    else if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression) &&
        statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        statement.expression.left.getText(tree) === 'module.exports') config = statement.expression.right;
    if (!config) continue;
    config = unwrap(config);
    if (ts.isIdentifier(config)) config = unwrap(constants.get(config.text) ?? config);
    if (ts.isCallExpression(config) && ts.isIdentifier(config.expression) && config.expression.text === 'defineConfig' &&
        config.arguments.length === 1) {
      config = unwrap(config.arguments[0]);
      if (ts.isIdentifier(config)) config = unwrap(constants.get(config.text) ?? config);
    }
    if (!ts.isObjectLiteralExpression(config)) return undefined;
    const rawProjects = option(config, 'projects');
    if (!rawProjects) return undefined;
    let projectsExpr = unwrap(rawProjects);
    if (ts.isIdentifier(projectsExpr)) projectsExpr = unwrap(constants.get(projectsExpr.text) ?? projectsExpr);
    if (!ts.isArrayLiteralExpression(projectsExpr)) return undefined;
    const entries: Array<{ name: string; helpers: string[] }> = [];
    for (const el of projectsExpr.elements) {
      const obj = unwrap(el);
      if (!ts.isObjectLiteralExpression(obj)) continue;
      const nameExpr = option(obj, 'name');
      const nameInner = nameExpr ? unwrap(nameExpr) : undefined;
      if (!nameInner || !ts.isStringLiteralLike(nameInner) || !nameInner.text.trim()) continue;
      const helpers = [
        ...stringLiterals(option(obj, 'dependencies')),
        ...stringLiterals(option(obj, 'teardown')),
      ];
      entries.push({ name: nameInner.text, helpers });
    }
    const helperNames = new Set(entries.flatMap(entry => entry.helpers));
    const browserProjects = entries.filter(entry => !helperNames.has(entry.name));
    if (browserProjects.length < 2) return undefined;
    const names = browserProjects.map(entry => entry.name);
    return names.find(name => name.toLowerCase() === 'chromium')
      ?? names.find(name => name.toLowerCase().includes('chromium'))
      ?? names.find(name => name.toLowerCase().includes('chrome'));
  }
  return undefined;
}

function unmodifiedConstants(ts: typeof import('typescript'), tree: import('typescript').SourceFile) {
  const constants = new Map<string, import('typescript').Expression>();
  for (const statement of tree.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer) constants.set(declaration.name.text, declaration.initializer);
    }
  }
  function discardModified(node: import('typescript').Node): void {
    let target: import('typescript').Expression | undefined;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) target = node.left;
    else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'Object' &&
        node.expression.name.text === 'assign') target = node.arguments[0];
    else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        /^(?:copyWithin|fill|pop|push|reverse|shift|sort|splice|unshift)$/.test(node.expression.name.text)) target = node.expression.expression;
    else if (ts.isDeleteExpression(node)) target = node.expression;
    if (target) {
      while (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target) || ts.isParenthesizedExpression(target)) target = target.expression;
      if (ts.isIdentifier(target)) constants.delete(target.text);
    }
    ts.forEachChild(node, discardModified);
  }
  if (constants.size) discardModified(tree);
  return constants;
}

const PREBUILT_SERVE_RE = /^(?:next\s+start|(?:vite|astro|nuxt|svelte-kit)\s+preview)(?=\s|$)/;
const BUILD_STEP_RE = /^(?:(?:next|vite|astro|nuxt|svelte-kit|webpack|rollup|esbuild|tsup|turbo|tsc)\s+build|(?:npm|pnpm|yarn|bun)\s+(?:--filter(?:=|\s+)\S+\s+)?(?:run\s+)?build(?::[\w-]+)?)(?=\s|$)/;

export function detectPrebuiltServeCommand(configText: string, scripts: Record<string, unknown> = {}): string | undefined {
  const ts: typeof import('typescript') = loadTypeScript();
  const tree = ts.createSourceFile('config.ts', configText, ts.ScriptTarget.Latest);
  const commands: string[] = [];
  const constants = unmodifiedConstants(ts, tree);
  type Expr = import('typescript').Expression;
  function words(value: Expr): string {
    if (ts.isStringLiteralLike(value)) return value.text;
    if (ts.isIdentifier(value)) {
      const initializer = constants.get(value.text);
      return initializer && ts.isStringLiteralLike(initializer) ? initializer.text : '';
    }
    if (ts.isArrayLiteralExpression(value)) return value.elements.map(words).join(' ');
    return '';
  }
  function collect(value: Expr): void {
    if (ts.isArrayLiteralExpression(value) && value.elements.some(ts.isObjectLiteralExpression)) {
      value.elements.forEach(collect);
    } else if (ts.isObjectLiteralExpression(value)) {
      let command = '';
      let args = '';
      for (const prop of value.properties) {
        if (!ts.isPropertyAssignment(prop) || !(ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))) continue;
        if (prop.name.text === 'args') args = words(prop.initializer);
        if (prop.name.text === 'command' || prop.name.text === 'executable') {
          if (ts.isObjectLiteralExpression(prop.initializer)) collect(prop.initializer);
          else command = words(prop.initializer);
        }
      }
      if (command) commands.push(command + ' ' + args);
    } else {
      const command = words(value);
      if (command) commands.push(command);
    }
  }
  function visit(node: import('typescript').Node): void {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'server' && node.arguments.length) {
      collect(node.arguments[0]);
    }
    if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
      if (['webServer', 'app'].includes(node.name.text)) collect(node.initializer);
      if (node.name.text === 'services' && ts.isObjectLiteralExpression(node.initializer)) {
        for (const service of node.initializer.properties) if (ts.isPropertyAssignment(service)) collect(service.initializer);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);

  function* steps(command: string, visiting = new Set<string>()): Generator<string> {
    for (const part of command.split(/&&|;|\n/)) {
      const raw = part.trim().replace(/^(?:\w+=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, '');
      const script = /^(?:npm|pnpm|yarn|bun)\s+(?:--filter(?:=|\s+)\S+\s+)?(?:run\s+)?([\w:.-]+)(?=\s|$)/.exec(raw)?.[1];
      if (BUILD_STEP_RE.test(raw)) yield raw;
      else if (script && typeof scripts[script] === 'string' && !visiting.has(script)) {
        const nested = new Set([...visiting, script]);
        const pre = scripts['pre' + script];
        if (typeof pre === 'string') yield* steps(pre, nested);
        yield* steps(scripts[script], nested);
      } else {
        yield raw.replace(/^(?:npx|pnpm(?:\s+exec)?|yarn(?:\s+run)?|npm\s+run)\s+/, '');
      }
    }
  }
  for (const command of commands) {
    for (const step of steps(command)) {
      if (BUILD_STEP_RE.test(step)) break;
      const match = PREBUILT_SERVE_RE.exec(step);
      if (match) return match[0].replace(/\s+/g, ' ');
    }
  }
  return undefined;
}

function e2eTestGlobs(file: string): string[] | null {
  const text = readText(file);
  if (!text) return null;
  const ts: typeof import('typescript') = loadTypeScript();
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const constants = unmodifiedConstants(ts, tree);
  const unwrap = (expr: import('typescript').Expression): import('typescript').Expression => {
    let current = expr;
    while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current)) {
      current = current.expression;
    }
    return current;
  };
  const resolveExpr = (expr: import('typescript').Expression, seen = new Set<string>()): import('typescript').Expression => {
    const inner = unwrap(expr);
    if (ts.isIdentifier(inner) && !seen.has(inner.text)) {
      const bound = constants.get(inner.text);
      if (bound) {
        seen.add(inner.text);
        return resolveExpr(bound, seen);
      }
    }
    return inner;
  };
  const option = (object: import('typescript').ObjectLiteralExpression, key: string): import('typescript').Expression | null | undefined => {
    for (let i = object.properties.length - 1; i >= 0; i--) {
      const property = object.properties[i];
      if (!property.name || ts.isComputedPropertyName(property.name)) return null;
      if ((ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text === key) {
        if (ts.isPropertyAssignment(property)) return property.initializer;
        if (ts.isShorthandPropertyAssignment(property)) return property.name;
        return null;
      }
    }
    return undefined;
  };

  for (const statement of tree.statements) {
    let config: import('typescript').Expression | undefined;
    if (ts.isExportAssignment(statement)) config = statement.expression;
    else if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression) &&
        statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        statement.expression.left.getText(tree) === 'module.exports') config = statement.expression.right;
    if (!config) continue;
    config = resolveExpr(config);
    if (ts.isCallExpression(config) && ts.isIdentifier(config.expression) &&
        (config.expression.text === 'defineConfig' || config.expression.text === 'defineE2eConfig') &&
        config.arguments.length === 1) {
      config = resolveExpr(config.arguments[0]);
    }
    if (!ts.isObjectLiteralExpression(config)) return null;
    const rawTests = option(config, 'tests');
    if (!rawTests) return null;
    const resolved = resolveExpr(rawTests);
    if (ts.isStringLiteralLike(resolved)) return resolved.text ? [resolved.text] : null;
    if (ts.isArrayLiteralExpression(resolved)) {
      const out: string[] = [];
      for (const el of resolved.elements) {
        if (ts.isSpreadElement(el)) return null;
        const item = resolveExpr(el);
        if (!ts.isStringLiteralLike(item)) return null;
        if (item.text) out.push(item.text);
      }
      return out.length ? out : null;
    }
    return null;
  }
  return null;
}

function isRunnablePlaywrightConfig(root: string, file: string): boolean {
  if (STANDARD_PLAYWRIGHT_CONFIG.test(basename(file))) return true;
  let text: string;
  try {
    text = readFileSync(resolve(root, file), 'utf8');
  } catch {
    return true;
  }
  try {
    const ts: typeof import('typescript') = loadTypeScript();
    const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    const parseDiagnostics = (tree as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics;
    if (parseDiagnostics?.length) return true;
    for (const stmt of tree.statements) {
      if (ts.isExportAssignment(stmt)) return true;
      if (!ts.isInterfaceDeclaration(stmt) && !ts.isTypeAliasDeclaration(stmt) &&
          ts.canHaveModifiers(stmt) && ts.getModifiers(stmt)?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) return true;
      if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly && stmt.exportClause) {
        if (ts.isNamedExports(stmt.exportClause) &&
            stmt.exportClause.elements.some(el => !el.isTypeOnly && el.name.text === 'default')) return true;
        if (ts.isNamespaceExport(stmt.exportClause) && stmt.exportClause.name.text === 'default') return true;
      }
    }
    const propertyAccess = (expr: import('typescript').Expression): { base: import('typescript').Expression; name: string } | undefined => {
      let current = expr;
      while (ts.isParenthesizedExpression(current)) current = current.expression;
      if (ts.isPropertyAccessExpression(current)) return { base: current.expression, name: current.name.text };
      if (ts.isElementAccessExpression(current) && (ts.isStringLiteral(current.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(current.argumentExpression))) {
        return { base: current.expression, name: current.argumentExpression.text };
      }
      return undefined;
    };
    const isCjsDefaultExport = (node: import('typescript').Node): boolean => {
      if (ts.isFunctionLike(node)) return false;
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const access = propertyAccess(node.left);
        if (access) {
          let base = access.base;
          while (ts.isParenthesizedExpression(base)) base = base.expression;
          if (ts.isIdentifier(base) && base.text === 'module' && access.name === 'exports') return true;
          if (ts.isIdentifier(base) && base.text === 'exports' && access.name === 'default') return true;
          const inner = propertyAccess(base);
          if (inner && access.name === 'default') {
            let rootBase = inner.base;
            while (ts.isParenthesizedExpression(rootBase)) rootBase = rootBase.expression;
            if (ts.isIdentifier(rootBase) && rootBase.text === 'module' && inner.name === 'exports') return true;
          }
        }
      }
      return Boolean(ts.forEachChild(node, isCjsDefaultExport));
    };
    return isCjsDefaultExport(tree);
  } catch {
    return true;
  }
}

interface ProjectFiles {
  testPriority: Map<string, number>;
  suiteConfig?: string;
  missingWebServer?: string;
  ciChannel?: boolean;
  selectionMismatch: boolean;
  browser: boolean;
  typecheck: boolean;
  tests: string[];
  copy: DoctorReport['size']['copy'];
}

// What a trial copy would hold, by the rules the copy itself goes by, and the test files in it.
function surveyFiles(root: string, options: DoctorOptions, runner: DoctorReport['runner'], gitignored: string[], requested: string[]): ProjectFiles {
  const exclusions = resolveCopyExclusions(root, [...(options['copy-exclude'] ?? []), ...gitignored]);
  const inclusions = resolveCopyInclusions(root, options['copy-include']);
  const testPriority = new Map<string, number>();
  const byTop = new Map<string, { path: string; bytes: number; files: number }>();
  let tests: string[] = [];
  const scripts = new Set<string>();
  const nestedConfigs: string[] = [];
  const surveyPlaywright = runner.name === 'playwright' || runner.name === 'unknown';
  const activeConfig = options.config ?? defaultVitestConfig(runner.configFiles);
  const workspaceConfigs = !options.config ? runner.configFiles.filter(file => /^vitest\.workspace\.(?:[cm]?[jt]s|json)$/i.test(file)) : [];
  const configs = [...(activeConfig ? [activeConfig] : []), ...workspaceConfigs];
  let suiteConfig: string | undefined;
  let missingWebServer: string | undefined;
  let ciChannel = false;
  let selectionMismatch = false;
  const optionEnabled = (path: string, option: 'browser' | 'typecheck') => configuredOptionEnabled(path, option, options.project);
  let browser = runner.name === 'vitest' && configs.some(file => optionEnabled(resolve(root, file), 'browser'));
  let typecheck = runner.name === 'vitest' && configs.some(file => optionEnabled(resolve(root, file), 'typecheck'));
  const projects: string[] = [];
  const rootTests: string[] = [];
  const nodeCandidates: string[] = [];
  const includes = runner.name === 'vitest' ? configs
    .flatMap(file => vitestIncludes(resolve(root, file), root, pattern => projects.push(pattern))) : [];
  let files = 0;
  let bytes = 0;
  const walk = (dir: string, output: boolean): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = resolve(dir, entry.name);
      if (entry.name === 'node_modules' || copyPathIsExcluded(root, path, exclusions, inclusions)) continue;
      if (entry.isDirectory()) {
        if (isLinkedWorktree(path) && nestedWorktreeOf(root, path, inclusions)) continue;
        walk(path, output || entry.name.startsWith('.') || isPackageOutputDirectory(root, dir, entry.name));
      } else if (entry.isFile()) {
        const size = lstatSync(path, { throwIfNoEntry: false })?.size ?? 0;
        const file = posix(relative(root, path));
        files++;
        bytes += size;
        const top = file.split('/')[0];
        const total = byTop.get(top) ?? { path: top, bytes: 0, files: 0 };
        total.bytes += size;
        total.files++;
        byTop.set(top, total);
        if (output) continue;
        if (surveyPlaywright && SCRIPT_FILE.test(file)) scripts.add(path);
        if (surveyPlaywright && dir !== root && PLAYWRIGHT_CONFIG.test(entry.name)) nestedConfigs.push(file);
        if ((!browser || !typecheck) && runner.name === 'vitest' && SCRIPT_FILE.test(file) &&
            projects.some(pattern => matchesGlob(path, pattern) || VITEST_CONFIG.test(entry.name) && matchesGlob(dir, pattern))) {
          browser ||= optionEnabled(path, 'browser');
          typecheck ||= optionEnabled(path, 'typecheck');
        }
        if (ROOT_TEST.test(file) && importsNodeTest(root, file)) {
          rootTests.push(file);
          continue;
        }
        // node:test takes every script of a test directory; the other runners go by the name.
        const named = runner.name === 'e2e' ? E2E_TEST.test(file) : NAMED_TEST.test(file) || (runner.name === 'playwright' && E2E_TEST.test(file));
        if (named || (SCRIPT_FILE.test(file) && includes.some(matches => matches(path)))) tests.push(file);
        else if (SCRIPT_FILE.test(file) && isInside(file, TEST_DIRECTORIES) && !isInside(file, SUPPORT_DIRECTORIES)) nodeCandidates.push(file);
      }
    }
  };
  walk(root, false);
  if (runner.name === 'unknown' || runner.name === 'vitest') {
    const evidence = (options.test?.length ? options.test : [...rootTests, ...tests, ...nodeCandidates]).slice(0, MAX_SCANNED_TESTS)
      .find(file => importsNodeTest(root, file));
    if (evidence && (runner.name === 'unknown' || runner.evidence.every(item => item === 'vitest in package.json'))) {
      if (runner.name === 'vitest') runner.others.push('vitest');
      Object.assign(runner, { name: 'node', configFiles: [], version: process.versions.node, installed: true, evidence: [`${evidence} imports node:test`] });
    } else if (evidence && !runner.others.includes('node')) runner.others.push('node');
  }
  if (runner.name === 'unknown' && !options.config && nestedConfigs.some(file => isRunnablePlaywrightConfig(root, file))) {
    Object.assign(runner, { name: 'playwright', evidence: nestedConfigs.slice(), installed: false });
    for (const file of scripts) {
      const name = posix(relative(root, file));
      if (!NAMED_TEST.test(name) && E2E_TEST.test(name)) tests.push(name);
    }
  }
  if (runner.name === 'node') tests.push(...rootTests, ...nodeCandidates);
  if (runner.name === 'e2e') {
    const selected = options.config ?? runner.configFiles[0];
    if (selected) {
      const configPath = resolve(root, selected);
      const patterns = e2eTestGlobs(configPath);
      if (patterns?.length) {
        const positive = patterns.filter(pattern => !pattern.startsWith('!')).map(pattern => pattern.replace(/^(?:\.\/)+/, ''));
        const negative = patterns.filter(pattern => pattern.startsWith('!')).map(pattern => pattern.slice(1).replace(/^(?:\.\/)+/, ''));
        if (positive.length) {
          const configDir = dirname(configPath);
          tests = tests.filter(file => {
            const rel = posix(relative(configDir, resolve(root, file)));
            if (rel.startsWith('../') || rel === '..' || isAbsolute(rel)) return false;
            return positive.some(pattern => matchesGlob(rel, pattern)) && !negative.some(pattern => matchesGlob(rel, pattern));
          });
        }
      }
    }
  }
  if (runner.name === 'playwright') {
    runner.configFiles = runner.configFiles.filter(file => isRunnablePlaywrightConfig(root, file));
    if (!options.config) runner.configFiles.push(...nestedConfigs.sort().filter(file => isRunnablePlaywrightConfig(root, file)));
    const configs = options.config ? [options.config] : runner.configFiles;
    const named = new Set(tests);
    const scriptNames = new Map(Array.from(scripts, path => [path, posix(relative(root, path))]));
    const filterSpecs = (options.project ?? []).map(name => ({
      wildcard: name.includes('*'),
      pattern: new RegExp('^' + name.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*') + '$', 'i'),
    }));
    const suites = configs.map(file => {
      let missing = false;
      let channel = false;
      const configPath = resolve(root, file);
      const parent = dirname(configPath);
      const rules = playwrightRules(configPath, () => { missing = true; }, () => { channel = true; });
      const candidates = new Map<string, number>();
      const matchesProject = ({ name }: SuiteRule) => name !== undefined && filterSpecs.some(f => f.pattern.test(name));
      const projectMatch = filterSpecs.length > 0 &&
        filterSpecs.filter(f => !f.wildcard).every(f => rules.some(rule => rule.name !== undefined && f.pattern.test(rule.name))) &&
        rules.some(matchesProject);
      const active = projectMatch ? rules.filter(matchesProject) : rules;
      const possible = !filterSpecs.length ? rules : rules.filter(rule => rule.name === undefined || matchesProject(rule));
      const compatible = (projectMatch || !filterSpecs.length || rules.some(rule => rule.name === undefined)) &&
        Boolean(options.test?.every(test => {
          const path = resolve(root, test);
          const name = posix(relative(root, path));
          const matches = (pattern: string) => matchesGlob(globPath(path), pattern);
          return possible.some(({ dir, patterns, ignore }) => (dir === null || path.startsWith(dir + sep)) &&
            !ignore?.globs.some(matches) &&
            (patterns?.globs.some(matches) || ((!patterns || patterns.unknown) && named.has(name))));
        }));
      function collect(widen: boolean) {
        for (const [path, name] of scriptNames) {
          const absolute = globPath(path);
          const matches = (pattern: string) => matchesGlob(absolute, pattern);
          for (const { dir, patterns, ignore } of active) {
            if (dir !== null ? !path.startsWith(dir + sep) : !widen && !path.startsWith(parent + sep)) continue;
            if (ignore?.globs.some(matches)) continue;
            if (!patterns?.globs.some(matches) && !((!patterns || patterns.unknown) && named.has(name))) continue;
            if (dir === null) {
              candidates.set(name, candidates.get(name) ?? 0);
              continue;
            }
            candidates.set(name, 2);
            break;
          }
        }
      }
      collect(Boolean(options.config));
      const widened = !candidates.size && active.some(rule => rule.dir === null);
      if (widened) collect(true);
      return { file, missing, channel, candidates, projectMatch, compatible, widened };
    });
    selectionMismatch = Boolean(options.test?.length && (filterSpecs.length || options.test.length > 1) &&
      suites.length && !suites.some(suite => suite.compatible));
    const ts: typeof import('typescript') = loadTypeScript();
    const imports = new Map<string, string[]>();
    function dependencies(path: string) {
      if (!imports.has(path)) imports.set(path, ts.preProcessFile(readText(path), true, true).importedFiles.map(item => item.fileName));
      return imports.get(path)!;
    }
    const playwrightImport = (name: string) =>
      name === '@playwright/test' || name === 'playwright' || name === 'playwright/test' || name.startsWith('@playwright/experimental-ct-');
    const unitRunner = (name: string) => ['vitest', 'jest', '@jest/globals', 'node:test'].includes(name);
    function classify(path: string): 'playwright' | 'unknown' | 'unit' {
      const modules = dependencies(path);
      if (modules.some(playwrightImport)) return 'playwright';
      if (modules.some(unitRunner)) return 'unit';
      // Empty placeholders and bare test() calls give no evidence of the runner.
      let unknown = !modules.length && !/\b(?:describe|it)\s*\(/.test(readText(path));
      for (const name of modules) {
        if (unitRunner(name)) continue;
        if (!name.startsWith('.')) {
          unknown = true;
          continue;
        }
        const local = resolve(dirname(path), name);
        const base = local.replace(/\.([cm]?)js$/, '.$1ts');
        const fixture = scripts.has(local) ? local : ['', '.ts', '.js', '.mts', '.mjs', '.cts', '.cjs', '.tsx', '.jsx', '/index.ts', '/index.js']
          .map(suffix => base + suffix).find(candidate => scripts.has(candidate));
        // Stop after one hop. A wrapper may delegate to another fixture.
        if (fixture && dependencies(fixture).some(playwrightImport)) return 'playwright';
        if (!fixture || dependencies(fixture).length) unknown = true;
      }
      return unknown ? 'unknown' : 'unit';
    }
    // Rank explicit selections above confirmed Playwright imports and unconfirmed test names.
    const candidates = new Set(suites.flatMap(suite => [...suite.candidates.keys()]));
    const kinds = new Map(Array.from(candidates, name => [name, classify(resolve(root, name))]));
    const implicit = implicitPlaywrightConfig(root);
    const ranked = suites.map(suite => {
      let score = 0;
      for (const name of suite.candidates.keys()) {
        const kind = kinds.get(name);
        if (kind === 'unit') continue;
        score = Math.max(score, kind === 'playwright' ? 2 : 1);
      }
      if (options.test?.length && options.test.every(test => suite.candidates.has(posix(test).replace(/^\.\//, '')))) score = 3;
      const folder = dirname(resolve(root, suite.file));
      const local = requested.some(source => resolve(root, source).startsWith(folder + sep)) ? folder.length : 0;
      return { ...suite, score, local, fallback: suite.widened && score > 0, example: suite.file.split('/').includes('examples') };
    });
    const usableRoot = ranked.some(suite => STANDARD_PLAYWRIGHT_CONFIG.test(suite.file) && suite.score > 0);
    const selected = ranked.sort((a, b) =>
      Number(b.compatible) - Number(a.compatible) ||
      Number(b.projectMatch) - Number(a.projectMatch) ||
      Number(b.score === 3) - Number(a.score === 3) ||
      (usableRoot ? Number(a.example) - Number(b.example) : 0) ||
      b.score - a.score ||
      Number(a.fallback) - Number(b.fallback) ||
      b.local - a.local ||
      Number(a.missing) - Number(b.missing) ||
      Number(b.file === implicit) - Number(a.file === implicit) ||
      Number(STANDARD_PLAYWRIGHT_CONFIG.test(basename(b.file))) - Number(STANDARD_PLAYWRIGHT_CONFIG.test(basename(a.file))))[0];
    if (selected) {
      suiteConfig = selected.file;
      if (selected.missing) missingWebServer = selected.file;
      ciChannel = selected.channel;
      tests = [...selected.candidates.keys()];
      if (nestedConfigs.includes(selected.file)) {
        // A package can have its own Playwright version, even with a root installation.
        for (const config of new Set([selected.file, ...runner.configFiles])) {
          try {
            runner.version = vitestVersionString(runnerPackage(root, 'playwright', config));
            runner.installed = true;
            break;
          } catch {
            // Another workspace may own the Playwright installation.
          }
        }
      }
    }
    const units = new Set<string>();
    let confirmed = false;
    tests = tests.filter(file => {
      const path = resolve(root, file);
      const kind = selected ? kinds.get(file) : classify(path);
      const browserTest = kind === 'playwright';
      if (browserTest) confirmed = true;
      if (kind === 'unit') {
        if (dependencies(path).some(unitRunner)) return false;
        units.add(file);
      }
      testPriority.set(file, (selected?.candidates.get(file) ?? 0) + Number(browserTest));
      return true;
    });
    if (confirmed) {
      tests = tests.filter(file => !units.has(file));
    }
  }
  const byBytes = bytes >= DEFAULT_LARGE_COPY_BYTES || files < DEFAULT_LARGE_COPY_FILES;
  const largest = [...byTop.values()].sort((a, b) => (byBytes ? b.bytes - a.bytes : b.files - a.files)).slice(0, 3);
  return { suiteConfig, testPriority, browser, typecheck, missingWebServer, ciChannel, selectionMismatch, tests: tests.sort(), copy: { files, bytes, largest } };
}

// Counts the edits of the targeted profile, file by file, until the time is used up. Large projects are sampled evenly.
export function estimateEdits(root: string, files: string[], budgetMs: number): EditEstimate {
  const sizes = new Map(files.map(file => [file, statSync(resolve(root, file), { throwIfNoEntry: false })?.size ?? 0]));
  const batches = Math.ceil(files.length / SCAN_BATCH);
  const perFile: FileEdits[] = [];
  const unparsedFiles: string[] = [];
  const ends = Date.now() + budgetMs;
  let scannedBytes = 0;
  let scannedFiles = 0;
  // Every batch takes files from all over the list, so that any number of batches is a sample of the project.
  for (let batch = 0; batch < batches && (batch === 0 || Date.now() < ends); batch++) {
    const chosen = files.filter((_, index) => index % batches === batch);
    const listing = listCandidates(root, chosen, { 'type-check': false });
    const counts = new Map<string, number>();
    for (const { location, status } of listing.mutants) if (status !== 'ignored') counts.set(location.file, (counts.get(location.file) ?? 0) + 1);
    for (const [file, edits] of counts) perFile.push({ file: posix(file), edits });
    for (const entry of listing.extraction) if (entry.path === 'diagnostic' && entry.file) unparsedFiles.push(posix(entry.file));
    for (const file of chosen) scannedBytes += sizes.get(file)!;
    scannedFiles += chosen.length;
  }
  const counted = perFile.reduce((sum, { edits }) => sum + edits, 0);
  const allBytes = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  const estimated = scannedFiles < files.length;
  perFile.sort((a, b) => b.edits - a.edits || (a.file < b.file ? -1 : 1));
  return { edits: estimated && scannedBytes ? Math.round(counted * allBytes / scannedBytes) : counted, estimated, scannedFiles, unparsedFiles, perFile };
}

function gitBase(root: string): { repository: boolean; base?: string } {
  const git = (...args: string[]): string | undefined => {
    try {
      return execFileSync('git', ['-c', 'core.fsmonitor=false', '-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return undefined;
    }
  };
  if (git('rev-parse', '--is-inside-work-tree') !== 'true') return { repository: false };
  const base = git('rev-parse', '--abbrev-ref', 'origin/HEAD');
  return { repository: true, base: base && base !== 'origin/HEAD' ? base : git('rev-parse', '--verify', '--quiet', 'HEAD') ? 'HEAD' : undefined };
}

// The test files that load generated output instead of the sources. An edit of a source does not change what they run.
export function testsOfBuildOutput(root: string, tests: string[], manifest: PackageManifest, { ignored, aliases }: { ignored: string[]; aliases: boolean }): string[] {
  const isIgnored = (path: string): boolean => ignored.some(entry => path === posix(entry) || path.startsWith(posix(entry) + '/'));
  const isAtOrInside = (path: string, directories: ReadonlySet<string>): boolean => path.split('/').some(name => directories.has(name));
  const isOutput = (path: string): boolean => isAtOrInside(path, OUTPUT_DIRECTORIES) || (isAtOrInside(path, MAYBE_OUTPUT_DIRECTORIES) && isIgnored(path));
  const entryPoints = JSON.stringify([manifest.main, manifest.module, manifest.exports]).match(/[^"]+/g) ?? [];
  // An alias of the test configuration can lead the package's own name back to its sources.
  const ownNameIsOutput = !aliases && Boolean(manifest.name) && entryPoints.some(entry => isOutput(entry.replace(/^(?:\.\/)+/, '')));
  return tests.slice(0, MAX_SCANNED_TESTS).filter(file => {
    for (const [, , specifier] of readText(resolve(root, file)).matchAll(IMPORT_SPECIFIER)) {
      if (specifier.startsWith('.')) {
        const target = posix(relative(root, resolve(root, dirname(file), specifier)));
        if (!target.startsWith('../') && isOutput(target)) return true;
      } else if (ownNameIsOutput && (specifier === manifest.name || specifier.startsWith(`${manifest.name}/`))) return true;
    }
    return false;
  });
}

function collectRuntimeExportTargets(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (!value || typeof value !== 'object') return [];
  const out: string[] = [];
  for (const [key, branch] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'types') continue;
    out.push(...collectRuntimeExportTargets(branch));
  }
  return out;
}

function detectPrebuiltPackageExports(root: string, scope: string[]): Array<{ pkg: string; target: string }> {
  const checkedDirs = new Set<string>();
  const found: Array<{ pkg: string; target: string }> = [];
  const seenPkgDirs = new Set<string>();
  for (const file of scope.slice(0, MAX_SCANNED_TESTS)) {
    let dir = dirname(resolve(root, file));
    while ((dir === root || dir.startsWith(root + sep)) && !checkedDirs.has(dir)) {
      checkedDirs.add(dir);
      const manifestPath = resolve(dir, 'package.json');
      if (statSync(manifestPath, { throwIfNoEntry: false })?.isFile()) {
        if (!seenPkgDirs.has(dir)) {
          seenPkgDirs.add(dir);
          const pkgManifest = readManifest(dir);
          const candidates = [
            ...(typeof pkgManifest.main === 'string' ? [pkgManifest.main] : []),
            ...(typeof pkgManifest.module === 'string' ? [pkgManifest.module] : []),
            ...collectRuntimeExportTargets(pkgManifest.exports),
          ];
          const prebuilt = candidates.find(entry => !/\.d\.[cm]?ts$/i.test(entry) && /^(?:\.\/)?(?:dist|build)\//.test(entry));
          if (prebuilt) {
            const relDir = posix(relative(root, dir));
            const pkgLabel = pkgManifest.name || (relDir ? relDir : 'package.json');
            found.push({ pkg: pkgLabel, target: prebuilt });
          }
        }
        break;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return found;
}

function missingSelfExport(root: string, tests: string[], manifest: PackageManifest): string | undefined {
  if (!manifest.name || !manifest.exports) return;
  const entries = manifest.exports;
  for (const file of tests) {
    for (const [, , specifier] of readText(resolve(root, file)).matchAll(IMPORT_SPECIFIER)) {
      if (specifier !== manifest.name && !specifier.startsWith(`${manifest.name}/`)) continue;
      const key = '.' + specifier.slice(manifest.name.length);
      const target = typeof entries === 'object' && Object.keys(entries).some(name => name.startsWith('.'))
        ? (entries as Record<string, unknown>)[key] : key === '.' ? entries : undefined;
      const branches = (value: unknown): string[] => typeof value === 'string' ? [value]
        : value && typeof value === 'object' ? Object.entries(value).flatMap(([key, branch]) => key === 'types' ? [] : branches(branch)) : [];
      const outputs = branches(target).filter(entry => entry.startsWith('./') && !entry.includes('..') &&
        !entry.includes('*') && !/\.d\.[cm]?ts$/.test(entry));
      if (outputs.some(entry => statSync(resolve(root, entry), { throwIfNoEntry: false })?.isFile())) continue;
      const missing = outputs.find(entry => /^\.\/(?:dist|build|out)\//.test(entry));
      if (missing) return missing;
    }
  }
}

function projectConfigFiles(root: string, pattern: string, budget: { entries: number; files: number }) {
  const inside = (path: string) => {
    const rel = relative(root, path);
    return !isAbsolute(rel) && rel.split(sep)[0] !== '..';
  };
  const files: string[] = [];
  function add(target: string) {
    try {
      let file = canonicalPath(target);
      if (!inside(file)) return;
      if (statSync(file).isDirectory()) {
        const name = defaultVitestConfig(readdirSync(file).sort());
        if (!name) return;
        file = canonicalPath(join(file, name));
        if (!inside(file)) return;
      }
      if (statSync(file).isFile()) {
        files.push(file);
        budget.files--;
      }
    } catch {
      // Ignore missing or unreadable project references.
    }
  }
  if (!inside(pattern) || !budget.files) return files;
  const segments = relative(root, pattern).split(sep);
  const first = segments.findIndex(segment => /[*?[\]{()]/.test(segment));
  if (first < 0) {
    add(pattern);
    return files;
  }
  const start = resolve(root, ...segments.slice(0, first));
  const maxDepth = segments.includes('**') ? 16 : segments.length;
  const includeHidden = segments.some(segment => segment.startsWith('.'));
  const queue = [{ dir: start, depth: first + 1 }];
  for (const { dir, depth } of queue) {
    try {
      if (!inside(canonicalPath(dir))) continue;
      const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      for (const entry of entries) {
        if (!budget.files || !budget.entries) return files;
        budget.entries--;
        if (entry.name === 'node_modules' || entry.name === '.git' || (!includeHidden && entry.name.startsWith('.'))) continue;
        const path = join(dir, entry.name);
        if (matchesGlob(relative(root, path), relative(root, pattern))) add(path);
        if (entry.isDirectory() && depth < maxDepth) queue.push({ dir: path, depth: depth + 1 });
      }
    } catch {
      // A glob may include inaccessible directories.
    }
  }
  return files;
}

function vitestProjectHint(root: string, file: string) {
  const path = resolve(root, file);
  const config = staticConfig(path, readText(path));
  const { ts, option, definition } = config;
  const [base] = config.configs;
  const test = option(base, 'test');
  const projects = option(test, 'projects');
  if (!projects || !ts.isArrayLiteralExpression(projects)) return;
  const names: string[] = [];
  let browser = false;
  function inspect(project: Expression | undefined, read: typeof option) {
    const suite = read(project, 'test');
    const local = read(suite, 'browser');
    const ext = read(project, 'extends');
    const inherited = local === undefined && ext !== undefined && ext?.kind !== ts.SyntaxKind.FalseKeyword;
    if (inherited && ext?.kind !== ts.SyntaxKind.TrueKeyword) return;
    const mode = inherited ? option(test, 'browser') : local;
    const enabled = (inherited ? option : read)(mode, 'enabled');
    if (enabled?.kind === ts.SyntaxKind.TrueKeyword) {
      browser = true;
      return;
    }
    if (mode !== undefined && enabled?.kind !== ts.SyntaxKind.FalseKeyword) return;
    const name = read(suite, 'name');
    if (name && ts.isStringLiteralLike(name) && !name.text.includes('\0') && /^[^!*-][^*]*$/.test(name.text) && !names.includes(name.text)) names.push(name.text);
  }
  const elements = projects.elements.map(definition);
  const negations = elements
    .filter((entry): entry is import('typescript').StringLiteralLike => ts.isStringLiteralLike(entry) && entry.text.startsWith('!'))
    .map(entry => entry.text.slice(1).replace(/^(?:\.\/)+/, '').replace(/\/+$/, ''));
  const isNegated = (target: string) => {
    if (!negations.length) return false;
    const rel = posix(relative(root, target));
    const dirRel = posix(relative(root, dirname(target)));
    return negations.some(pattern => matchesGlob(rel, pattern) || matchesGlob(dirRel, pattern) || rel.startsWith(pattern + '/'));
  };
  const budget = { entries: 4096, files: 128 };
  for (const entry of elements) {
    if (!ts.isStringLiteralLike(entry)) {
      inspect(entry, option);
      continue;
    }
    if (entry.text.startsWith('!')) continue;
    for (const target of projectConfigFiles(root, resolve(root, entry.text), budget)) {
      if (isNegated(target)) continue;
      const nested = staticConfig(target, readText(target));
      inspect(nested.configs[0], nested.option);
    }
  }
  if (!browser || !names.length) return;
  const preferred = names.find(name => !/e2e|end[-_ ]?to[-_ ]?end/i.test(name)) ?? names[0];
  return { preferred, suggestion: `Pass --project ${shellArgument(preferred)} to target a non-browser project (available: ${names.map(shellArgument).join(', ')}).` };
}

function workspaceRunnerHint(root: string) {
  let dir = root;
  for (let depth = 0; depth < 5; depth++) {
    if (dirname(dir) === dir || existsSync(join(dir, '.git'))) break;
    dir = dirname(dir);
    try {
      if (!statSync(join(dir, 'pnpm-workspace.yaml'), { throwIfNoEntry: false })?.isFile() && !readManifest(dir).workspaces) continue;
      const config = readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name).sort()
        .find(name => /^(?:vitest|playwright|e2e)\.config\.[cm]?[jt]s$/i.test(name));
      if (config) {
        const parent = shellArgument(posix(relative(root, dir)));
        const child = shellArgument(posix(relative(dir, root)));
        return `Run from the monorepo root ${parent} (found ${config}). From here, run npx targeted-mutation doctor ${parent} ${child}`;
      }
    } catch {
      // The parent directory may not be readable.
    }
  }
}

function vitestWarnings(runner: DoctorReport['runner'], configs: string[], scripts: string, browser: boolean, suggestion = 'Point --config at a configuration without browser mode if the sources allow it.'): DoctorWarning[] {
  const warnings: DoctorWarning[] = [];
  if (runner.version && /^[012]\./.test(runner.version)) {
    warnings.push({ code: 'vitest-version', level: 'warning', message: `Vitest ${printable(runner.version)} lacks onTestRunEnd, which the TMT reporter requires.`,
      suggestion: 'Upgrade to Vitest 3 or later before running analysis.' });
  } else if (runner.version && !/^[45]\./.test(runner.version)) {
    warnings.push({ code: 'vitest-version', level: 'warning', message: `Vitest ${printable(runner.version)} is installed. Edits share a warm session on Vitest 4 and 5 only; on others every edit starts the suite again.`,
      suggestion: 'Upgrade Vitest, or keep the scope to a few files.' });
  }
  let globalSetup = false;
  const disabled = new Set<string>();
  for (const text of configs) {
    const { ts, configs: roots, option, definition } = staticConfig('vitest.config.ts', text);
    type VitestFlags = { isolate?: boolean; fileParallelism?: boolean; globalSetup?: boolean };
    function inspect(test: Expression | null | undefined): VitestFlags {
      const flags: VitestFlags = {};
      if (option(test, 'globalSetup')) flags.globalSetup = true;
      const fp = option(test, 'fileParallelism');
      if (fp?.kind === ts.SyntaxKind.FalseKeyword) flags.fileParallelism = false;
      else if (fp?.kind === ts.SyntaxKind.TrueKeyword) flags.fileParallelism = true;
      const pools = option(test, 'poolOptions');
      const scopes = [test, option(test, 'browser')];
      if (pools && ts.isObjectLiteralExpression(pools)) {
        for (const pool of pools.properties) {
          if (pool.name && (ts.isIdentifier(pool.name) || ts.isStringLiteral(pool.name))) scopes.push(option(pools, pool.name.text));
        }
      }
      let sawTrue = false;
      for (const scope of scopes) {
        const iso = option(scope, 'isolate');
        if (iso?.kind === ts.SyntaxKind.FalseKeyword) { flags.isolate = false; break; }
        if (iso?.kind === ts.SyntaxKind.TrueKeyword) sawTrue = true;
      }
      if (flags.isolate === undefined && sawTrue) flags.isolate = true;
      return flags;
    }
    const applyFlags = (flags: VitestFlags) => {
      if (flags.globalSetup) globalSetup = true;
      if (flags.fileParallelism === false) disabled.add('fileParallelism');
      if (flags.isolate === false) disabled.add('isolate');
    };
    const seen = new Set<Expression>();
    function evaluate(value: Expression): VitestFlags {
      const node = definition(value);
      if (seen.has(node)) return {};
      seen.add(node);
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'mergeConfig') {
        const merged: VitestFlags = {};
        for (const arg of node.arguments) {
          const next = evaluate(arg);
          if (next.globalSetup !== undefined) merged.globalSetup = next.globalSetup;
          if (next.fileParallelism !== undefined) merged.fileParallelism = next.fileParallelism;
          if (next.isolate !== undefined) merged.isolate = next.isolate;
        }
        return merged;
      }
      if (ts.isArrayLiteralExpression(node)) {
        for (const el of node.elements) applyFlags(evaluate(el));
        return {};
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'defineWorkspace') {
        for (const arg of node.arguments) applyFlags(evaluate(arg));
        return {};
      }
      if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
        if (!ts.isBlock(node.body)) return evaluate(node.body);
        for (const statement of node.body.statements) {
          if (ts.isReturnStatement(statement) && statement.expression) applyFlags(evaluate(statement.expression));
        }
        return {};
      }
      if (ts.isObjectLiteralExpression(node)) {
        const test = option(node, 'test');
        const flags = inspect(test);
        const projects = option(test, 'projects');
        if (projects && ts.isArrayLiteralExpression(projects)) {
          for (const el of projects.elements) applyFlags(evaluate(el));
        }
        return flags;
      }
      return {};
    }
    for (const rootConfig of roots) applyFlags(evaluate(rootConfig));
  }
  if (disabled.has('isolate') || /--no-isolate\b|--isolate[= ]false\b/.test(scripts)) {
    warnings.push({ code: 'vitest-no-isolate', level: 'warning', message: 'The project sets isolate: false. Its baseline runs that way, but each edit runs in isolated workers: trials take longer than a usual run, and a test file that needs state another one leaves behind cannot be judged.',
      suggestion: 'Start with one source file and --related.' });
  }
  if (browser) {
    warnings.push({ code: 'vitest-browser', level: 'warning', message: 'Browser mode is enabled. Install the configured browser (such as Chromium) before running tests. Each edit starts a fresh suite.',
      suggestion });
  }
  if (globalSetup || disabled.has('fileParallelism')) {
    warnings.push({ code: 'vitest-shared-resources', level: 'info', message: 'The suite uses globalSetup or turns off fileParallelism, so one Vitest instance is open at a time. If tests share a database or port, --concurrency 1 keeps them apart.' });
  }
  return warnings;
}

const NON_PRODUCTION_DIRECTORIES = new Set(['__e2e__', 'e2e', ...TEST_DIRECTORIES, 'test-utils', 'benchmarks', 'bench', 'benchmark', '__benchmarks__']);
const stripScriptExt = (file: string): string => file.replace(/\.(?:[cm]?[jt]s|[jt]sx)$/i, '');

function findWorkspaceRoot(root: string): string | undefined {
  let cursor = dirname(root);
  while (cursor !== dirname(cursor)) {
    if (statSync(resolve(cursor, 'pnpm-workspace.yaml'), { throwIfNoEntry: false })?.isFile()) return cursor;
    if (readManifest(cursor).workspaces) return cursor;
    cursor = dirname(cursor);
  }
  return undefined;
}

const WORKSPACE_CONTAINERS = new Set(['packages', 'apps', 'libs', 'services', 'modules', 'workspaces']);

export function isCompatibleTestHierarchy(source: string, test: string, _isPlaywright = false): boolean {
  const packagePath = (path: string): string | undefined => {
    const parts = path.split('/');
    if (parts.length < 3 || !WORKSPACE_CONTAINERS.has(parts[0])) return undefined;
    if (parts[1].startsWith('@') && parts.length >= 4) return `${parts[0]}/${parts[1]}/${parts[2]}/`;
    return `${parts[0]}/${parts[1]}/`;
  };
  if (packagePath(source) !== packagePath(test)) return false;
  const versions = (path: string) => path.split('/').slice(0, -1).filter(part => /^v\d+$/.test(part)).join('/');
  const testVersions = versions(test);
  return !testVersions || testVersions === versions(source);
}

function testImportsSource(root: string | undefined, test: string, source: string, cache: Map<string, Set<string>>): boolean {
  if (!root) return false;
  let targets = cache.get(test);
  if (!targets) {
    targets = new Set<string>();
    const text = readText(resolve(root, test));
    if (text.includes('import') || text.includes('require')) {
      const ts: typeof import('typescript') = loadTypeScript();
      const tree = ts.createSourceFile(test, text, ts.ScriptTarget.Latest);
      const add = (specifier: string): void => {
        if (!specifier.startsWith('.')) return;
        const target = posix(relative(root, resolve(root, dirname(test), specifier)));
        if (target.startsWith('../')) return;
        const stripped = stripScriptExt(target);
        targets!.add('exact:' + stripped);
        if (stripped === target) targets!.add('dir:' + target.replace(/\/index$/, ''));
      };
      const visit = (node: import('typescript').Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          const clause = node.importClause;
          const allNamedTypeOnly = Boolean(
            clause && !clause.name && clause.namedBindings &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.length > 0 &&
            clause.namedBindings.elements.every(el => el.isTypeOnly),
          );
          if (!clause?.isTypeOnly && !allNamedTypeOnly) add(node.moduleSpecifier.text);
        } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly &&
            ts.isExternalModuleReference(node.moduleReference) &&
            ts.isStringLiteral(node.moduleReference.expression)) {
          add(node.moduleReference.expression.text);
        } else if (ts.isCallExpression(node) &&
            (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
              (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
            node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0])) {
          add(node.arguments[0].text);
        }
        ts.forEachChild(node, visit);
      };
      visit(tree);
    }
    cache.set(test, targets);
  }
  const sourceNoExt = stripScriptExt(source);
  return targets.has('exact:' + sourceNoExt) || (sourceNoExt.endsWith('/index') && targets.has('dir:' + sourceNoExt.slice(0, -6)));
}

export function normalizeTestStem(value: string): string {
  return value.replace(/[-_]+/g, '').toLowerCase();
}

export function matchingTest(source: string, tests: string[], priority: Map<string, number>, root?: string): string | undefined;
export function matchingTest(source: string, tests: string[], priority: Map<string, number>, root: string | undefined, cache: Map<string, Set<string>>, suiteDir?: string): { test: string; imported: boolean; sameName: boolean } | undefined;
export function matchingTest(
  source: string,
  tests: string[],
  priority: Map<string, number>,
  root?: string,
  importCache?: Map<string, Set<string>>,
  suiteDir?: string,
): string | { test: string; imported: boolean; sameName: boolean } | undefined {
  const cache = importCache ?? new Map<string, Set<string>>();
  const stem = basename(source).replace(/\.[^.]+$/, '');
  const normalizedStem = normalizeTestStem(stem);
  const nameMatch = (test: string): { sameName: boolean; exactName: boolean } => {
    const name = basename(test).replace(/\.[^.]+$/, '');
    const stripped = name.replace(/\.(?:test|spec|e2e)$/, '');
    if (stripped === stem || (priority.has(test) && name === stem + '-test')) {
      return { sameName: true, exactName: true };
    }
    if (!normalizedStem) return { sameName: false, exactName: false };
    if (normalizeTestStem(stripped) === normalizedStem) {
      return { sameName: true, exactName: false };
    }
    if (priority.has(test) && /[-_]test$/i.test(name) && normalizeTestStem(name.replace(/[-_]test$/i, '')) === normalizedStem) {
      return { sameName: true, exactName: false };
    }
    return { sameName: false, exactName: false };
  };
  const shared = (test: string): number => {
    const [a, b] = [source.split('/'), test.split('/')];
    let depth = 0;
    while (depth < a.length && a[depth] === b[depth]) depth++;
    return depth;
  };
  const candidates = tests
    .map(test => {
      const { sameName, exactName } = nameMatch(test);
      return { test, imported: testImportsSource(root, test, source, cache), sameName, exactName };
    })
    .filter(({ imported, sameName }) => imported || sameName)
    .filter(({ test, imported }) => {
      if (imported || isCompatibleTestHierarchy(source, test)) return true;
      // A nested Playwright config explicitly selects its own suite for root sources.
      return suiteDir && !source.startsWith('packages/') && test.startsWith(suiteDir)
        && isCompatibleTestHierarchy(source, test.slice(suiteDir.length));
    });
  const best = candidates.sort((a, b) =>
    (priority.get(b.test) ?? 0) - (priority.get(a.test) ?? 0) ||
    Number(b.imported) - Number(a.imported) ||
    Number(b.sameName) - Number(a.sameName) ||
    Number(b.exactName) - Number(a.exactName) ||
    shared(b.test) - shared(a.test))[0];
  return importCache ? (best ? { test: best.test, imported: best.imported, sameName: best.sameName } : undefined) : best?.test;
}

function scopePath(pkgRel: string | undefined, file: string, workspaceRoot?: string): string {
  if (!pkgRel) return file;
  const negated = file.startsWith('!');
  const inner = negated ? file.slice(1) : file;
  if (isAbsolute(inner)) {
    const rel = workspaceRoot ? posix(relative(workspaceRoot, inner)) : inner;
    const mapped = workspaceRoot && rel && !rel.startsWith('../') && !isAbsolute(rel) ? rel : inner;
    return negated ? `!${mapped}` : mapped;
  }
  return negated ? `!${pkgRel}/${inner}` : `${pkgRel}/${inner}`;
}

function findSubpackageVitestConfig(root: string, file: string): { dir: string; relDir: string; config: string } | undefined {
  let dir = dirname(resolve(root, file));
  while (dir !== root && dir.startsWith(root + sep)) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      break;
    }
    const configs = entries.filter(name => VITEST_CONFIG.test(name)).sort();
    const chosen = defaultVitestConfig(configs);
    if (chosen) {
      return { dir, relDir: posix(relative(root, dir)), config: chosen };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function exclusionCandidate(root: string, file: string): boolean {
  if (/(?:^|\/)benchmarks?\/|\.tst\.tsx?$|\.min\.[cm]?[jt]sx?$/i.test(file)) return true;
  try {
    const fd = openSync(resolve(root, file), 'r');
    try {
      const buffer = Buffer.alloc(4096);
      const header = buffer.toString('utf8', 0, readSync(fd, buffer)).split(/\r?\n/);
      return header.some(line => line.length >= 2000 || /^\s*(?:\/\/|\/\*|\*).*?(?:@ts-nocheck|@generated|auto[- ]?generated|do not edit|c8 ignore start|istanbul ignore file)/i.test(line));
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

interface RecommendationInput {
  candidates: Set<string>;
  root?: string;
  testPriority: Map<string, number>;
  project: string;
  runner: RunnerName;
  tests: string[];
  requested: string[];
  estimate: EditEstimate;
  copyFlags: string[];
  selection: string[];
  autoProject?: string;
  explicitTests: boolean;
  externalTsconfig?: boolean;
  pkgRel?: string;
  hasRootVitestConfig?: boolean;
}

function workspaceNote(reason: string, hasExternalTsconfig: boolean | undefined, pkgRel?: string): string {
  if (!hasExternalTsconfig) return reason;
  if (pkgRel) return `Run from the workspace root (tsconfig.json references paths outside ${printable(pkgRel)}). ${reason}`;
  return `${reason} Note: tsconfig.json references paths outside this directory; run from the workspace root so the trial copy includes them.`;
}

function recommend({ candidates, root, testPriority, project, runner, tests, requested, estimate, copyFlags, selection, autoProject, explicitTests, externalTsconfig: hasExternalTsconfig, pkgRel, hasRootVitestConfig }: RecommendationInput): DoctorReport['recommended'] & { selectedTest?: string; autoTestCount?: number; nextProject?: string; nextConfig?: string } {
  const runnerFlags = runner === 'vitest' || runner === 'unknown' ? [] : ['--runner', runner];
  const rootTests = runner === 'node' ? tests.filter(file => ROOT_TEST.test(file)) : [];
  const pinned = !explicitTests && rootTests.length === tests.length ? rootTests : [];
  const scopedPath = (file: string): string => scopePath(pkgRel, file);
  const autoProjectFlags = autoProject ? ['--project', autoProject] : [];
  const tail = [...selection, ...pinned.flatMap(file => ['--test', scopedPath(file)]), ...copyFlags, '--progress'];
  const tailWithAutoProject = [...selection, ...autoProjectFlags, ...pinned.flatMap(file => ['--test', scopedPath(file)]), ...copyFlags, '--progress'];
  const withWorkspaceNote = (reason: string) => workspaceNote(reason, hasExternalTsconfig, pkgRel);
  if (runner === 'unknown' || !estimate.perFile.length) {
    return { command: command('analyze', project, ...(requested.length ? requested.map(scopedPath) : pkgRel ? [pkgRel] : []), ...runnerFlags, ...selection, '--list'),
      reason: withWorkspaceNote(runner === 'unknown' ? 'No supported test runner was found; --list shows the edits without running tests.' : 'No edit was found in the scope; --list shows what was looked at.') };
  }
  const distance = ({ edits }: FileEdits): number => Math.abs(edits - FIRST_FILE_EDITS);
  const config = runner === 'playwright' && selection[0] === '--config' ? selection[1] : undefined;
  const suiteDir = config && !pkgRel && dirname(config) !== '.' ? posix(dirname(config)) + '/' : undefined;
  const pickBest = (entries: FileEdits[]) => {
    const importCache = new Map<string, Set<string>>();
    const matches = entries.map(entry => ({ ...entry, test: matchingTest(entry.file, tests, testPriority, root, importCache, suiteDir) }));
    const withTest = matches.filter(entry => entry.test);
    const maxPriority = withTest.reduce((max, entry) => Math.max(max, testPriority.get(entry.test?.test ?? '') ?? 0), 0);
    const pool = maxPriority > 0 ? withTest.filter(entry => (testPriority.get(entry.test?.test ?? '') ?? 0) === maxPriority) : withTest;
    const imports = pool.filter(entry => entry.test?.imported);
    return (imports.length ? imports : pool.length ? pool : matches).sort((a, b) =>
      (testPriority.get(b.test?.test ?? '') ?? 0) - (testPriority.get(a.test?.test ?? '') ?? 0) || distance(a) - distance(b) || (a.file < b.file ? -1 : 1))[0];
  };
  const subpackageCommand = (filesToRun: string[], reason: string, selectedTest?: string) => {
    if (runner !== 'vitest' || pkgRel || !root || hasRootVitestConfig || explicitTests) return undefined;
    const subPkgs = filesToRun.map(file => findSubpackageVitestConfig(root, file));
    const firstSub = subPkgs[0];
    if (!firstSub || !subPkgs.every(sub => sub && sub.dir === firstSub.dir)) return undefined;
    const subHasExternalTsconfig = externalTsconfig(firstSub.dir);
    if (subHasExternalTsconfig) {
      const configPath = `${firstSub.relDir}/${firstSub.config}`;
      const configFlag = ['--config', configPath];
      return {
        selectedTest,
        nextConfig: configPath,
        command: command('analyze', project, ...filesToRun.map(scopedPath), '--related', ...configFlag, ...tailWithAutoProject),
        reason: withWorkspaceNote(reason),
      };
    }
    const subProject = project === '.' ? firstSub.relDir : `${project.replace(/\/+$/, '')}/${firstSub.relDir}`;
    const subFiles = filesToRun.map(file => posix(relative(firstSub.dir, resolve(root, file))));
    return {
      selectedTest,
      nextProject: subProject,
      command: command('analyze', subProject, ...subFiles, '--related', ...tailWithAutoProject),
      reason: withWorkspaceNote(reason),
    };
  };
  if (requested.length) {
    const first = pickBest(estimate.perFile.length ? estimate.perFile : requested.map(file => ({ file, edits: 0 })));
    const subRec = subpackageCommand(requested, 'Runs the scope you named.', first?.test?.test);
    if (subRec) return subRec;
    return {
      selectedTest: first?.test?.test,
      command: command('analyze', project, ...requested.map(scopedPath), ...runnerFlags, ...(runner === 'vitest' && !explicitTests ? ['--related'] : []), ...tailWithAutoProject),
      reason: withWorkspaceNote('Runs the scope you named.'),
    };
  }
  const ordinary = estimate.perFile.filter(entry => !candidates.has(entry.file));
  const production = ordinary.filter(entry => !isInside(entry.file, NON_PRODUCTION_DIRECTORIES));
  const first = pickBest(production.length ? production : ordinary.length ? ordinary : estimate.perFile);
  const test = first.test?.test;
  const evidence = test ? first.test?.imported ? ` that ${printable(test)} tests` : ` whose name matches ${printable(test)}` : '';
  const singleFileReason = `Starts with one file of ${plural(first.edits, 'edit')}${evidence}. Widen the scope once this works.`;
  const subRec = subpackageCommand([first.file], singleFileReason, test);
  if (subRec) return subRec;
  if (!candidates.size && tests.length <= SMALL_SUITE_FILES && estimate.edits <= SMALL_SCOPE_EDITS && !copyFlags.length) {
    return {
      command: command('analyze', project, ...(pkgRel ? [pkgRel] : []), ...runnerFlags, ...(pkgRel && runner === 'vitest' && !explicitTests ? ['--related'] : []), ...tailWithAutoProject),
      reason: withWorkspaceNote(`The project is small enough to analyze as a whole: ${plural(estimate.edits, 'edit')}.`),
    };
  }
  const autoTestFlags = explicitTests ? [] : runner === 'vitest' ? ['--related'] : test && !rootTests.length ? ['--test', scopedPath(test)] : [];
  return {
    selectedTest: test,
    autoTestCount: autoTestFlags.includes('--test') ? 1 : undefined,
    command: command('analyze', project, scopedPath(first.file), ...runnerFlags, ...autoTestFlags, ...(autoTestFlags.includes('--test') ? tail : tailWithAutoProject)),
    reason: withWorkspaceNote(singleFileReason),
  };
}

export function diagnoseProject(project: string, files: string[] = [], options: DoctorOptions = {}): DoctorReport {
  const root = canonicalPath(project);
  const manifest = readManifest(root);
  const runner = detectRunner(root, manifest, options.runner, options.config);
  const git = gitBase(root);
  const ignored = git.repository ? gitignoredCopyExclusions(root) : [];
  const appliedGitignore = options['copy-exclude-gitignore'] ? ignored : [];
  const { suiteConfig, testPriority, tests: found, copy, browser, typecheck, missingWebServer, ciChannel, selectionMismatch } = surveyFiles(root, options, runner, appliedGitignore, files);
  const tests = options.test?.length ? options.test.map(posix) : found;
  const exclusions = resolveCopyExclusions(root, [...(options['copy-exclude'] ?? []), ...appliedGitignore]);
  const inclusions = resolveCopyInclusions(root, options['copy-include']);
  const sources = filterExcludedFiles(root, withoutTestFiles(root, listSource(root, exclusions, root, inclusions), tests, { runner: runner.name, config: options.config }), options.exclude).sort();
  const scope = files.length ? files : sources;
  const estimate = estimateEdits(root, scope, options.scanBudgetMs ?? 10_000);
  const candidates = new Set(scope.map(posix).filter(file => exclusionCandidate(root, file)));
  const argument = options.projectArgument ?? '.';
  const activePlaywrightConfig = options.config ?? suiteConfig;
  const configFiles = activePlaywrightConfig ? [activePlaywrightConfig] : runner.configFiles;
  const configs = configFiles.map(file => readText(resolve(root, file)));
  const { config: vitestFile = defaultVitestConfig(runner.configFiles) } = options;
  const externalTsconfigPreview = externalTsconfig(root);
  const workspaceRootPreview = externalTsconfigPreview ? findWorkspaceRoot(root) : undefined;
  const coveredByRootVitest = Boolean(workspaceRootPreview && runner.name === 'vitest' && !options.config &&
    workspaceVitestCoversPackage(workspaceRootPreview, root, Number(String(runner.version ?? manifest.devDependencies?.vitest ?? manifest.dependencies?.vitest).match(/^[~^]?(\d+)\./)?.[1])));
  const hint = runner.name === 'vitest' && !options.project?.length && vitestFile && !coveredByRootVitest
    ? vitestProjectHint(root, vitestFile) : undefined;
  const configText = configs.map(withoutComments).join('\n');
  const scriptText = Object.values(manifest.scripts ?? {}).filter(script => typeof script === 'string').join('\n');

  const warnings: DoctorWarning[] = [];
  if (runner.name === 'playwright' || runner.name === 'e2e') {
    const folder = activePlaywrightConfig ? dirname(resolve(root, activePlaywrightConfig)) : root;
    let owner = folder;
    while (owner.startsWith(root + sep) && !statSync(join(owner, 'package.json'), { throwIfNoEntry: false })?.isFile()) {
      owner = dirname(owner);
    }
    const local = owner === root ? manifest : readManifest(owner);
    const fallback = runner.name === 'e2e' ? manifest : undefined;
    const next = local.dependencies?.next ?? local.devDependencies?.next ?? fallback?.dependencies?.next ?? fallback?.devDependencies?.next;
    const dirs = fallback ? [folder, owner, root] : [folder, owner];
    const mergedScripts = { ...fallback?.scripts, ...local.scripts };
    if (usesTurbopack(next, mergedScripts, configText, false, dirs)) {
      warnings.push({ code: 'next-turbopack', level: 'warning', message: turbopackWarning, suggestion: turbopackWorkaround });
    }
    const prebuiltServe = detectPrebuiltServeCommand(configText, mergedScripts);
    if (prebuiltServe) {
      warnings.push({
        code: 'prebuilt-server',
        level: 'warning',
        message: `The configured server command runs "${prebuiltServe}" without a build step, which serves prebuilt output rather than edited source files.`,
        suggestion: 'Use a dev server command (such as next dev or vite dev) or run the build before starting the server so source edits reach the running app.',
      });
    }
  }
  if (ciChannel) warnings.push({ code: 'playwright-ci-channel', level: 'warning', message: 'Playwright use.channel may change because tmt sets CI=true.',
    suggestion: 'Check that the CI browser is installed or pass --config.' });
  if (missingWebServer) {
    warnings.push({ code: 'playwright-webserver', level: 'warning', message: `Playwright analysis requires a managed webServer, but none was found in ${printable(missingWebServer)}.`,
      suggestion: 'Configure webServer with a command and url in the Playwright config, or select a config with --config. A server started only by a fixture is insufficient.' });
  }
  const hasExternalTsconfig = externalTsconfig(root);
  const emptyBrowser = !scope.length && (runner.name === 'playwright' || runner.name === 'e2e');
  const workspaceRoot = hasExternalTsconfig || emptyBrowser ? findWorkspaceRoot(root) : undefined;
  const pkgRel = workspaceRoot ? posix(relative(workspaceRoot, root)) : undefined;
  const scoped = (file: string) => scopePath(pkgRel, file, workspaceRoot);
  let selectedConfig = runner.name === 'node' || options.configFromProject ? undefined : options.config ?? suiteConfig;
  if (!options.config && suiteConfig && suiteConfig === implicitPlaywrightConfig(root)) selectedConfig = undefined;
  if (runner.name === 'playwright') {
    if (tests.some(file => /\b(?:toMatchSnapshot|toHaveScreenshot)\b/.test(withoutComments(readText(resolve(root, file)))))) {
      warnings.push({ code: 'playwright-snapshots', level: 'warning', message: 'Snapshot or screenshot comparisons can fail across operating systems or browser versions.',
        suggestion: 'Run the selected Playwright tests directly first and confirm they pass before starting mutation analysis.' });
    }
    if (!options.config && !runner.configFiles.some(file => /^playwright\.config\.[cm]?[jt]s$/.test(file))) {
      warnings.push({ code: 'playwright-config', level: 'warning', message: 'No default Playwright configuration found at the project root.',
        suggestion: runner.configFiles.length ? runner.configFiles.map(file => '--config ' + shellArgument(scoped(file))).join(' or ') : 'Pass --config <path> to select the browser suite.' });
    }
    const version = runner.version?.match(/^(\d+)\.(\d+)/);
    if (version && (+version[1] < 1 || (+version[1] === 1 && +version[2] < 65))) {
      warnings.push({ code: 'playwright-version', level: 'warning', message: `Playwright ${printable(runner.version)} may lack the TestRunner API for warm sessions and operand recording. Trials may fall back to source-rewrite.`,
        suggestion: 'Upgrade @playwright/test to 1.65 or later.' });
    }
  }
  const cache = posix(relative(root, resolve(root, options.config ? dirname(options.config) : '.', '.e2e/cache')));
  const ignoredCache = runner.name === 'e2e' && git.repository && (
    ignored.some(path => path.startsWith(cache + '/')) ||
    spawnSync('git', ['-C', root, 'check-ignore', '-q', '--', cache + '/'], { stdio: 'ignore' }).status === 0
  );
  const e2eSources = new Map<string, string>();
  const e2eSource = (file: string) => {
    if (!e2eSources.has(file)) e2eSources.set(file, withoutComments(readText(resolve(root, file))));
    return e2eSources.get(file)!;
  };
  const agentWarning = runner.name === 'e2e' && tests.some(file => E2E_TEST.test(file) &&
    /\bagent\.(?:assert|waitFor|extract)\s*\(/.test(e2eSource(file)));
  const candidate = (ignoredCache || agentWarning) && new Set(tests).size > 1 && tests.find(file =>
    E2E_TEST.test(file) && printable(file) === file && e2eSource(file).trim() && !/\bagent\s*\./.test(e2eSource(file)));
  const example = candidate ? ` Try narrowing the run, for example --test ${shellArgument(candidate)}.` : '';
  const copyFlags = ['--copy-exclude-gitignore'];
  if (ignoredCache) {
    if (ignored.length) copyFlags.push('--copy-include', cache);
    warnings.push({ code: 'e2e-cache', level: 'warning', message: 'Git ignores the e2e replay cache required by --strict-cache.',
      suggestion: `Keep the replay cache with --copy-exclude-gitignore --copy-include ${shellArgument(printable(cache))}.${example}` });
  }
  if (agentWarning) {
    warnings.push({ code: 'e2e-agent', level: 'warning', message: 'Agent assertions, waits and extraction can vary between mutation trials.',
      suggestion: 'Use deterministic locators or agent.act with a replay recorded for --strict-cache.' + example });
  }
  if (hasExternalTsconfig) {
    warnings.push({
      code: 'tsconfig-outside-root',
      level: 'warning',
      message: 'tsconfig.json extends or references a path outside the trial copy.',
      suggestion: pkgRel
        ? `Run from the workspace root (${printable(workspaceRoot)}) targeting ${shellArgument(printable(pkgRel))} so the trial copy includes the referenced packages and configurations.`
        : 'Run from the monorepo root so the copy includes the referenced packages and configurations.',
    });
  }
  if (runner.name === 'unknown') {
    warnings.push({ code: 'runner-unknown', level: 'warning', message: 'No Vitest, node:test, e2e or Playwright setup was found in this directory.',
      suggestion: workspaceRunnerHint(root) ?? (manifest.workspaces ? 'This looks like a workspace root: run doctor on the package that holds the tests.' : 'Pass --runner vitest|node|playwright|e2e if the project uses one of them.') });
  } else if (runner.installed === false) {
    warnings.push({ code: 'runner-not-installed', level: 'warning', message: `${runner.name === 'e2e' ? 'e2e' : runner.name === 'vitest' ? 'Vitest' : 'Playwright'} is not installed here.`, suggestion: 'Install the dependencies of the project first.' });
  }
  if (runner.others.length) {
    warnings.push({ code: 'several-runners', level: 'info', message: `The project also uses ${runner.others.join(' and ')}. One run takes one runner.`,
      suggestion: `Pass --runner ${runner.others[0]} for the other suite.` });
  }
  const unsupported = ['jest', 'tsdx', 'tape', 'tap', 'mocha', 'ava'].find(name =>
    manifest.devDependencies?.[name] || manifest.dependencies?.[name] || new RegExp(`(?:^|[\\s;&|/])${name}(?=$|[\\s;&|])`, 'm').test(scriptText));
  const incompatible = unsupported && (runner.name === 'unknown' || runner.name === 'node' && !nodeTestScript(manifest.scripts) &&
    !tests.slice(0, MAX_SCANNED_TESTS).some(file => importsNodeTest(root, file)));
  if (incompatible) warnings.push({ code: 'unsupported-runner', level: 'warning',
    message: unsupported === 'jest' || unsupported === 'tsdx'
      ? `Found ${unsupported}. Jest is not supported. Supported runners include Vitest, node:test and Playwright.`
      : `Found ${unsupported}. --runner node supports node:test and cannot interpret ${unsupported} assertions individually.`,
    suggestion: 'Use --list or select node:test files with --test.' });
  if (runner.name === 'vitest') {
    if (typecheck && (!runner.version || /^[45]\./.test(runner.version))) warnings.push({ code: 'vitest-typecheck', level: 'warning',
      message: 'Vitest typecheck.enabled prevents warm sessions. Analysis falls back to slower source-rewrite trials.',
      suggestion: typecheckAdvice });
    warnings.push(...vitestWarnings(runner, configs, scriptText, browser || Boolean(hint), hint?.suggestion));
    if (/^3\./.test(runner.version ?? '') && estimate.edits > SMALL_SCOPE_EDITS) {
      warnings.push({ code: 'vitest-large-scope', level: 'info', message: `Vitest ${printable(runner.version)} starts a fresh suite for each of ${plural(estimate.edits, 'edit')}.`,
        suggestion: 'Start with one source file or use --shard 0/10.' });
    }
  }
  if (!tests.length) warnings.push({ code: 'no-tests', level: 'warning', message: 'No test file was found.', suggestion: 'Name the test files with --test <file|glob>.' });
  const built = testsOfBuildOutput(root, tests, manifest, { ignored, aliases: /\balias\b/.test(configText) });
  if (built.length) {
    const missing = missingSelfExport(root, built, manifest);
    if (missing) {
      warnings.push({ code: 'missing-build', level: 'warning', message: `The package exports ${printable(missing)}, but it is missing.`,
        suggestion: 'Build the package before running the tests.' });
    }
    warnings.push({ code: 'tests-load-build', level: 'warning',
      message: `${plural(built.length, 'test file')} ${built.length === 1 ? 'loads' : 'load'} built output, such as ${built.slice(0, 3).map(printable).join(', ')}${built.length > 3 ? ` +${built.length - 3} more` : ''}. Edits of the sources do not reach what these tests run, and are reported as unreached.`,
      suggestion: 'Let the tests import the sources, or analyze files whose tests do.' });
  } else if (runner.name === 'playwright' && scope.length) {
    const prebuiltExports = detectPrebuiltPackageExports(root, scope);
    if (prebuiltExports.length) {
      const sample = prebuiltExports.slice(0, 2).map(({ pkg, target }) => `${printable(pkg)} (${printable(target)})`).join(', ');
      const more = prebuiltExports.length > 2 ? ` +${prebuiltExports.length - 2} more` : '';
      warnings.push({
        code: 'prebuilt-exports',
        level: 'warning',
        message: `Target package exports point to prebuilt output: ${sample}${more}. If Playwright tests or the dev server load built dist/build output instead of source files, source edits will not reach the running app.`,
        suggestion: 'Alias workspace packages to their source files in the dev server/bundler, or rebuild before starting tests.',
      });
    }
  }
  if (tests.length > LARGE_SUITE_FILES) {
    warnings.push({ code: 'large-suite', level: 'warning', message: `The suite has ${plural(tests.length, 'test file')}, and a run starts with all of them.`,
      suggestion: runner.name === 'vitest' ? 'Narrow the run with --related or --test <glob>.' : 'Narrow the run with --test <glob>.' });
  }
  const largeCopy = copy.bytes >= DEFAULT_LARGE_COPY_BYTES || copy.files >= DEFAULT_LARGE_COPY_FILES;
  if (largeCopy) {
    warnings.push({ code: 'large-copy', level: 'warning',
      message: `Each trial copy holds ${plural(copy.files, 'file')} (${formatBytes(copy.bytes)}), most of it in ${copy.largest.map(({ path }) => printable(path)).join(', ')}.`,
      suggestion: ignored.length ? `Leave ignored files out with ${copyFlags.map(shellArgument).join(' ')}, or name directories with --copy-exclude <PATH>.` : 'Leave directories out with --copy-exclude <PATH>.' });
  }
  const bulky = copy.largest.filter(({ path, bytes, files }) =>
    (bytes >= 10 * 1024 ** 2 || files >= 1000) && (/^(?:website|examples|\.tmt-pkg|docs|coverage|dist|build)$/i.test(path) || /\.(?:zip|gz|tgz|bz2|xz|7z|zst)$/i.test(path)));
  if (bulky.length) warnings.push({ code: 'copy-exclusions', level: 'info', message: 'Large assets are copied for trials.',
    suggestion: 'If tests do not need them, use ' + bulky.map(({ path }) => '--copy-exclude ' + shellArgument(printable(path))).join(' ') });
  if (!files.length && candidates.size) {
    const flags = [...candidates].map(scoped).filter(file => printable(file) === file).slice(0, 12).map(file => '--exclude ' + shellArgument(file));
    const omitted = candidates.size - flags.length;
    warnings.push({ code: 'exclude-candidates', level: 'info', message: `Found ${plural(candidates.size, 'possible exclusion')} among generated, ignored, minified, type-test or benchmark files.`,
      suggestion: flags.length ? `To skip these files, use ${flags.join(' ')}${omitted ? ` (+${omitted} more)` : ''}.` : undefined });
  }
  const examples = scope.filter(file => posix(file).split('/').slice(0, -1).includes('examples')).length;
  if (examples >= 10) warnings.push({ code: 'example-sources', level: 'info', message: `The scope includes ${examples} example files.`,
    suggestion: "To skip these examples, use --exclude '**/examples/**'." });
  if (estimate.unparsedFiles.length) {
    const failed = new Set(estimate.unparsedFiles);
    const patterns = new Set<string>();
    const healthyDirs = new Set<string>();
    const counts = new Map<string, number>();
    for (const file of scope.map(posix)) {
      if (failed.has(file)) {
        const dir = dirname(file);
        counts.set(dir, (counts.get(dir) ?? 0) + 1);
      } else {
        for (let dir = dirname(file); !healthyDirs.has(dir); dir = dirname(dir)) healthyDirs.add(dir);
      }
    }
    for (const file of failed) {
      if (printable(file) !== file) continue;
      const dir = dirname(file);
      const group = !files.length && !estimate.estimated && dir !== '.' && (counts.get(dir) ?? 0) > 1 && !healthyDirs.has(dir);
      patterns.add(group ? dir : file);
      if (patterns.size === 3) break;
    }
    const examples = [...patterns].map(pattern => '--exclude ' + shellArgument(pattern));
    warnings.push({ code: 'unparsed-files', level: 'warning', message: `${plural(estimate.unparsedFiles.length, 'file')} could not be parsed, such as ${printable(estimate.unparsedFiles[0])}.`,
      suggestion: examples.length ? `If these paths are unnecessary, use ${examples.join(' ')}.` : 'Review the parse errors before excluding files.' });
  }
  if (!git.repository) warnings.push({ code: 'no-git', level: 'info', message: 'This is not a Git work tree, so --since is not available.' });

  const projectArg = pkgRel ? '.' : argument;
  if (pkgRel && workspaceRoot && runner.name !== 'node') {
    if (runner.name === 'vitest' && !options.config) {
      const version = runner.version ?? manifest.devDependencies?.vitest ?? manifest.dependencies?.vitest;
      const major = Number(String(version).match(/^[~^]?(\d+)\./)?.[1]);
      if (!workspaceVitestCoversPackage(workspaceRoot, root, major)) selectedConfig = defaultVitestConfig(runner.configFiles);
    } else {
      selectedConfig ??= activePlaywrightConfig ?? (runner.name === 'e2e' ? runner.configFiles[0] : undefined);
    }
  }
  const workspaceSuite = emptyBrowser && pkgRel;
  if (!scope.length) warnings.push({ code: 'no-sources', level: 'warning', message: 'No source file was found.',
    suggestion: workspaceSuite
      ? `Run from the workspace root with --config ${selectedConfig ? shellArgument(scoped(selectedConfig)) : '<path>'} and name the application source files.`
      : 'Name the files to analyze.' });
  const testArgs = (pkgRel && !options.testArguments?.length && options.test?.length)
    ? options.test
    : (options.testArguments ?? options.test ?? []);
  const exclusionsOnly = runner.name === 'vitest' && testArgs.length > 0 && testArgs.every(file => file.startsWith('!'));
  const supportsProject = runner.name === 'vitest' || runner.name === 'playwright' || runner.name === 'e2e';
  const explicitProjectFlags = supportsProject && options.project?.length
    ? options.project.flatMap(name => ['--project', name])
    : [];
  const autoSelect = !options.project?.length && !testArgs.length && !options.test?.length;
  const autoChromiumProject = runner.name === 'playwright' && autoSelect && activePlaywrightConfig
    ? playwrightChromiumProject(resolve(root, activePlaywrightConfig))
    : undefined;
  const baseSelection = [
    ...(exclusionsOnly ? ['--related'] : []),
    ...(selectedConfig ? ['--config', scoped(selectedConfig)] : []),
    ...explicitProjectFlags,
    ...testArgs.flatMap(file => ['--test', scoped(file)]),
    ...(pkgRel ? (options['copy-include'] ?? []).flatMap(file => ['--copy-include', scoped(file)]) : []),
  ];
  const recommendation = autoSelect && hint ? [...baseSelection, '--project', hint.preferred] : baseSelection;
  const recommendedCopy = largeCopy && ignored.length
    ? copyFlags.map((arg, i) => copyFlags[i - 1] === '--copy-include' ? scoped(arg) : arg) : [];
  const { autoTestCount, selectedTest = tests[0], nextProject = projectArg, nextConfig, ...recommended } = recommend({ candidates, root, testPriority, project: projectArg, runner: incompatible ? 'unknown' : runner.name, tests, requested: files, estimate, selection: recommendation, autoProject: autoChromiumProject, explicitTests: exclusionsOnly || Boolean(options.test?.length), copyFlags: recommendedCopy, externalTsconfig: hasExternalTsconfig, pkgRel: workspaceSuite ? undefined : pkgRel, hasRootVitestConfig: Boolean(options.config || runner.configFiles.length > 0) });
  if (selectionMismatch) {
    const message = 'No single Playwright configuration matches all requested tests and project filters.';
    warnings.push({ code: 'playwright-selection-mismatch', level: 'warning', message });
    recommended.command = recommended.command.replace(/--progress$/, '--list');
    recommended.reason = workspaceNote(message, hasExternalTsconfig, pkgRel);
  } else if (missingWebServer && recommended.command.endsWith('--progress')) {
    recommended.command = recommended.command.replace(/--progress$/, '--list');
    recommended.reason = workspaceNote('Preview edits without running tests until a managed Playwright webServer is configured.', hasExternalTsconfig, pkgRel);
  }
  if ((autoTestCount ?? tests.length) < found.length && recommended.command.endsWith('--progress')) {
    recommended.reason += ' Limiting the run to selected tests may show extra gaps that other test files would catch.';
  }
  const nextTest = runner.name === 'node' && tests.length > LARGE_SUITE_FILES && !testArgs.length && !options.test?.length
    ? ['--test', scoped(selectedTest)] : [];
  const nextConfigFlags = nextConfig ? ['--config', nextConfig] : [];
  return {
    schemaVersion: 1,
    command: 'doctor',
    project: argument,
    runner: options.config && runner.name !== 'node' ? { ...runner, configFiles: [options.config] } : runner,
    size: { sourceFiles: sources.length, testFiles: tests.length, copy },
    scope: { files: scope.length, edits: estimate.edits, estimated: estimate.estimated, scannedFiles: estimate.scannedFiles, largest: estimate.perFile.slice(0, 5) },
    warnings,
    recommended,
    ...(git.base && !selectionMismatch && !missingWebServer && !incompatible && runner.name !== 'unknown' ? { next: { command: command('analyze', nextProject, ...(pkgRel && !workspaceSuite ? [pkgRel] : []), '--since', git.base, ...(runner.name === 'vitest' ? [] : ['--runner', runner.name]), ...nextConfigFlags, ...baseSelection, ...nextTest, ...(pkgRel ? recommendedCopy : [])),
      reason: nextTest.length
        ? `Later: only the lines changed since ${printable(git.base)} (adjust --test to match the files you change).`
        : `Later: only the lines changed since ${printable(git.base)}.` } } : {}),
  };
}

export function renderDoctor(report: DoctorReport): string {
  const { runner, size, scope } = report;
  const about = scope.estimated ? 'about ' : '';
  const lines = [
    `Runner:      ${runner.name}${runner.version ? ` ${printable(runner.version)}` : ''}${runner.evidence.length ? ` (${runner.evidence.map(printable).join(', ')})` : ''}`,
    ...(runner.configFiles.length ? [`Config:      ${runner.configFiles.map(printable).join(', ')}`] : []),
    `Project:     ${plural(size.sourceFiles, 'source file')}, ${plural(size.testFiles, 'test file')}`,
    `Trial copy:  ${plural(size.copy.files, 'file')}, ${formatBytes(size.copy.bytes)}`,
    `Scope:       ${plural(scope.files, 'file')}, ${about}${plural(scope.edits, 'edit')}${scope.estimated ? ` (from ${plural(scope.scannedFiles, 'scanned file')})` : ''}`,
    ...scope.largest.slice(0, 3).map(({ file, edits }) => `             ${printable(file)}: ${edits}`),
  ];
  if (report.warnings.length) {
    lines.push('', 'Findings:');
    for (const { level, message, suggestion } of report.warnings) {
      lines.push(`  ${level === 'warning' ? '!' : '-'} ${message}`);
      if (suggestion) lines.push(`    ${suggestion}`);
    }
  }
  lines.push('', 'Start with:', `  ${printable(report.recommended.command)}`, `  ${report.recommended.reason}`);
  if (report.next) lines.push('', `${report.next.reason}`, `  ${printable(report.next.command)}`);
  return lines.join('\n');
}
