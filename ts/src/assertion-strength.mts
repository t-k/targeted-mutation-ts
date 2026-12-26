import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReturnFinding } from './return-effects.mjs';
import type ts from 'typescript';
import type { AnalysisReport, ByteSpan, DiagnosticRecord, ScopeSubject, TestCaseResult } from './types.mjs';
import { applyAfterFailedTrialTotals } from './standard-plan.mjs';
import { hookAfterFailedRunsAsync, sourceTrialsAsync } from './analysis.mjs';
import { inParallel } from './in-parallel.mjs';
import { loadTypeScript } from './typescript-compiler.mjs';
import { parseSourceFile } from './typescript-source.mjs';
import { canonicalPath, checkRunnerBeforeCopy, copyEnvironment, inside, withCopy } from './vitest.mjs';

type TsModule = typeof ts;

interface TsPathsInfo {
  paths: Record<string, string[]> | null;
  baseDir: string;
  hasBaseUrl: boolean;
}

interface ResolveCache {
  tsconfigs: Map<string, TsPathsInfo | null>;
  resolved: Map<string, string | null>;
  asts: Map<string, ts.SourceFile>;
  exports: Map<string, ExportInfo>;
}

interface WeakCallsContext {
  root?: string;
  allowBoundNonLiteral?: boolean;
  cache?: ResolveCache;
}

type NamespaceFilter = null | Set<string> | { all: true; excluded: Set<string> };

interface ExportInfo {
  all: boolean;
  excluded: Set<string>;
  names: Set<string>;
  defaultExport: boolean;
  namespaces: Map<string, NamespaceFilter>;
}

interface WeakCallMatch {
  start: number;
  end: number;
  text: string;
  test: string;
  line: number;
  column: number;
  bound?: string;
  awaited?: boolean;
}

interface TestBlockEntry {
  title: string;
  suites: string[] | undefined;
  full: string | undefined;
  body: ts.Block;
  callNode: ts.CallExpression;
}

interface TestEndTarget {
  insertAt: number;
  vars: string[];
  test: string;
  line: number;
  column: number;
}

interface DomSnapshot {
  k: 'dom';
  tag?: string;
  props?: Record<string, string>;
  attrs?: Record<string, string>;
  attrsTruncated?: boolean;
  skippedAttrs?: string[];
  style?: Record<string, string>;
  styleTruncated?: boolean;
  skippedStyles?: string[];
  children?: DomSnapshot[];
}

interface ValSnapshot {
  k: 'val';
  v: string;
}

interface PartialObjSnapshot {
  k: 'partialObj';
  fields: Record<string, ValueSnapshot>;
}

type ValueSnapshot = DomSnapshot | ValSnapshot | PartialObjSnapshot;

interface EndDiffResult {
  expression: string;
  original: string;
  edited: string;
  path?: Array<string | number>;
  suggestedTest?: string;
}

interface AssertionTrial {
  site: { location: { file: string; [key: string]: unknown } };
  edit: ByteSpan | undefined;
  replacement: string | undefined;
}

interface SessionRequest {
  testFile: string;
  testSpecs?: readonly { file: string; project?: string }[];
  rewriteContent: string;
  collect: string;
  trial?: AssertionTrial;
}

interface SessionOutcome {
  collected: string;
}

interface SessionIpcResponse {
  id?: number;
  ready?: boolean;
  timedOut?: boolean;
  closed?: boolean;
  unsupported?: boolean;
  error?: string;
  collected?: string;
}

interface AssertionOptions {
  project?: string[];
  testProjects?: string[];
  testSpecs?: readonly { file: string; project?: string }[];
  concurrency?: number;
  config?: string;
  timeout?: number;
  runner?: string;
  'isolated-trials'?: boolean;
  'copy-exclude'?: string[];
  'copy-include'?: string[];
  onProgress?: (message: string) => void;
  [key: string]: unknown;
}

interface AssertionMutation {
  edit?: ByteSpan;
  replacement?: string;
  source?: { edit?: ByteSpan; replacement?: string };
  [key: string]: unknown;
}

interface AssertionDiagnostic extends DiagnosticRecord {
  unsuggestedReason?: UnsuggestedReason;
  tests?: TestCaseResult[];
  reachedTests?: TestCaseResult[];
  reachedBy?: number;
  mutations?: AssertionMutation[];
  suggestedTest?: string;
  strengthens?: Record<string, unknown>;
  returnValue?: ReturnFinding;
}

interface AssertionReport extends Omit<AnalysisReport, 'diagnostics'> {
  diagnostics?: AssertionDiagnostic[];
  assertionSuggestions?: AssertionSuggestionSummary;
}

type UnsuggestedReason = keyof typeof unsuggestedMessages;

// What `--suggest-assertions` looked at. `checked` is `suggested` plus the counts of `unsuggested`.
export interface AssertionSuggestionSummary {
  checked: number;
  suggested: number;
  unsuggested: { reason: UnsuggestedReason; count: number; message: string }[];
  summary: string;
}

type AttemptFn = (request?: Record<string, unknown>) => Promise<{ collected?: string; [key: string]: unknown }>;

interface AssertionRunner {
  sourceTrials?: (root: string, subjects: Array<ScopeSubject & { digest: string }>, options: AssertionOptions) => AttemptFn;
  sourceTrialsAsync?: (root: string, subjects: Array<ScopeSubject & { digest: string }>, options: AssertionOptions) => AttemptFn;
}

interface PreparedCallEntry {
  id: string;
  testFile: string;
  testSpecs?: readonly { file: string; project?: string }[];
  text: string;
  call: WeakCallMatch;
  attempt: AttemptFn;
}

interface PreparedEndTargetEntry {
  id: string;
  testFile: string;
  testSpecs?: readonly { file: string; project?: string }[];
  text: string;
  target: TestEndTarget;
  attempt: AttemptFn;
}

interface PreparedAssertionCandidate {
  gap: AssertionDiagnostic;
  trial: AssertionTrial;
  calls: PreparedCallEntry[];
  endTargets: PreparedEndTargetEntry[];
}

// A test can make the very call that tells an edit from the original and still pass, because its assertion does
// not pin the result down: `expect(bucket(3)).not.toBe('none')`, `expect(total(1, 2)).toBeGreaterThan(0)`, a call
// whose result is not looked at. For a finding that names such tests, the call is run where the test makes it,
// once as it is and once with the edit, and where the two values differ the report gives the value to compare with.
const pinning = new Set(['toBe', 'toEqual', 'toStrictEqual', 'toBeNull', 'toBeUndefined', 'toBeNaN', 'toBeCloseTo',
  'toMatchSnapshot', 'toMatchInlineSnapshot', 'toMatchObject']);
const extension = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const sourceExtensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const defaultRun = { sourceTrialsAsync };
const maxEditRuns = 24;
// Why a finding got no suggestion. Of the reasons its expressions give, the one that comes last here is reported:
// it is the one that came closest to a suggestion, or says that the finding was not checked to the end.
const unsuggestedMessages = {
  'already-suggested': 'the finding already has a suggested test',
  'needs-new-input': 'all reaching tests agreed on the edit; add a new input rather than strengthening an assertion',
  'unnamed-reaching-tests': 'tests reached the edit but their names were not recorded',
  'no-reaching-test': 'the finding names no test that reached the edit',
  'no-replayable-edit': 'the finding has no edit that can be run again',
  'no-comparable-expression': 'the tests have no direct call with literal arguments, weak `expect(...)` or local state to compare',
  'value-not-recorded': 'the original value could not be recorded in a form an assertion can be written with',
  'edited-value-not-comparable': 'the edit kept the value from being recorded or compared',
  'same-value': 'the recorded values are the same with the edit',
  'unstable-value': 'the value changes between runs, or holds an ID or a time',
  'run-limit': `the limit of ${maxEditRuns} edit runs was reached`,
} as const;
const unsuggestedOrder = Object.keys(unsuggestedMessages) as UnsuggestedReason[];
const furthest = (a: UnsuggestedReason, b: UnsuggestedReason): UnsuggestedReason =>
  unsuggestedOrder.indexOf(b) > unsuggestedOrder.indexOf(a) ? b : a;

function summarizeSuggestions(outcomes: Iterable<UnsuggestedReason | 'suggested'>): AssertionSuggestionSummary {
  const counts = new Map<UnsuggestedReason | 'suggested', number>();
  let checked = 0;
  for (const outcome of outcomes) {
    checked++;
    counts.set(outcome, (counts.get(outcome) ?? 0) + 1);
  }
  const suggested = counts.get('suggested') ?? 0;
  const unsuggested = unsuggestedOrder.filter(reason => counts.has(reason))
    .map(reason => ({ reason, count: counts.get(reason)!, message: unsuggestedMessages[reason] }));
  const findings = `${checked} finding${checked === 1 ? '' : 's'}`;
  const reasons = unsuggested.map(({ count, message }) => `${message} (${count})`).join('; ');
  const summary = !checked ? 'No assertion suggested: the report has no findings.'
    : !suggested ? `No assertion suggested for ${findings}: ${reasons}.`
      : `Suggested an assertion for ${suggested} of ${findings}.${reasons ? ` No suggestion for ${checked - suggested}: ${reasons}.` : ''}`;
  return { checked, suggested, unsuggested, summary };
}
const sessionWorker = fileURLToPath(new URL('./assertion-session.mjs', import.meta.url));

function loadTsPaths(root: string, fromFile: string, tsLib: TsModule, cache: ResolveCache): TsPathsInfo | null {
  let dir = dirname(resolve(root, fromFile));
  const visited: string[] = [];
  while (true) {
    if (cache.tsconfigs.has(dir)) {
      const found = cache.tsconfigs.get(dir) ?? null;
      for (const seen of visited) cache.tsconfigs.set(seen, found);
      return found;
    }
    visited.push(dir);
    const candidate = resolve(dir, 'tsconfig.json');
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      let info: TsPathsInfo | null = null;
      try {
        const read = tsLib.readConfigFile(candidate, (file: string) => readFileSync(file, 'utf8'));
        if (!read.error && read.config) {
          const parsed = tsLib.parseJsonConfigFileContent(read.config, tsLib.sys, dir, undefined, candidate);
          const opts = parsed.options ?? {};
          const paths = opts.paths && typeof opts.paths === 'object' ? opts.paths as Record<string, string[]> : null;
          const baseDir = opts.baseUrl ? resolve(dir, opts.baseUrl) : (typeof opts.pathsBasePath === 'string' ? opts.pathsBasePath : dir);
          if (paths || opts.baseUrl) info = { paths, baseDir, hasBaseUrl: Boolean(opts.baseUrl) };
        }
      } catch { /* ignore unreadable tsconfig */ }
      for (const seen of visited) cache.tsconfigs.set(seen, info);
      return info;
    }
    if (dir === root) break;
    const parent = dirname(dir);
    if (parent === dir || relative(root, parent).startsWith('..')) break;
    dir = parent;
  }
  for (const seen of visited) cache.tsconfigs.set(seen, null);
  return null;
}

function candidatePathsFor(root: string, fromFile: string, specifier: string, tsLib: TsModule, cache: ResolveCache): string[] {
  const candidates: string[] = [];
  if (specifier.startsWith('.')) {
    candidates.push(resolve(dirname(resolve(root, fromFile)), specifier));
    return candidates;
  }
  const tsPaths = loadTsPaths(root, fromFile, tsLib, cache);
  if (!tsPaths) return candidates;
  if (tsPaths.paths) {
    // Follow TypeScript's `paths` precedence: an exact match wins immediately; otherwise the single wildcard
    // pattern with the longest prefix (breaking ties by declaration order) wins, without falling back to other
    // `paths` patterns if its substitutions are missing.
    let bestExact: string[] | null = null;
    let bestWildcard: { prefixLen: number; paths: string[] } | null = null;
    for (const [pattern, targets] of Object.entries(tsPaths.paths)) {
      if (!Array.isArray(targets)) continue;
      const star = pattern.indexOf('*');
      if (star === -1) {
        if (specifier === pattern && !bestExact) {
          bestExact = targets.map(target => resolve(tsPaths.baseDir, target));
        }
      } else {
        const prefix = pattern.slice(0, star);
        const suffix = pattern.slice(star + 1);
        if (specifier.startsWith(prefix) && specifier.endsWith(suffix) && specifier.length >= prefix.length + suffix.length) {
          if (!bestWildcard || prefix.length > bestWildcard.prefixLen) {
            const matched = specifier.slice(prefix.length, specifier.length - suffix.length);
            bestWildcard = { prefixLen: prefix.length, paths: targets.map(target => resolve(tsPaths.baseDir, target.replace('*', matched))) };
          }
        }
      }
    }
    if (bestExact) candidates.push(...bestExact);
    else if (bestWildcard) candidates.push(...bestWildcard.paths);
  }
  if (tsPaths.hasBaseUrl) candidates.push(resolve(tsPaths.baseDir, specifier));
  return candidates;
}

function resolveModuleInRoot(root: string, fromFile: string, specifier: string, tsLib: TsModule, cache: ResolveCache): string | null {
  const cacheKey = `${fromFile}\0${specifier}`;
  if (cache.resolved.has(cacheKey)) return cache.resolved.get(cacheKey) ?? null;
  let found: string | null = null;
  for (const base of candidatePathsFor(root, fromFile, specifier, tsLib, cache)) {
    const stripped = base.replace(extension, '');
    const tries = [base, ...sourceExtensions.map(ext => stripped + ext), ...sourceExtensions.map(ext => resolve(stripped, 'index' + ext))];
    for (const file of tries) {
      try {
        if (!existsSync(file) || !statSync(file).isFile()) continue;
        const safe = inside(root, file);
        found = relative(root, safe).split(sep).join('/');
        break;
      } catch { /* escapes root or unreadable */ }
    }
    if (found) break;
  }
  cache.resolved.set(cacheKey, found);
  return found;
}

function collectExportedLocalNames(tree: ts.SourceFile, tsLib: TsModule): Set<string> {
  const explicit = new Set<string>();
  const hasExportModifier = (node: ts.Node) =>
    tsLib.canHaveModifiers(node) && Boolean(tsLib.getModifiers(node)?.some(m => m.kind === tsLib.SyntaxKind.ExportKeyword));
  const hasDefaultModifier = (node: ts.Node) =>
    tsLib.canHaveModifiers(node) && Boolean(tsLib.getModifiers(node)?.some(m => m.kind === tsLib.SyntaxKind.DefaultKeyword));
  const collectBinding = (binding: ts.BindingName | undefined) => {
    if (!binding) return;
    if (tsLib.isIdentifier(binding)) explicit.add(binding.text);
    else if (tsLib.isObjectBindingPattern(binding) || tsLib.isArrayBindingPattern(binding)) {
      for (const el of binding.elements) if (tsLib.isBindingElement(el)) collectBinding(el.name);
    }
  };
  for (const stmt of tree.statements) {
    if (tsLib.isExportDeclaration(stmt) && !stmt.isTypeOnly) {
      if (stmt.exportClause && tsLib.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) if (!el.isTypeOnly) explicit.add(el.name.text);
      } else if (stmt.exportClause && tsLib.isNamespaceExport(stmt.exportClause)) {
        explicit.add(stmt.exportClause.name.text);
      }
    } else if (hasExportModifier(stmt) && !hasDefaultModifier(stmt)) {
      if (tsLib.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) collectBinding(decl.name);
      } else if ((tsLib.isFunctionDeclaration(stmt) || tsLib.isClassDeclaration(stmt) || tsLib.isEnumDeclaration(stmt)) && stmt.name) {
        explicit.add(stmt.name.text);
      }
    }
  }
  return explicit;
}

function exportsFromSubject(root: string, filePosix: string, subjectPosix: string, tsLib: TsModule, cache: ResolveCache, depth: number = 0, visiting: Set<string> = new Set()): ExportInfo {
  if (filePosix === subjectPosix) {
    return { all: true, excluded: new Set<string>(), names: new Set<string>(), defaultExport: true, namespaces: new Map<string, NamespaceFilter>() };
  }
  if (depth >= 4 || visiting.has(filePosix)) {
    return { all: false, excluded: new Set<string>(), names: new Set<string>(), defaultExport: false, namespaces: new Map<string, NamespaceFilter>() };
  }
  const key = `${filePosix}\0${subjectPosix}`;
  if (depth === 0 && cache.exports.has(key)) return cache.exports.get(key)!;
  let tree = cache.asts.get(filePosix);
  if (!tree) {
    try {
      const abs = inside(root, filePosix);
      tree = parseSourceFile(tsLib, filePosix, readFileSync(abs, 'utf8')) as ts.SourceFile;
      cache.asts.set(filePosix, tree);
    } catch {
      return { all: false, excluded: new Set<string>(), names: new Set<string>(), defaultExport: false, namespaces: new Map<string, NamespaceFilter>() };
    }
  }
  const nextVisiting = new Set(visiting);
  nextVisiting.add(filePosix);
  // Explicit exports in this barrel override `export *` re-exports of the same name.
  const explicitInBarrel = collectExportedLocalNames(tree, tsLib);
  const info: ExportInfo = { all: false, excluded: new Set<string>(), names: new Set<string>(), defaultExport: false, namespaces: new Map<string, NamespaceFilter>() };
  const starChildren: ExportInfo[] = [];
  for (const statement of tree.statements) {
    if (!tsLib.isExportDeclaration(statement) || statement.isTypeOnly || !statement.moduleSpecifier || !tsLib.isStringLiteral(statement.moduleSpecifier)) continue;
    const target = resolveModuleInRoot(root, filePosix, statement.moduleSpecifier.text, tsLib, cache);
    if (!target) continue;
    const child = exportsFromSubject(root, target, subjectPosix, tsLib, cache, depth + 1, nextVisiting);
    if (!child.all && !child.defaultExport && !child.names.size && !child.namespaces.size) continue;
    const clause = statement.exportClause;
    if (!clause) {
      starChildren.push(child);
    } else if (tsLib.isNamespaceExport(clause)) {
      if (child.all) info.namespaces.set(clause.name.text, child.excluded.size ? { all: true, excluded: new Set(child.excluded) } : null);
      else if (child.names.size) info.namespaces.set(clause.name.text, new Set(child.names));
    } else if (tsLib.isNamedExports(clause)) {
      for (const element of clause.elements) {
        if (element.isTypeOnly) continue;
        const orig = (element.propertyName ?? element.name).text;
        const exported = element.name.text;
        const childHas = orig === 'default'
          ? child.defaultExport
          : (child.names.has(orig) || (child.all && !child.excluded.has(orig)));
        if (orig !== 'default' && child.namespaces.has(orig)) {
          info.namespaces.set(exported, child.namespaces.get(orig) ?? null);
        } else if (childHas) {
          if (exported === 'default') info.defaultExport = true;
          else info.names.add(exported);
        }
      }
    }
  }
  // Apply `export *` only for names not explicitly overridden by another export in this barrel.
  for (const child of starChildren) {
    if (child.all) {
      if (!info.all) {
        info.all = true;
        for (const name of child.excluded) info.excluded.add(name);
      } else {
        for (const name of [...info.excluded]) if (!child.excluded.has(name)) info.excluded.delete(name);
      }
    } else {
      for (const name of child.names) if (!explicitInBarrel.has(name)) info.names.add(name);
      for (const [ns, members] of child.namespaces) if (!explicitInBarrel.has(ns)) info.namespaces.set(ns, members);
    }
  }
  if (info.all) {
    for (const name of explicitInBarrel) {
      if (!info.names.has(name) && !info.namespaces.has(name)) info.excluded.add(name);
    }
  }
  if (depth === 0) cache.exports.set(key, info);
  return info;
}

// The calls of the subject's exported functions (named, default, or namespace-imported, directly or via
// tsconfig path aliases and barrel re-exports, optionally awaited) with written arguments that a test of the
// given names makes directly in its body without pinning the result down.
export function weakCalls(text: string, testFile: string, subjectFile: string, testNames: string[], tsLib: TsModule = loadTypeScript(), context: WeakCallsContext = {}): WeakCallMatch[] {
  const tree = parseSourceFile(tsLib, testFile, text) as ts.SourceFile;
  const K = tsLib.SyntaxKind;
  const testPosix = testFile.split(sep).join('/');
  const subjectPosix = subjectFile.split(sep).join('/');
  const subjectStem = subjectPosix.replace(extension, '');
  const root = context.root ? canonicalPath(context.root) : null;
  const cache: ResolveCache = context.cache ?? { tsconfigs: new Map(), resolved: new Map(), asts: new Map(), exports: new Map() };
  const imported = new Set<string>();
  // Map of namespace identifier -> null (any member) or Set of member names originating from subjectFile.
  const namespaces = new Map<string, NamespaceFilter>();
  const addNamespace = (name: string, members: NamespaceFilter) => {
    if (!namespaces.has(name) || members === null) { namespaces.set(name, members); return; }
    const existing = namespaces.get(name);
    if (existing === null) return;
    if (existing instanceof Set && members instanceof Set) {
      for (const member of members) existing.add(member);
    } else {
      namespaces.set(name, members);
    }
  };
  for (const statement of tree.statements) {
    if (!tsLib.isImportDeclaration(statement) || !tsLib.isStringLiteral(statement.moduleSpecifier) || statement.importClause?.isTypeOnly) continue;
    const specifier = statement.moduleSpecifier.text;
    let info: ExportInfo | null = null;
    if (root) {
      const resolved = resolveModuleInRoot(root, testPosix, specifier, tsLib, cache);
      if (resolved) info = exportsFromSubject(root, resolved, subjectPosix, tsLib, cache);
    }
    if (!info && specifier.startsWith('.')) {
      const target = posix.join(posix.dirname(testPosix), specifier).replace(extension, '');
      if (target === subjectStem || target + '/index' === subjectStem) {
        info = { all: true, excluded: new Set(), names: new Set(), defaultExport: true, namespaces: new Map() };
      }
    }
    if (!info) continue;
    if (statement.importClause?.name && info.defaultExport) imported.add(statement.importClause.name.text);
    const bindings = statement.importClause?.namedBindings;
    if (bindings && tsLib.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if (element.isTypeOnly) continue;
        const orig = (element.propertyName ?? element.name).text;
        const local = element.name.text;
        if (info.namespaces.has(orig)) addNamespace(local, info.namespaces.get(orig) ?? null);
        else if (orig === 'default' ? info.defaultExport : (info.names.has(orig) || (info.all && !info.excluded.has(orig)))) imported.add(local);
      }
    } else if (bindings && tsLib.isNamespaceImport(bindings)) {
      if (info.all) addNamespace(bindings.name.text, info.excluded.size ? { all: true, excluded: new Set(info.excluded) } : null);
      else if (info.names.size) addNamespace(bindings.name.text, new Set(info.names));
    }
  }
  if (!imported.size && !namespaces.size) return [];
  const strip = (node: ts.Node): ts.Node => {
    while (tsLib.isParenthesizedExpression(node)) node = node.expression;
    return node;
  };
  const up = (node: ts.Node): [ts.Node, ts.Node] => {
    let child = node;
    while (tsLib.isParenthesizedExpression(child.parent)) child = child.parent;
    return [child.parent, child];
  };
  function written(node: ts.Node): boolean {
    const inner = strip(node);
    if (tsLib.isNumericLiteral(inner) || tsLib.isBigIntLiteral(inner) || tsLib.isStringLiteral(inner) || tsLib.isNoSubstitutionTemplateLiteral(inner) ||
        [K.TrueKeyword, K.FalseKeyword, K.NullKeyword].includes(inner.kind) || (tsLib.isIdentifier(inner) && inner.text === 'undefined')) return true;
    if (tsLib.isPrefixUnaryExpression(inner) && inner.operator === K.MinusToken) return tsLib.isNumericLiteral(inner.operand) || tsLib.isBigIntLiteral(inner.operand);
    if (tsLib.isArrayLiteralExpression(inner)) return inner.elements.every(written);
    if (tsLib.isObjectLiteralExpression(inner)) {
      return inner.properties.every(property => tsLib.isPropertyAssignment(property) && !tsLib.isComputedPropertyName(property.name) && written(property.initializer));
    }
    return false;
  }
  function collectBindingNames(binding: ts.BindingName | undefined, out: Set<string>) {
    if (!binding) return;
    if (tsLib.isIdentifier(binding)) out.add(binding.text);
    else if (tsLib.isObjectBindingPattern(binding) || tsLib.isArrayBindingPattern(binding)) {
      for (const element of binding.elements) {
        if (tsLib.isBindingElement(element)) collectBindingNames(element.name, out);
      }
    }
  }
  function collectHoistedVars(node: ts.Node | undefined, out: Set<string>) {
    if (!node) return;
    if (tsLib.isVariableDeclarationList(node) && (node.flags & tsLib.NodeFlags.BlockScoped) === 0) {
      for (const decl of node.declarations) collectBindingNames(decl.name, out);
      return;
    }
    if (tsLib.isFunctionLike(node) || tsLib.isClassLike(node) || tsLib.isModuleDeclaration(node)) return;
    tsLib.forEachChild(node, child => collectHoistedVars(child, out));
  }
  function localBindingsIn(container: ts.Node): Set<string> {
    const names = new Set<string>();
    const record = (statement: ts.Statement) => {
      if (tsLib.isVariableStatement(statement)) {
        for (const decl of statement.declarationList.declarations) collectBindingNames(decl.name, names);
      } else if ((tsLib.isFunctionDeclaration(statement) || tsLib.isClassDeclaration(statement)) && statement.name) {
        names.add(statement.name.text);
      }
    };
    if (tsLib.isSourceFile(container)) {
      for (const statement of container.statements) collectHoistedVars(statement, names);
    } else if (tsLib.isBlock(container) || tsLib.isModuleBlock(container)) {
      for (const statement of container.statements) record(statement);
    } else if (tsLib.isCaseClause(container) || tsLib.isDefaultClause(container)) {
      for (const statement of container.statements) record(statement);
    } else if (tsLib.isFunctionLike(container)) {
      if (container.name && tsLib.isIdentifier(container.name)) names.add(container.name.text);
      for (const param of container.parameters) collectBindingNames(param.name, names);
      if ('body' in container && container.body) collectHoistedVars(container.body as ts.Node, names);
    } else if (tsLib.isCatchClause(container) && container.variableDeclaration) {
      collectBindingNames(container.variableDeclaration.name, names);
    } else if ((tsLib.isForStatement(container) || tsLib.isForInStatement(container) || tsLib.isForOfStatement(container)) &&
        container.initializer && tsLib.isVariableDeclarationList(container.initializer)) {
      for (const decl of container.initializer.declarations) collectBindingNames(decl.name, names);
    }
    return names;
  }
  function isSubjectCall(node: ts.Node, shadowed: Set<string>): node is ts.CallExpression {
    if (!tsLib.isCallExpression(node) || node.questionDotToken) return false;
    if (tsLib.isIdentifier(node.expression)) return imported.has(node.expression.text) && !shadowed.has(node.expression.text);
    if (tsLib.isPropertyAccessExpression(node.expression) && !node.expression.questionDotToken &&
        tsLib.isIdentifier(node.expression.expression) && tsLib.isIdentifier(node.expression.name)) {
      const ns = node.expression.expression.text;
      if (!namespaces.has(ns) || shadowed.has(ns)) return false;
      const allowed = namespaces.get(ns) ?? null;
      const member = node.expression.name.text;
      if (allowed === null) return true;
      if (allowed instanceof Set) return allowed.has(member);
      return allowed.all && !allowed.excluded.has(member);
    }
    return false;
  }
  // The matcher an `expect(call)` is checked with, or nothing when the chain is not a plain matcher call.
  function weakExpectation(expectCall: ts.CallExpression): boolean {
    const names: string[] = [];
    let [parent, child] = up(expectCall);
    while (tsLib.isPropertyAccessExpression(parent) && parent.expression === child) {
      names.push(parent.name.text);
      [parent, child] = up(parent);
    }
    if (!names.length || !tsLib.isCallExpression(parent) || parent.expression !== child || names.includes('resolves') || names.includes('rejects')) return false;
    if (!tsLib.isExpressionStatement(up(parent)[0])) return false;
    return names.includes('not') || !pinning.has(names.at(-1)!);
  }
  // The titles of the suites around a test, outermost first, or nothing where one of them is not written out.
  function suitesOf(call: ts.CallExpression): string[] | undefined {
    const titles: string[] = [];
    for (let node: ts.Node | undefined = call.parent; node; node = node.parent) {
      // The callback is the last argument: options may stand before it.
      if (!tsLib.isCallExpression(node) || !node.arguments.some(argument => tsLib.isArrowFunction(argument) || tsLib.isFunctionExpression(argument))) continue;
      // `describe.skip(...)`, and `describe.each(rows)(...)`, whose title is a pattern filled in per row.
      let callee: ts.Expression = node.expression;
      let each = false;
      while (tsLib.isCallExpression(callee) || tsLib.isPropertyAccessExpression(callee)) {
        each ||= tsLib.isCallExpression(callee);
        callee = callee.expression;
      }
      if (!tsLib.isIdentifier(callee) || !['describe', 'suite'].includes(callee.text)) continue;
      if (each || !node.arguments[0] || !tsLib.isStringLiteralLike(node.arguments[0])) return undefined;
      titles.unshift(node.arguments[0].text);
    }
    return titles;
  }

  // The title of the test whose body holds the statement directly, with the suites around it.
  function testOf(statement: ts.Statement): { title: string; suites: string[] | undefined } | undefined {
    const body = statement.parent;
    const callback = tsLib.isBlock(body) ? body.parent : null;
    if (!callback || !(tsLib.isArrowFunction(callback) || tsLib.isFunctionExpression(callback)) || !tsLib.isCallExpression(callback.parent)) return undefined;
    const call = callback.parent;
    const title = call.arguments[0];
    // Options may stand before the callback and a timeout after it.
    if (!tsLib.isIdentifier(call.expression) || !['it', 'test'].includes(call.expression.text) || call.arguments.indexOf(callback) < 1 ||
        !title || !tsLib.isStringLiteralLike(title)) return undefined;
    return { title: title.text, suites: suitesOf(call) };
  }
  const found: Array<WeakCallMatch & { full: string | undefined }> = [];
  // Every test of the file whose name is written out in full, with or without a call to take.
  const spelled = new Set<string>();
  (function visit(node: ts.Node, shadowed: Set<string>) {
    const locals = localBindingsIn(node);
    const scope = locals.size ? new Set([...shadowed, ...locals]) : shadowed;
    if (tsLib.isCallExpression(node) && tsLib.isIdentifier(node.expression) && ['it', 'test'].includes(node.expression.text) && node.arguments[0] &&
        tsLib.isStringLiteralLike(node.arguments[0])) {
      const suites = suitesOf(node);
      if (suites) spelled.add([...suites, node.arguments[0].text].join(' > '));
    }
    if (isSubjectCall(node, scope) && (node.arguments.every(written) || context.allowBoundNonLiteral)) {
      let target: ts.Node = node;
      let awaited = false;
      let [parent, child] = up(node);
      if (tsLib.isAwaitExpression(parent) && parent.expression === child) {
        target = parent;
        awaited = true;
        [parent, child] = up(target);
      }
      let statement: ts.Statement | undefined;
      let bound: string | undefined;
      if (tsLib.isExpressionStatement(parent)) statement = parent;
      else if (tsLib.isVariableDeclaration(parent) && parent.initializer === child && tsLib.isVariableStatement(parent.parent.parent)) {
        statement = parent.parent.parent;
        if (tsLib.isIdentifier(parent.name)) bound = parent.name.text;
      } else if (tsLib.isCallExpression(parent) && tsLib.isIdentifier(parent.expression) && parent.expression.text === 'expect' &&
          parent.arguments.length === 1 && weakExpectation(parent)) {
        let outer: ts.Node = parent;
        while (!tsLib.isExpressionStatement(outer)) outer = outer.parent;
        statement = outer;
      }
      if (!node.arguments.every(written) && !bound) {
        tsLib.forEachChild(node, childNode => visit(childNode, scope));
        return;
      }
      const { title, suites } = (statement && testOf(statement)) ?? {};
      const start = target.getStart(tree);
      const call = text.slice(start, target.end);
      if (title !== undefined && !/[\n\r]/.test(call)) {
        const { line, character } = tree.getLineAndCharacterOfPosition(start);
        found.push({ start, end: target.end, text: call, test: title, full: suites && [...suites, title].join(' > '), line: line + 1, column: character + 1,
          ...(bound ? { bound } : {}), ...(awaited ? { awaited: true } : {}) });
      }
    }
    tsLib.forEachChild(node, childNode => visit(childNode, scope));
  })(tree, new Set<string>());
  // A test is named with its suites. Where a suite's title is not written out, the test's own title has to do,
  // for the names that no fully written test of the file has.
  return found.filter(call => (call.full !== undefined ? testNames.includes(call.full)
    : testNames.some(name => !spelled.has(name) && (name === call.test || name.endsWith(' > ' + call.test)))))
    .map(({ full: _full, ...call }) => call);
}

const nonValueMatchers = new Set([
  'toThrow', 'toThrowError', 'toHaveBeenCalled', 'toHaveBeenCalledTimes', 'toHaveBeenCalledWith',
  'toHaveBeenLastCalledWith', 'toHaveBeenNthCalledWith', 'toHaveReturned', 'toHaveReturnedTimes',
  'toHaveReturnedWith', 'toHaveLastReturnedWith', 'toHaveNthReturnedWith',
]);

function suitesOfNode(call: ts.CallExpression, tsLib: TsModule): string[] | undefined {
  const titles: string[] = [];
  for (let node: ts.Node | undefined = call.parent; node; node = node.parent) {
    if (!tsLib.isCallExpression(node) || !node.arguments.some(argument => tsLib.isArrowFunction(argument) || tsLib.isFunctionExpression(argument))) continue;
    let callee: ts.Expression = node.expression;
    let each = false;
    while (tsLib.isCallExpression(callee) || tsLib.isPropertyAccessExpression(callee)) {
      each ||= tsLib.isCallExpression(callee);
      callee = callee.expression;
    }
    if (!tsLib.isIdentifier(callee) || !['describe', 'suite'].includes(callee.text)) continue;
    if (each || !node.arguments[0] || !tsLib.isStringLiteralLike(node.arguments[0])) return undefined;
    titles.unshift(node.arguments[0].text);
  }
  return titles;
}

function collectTestBlocks(tree: ts.SourceFile, testNames: string[], tsLib: TsModule): TestBlockEntry[] {
  const found: TestBlockEntry[] = [];
  const spelled = new Set<string>();
  (function visit(node: ts.Node) {
    if (tsLib.isCallExpression(node) && tsLib.isIdentifier(node.expression) && ['it', 'test'].includes(node.expression.text) &&
        node.arguments[0] && tsLib.isStringLiteralLike(node.arguments[0])) {
      const suites = suitesOfNode(node, tsLib);
      const title: string = node.arguments[0].text;
      if (suites) spelled.add([...suites, title].join(' > '));
      const callback = node.arguments.slice(1).find((arg): arg is ts.ArrowFunction | ts.FunctionExpression => tsLib.isArrowFunction(arg) || tsLib.isFunctionExpression(arg));
      if (callback && tsLib.isBlock(callback.body)) {
        found.push({ title, suites, full: suites && [...suites, title].join(' > '), body: callback.body, callNode: node });
      }
    }
    tsLib.forEachChild(node, visit);
  })(tree);
  return found.filter(entry => (entry.full !== undefined ? testNames.includes(entry.full)
    : testNames.some(name => !spelled.has(name) && (name === entry.title || name.endsWith(' > ' + entry.title)))));
}

const DOM_QUERY_METHODS = new Set([
  'querySelector', 'querySelectorAll', 'getElementById', 'getElementsByClassName',
  'getElementsByTagName', 'getAttribute', 'hasAttribute', 'closest', 'matches',
]);

// Only side-effect-free read expressions (identifiers, property/element accesses, literal indices,
// and read-only DOM query calls with literal arguments) are eligible for weak `expect(<expr>)` wrapping,
// avoiding comma expressions, operator-precedence traps, and stateful calls such as `iterator.next().value`.
function isSafeReadExpr(node: ts.Node, tsLib: TsModule): boolean {
  let inner: ts.Node = node;
  while (tsLib.isParenthesizedExpression(inner)) inner = inner.expression;
  if (tsLib.isIdentifier(inner)) return true;
  if (tsLib.isPropertyAccessExpression(inner)) return isSafeReadExpr(inner.expression, tsLib);
  if (tsLib.isElementAccessExpression(inner) && inner.argumentExpression) {
    let idx: ts.Node = inner.argumentExpression;
    while (tsLib.isParenthesizedExpression(idx)) idx = idx.expression;
    const safeIdx = tsLib.isNumericLiteral(idx) || tsLib.isStringLiteral(idx) || tsLib.isNoSubstitutionTemplateLiteral(idx) ||
      isSafeReadExpr(idx, tsLib);
    return safeIdx && isSafeReadExpr(inner.expression, tsLib);
  }
  if (tsLib.isCallExpression(inner) && tsLib.isPropertyAccessExpression(inner.expression) &&
      tsLib.isIdentifier(inner.expression.name) && DOM_QUERY_METHODS.has(inner.expression.name.text) &&
      isSafeReadExpr(inner.expression.expression, tsLib)) {
    return inner.arguments.every(arg => {
      let a: ts.Node = arg;
      while (tsLib.isParenthesizedExpression(a)) a = a.expression;
      return tsLib.isStringLiteral(a) || tsLib.isNumericLiteral(a) || tsLib.isNoSubstitutionTemplateLiteral(a);
    });
  }
  return false;
}

// Weak `expect(<expr>).<matcher>(...)` expressions directly inside named tests, regardless of whether `<expr>` is
// a direct subject call (covers Proxy properties, DOM queries, and non-literal bound variables).
export function weakExpectations(text: string, testFile: string, testNames: string[], tsLib: TsModule = loadTypeScript()): WeakCallMatch[] {
  const tree = parseSourceFile(tsLib, testFile, text) as ts.SourceFile;
  const blocks = collectTestBlocks(tree, testNames, tsLib);
  const found: WeakCallMatch[] = [];
  for (const { title, body } of blocks) {
    for (const statement of body.statements) {
      if (!tsLib.isExpressionStatement(statement)) continue;
      let expr: ts.Node = statement.expression;
      while (tsLib.isParenthesizedExpression(expr)) expr = expr.expression;
      if (!tsLib.isCallExpression(expr)) continue;
      const names: string[] = [];
      let cursor: ts.Node = expr.expression;
      while (tsLib.isParenthesizedExpression(cursor)) cursor = cursor.expression;
      while (tsLib.isPropertyAccessExpression(cursor)) {
        names.unshift(cursor.name.text);
        cursor = cursor.expression;
        while (tsLib.isParenthesizedExpression(cursor)) cursor = cursor.expression;
      }
      if (!names.length || !tsLib.isCallExpression(cursor) || !tsLib.isIdentifier(cursor.expression) ||
          cursor.expression.text !== 'expect' || cursor.arguments.length !== 1) continue;
      if (names.includes('resolves') || names.includes('rejects')) continue;
      const matcher = names.at(-1)!;
      if (nonValueMatchers.has(matcher)) continue;
      const isWeak = names.includes('not') || !pinning.has(matcher);
      if (!isWeak) continue;
      const rawArg = cursor.arguments[0];
      if (!isSafeReadExpr(rawArg, tsLib)) continue;
      const start = rawArg.getStart(tree);
      const exprText = text.slice(start, rawArg.end);
      if (!exprText || /[\n\r]/.test(exprText)) continue;
      const { line, character } = tree.getLineAndCharacterOfPosition(start);
      found.push({
        start, end: rawArg.end, text: exprText, test: title, line: line + 1, column: character + 1,
      });
    }
  }
  return found;
}

// Local variables declared at top-level of each named test body, for end-of-test side-effect state comparison
// (Proxy stores, DOM elements, callback counters, event arrays) when direct call/expect wrapping finds nothing.
export function testEndTargets(text: string, testFile: string, testNames: string[], tsLib: TsModule = loadTypeScript()): TestEndTarget[] {
  const tree = parseSourceFile(tsLib, testFile, text) as ts.SourceFile;
  const blocks = collectTestBlocks(tree, testNames, tsLib);
  const collectNames = (binding: ts.BindingName | undefined, out: string[]) => {
    if (!binding) return;
    if (tsLib.isIdentifier(binding)) {
      if (!binding.text.startsWith('_')) out.push(binding.text);
    } else if (tsLib.isObjectBindingPattern(binding) || tsLib.isArrayBindingPattern(binding)) {
      for (const el of binding.elements) if (tsLib.isBindingElement(el)) collectNames(el.name, out);
    }
  };
  const collectReferencedIds = (node: ts.Node | undefined, out: Set<string>) => {
    if (!node) return;
    if (tsLib.isIdentifier(node)) {
      const p = node.parent;
      if (!(tsLib.isPropertyAccessExpression(p) && p.name === node) &&
          !(tsLib.isPropertyAssignment(p) && p.name === node)) {
        out.add(node.text);
      }
    }
    tsLib.forEachChild(node, child => collectReferencedIds(child, out));
  };
  const targets: TestEndTarget[] = [];
  for (const { title, body } of blocks) {
    if (!body.statements.length) continue;
    if (body.statements.some(stmt => tsLib.isReturnStatement(stmt))) continue;
    const vars: string[] = [];
    for (const stmt of body.statements) {
      if (tsLib.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) collectNames(decl.name, vars);
      }
    }
    // Also capture outer describe-scoped variables (e.g. `let root: HTMLElement;`) referenced inside the test body.
    const referenced = new Set<string>();
    collectReferencedIds(body, referenced);
    for (let cur: ts.Node | undefined = body.parent; cur; cur = cur.parent) {
      if (tsLib.isBlock(cur)) {
        for (const stmt of cur.statements) {
          if (!tsLib.isVariableStatement(stmt)) continue;
          const outerNames: string[] = [];
          for (const decl of stmt.declarationList.declarations) collectNames(decl.name, outerNames);
          for (const name of outerNames) {
            if (referenced.has(name)) vars.push(name);
          }
        }
      }
    }
    const uniqueVars = [...new Set(vars)].slice(0, 12);
    if (!uniqueVars.length) continue;
    const insertAt = body.end - 1;
    const lastStmt = body.statements.at(-1)!;
    const { line, character } = tree.getLineAndCharacterOfPosition(lastStmt.getStart(tree));
    targets.push({ insertAt, vars: uniqueVars, test: title, line: line + 1, column: character + 1 });
  }
  return targets;
}

// Wraps the end of one test body to snapshot observable local variables (primitives, arrays, plain/Proxy objects,
// and DOM elements) after all test actions and existing assertions complete normally.
export function recordingTestEndState(text: string, target: TestEndTarget, key: string, collectPath?: string): string {
  const fnName = `__tmtEndState_${key}`;
  const captures = target.vars.map((name: string) => `try { __s[${JSON.stringify(name)}] = ${name}; } catch (e) {}`).join(' ');
  const hook = `\n;(() => { var __s = Object.create(null); ${captures} ${fnName}(__s); })();\n`;
  const fallbackCollect = JSON.stringify(collectPath ?? `./.tmt-values-${key}.jsonl`);
  const helper = `
var __tmtEndFiles_${key};
var __tmtEndUtil_${key};
try { __tmtEndFiles_${key} = globalThis.process.getBuiltinModule('node:fs'); } catch (error) { /* taken at first call */ }
try { __tmtEndUtil_${key} = globalThis.process.getBuiltinModule('node:util'); } catch (error) { /* taken at first call */ }
function ${fnName}(locals) {
  if (!__tmtEndUtil_${key}) {
    try { __tmtEndUtil_${key} = globalThis.process.getBuiltinModule('node:util'); } catch (error) { /* unavailable */ }
  }
  var isProxy = __tmtEndUtil_${key} && __tmtEndUtil_${key}.types && typeof __tmtEndUtil_${key}.types.isProxy === 'function' ? __tmtEndUtil_${key}.types.isProxy : null;
  function fmtPrim(v) {
    var t = typeof v;
    if (v === null || t === 'boolean' || t === 'undefined') return String(v);
    if (t === 'number') return Object.is(v, -0) ? '-0' : String(v);
    if (t === 'string') return v.length <= 200 ? JSON.stringify(v) : null;
    if (t === 'bigint') return v + 'n';
    return null;
  }
  function isDomElement(v) {
    try { return Boolean(v && typeof v === 'object' && v.nodeType === 1 && typeof v.tagName === 'string'); } catch (e) { return false; }
  }
  function snapDom(el, depth, budget) {
    if (!budget) budget = { left: 40 };
    budget.left--;
    var props = Object.create(null);
    var numProps = ['childElementCount', 'scrollTop', 'scrollLeft'];
    for (var i = 0; i < numProps.length; i++) {
      try {
        var nv = el[numProps[i]];
        if (typeof nv === 'number' && !Number.isNaN(nv)) props[numProps[i]] = Object.is(nv, -0) ? '-0' : String(nv);
      } catch (e) {}
    }
    var boolProps = ['hidden', 'disabled', 'checked'];
    for (var b = 0; b < boolProps.length; b++) {
      try {
        if (boolProps[b] in el && typeof el[boolProps[b]] === 'boolean') props[boolProps[b]] = String(el[boolProps[b]]);
      } catch (e) {}
    }
    var strProps = ['value', 'className', 'textContent'];
    for (var s = 0; s < strProps.length; s++) {
      try {
        if (strProps[s] in el && typeof el[strProps[s]] === 'string' && el[strProps[s]].length <= 200) {
          props[strProps[s]] = JSON.stringify(el[strProps[s]]);
        }
      } catch (e) {}
    }
    var attrs = Object.create(null);
    var attrsTruncated = false;
    var skippedAttrs = [];
    try {
      var list = el.attributes;
      if (list && typeof list.length === 'number') {
        if (list.length > 20) attrsTruncated = true;
        var attrCount = Math.min(list.length, 20);
        for (var a = 0; a < attrCount; a++) {
          var item = list[a];
          if (!item || typeof item.name !== 'string' || item.name === 'style') continue;
          if (typeof item.value === 'string' && item.value.length <= 200) attrs[item.name] = JSON.stringify(item.value);
          else skippedAttrs.push(item.name);
        }
      }
    } catch (e) { attrsTruncated = true; }
    var style = Object.create(null);
    var styleTruncated = false;
    var skippedStyles = [];
    try {
      var st = el.style;
      if (st && typeof st === 'object') {
        var styleKeys = [];
        if (typeof st.length === 'number') {
          if (st.length > 20) styleTruncated = true;
          var stLen = Math.min(st.length, 20);
          for (var si = 0; si < stLen; si++) {
            var sp = st[si];
            if (typeof sp === 'string' && sp) styleKeys.push(sp);
          }
        }
        var common = ['display', 'visibility', 'opacity', 'position', 'top', 'left', 'right', 'bottom', 'width', 'height', 'minHeight', 'maxHeight', 'transform', 'paddingTop', 'paddingBottom', 'marginTop', 'marginBottom', 'overflow', 'zIndex'];
        for (var ci = 0; ci < common.length; ci++) styleKeys.push(common[ci]);
        var seenStyle = Object.create(null);
        for (var sk = 0; sk < styleKeys.length; sk++) {
          var propName = styleKeys[sk];
          if (seenStyle[propName]) continue;
          seenStyle[propName] = true;
          var sv = propName.indexOf('--') === 0 && typeof st.getPropertyValue === 'function' ? st.getPropertyValue(propName) : (typeof st[propName] === 'string' ? st[propName] : (typeof st.getPropertyValue === 'function' ? st.getPropertyValue(propName) : ''));
          if (typeof sv === 'string' && sv.length > 0) {
            if (sv.length <= 200) style[propName] = JSON.stringify(sv);
            else skippedStyles.push(propName);
          }
        }
      }
    } catch (e) { styleTruncated = true; }
    var children = [];
    if (depth < 3 && budget.left > 0) {
      try {
        var ch = el.children;
        if (ch && typeof ch.length === 'number') {
          var cLen = Math.min(ch.length, 8);
          for (var c = 0; c < cLen && budget.left > 0; c++) {
            if (isDomElement(ch[c])) children.push(snapDom(ch[c], depth + 1, budget));
          }
        }
      } catch (e) {}
    }
    var tag = '';
    try { tag = String(el.tagName); } catch (e) {}
    return { k: 'dom', tag: tag, props: props, attrs: attrs, attrsTruncated: attrsTruncated, skippedAttrs: skippedAttrs, style: style, styleTruncated: styleTruncated, skippedStyles: skippedStyles, children: children };
  }
  function fmtExact(v, depth, seen) {
    var prim = fmtPrim(v);
    if (prim !== null) return prim;
    if (typeof v !== 'object' || v === null || depth >= 3 || isDomElement(v)) return null;
    if (isProxy && isProxy(v)) return null;
    if (seen.indexOf(v) >= 0) return null;
    var nextSeen = seen.concat([v]);
    if (Array.isArray(v)) {
      if (Object.getPrototypeOf(v) !== Array.prototype || v.length > 20 || Object.getOwnPropertySymbols(v).length > 0 || Object.getOwnPropertyNames(v).length !== v.length + 1) return null;
      var items = [];
      for (var i = 0; i < v.length; i++) {
        var d = Object.getOwnPropertyDescriptor(v, i);
        if (!d || !('value' in d) || !d.enumerable) return null;
        var fItem = fmtExact(d.value, depth + 1, nextSeen);
        if (fItem === null) return null;
        items.push(fItem);
      }
      return '[' + items.join(', ') + ']';
    }
    if (Object.getPrototypeOf(v) !== Object.prototype || Object.getOwnPropertySymbols(v).length > 0) return null;
    var keys = Object.keys(v);
    if (keys.length > 20 || Object.getOwnPropertyNames(v).length !== keys.length) return null;
    keys.sort();
    var pairs = [];
    for (var j = 0; j < keys.length; j++) {
      var k = keys[j], desc = Object.getOwnPropertyDescriptor(v, k);
      if (k === '__proto__' || !desc || !('value' in desc)) return null;
      var fVal = fmtExact(desc.value, depth + 1, nextSeen);
      if (fVal === null) return null;
      var label = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
      pairs.push(label + ': ' + fVal);
    }
    return pairs.length ? '{ ' + pairs.join(', ') + ' }' : '{}';
  }
  function snapValue(v, depth, seen) {
    if (isDomElement(v)) return snapDom(v, 0);
    try {
      var exact = fmtExact(v, depth, seen);
      if (exact !== null) return { k: 'val', v: exact };
    } catch (e) {}
    if (typeof v !== 'object' || v === null || depth >= 3) return null;
    if (v instanceof Date || v instanceof RegExp || v instanceof Error || v instanceof Map || v instanceof Set || v instanceof Promise) return null;
    if (seen.indexOf(v) >= 0) return null;
    var nextSeen = seen.concat([v]);
    var isArr = false;
    try { isArr = Array.isArray(v); } catch (e) { return null; }
    if (isArr) {
      // Only fall back for Proxy-wrapped dense arrays without extra own properties; never reconstruct sparse or
      // augmented arrays as plain array literals for toStrictEqual.
      if (!isProxy || !isProxy(v)) return null;
      var len = 0;
      try {
        len = v.length;
        if (len > 20 || Object.getOwnPropertySymbols(v).length > 0 || Object.getOwnPropertyNames(v).length !== len + 1) return null;
      } catch (e) { return null; }
      var items = [];
      for (var i = 0; i < len; i++) {
        var elVal;
        try {
          if (!(i in v)) return null;
          elVal = v[i];
        } catch (e) { return null; }
        var fEl = fmtExact(elVal, depth + 1, nextSeen);
        if (fEl === null) return null;
        items.push(fEl);
      }
      return { k: 'val', v: '[' + items.join(', ') + ']' };
    }
    var keys;
    try { keys = Object.keys(v); } catch (e) { return null; }
    if (keys.length === 0 || keys.length > 20) return null;
    keys.sort();
    var objIsProxy = Boolean(isProxy && isProxy(v));
    var fields = Object.create(null);
    var fieldCount = 0;
    for (var j = 0; j < keys.length; j++) {
      var k = keys[j];
      if (k === '__proto__') continue;
      if (!objIsProxy) {
        var ownDesc;
        try { ownDesc = Object.getOwnPropertyDescriptor(v, k); } catch (e) { continue; }
        // Skip accessor getters on non-Proxy objects so snapshot reads cannot trigger stateful side effects.
        if (!ownDesc || !('value' in ownDesc)) continue;
      }
      var propVal;
      try { propVal = v[k]; } catch (e) { continue; }
      if (typeof propVal === 'function' || typeof propVal === 'symbol') continue;
      var childSnap = snapValue(propVal, depth + 1, nextSeen);
      if (childSnap && (childSnap.k === 'val' || childSnap.k === 'partialObj')) {
        fields[k] = childSnap;
        fieldCount++;
      }
    }
    return fieldCount > 0 ? { k: 'partialObj', fields: fields } : null;
  }
  var out = Object.create(null);
  var varNames = Object.keys(locals);
  for (var idx = 0; idx < varNames.length; idx++) {
    var name = varNames[idx];
    try {
      var entry = snapValue(locals[name], 0, []);
      if (entry) out[name] = entry;
    } catch (e) {}
  }
  var __tmtMetaUrl = import.meta.url;
  var __tmtProc = globalThis.process;
  var __tmtDest;
  try {
    var __tmtUrlMod = __tmtProc && typeof __tmtProc.getBuiltinModule === 'function' ? __tmtProc.getBuiltinModule('node:url') : null;
    if (__tmtUrlMod && typeof __tmtUrlMod.fileURLToPath === 'function' && typeof __tmtUrlMod.URL === 'function') {
      __tmtDest = __tmtUrlMod.fileURLToPath(new __tmtUrlMod.URL('./.tmt-values-${key}.jsonl', __tmtMetaUrl));
    } else if (__tmtProc && typeof __tmtProc.cwd === 'function' && typeof __tmtProc.getBuiltinModule === 'function') {
      __tmtDest = __tmtProc.getBuiltinModule('node:path').resolve(__tmtProc.cwd(), ${fallbackCollect});
    } else {
      __tmtDest = new URL('./.tmt-values-${key}.jsonl', __tmtMetaUrl);
    }
  } catch (e) {
    if (__tmtProc && typeof __tmtProc.cwd === 'function' && typeof __tmtProc.getBuiltinModule === 'function' && __tmtProc.getBuiltinModule('node:path')) {
      __tmtDest = __tmtProc.getBuiltinModule('node:path').resolve(__tmtProc.cwd(), ${fallbackCollect});
    } else {
      __tmtDest = new URL('./.tmt-values-${key}.jsonl', __tmtMetaUrl);
    }
  }
  (__tmtEndFiles_${key} || (__tmtEndFiles_${key} = globalThis.process.getBuiltinModule('node:fs'))).appendFileSync(__tmtDest, JSON.stringify(out) + '\\n');
}
`;
  return text.slice(0, target.insertAt) + hook + text.slice(target.insertAt) + helper;
}

function formatStyleAccess(baseExpr: string, propName: string): string {
  if (propName.startsWith('--')) return `${baseExpr}.style.getPropertyValue(${JSON.stringify(propName)})`;
  const camel = propName.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(camel)
    ? `${baseExpr}.style.${camel}`
    : `${baseExpr}.style.getPropertyValue(${JSON.stringify(propName)})`;
}

function diffDomSnapshots(baseExpr: string, orig: DomSnapshot, edit: DomSnapshot): EndDiffResult | null {
  const propOrder = ['childElementCount', 'scrollTop', 'scrollLeft', 'hidden', 'disabled', 'checked', 'value', 'className'];
  for (const prop of propOrder) {
    if (orig.props?.[prop] !== undefined && edit.props?.[prop] !== undefined && orig.props[prop] !== edit.props[prop]) {
      return { expression: `${baseExpr}.${prop}`, original: orig.props[prop], edited: edit.props[prop] };
    }
  }
  const origSkippedStyles = new Set(orig.skippedStyles ?? []);
  const editSkippedStyles = new Set(edit.skippedStyles ?? []);
  const styleKeys = [...new Set([...Object.keys(orig.style ?? {}), ...Object.keys(edit.style ?? {})])].sort();
  for (const prop of styleKeys) {
    const inOrig = Object.hasOwn(orig.style ?? {}, prop);
    const inEdit = Object.hasOwn(edit.style ?? {}, prop);
    if (!inOrig && (orig.styleTruncated || origSkippedStyles.has(prop))) continue;
    if (!inEdit && (edit.styleTruncated || editSkippedStyles.has(prop))) continue;
    const o = inOrig ? orig.style![prop] : '""';
    const e = inEdit ? edit.style![prop] : '""';
    if (o !== e) {
      return { expression: formatStyleAccess(baseExpr, prop), original: o, edited: e };
    }
  }
  const origSkippedAttrs = new Set(orig.skippedAttrs ?? []);
  const editSkippedAttrs = new Set(edit.skippedAttrs ?? []);
  const attrKeys = [...new Set([...Object.keys(orig.attrs ?? {}), ...Object.keys(edit.attrs ?? {})])].sort();
  for (const attr of attrKeys) {
    const inOrig = Object.hasOwn(orig.attrs ?? {}, attr);
    const inEdit = Object.hasOwn(edit.attrs ?? {}, attr);
    if (!inOrig && (orig.attrsTruncated || origSkippedAttrs.has(attr))) continue;
    if (!inEdit && (edit.attrsTruncated || editSkippedAttrs.has(attr))) continue;
    const o = inOrig ? orig.attrs![attr] : 'null';
    const e = inEdit ? edit.attrs![attr] : 'null';
    if (o !== e) {
      return { expression: `${baseExpr}.getAttribute(${JSON.stringify(attr)})`, original: o, edited: e };
    }
  }
  const origChildren = orig.children ?? [];
  const editChildren = edit.children ?? [];
  const shared = Math.min(origChildren.length, editChildren.length);
  for (let i = 0; i < shared; i++) {
    const childDiff = diffDomSnapshots(`${baseExpr}.children[${i}]`, origChildren[i], editChildren[i]);
    if (childDiff) return childDiff;
  }
  if (orig.props?.textContent !== undefined && edit.props?.textContent !== undefined && orig.props.textContent !== edit.props.textContent) {
    return { expression: `${baseExpr}.textContent`, original: orig.props.textContent, edited: edit.props.textContent };
  }
  return null;
}

function diffPartialObject(baseExpr: string, origFields: Record<string, ValueSnapshot>, editFields: Record<string, ValueSnapshot>, tsLib: TsModule, prefixPath: (string | number)[] = []): EndDiffResult | null {
  const keys = Object.keys(origFields ?? {}).sort();
  for (const key of keys) {
    if (!Object.hasOwn(editFields ?? {}, key)) continue;
    const o = origFields[key];
    const e = editFields[key];
    if (!o || !e || o.k !== e.k) continue;
    const nextPath = [...prefixPath, key];
    if (o.k === 'partialObj' && e.k === 'partialObj') {
      const deeper = diffPartialObject(baseExpr, o.fields, e.fields, tsLib, nextPath);
      if (deeper) return deeper;
    } else if (o.k === 'val' && e.k === 'val' && o.v !== e.v) {
      const narrowed = narrowSiblingPath(o.v, e.v, tsLib);
      const path = narrowed ? [...nextPath, ...narrowed.path] : nextPath;
      const expression = formatTargetPath(baseExpr, path);
      const original = narrowed ? narrowed.original : o.v;
      const edited = narrowed ? narrowed.edited : e.v;
      return {
        expression,
        original,
        edited,
        path,
        suggestedTest: `expect(${expression}).${matcherFor(original)}(${original})`,
      };
    }
  }
  return null;
}

export function diffEndSnapshots(origSnap: Record<string, ValueSnapshot> | null | undefined, editSnap: Record<string, ValueSnapshot> | null | undefined, tsLib: TsModule = loadTypeScript()): EndDiffResult | null {
  if (!origSnap || !editSnap || typeof origSnap !== 'object' || typeof editSnap !== 'object') return null;
  for (const name of Object.keys(origSnap)) {
    const origEntry = origSnap[name];
    const editEntry = editSnap[name];
    if (!origEntry || !editEntry || origEntry.k !== editEntry.k) continue;
    if (origEntry.k === 'dom' && editEntry.k === 'dom') {
      const domDiff = diffDomSnapshots(name, origEntry, editEntry);
      if (domDiff) {
        return {
          ...domDiff,
          suggestedTest: `expect(${domDiff.expression}).${matcherFor(domDiff.original)}(${domDiff.original})`,
        };
      }
    } else if (origEntry.k === 'partialObj' && editEntry.k === 'partialObj') {
      // Never emit whole-object `toStrictEqual` on partially observed objects (e.g. Proxies or objects with methods).
      const partialDiff = diffPartialObject(name, origEntry.fields, editEntry.fields, tsLib);
      if (partialDiff) return partialDiff;
    } else if (origEntry.k === 'val' && editEntry.k === 'val' && origEntry.v !== editEntry.v) {
      const narrowed = narrowSiblingPath(origEntry.v, editEntry.v, tsLib);
      const expression = narrowed ? formatTargetPath(name, narrowed.path) : name;
      const original = narrowed ? narrowed.original : origEntry.v;
      const edited = narrowed ? narrowed.edited : editEntry.v;
      return {
        expression,
        original,
        edited,
        ...(narrowed ? { path: narrowed.path } : {}),
        suggestedTest: `expect(${expression}).${matcherFor(original)}(${original})`,
      };
    }
  }
  return null;
}

// The test file with one call wrapped so that every value it gives is written beside the file.
// Supports primitives (`toBe`) and plain, acyclic, bounded arrays and objects (`toStrictEqual`) without invoking getters or Proxy traps.
export function recordingCall(text: string, call: WeakCallMatch, key: string, collectPath?: string): string {
  const name = `__tmtValue_${key}`;
  const fallbackCollect = JSON.stringify(collectPath ?? `./.tmt-values-${key}.jsonl`);
  // The file system and `node:util` are taken from Node itself, when the file has loaded or else at the first call: a test may
  // replace the module with a mock, or `process` with something else for a while.
  const helper = `
var __tmtFiles_${key};
var __tmtUtil_${key};
try { __tmtFiles_${key} = globalThis.process.getBuiltinModule('node:fs'); } catch (error) { /* taken at the first call */ }
try { __tmtUtil_${key} = globalThis.process.getBuiltinModule('node:util'); } catch (error) { /* taken at the first call */ }
function ${name}(value) {
  if (!__tmtUtil_${key}) {
    try { __tmtUtil_${key} = globalThis.process.getBuiltinModule('node:util'); } catch (error) { /* unavailable */ }
  }
  var isProxy = __tmtUtil_${key} && __tmtUtil_${key}.types && typeof __tmtUtil_${key}.types.isProxy === 'function' ? __tmtUtil_${key}.types.isProxy : null;
  function fmt(v, depth, seen) {
    var type = typeof v;
    if (v === null || type === 'boolean' || type === 'undefined') return String(v);
    if (type === 'number') return Object.is(v, -0) ? '-0' : String(v);
    if (type === 'string') return JSON.stringify(v);
    if (type === 'bigint') return v + 'n';
    if (type !== 'object' || depth >= 4 || !isProxy || isProxy(v)) return null;
    if (seen.indexOf(v) >= 0) return null;
    var nextSeen = seen.concat([v]);
    if (Array.isArray(v)) {
      if (Object.getPrototypeOf(v) !== Array.prototype) return null;
      if (v.length > 20 || Object.getOwnPropertySymbols(v).length > 0 || Object.getOwnPropertyNames(v).length !== v.length + 1) return null;
      var items = [];
      for (var i = 0; i < v.length; i++) {
        var d = Object.getOwnPropertyDescriptor(v, i);
        if (!d || !('value' in d) || !d.enumerable) return null;
        var item = fmt(d.value, depth + 1, nextSeen);
        if (item === null) return null;
        items.push(item);
      }
      return '[' + items.join(', ') + ']';
    }
    if (Object.getOwnPropertySymbols(v).length > 0) return null;
    if (Object.getPrototypeOf(v) !== Object.prototype) return null;
    var keys = Object.keys(v);
    if (keys.length > 20 || Object.getOwnPropertyNames(v).length !== keys.length) return null;
    keys.sort();
    var pairs = [];
    for (var j = 0; j < keys.length; j++) {
      var k = keys[j], desc = Object.getOwnPropertyDescriptor(v, k);
      if (k === '__proto__' || !desc || !('value' in desc)) return null;
      var val = fmt(desc.value, depth + 1, nextSeen);
      if (val === null) return null;
      var label = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
      pairs.push(label + ': ' + val);
    }
    return pairs.length ? '{ ' + pairs.join(', ') + ' }' : '{}';
  }
  var shown = null;
  try { shown = fmt(value, 0, []); } catch (error) { shown = null; }
  var __tmtMetaUrl = import.meta.url;
  var __tmtProc = globalThis.process;
  var __tmtDest;
  try {
    var __tmtUrlMod = __tmtProc && typeof __tmtProc.getBuiltinModule === 'function' ? __tmtProc.getBuiltinModule('node:url') : null;
    if (__tmtUrlMod && typeof __tmtUrlMod.fileURLToPath === 'function' && typeof __tmtUrlMod.URL === 'function') {
      __tmtDest = __tmtUrlMod.fileURLToPath(new __tmtUrlMod.URL('./.tmt-values-${key}.jsonl', __tmtMetaUrl));
    } else if (__tmtProc && typeof __tmtProc.cwd === 'function' && typeof __tmtProc.getBuiltinModule === 'function') {
      __tmtDest = __tmtProc.getBuiltinModule('node:path').resolve(__tmtProc.cwd(), ${fallbackCollect});
    } else {
      __tmtDest = new URL('./.tmt-values-${key}.jsonl', __tmtMetaUrl);
    }
  } catch (e) {
    if (__tmtProc && typeof __tmtProc.cwd === 'function' && typeof __tmtProc.getBuiltinModule === 'function' && __tmtProc.getBuiltinModule('node:path')) {
      __tmtDest = __tmtProc.getBuiltinModule('node:path').resolve(__tmtProc.cwd(), ${fallbackCollect});
    } else {
      __tmtDest = new URL('./.tmt-values-${key}.jsonl', __tmtMetaUrl);
    }
  }
  (__tmtFiles_${key} || (__tmtFiles_${key} = globalThis.process.getBuiltinModule('node:fs'))).appendFileSync(__tmtDest, JSON.stringify(shown) + '\\n');
  return value;
}
`;
  return text.slice(0, call.start) + `${name}(${call.text})` + text.slice(call.end) + helper;
}

const valuesOf = (run: { collected?: string }): unknown[] =>
  (run.collected ?? '').split('\n').filter(Boolean).map(line => JSON.parse(line) as unknown);
const matcherFor = (formatted: string): string => (formatted.startsWith('[') || formatted.startsWith('{')) ? 'toStrictEqual' : 'toBe';

// A value that a test run makes up afresh (an id, the time) would differ on the next run, and an assertion that
// pins it would fail. These shapes are taken as such even when two runs happen to agree: a UUID, a date with a time
// of day, and a whole number of milliseconds within ten years of now.
const uuidPattern = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const dateTimePattern = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;
const epochWindowMs = 10 * 365 * 24 * 3600 * 1000;
export function looksVolatile(formatted: unknown): boolean {
  if (typeof formatted !== 'string') return false;
  if (uuidPattern.test(formatted) || dateTimePattern.test(formatted)) return true;
  const now = Date.now();
  for (const [digits] of formatted.matchAll(/(?<![\w.])\d{12,13}(?![\w.])/g)) {
    if (Math.abs(Number(digits) - now) <= epochWindowMs) return true;
  }
  return false;
}

function parseFormattedObject(formatted: unknown, tsLib: TsModule): Map<string, string> | null {
  if (typeof formatted !== 'string' || !formatted.startsWith('{') || !formatted.endsWith('}')) return null;
  const wrapped = `(${formatted})`;
  const tree = tsLib.createSourceFile('value.js', wrapped, tsLib.ScriptTarget.Latest, false) as ts.SourceFile & { parseDiagnostics?: unknown[] };
  if (tree.parseDiagnostics?.length || tree.statements.length !== 1 || !tsLib.isExpressionStatement(tree.statements[0])) return null;
  let expr: ts.Node = tree.statements[0].expression;
  while (tsLib.isParenthesizedExpression(expr)) expr = expr.expression;
  if (!tsLib.isObjectLiteralExpression(expr)) return null;
  const entries = new Map<string, string>();
  for (const prop of expr.properties) {
    if (!tsLib.isPropertyAssignment(prop)) return null;
    const name = prop.name;
    let key: string;
    if (tsLib.isIdentifier(name) || tsLib.isStringLiteral(name) || tsLib.isNumericLiteral(name)) key = name.text;
    else return null;
    if (key === '__proto__' || entries.has(key)) return null;
    entries.set(key, wrapped.slice(prop.initializer.getStart(tree), prop.initializer.end));
  }
  return entries;
}

function parseFormattedArray(formatted: unknown, tsLib: TsModule): string[] | null {
  if (typeof formatted !== 'string' || !formatted.startsWith('[') || !formatted.endsWith(']')) return null;
  const wrapped = `(${formatted})`;
  const tree = tsLib.createSourceFile('value.js', wrapped, tsLib.ScriptTarget.Latest, false) as ts.SourceFile & { parseDiagnostics?: unknown[] };
  if (tree.parseDiagnostics?.length || tree.statements.length !== 1 || !tsLib.isExpressionStatement(tree.statements[0])) return null;
  let expr: ts.Node = tree.statements[0].expression;
  while (tsLib.isParenthesizedExpression(expr)) expr = expr.expression;
  if (!tsLib.isArrayLiteralExpression(expr)) return null;
  return expr.elements.map(el => wrapped.slice(el.getStart(tree), el.end));
}

export function narrowSiblingPath(originalText: unknown, editedText: unknown, tsLib: TsModule = loadTypeScript()): { path: (string | number)[]; original: string; edited: string } | null {
  if (typeof originalText === 'string' && typeof editedText === 'string' &&
      originalText.startsWith('[') && editedText.startsWith('[')) {
    const origArr = parseFormattedArray(originalText, tsLib);
    const editArr = parseFormattedArray(editedText, tsLib);
    if (!origArr || !editArr || origArr.length === 0 || origArr.length !== editArr.length) return null;
    const idx = origArr.findIndex((item, i) => item !== editArr[i]);
    if (idx < 0) return null;
    const origEl = origArr[idx];
    const editEl = editArr[idx];
    if (origEl.startsWith('{') && editEl.startsWith('{')) {
      const deeper = narrowSiblingPath(origEl, editEl, tsLib);
      if (deeper) return { path: [idx, ...deeper.path], original: deeper.original, edited: deeper.edited };
      // When multiple keys differ (e.g. swapped objects in a sorted array), pick the first differing primitive key.
      const om = parseFormattedObject(origEl, tsLib);
      const em = parseFormattedObject(editEl, tsLib);
      if (om && em) {
        for (const [k, ov] of om) {
          const ev = em.get(k);
          if (ev !== undefined && ov !== ev && !ov.startsWith('{') && !ov.startsWith('[')) {
            return { path: [idx, k], original: ov, edited: ev };
          }
        }
      }
    }
    if (origEl.startsWith('[') && editEl.startsWith('[')) {
      const deeper = narrowSiblingPath(origEl, editEl, tsLib);
      if (deeper) return { path: [idx, ...deeper.path], original: deeper.original, edited: deeper.edited };
    }
    if (!origEl.startsWith('{') && !origEl.startsWith('[') && originalText.length > 48) {
      return { path: [idx], original: origEl, edited: editEl };
    }
    return null;
  }
  const origMap = parseFormattedObject(originalText, tsLib);
  const editMap = parseFormattedObject(editedText, tsLib);
  if (!origMap || !editMap || origMap.size < 2) return null;
  const keys = new Set([...origMap.keys(), ...editMap.keys()]);
  const diffKeys: string[] = [];
  for (const key of keys) {
    if (!origMap.has(key) || !editMap.has(key) || origMap.get(key) !== editMap.get(key)) diffKeys.push(key);
  }
  if (diffKeys.length !== 1) return null;
  const [key] = diffKeys;
  if (!origMap.has(key) || !editMap.has(key)) return null;
  const origChild = origMap.get(key)!;
  const editChild = editMap.get(key)!;
  if ((origChild.startsWith('{') && editChild.startsWith('{')) || (origChild.startsWith('[') && editChild.startsWith('['))) {
    const deeper = narrowSiblingPath(origChild, editChild, tsLib);
    if (deeper) return { path: [key, ...deeper.path], original: deeper.original, edited: deeper.edited };
  }
  return { path: [key], original: origChild, edited: editChild };
}

function formatTargetPath(base: string, path: (string | number)[], awaited: boolean = false): string {
  const needsParens = path.length > 0 && (awaited || /^\s*await\b/.test(base) || !/^[A-Za-z_$][\w$.[\]()]*$/.test(base.trim()));
  let expr = needsParens ? `(${base})` : base;
  for (const key of path) {
    if (typeof key === 'number') expr += `[${key}]`;
    else expr += /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
  }
  return expr;
}

// Reuses one temporary project copy and one warm Vitest 4/5 child process (`cwd: workspace`, dedicated IPC channel,
// `isolate: true` per run) across all assertion-strength value recordings, terminating the child process group
// cleanly on timeout or exit.
async function withWarmAssertionSession<T>(
  root: string,
  subjectsByFile: Map<string, ScopeSubject>,
  options: AssertionOptions,
  action: (runInSession: (req: SessionRequest) => Promise<SessionOutcome | null>) => Promise<T>,
): Promise<T | null> {
  checkRunnerBeforeCopy(root, 'vitest', options.config);
  return withCopy(root, async (workspace: string, temp: string) => {
    const configArg = options.config ?? '';
    const child = spawn(process.execPath, [sessionWorker, workspace, configArg, ...(options.project ?? options.testProjects ?? [])], {
      cwd: workspace,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      detached: process.platform !== 'win32',
      env: {
        ...process.env,
        ...copyEnvironment(temp),
        VITE_CACHE_DIR: resolve(temp, 'vite-cache'),
        VITEST_FS_MODULE_CACHE: 'false',
        VITEST_FS_MODULE_CACHE_PATH: resolve(temp, 'vitest-fs-cache'),
      },
    });
    const exited = new Promise<void>(resolveExit => child.once('exit', () => resolveExit()));
    const killGroup = () => {
      if (!child.pid) return;
      try {
        // On POSIX always signal the process group even if the group leader already exited, so surviving
        // worker descendants are terminated before `withCopy` deletes `workspace`.
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      } catch { /* group already gone */ }
    };
    const pending = new Map<number, (msg: SessionIpcResponse) => void>();
    let readyResolve: ((ready: boolean) => void) | null = null;
    const readyPromise = new Promise<boolean>(resolveReady => { readyResolve = resolveReady; });
    let broken = false;
    child.on('message', (rawMsg: unknown) => {
      if (!rawMsg || typeof rawMsg !== 'object') return;
      const msg = rawMsg as SessionIpcResponse;
      if ('ready' in msg && readyResolve) {
        const done = readyResolve;
        readyResolve = null;
        done(msg.ready === true);
        return;
      }
      if (msg.id === undefined) return;
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        waiter(msg);
      }
    });
    const failPending = () => {
      broken = true;
      if (readyResolve) { const done = readyResolve; readyResolve = null; done(false); }
      for (const waiter of pending.values()) waiter({ closed: true });
      pending.clear();
    };
    child.once('exit', failPending);
    child.once('disconnect', failPending);
    const timeoutMs = (options.timeout ?? 60) * 1000;
    try {
      let bootTimer: ReturnType<typeof setTimeout> | undefined;
      const ready = await Promise.race([
        readyPromise,
        new Promise<boolean>(resolveTimeout => { bootTimer = setTimeout(() => resolveTimeout(false), Math.min(timeoutMs, 30_000)); }),
      ]);
      clearTimeout(bootTimer);
      if (!ready) return null;
      let nextId = 1;
      const runInSession = async ({ testFile, testSpecs, rewriteContent, collect, trial }: SessionRequest): Promise<SessionOutcome | null> => {
        if (broken || !child.connected) return null;
        const id = nextId++;
        const subject = trial ? subjectsByFile.get(trial.site.location.file) : null;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const response = await new Promise<SessionIpcResponse>(resolveWait => {
          pending.set(id, resolveWait);
          timer = setTimeout(() => {
            pending.delete(id);
            resolveWait({ timedOut: true });
          }, timeoutMs);
          try {
            child.send({
              id, testFile, rewriteContent, collect,
              ...(testSpecs?.length ? { testSpecs } : {}),
              ...(trial && subject ? { trial: { edit: trial.edit, replacement: trial.replacement }, subjectFile: subject.file, subjectDigest: subject.digest } : {}),
            });
          } catch {
            pending.delete(id);
            resolveWait({ closed: true });
          }
        });
        clearTimeout(timer);
        if (response.timedOut) {
          broken = true;
          killGroup();
          await exited;
          return { collected: '' };
        }
        if (response.closed || response.unsupported || response.error) {
          return null;
        }
        return { collected: response.collected ?? '' };
      };
      return await action(runInSession);
    } finally {
      if (child.connected) {
        try { child.send({ close: true }); } catch { /* ignore */ }
      }
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        exited,
        new Promise<void>(resolveWait => { closeTimer = setTimeout(() => { killGroup(); resolveWait(); }, 5_000); }),
      ]);
      clearTimeout(closeTimer);
      killGroup();
      await exited;
    }
  }, { exclude: options['copy-exclude'], include: options['copy-include'] });
}

// The analysis saw an exported function return another value with the edit. The value repeated in the runs without the
// edit, so the call itself makes a test even where no expression of the test shows it.
function suggestFromReturn(gap: AssertionDiagnostic): boolean {
  const { returnValue } = gap;
  if (returnValue?.status !== 'changed' || !returnValue.call || returnValue.original.startsWith('throws ') || looksVolatile(returnValue.original)) return false;
  const { call, original, edited, test } = returnValue;
  const { file, name } = test as { file: string; name: string };
  gap.suggestedTest = `expect(${call}).${original.startsWith('new Date(') ? 'toStrictEqual' : matcherFor(original)}(${original})`;
  gap.strengthens = { kind: 'return', file, test: name, call, original, edited };
  return true;
}

export async function strengthenAssertions(root: string, report: AssertionReport, options: AssertionOptions, run: AssertionRunner = defaultRun as AssertionRunner): Promise<AssertionReport> {
  const runnerFactory = run.sourceTrialsAsync ?? run.sourceTrials ?? (sourceTrialsAsync as AssertionRunner['sourceTrialsAsync'])!;
  const concurrency = options.concurrency ?? Math.max(1, Math.min(8, availableParallelism() - 1));
  const tsLib = loadTypeScript();
  const resolveContext: WeakCallsContext = { root, allowBoundNonLiteral: true, cache: { tsconfigs: new Map(), resolved: new Map(), asts: new Map(), exports: new Map() } };
  const subjectsByFile = new Map<string, ScopeSubject & { digest: string }>();
  const candidates: PreparedAssertionCandidate[] = [];
  const outcomes = new Map<AssertionDiagnostic, UnsuggestedReason | 'suggested'>();
  const finish = (): AssertionReport => {
    for (const [gap, outcome] of outcomes) {
      delete gap.unsuggestedReason;
      if (outcome === 'suggested' || outcome === 'already-suggested') continue;
      if (suggestFromReturn(gap)) outcomes.set(gap, 'suggested');
      else gap.unsuggestedReason = outcome;
    }
    report.assertionSuggestions = summarizeSuggestions(outcomes.values());
    options.onProgress?.(report.assertionSuggestions.summary);
    return report;
  };
  for (const gap of report.diagnostics ?? []) {
    const mutation = gap.mutations?.[0];
    const tests = gap.tests?.length ? gap.tests : gap.reachedTests;
    if (!tests?.length || !mutation || gap.suggestedTest || !gap.location?.file) {
      const confirmedInput = gap.kind === 'INPUT GAP' && !gap.uncertain && !gap.equivalenceHint;
      const reached = gap.reachedBy || gap.observed != null || gap.witness != null || (Array.isArray(gap.observedInputs) && gap.observedInputs.length);
      outcomes.set(gap, gap.suggestedTest ? 'already-suggested' : tests?.length ? 'no-replayable-edit'
        : confirmedInput && (reached || gap.missing) ? 'needs-new-input'
        : reached ? 'unnamed-reaching-tests' : 'no-reaching-test');
      continue;
    }
    let subject = subjectsByFile.get(gap.location.file);
    if (!subject) {
      const input = readFileSync(inside(root, gap.location.file));
      subject = { file: gap.location.file, input, digest: createHash('sha256').update(input).digest('hex'), sites: [] };
      subjectsByFile.set(gap.location.file, subject);
    }
    const trial: AssertionTrial = {
      site: { location: { ...gap.location, file: gap.location.file } },
      edit: mutation.source?.edit ?? mutation.edit,
      replacement: mutation.source?.replacement ?? mutation.replacement,
    };
    const calls: PreparedCallEntry[] = [];
    const endTargets: PreparedEndTargetEntry[] = [];
    const seenCallIds = new Set<string>();
    for (const testFile of [...new Set<string>(tests.map(test => test.file).filter((f): f is string => typeof f === 'string'))].slice(0, 2)) {
      const text = readFileSync(inside(root, testFile), 'utf8');
      const names = tests.filter(test => test.file === testFile).map(test => test.name).filter((n): n is string => typeof n === 'string');
      // A replay that fails may leave external state behind, like any failed trial.
      const testSpecs = options.testSpecs?.filter(spec => inside(root, spec.file) === inside(root, testFile));
      const attempt = hookAfterFailedRunsAsync(runnerFactory(root, [subject], { ...options, concurrency, test: [testFile], testSpecs }) as Parameters<typeof hookAfterFailedRunsAsync>[0], root, options) as AttemptFn;
      for (const call of weakCalls(text, testFile, gap.location.file, names, tsLib, resolveContext)) {
        if (calls.length >= 4) break;
        const id = `${testFile}:${call.start}`;
        if (seenCallIds.has(id)) continue;
        seenCallIds.add(id);
        calls.push({ id, testFile, testSpecs, text, call, attempt });
      }
      if (calls.length < 4) {
        for (const call of weakExpectations(text, testFile, names, tsLib)) {
          if (calls.length >= 4) break;
          const id = `${testFile}:${call.start}`;
          if (seenCallIds.has(id)) continue;
          seenCallIds.add(id);
          calls.push({ id, testFile, testSpecs, text, call, attempt });
        }
      }
      if (endTargets.length < 2) {
        for (const target of testEndTargets(text, testFile, names, tsLib)) {
          if (endTargets.length >= 2) break;
          const id = `end:${testFile}:${target.insertAt}`;
          endTargets.push({ id, testFile, testSpecs, text, target, attempt });
        }
      }
    }
    if (calls.length || endTargets.length) candidates.push({ gap, trial, calls, endTargets });
    // A candidate that no edit run is left for keeps `run-limit`.
    outcomes.set(gap, calls.length || endTargets.length ? 'run-limit' : 'no-comparable-expression');
  }
  if (!candidates.length) return finish();
  options.onProgress?.(`Assertion suggestions: checking ${candidates.length} of ${outcomes.size} finding(s)...`);

  // Runs as they are, shared across findings: the first for each call or end state, and a second one made only
  // before a suggestion is published, to leave out values that change from run to run.
  const originalPromises = new Map<string, Promise<unknown[]>>();
  const confirmPromises = new Map<string, Promise<unknown[]>>();
  const recordOnce = (cache: Map<string, Promise<unknown[]>>, id: string, record: () => Promise<unknown[]>): Promise<unknown[]> => {
    let promise = cache.get(id);
    if (!promise) {
      promise = record();
      cache.set(id, promise);
      promise.catch(() => { if (cache.get(id) === promise) cache.delete(id); });
    }
    return promise;
  };
  let tried = 0;
  // Puts the suggestion on the finding, or gives the reason why there is none.
  const suggestFor = async ({ gap, trial, calls, endTargets }: PreparedAssertionCandidate, sessionRun: ((req: SessionRequest) => Promise<SessionOutcome | null>) | null): Promise<UnsuggestedReason | 'suggested'> => {
    let perGapTried = 0;
    let reason: UnsuggestedReason = 'no-comparable-expression';
    const skip = (next: UnsuggestedReason) => { reason = furthest(reason, next); };
    // Reserve at least one trial slot for Pass 2 end-of-test state inspection when Pass 2 targets exist.
    const pass1Limit = endTargets.length ? 3 : 4;
    for (const { id, testFile, testSpecs, text, call, attempt } of calls) {
      if (tried >= maxEditRuns) return 'run-limit';
      if (perGapTried >= pass1Limit) break;
      const record = async () => {
        const key = randomUUID().replaceAll('-', '');
        const collect = posix.join(posix.dirname(testFile.split(sep).join('/')), `.tmt-values-${key}.jsonl`);
        const rewriteContent = recordingCall(text, call, key, collect);
        const sessionOutcome = sessionRun ? await sessionRun({ testFile, testSpecs, rewriteContent, collect }) : null;
        const outcome = sessionOutcome ?? await attempt({ witness: { rewrite: { file: testFile, content: rewriteContent } }, collect });
        return valuesOf(outcome);
      };
      const original = await recordOnce(originalPromises, id, record);
      if (!original?.length || original.includes(null)) { skip('value-not-recorded'); continue; }
      if (tried >= maxEditRuns) return 'run-limit';
      tried++;
      perGapTried++;
      const key = randomUUID().replaceAll('-', '');
      const collect = posix.join(posix.dirname(testFile.split(sep).join('/')), `.tmt-values-${key}.jsonl`);
      const rewriteContent = recordingCall(text, call, key, collect);
      const sessionOutcome = sessionRun ? await sessionRun({ testFile, testSpecs, rewriteContent, collect, trial }) : null;
      const outcome = sessionOutcome ?? await attempt({ witness: { rewrite: { file: testFile, content: rewriteContent } }, collect, trial });
      const edited = valuesOf(outcome);
      // The first time the call gives another comparable value with the edit. Where the edit keeps a test from making
      // the call, or returns an unformattable value, nothing is suggested.
      // The values are matched by their order, so the call has to be made as often with the edit as without.
      const at = edited.length === original.length
        ? original.findIndex((value, index) => edited[index] !== null && edited[index] !== value)
        : -1;
      if (at === -1) {
        skip(edited.length !== original.length || edited.includes(null) ? 'edited-value-not-comparable' : 'same-value');
        continue;
      }
      // A result the test keeps is compared where it is kept: calling again may give another value.
      // When a multi-key plain object differs along a single sibling field path, narrow the suggestion to that path.
      const narrowed = narrowSiblingPath(original[at], edited[at], tsLib);
      const baseExpr = call.bound ?? call.text;
      const targetExpr = narrowed ? formatTargetPath(baseExpr, narrowed.path, !call.bound && call.awaited) : baseExpr;
      const expectedText = narrowed ? narrowed.original : String(original[at]);
      const editedText = narrowed ? narrowed.edited : edited[at];
      if (looksVolatile(expectedText)) { skip('unstable-value'); continue; }
      const again = await recordOnce(confirmPromises, id, record);
      if (again.length !== original.length || again[at] !== original[at]) { skip('unstable-value'); continue; }
      gap.suggestedTest = `expect(${targetExpr}).${matcherFor(expectedText)}(${expectedText})`;
      gap.strengthens = {
        file: testFile, test: call.test, line: call.line, column: call.column, call: call.text,
        original: expectedText, edited: editedText, ...(narrowed ? { path: narrowed.path } : {}),
      };
      return 'suggested';
    }
    // Pass 2: if no direct call or weak expectation produced a suggestion, compare observable end-of-test local
    // state (Proxy stores, DOM elements, callback variables, event arrays).
    for (const { id, testFile, testSpecs, text, target, attempt } of endTargets) {
      if (tried >= maxEditRuns) return 'run-limit';
      if (perGapTried >= 4) break;
      const record = async () => {
        const key = randomUUID().replaceAll('-', '');
        const collect = posix.join(posix.dirname(testFile.split(sep).join('/')), `.tmt-values-${key}.jsonl`);
        const rewriteContent = recordingTestEndState(text, target, key, collect);
        const sessionOutcome = sessionRun ? await sessionRun({ testFile, testSpecs, rewriteContent, collect }) : null;
        const outcome = sessionOutcome ?? await attempt({ witness: { rewrite: { file: testFile, content: rewriteContent } }, collect });
        return valuesOf(outcome);
      };
      const original = await recordOnce(originalPromises, id, record);
      if (!original?.length) { skip('value-not-recorded'); continue; }
      if (tried >= maxEditRuns) return 'run-limit';
      tried++;
      perGapTried++;
      const key = randomUUID().replaceAll('-', '');
      const collect = posix.join(posix.dirname(testFile.split(sep).join('/')), `.tmt-values-${key}.jsonl`);
      const rewriteContent = recordingTestEndState(text, target, key, collect);
      const sessionOutcome = sessionRun ? await sessionRun({ testFile, testSpecs, rewriteContent, collect, trial }) : null;
      const outcome = sessionOutcome ?? await attempt({ witness: { rewrite: { file: testFile, content: rewriteContent } }, collect, trial });
      const edited = valuesOf(outcome);
      if (edited.length !== original.length) { skip('edited-value-not-comparable'); continue; }
      let diff: EndDiffResult | null = null;
      for (let i = 0; i < original.length; i++) {
        diff = diffEndSnapshots(original[i] as Record<string, ValueSnapshot>, edited[i] as Record<string, ValueSnapshot>, tsLib);
        if (diff) break;
      }
      if (!diff) { skip('same-value'); continue; }
      if (looksVolatile(diff.original)) { skip('unstable-value'); continue; }
      // Any state that differs between two runs as they are is left alone.
      const again = await recordOnce(confirmPromises, id, record);
      if (again.length !== original.length || again.some((snapshot, i) => diffEndSnapshots(original[i] as Record<string, ValueSnapshot>, snapshot as Record<string, ValueSnapshot>, tsLib))) { skip('unstable-value'); continue; }
      gap.suggestedTest = diff.suggestedTest;
      gap.strengthens = {
        kind: 'state', file: testFile, test: target.test, line: target.line, column: target.column,
        expression: diff.expression, original: diff.original, edited: diff.edited,
        ...(diff.path ? { path: diff.path } : {}),
      };
      return 'suggested';
    }
    return reason;
  };
  let evaluated = 0;
  let suggested = 0;
  const evaluateCandidate = async (candidate: PreparedAssertionCandidate, sessionRun: Parameters<typeof suggestFor>[1]) => {
    const outcome = await suggestFor(candidate, sessionRun);
    outcomes.set(candidate.gap, outcome);
    if (outcome === 'suggested') suggested++;
    options.onProgress?.(`Assertion suggestions: ${++evaluated}/${candidates.length} checked (${suggested} suggested)`);
  };

  const useWarmSession = run === defaultRun && options.runner !== 'playwright' && !options['isolated-trials'];
  if (useWarmSession) {
    const completed = await withWarmAssertionSession(root, subjectsByFile, options, async sessionRun => {
      for (const candidate of candidates) {
        if (tried >= maxEditRuns) break;
        await evaluateCandidate(candidate, sessionRun);
      }
      return true;
    });
    if (completed) return finish();
  }

  // Fallback path (custom runner, --isolated-trials, non-Vitest-4, or unit tests): run candidates in deterministic
  // order while parallelizing safe batches whose worst-case cost fits the remaining budget.
  let cursor = 0;
  while (cursor < candidates.length && tried < maxEditRuns) {
    const remaining = maxEditRuns - tried;
    const batch: PreparedAssertionCandidate[] = [];
    let reserved = 0;
    while (cursor < candidates.length && batch.length < concurrency) {
      const worstCase = Math.min(4, candidates[cursor].calls.length + candidates[cursor].endTargets.length);
      if (batch.length > 0 && reserved + worstCase > remaining) break;
      batch.push(candidates[cursor++]);
      reserved += worstCase;
      if (reserved >= remaining) break;
    }
    await inParallel(batch, batch.length, (candidate: PreparedAssertionCandidate) => evaluateCandidate(candidate, null));
  }
  return applyAfterFailedTrialTotals(finish(), options);
}

// The plain source edits are for the runs above and are not part of the report.
export function withoutSourceEdits<T extends AssertionReport>(report: T): T {
  for (const gap of report.diagnostics ?? []) for (const mutation of gap.mutations ?? []) delete mutation.source;
  return report;
}
