import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { sep } from 'node:path';
import type ts from 'typescript';
import type { AnalysisReport, ByteSpan, DiagnosticRecord, MutantRecord, ScopeSubject, TestCaseResult, TrialRunResult } from './types.mjs';
import { hookAfterFailedRuns, hookAfterFailedRunsAsync, sourceTrials, sourceTrialsAsync, trackCopyTime, verdict } from './analysis.mjs';
import { formatInitialEta, runnerFailureReason } from './cli-output.mjs';
import { detectTestSelectionBaselineHints } from './project-config.mjs';
import { inParallel } from './in-parallel.mjs';
import { applyAfterFailedTrialTotals, mergeHookTrials } from './standard-plan.mjs';
import { failedTests } from './vitest-reporter.mjs';
import { selectScope, type SelectScopeOptions } from './scope.mjs';
import { byteOffsets } from './source-text.mjs';
import { loadTypeScript } from './typescript-compiler.mjs';
import { declarationModifier, parseSourceFile, unmaskedText, type ParsedSourceFile } from './typescript-source.mjs';
import { canonicalPath, inside } from './vitest.mjs';

type TsModule = typeof ts;
type SourceFileWithDiagnostics = ts.SourceFile & { parseDiagnostics?: unknown[] };
type NodeWithDeclarationModifier = ts.Node & { [declarationModifier]?: unknown };

interface LogicalExprRecord {
  opKind: number | null;
  terms: string[];
}

interface SubhunkEdit {
  edit: ByteSpan;
  replacement: Buffer;
  line: number;
  lines: [number, number];
  parses: boolean;
  subhunk: string;
}

interface PlannedUndoTrial {
  edit: ByteSpan;
  oldSpan?: ByteSpan;
  replacement: Buffer;
  line: number;
  lines?: [number, number];
  parses: boolean;
  subhunk?: string;
  together?: boolean;
}

interface UndoTrial {
  edit: ByteSpan;
  replacement: string;
  original: string;
  line?: number;
  lines?: [number, number];
  parses: boolean;
  subhunk?: string;
  together?: boolean;
  site: {
    id: string;
    location: {
      file: string;
      line: number;
      column: number;
      start: number;
      end: number;
    };
  };
}

interface FileHunkInfo {
  input: Buffer;
  hunks: PlannedUndoTrial[];
  hasTogether: boolean;
}

interface UndoTestResult {
  id?: string;
  name?: string;
  fullName?: string;
  file?: string;
  status?: string;
  duration?: number;
  project?: unknown;
  [key: string]: unknown;
}

interface UndoRunResult {
  status: string;
  tests?: UndoTestResult[];
  files?: unknown[];
  fileErrors?: Array<{ file?: unknown; message?: unknown }>;
  moduleErrors?: unknown[];
  output?: string;
  plain?: boolean;
  errors?: unknown[];
  stderr?: string;
  stdout?: string;
  durationMs?: number;
  timedOut?: boolean;
  bailed?: boolean;
  interrupted?: boolean;
  attempt?: number | string;
  runnerPid?: number;
  serverPid?: number;
  statusReason?: string;
  [key: string]: unknown;
}

interface UndoOptions extends SelectScopeOptions {
  since?: string;
  runner?: string;
  concurrency?: number;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
  existingBaseline?: UndoRunResult;
  [key: string]: unknown;
}

interface UndoReport {
  timings?: Record<string, number>;
  schemaVersion: number;
  runner: string;
  mutants: MutantRecord[];
  diagnostics: DiagnosticRecord[];
  evaluation: string;
  since: string;
  changesSince?: string;
  baseline?: Record<string, unknown>;
  trials?: Record<string, unknown>;
  [key: string]: unknown;
}

interface UndoRunner {
  sourceTrials?: (root: string, subjects: ScopeSubject[], options: UndoOptions) => (request?: Record<string, unknown>) => UndoRunResult;
  sourceTrialsAsync?: (root: string, subjects: ScopeSubject[], options: UndoOptions) => (request?: Record<string, unknown>) => Promise<UndoRunResult>;
}

// With `--since REV`, the code as it was is an edit too: each change is put back alone and the suite runs
// against it. When every test passes, no test tells the change from what was there before.
export const undoneRule = 'change-undone/v1';

const sha = (source: string | Buffer): string => createHash('sha256').update(source).digest('hex');

function git(root: string, args: string[]): Buffer {
  return execFileSync('git', ['--literal-pathspecs', '-C', root, ...args], { maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

function lineStarts(bytes: Buffer): number[] {
  const starts = [0];
  for (let at = bytes.indexOf(10); at !== -1; at = bytes.indexOf(10, at + 1)) starts.push(at + 1);
  // A last line without a line end still ends the file.
  if (starts.at(-1) !== bytes.length) starts.push(bytes.length);
  return starts;
}

export interface UndoEdit {
  edit: [number, number];
  oldSpan: [number, number];
  replacement: Buffer;
  line: number;
  lines: [number, number];
}

// The changes between two versions of one file, from the headers of a patch without context. Each gives the bytes
// of the current file to replace and the bytes they replaced.
export function undoEdits(patch: string, old: Buffer, current: Buffer): UndoEdit[] {
  const oldStarts = lineStarts(old);
  const newStarts = lineStarts(current);
  const at = (starts: number[], line: number, length: number): number => starts[Math.min(line - 1, starts.length - 1)] ?? length;
  const edits: UndoEdit[] = [];
  for (const [, oldStart, oldCount = '1', newStart, newCount = '1'] of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const [a, b, c, d] = [oldStart, oldCount, newStart, newCount].map(Number);
    // A hunk that only removes lines names the line before them on the other side.
    const from = d ? at(newStarts, c, current.length) : at(newStarts, c + 1, current.length);
    const to = d ? at(newStarts, c + d, current.length) : from;
    const oldFrom = b ? at(oldStarts, a, old.length) : at(oldStarts, a, old.length);
    const oldTo = b ? at(oldStarts, a + b, old.length) : oldFrom;
    const before = b ? old.subarray(oldFrom, oldTo) : Buffer.alloc(0);
    // Lines put back after a last line that has no line end must not join it.
    const joins = !d && from === current.length && current.length && current.at(-1) !== 10;
    edits.push({ edit: [from, to], oldSpan: [oldFrom, oldTo], replacement: joins ? Buffer.concat([Buffer.from('\n'), before]) : before,
      line: d ? c : Math.min(c + 1, Math.max(1, newStarts.length - 1)), lines: [c, d ? c + d - 1 : c + 1] });
  }
  return edits;
}

const apply = (current: Buffer, { edit, replacement }: { edit: [number, number]; replacement: Buffer }): Buffer => Buffer.concat([current.subarray(0, edit[0]), replacement, current.subarray(edit[1])]);

// The code of a source text: its syntax tree with every token as the parser read it, without comments and
// spacing. A line end that ends a statement changes the tree, a space in a regular expression or a template
// changes a token, and text between tags counts as JSX reads it, without the indentation of its lines.
// `readAs` gives the node to read in place of another, or null to leave it out.
function code(tsLib: TsModule, file: string, text: string, readAs: (node: ts.Node) => ts.Node | null = node => node): string {
  const tree = parseSourceFile(tsLib, file, text, false) as ts.SourceFile;
  const parts: Array<string | number> = [];
  (function walk(node: ts.Node) {
    if (node.kind >= tsLib.SyntaxKind.FirstJSDocNode && node.kind <= tsLib.SyntaxKind.LastJSDocNode) return;
    const written = node.getChildren(tree);
    const children = written.flatMap(child => readAs(child) ?? []);
    if (node.kind === tsLib.SyntaxKind.JsxText) {
      const lines: string[] = (node as ts.JsxText).text.split(/\r\n|[\n\r]/);
      // Only spaces and tabs are indentation to every JSX transform; a no-break space is text.
      const read = lines.map((line, index) => (index ? line.replace(/^[ \t]+/, '') : line)).map((line, index) =>
        (index < lines.length - 1 ? line.replace(/[ \t]+$/, '') : line)).filter((line, index) => line || lines.length === 1 && !index).join(' ');
      // Only spacing with a line end in it: JSX leaves such text out, so tags on lines of their own are no change.
      if (read || lines.length === 1) parts.push(node.kind, JSON.stringify(read));
      return;
    }
    parts.push(node.kind);
    const declMod = (node as NodeWithDeclarationModifier)[declarationModifier];
    if (declMod) parts.push(JSON.stringify(declMod));
    // A list with everything left out reads like an empty one.
    if (!children.length) parts.push(JSON.stringify(written.length ? '' : text.slice(node.getStart(tree), node.end)));
    else {
      parts.push('(');
      for (const child of children) walk(child);
      parts.push(')');
    }
  })(tree);
  return parts.join(' ');
}

const typeScriptFile = /\.[cm]?tsx?$/i;
const declarationFile = /\.d\.(?:[^./\\]+\.)?[cm]?ts$/i;

// The code a TypeScript source runs as: the same signature as `code`, of the JavaScript left without its types.
// Null when the text does not parse as it stands, and its own code then decides.
function runtimeCode(tsLib: TsModule, file: string, text: string): string | null {
  const tree = parseSourceFile(tsLib, file, text, false) as ParsedSourceFile;
  if (tree.parseDiagnostics.length || unmaskedText(tree) !== tree.text) return null;
  if (declarationFile.test(file)) return '';
  const emit = (options: ts.CompilerOptions = {}) => tsLib.transpileModule(text, { fileName: file, compilerOptions: {
    // Newest syntax and the module forms as written, so that types are all that goes. An import is kept unless it
    // says `type`: whether an unused one stays depends on the project.
    target: tsLib.ScriptTarget.ESNext, module: tsLib.ModuleKind.Preserve, moduleDetection: tsLib.ModuleDetectionKind.Force,
    verbatimModuleSyntax: true, jsx: tsLib.JsxEmit.Preserve, ...options,
  } }).outputText;
  // `(await f()) as T` leaves its parentheses behind. The tree already holds what they group, except where they end
  // an optional chain, keep a string from being a directive, or keep a function from taking the name it is assigned to.
  const ungrouped = (node: ts.Node): ts.Node => {
    let inner = node;
    while (tsLib.isParenthesizedExpression(inner)) inner = inner.expression;
    return tsLib.isOptionalChain(inner) || tsLib.isStringLiteral(inner) || tsLib.isIdentifier(inner) ? node : inner;
  };
  // `name: Type;` in a class stays in the output as `name;`. Whether it defines a property depends on the project
  // (`useDefineForClassFields`), so it counts as code. `declare name: Type;` leaves nothing.
  const read = (output: string) => code(tsLib, 'output.jsx', output, ungrouped);
  const plain = read(emit());
  // Legacy decorators can write the types beside them into the program. This emit alone would not do: it drops
  // decorators where only the standard ones are allowed.
  return text.includes('@') ? plain + '\n' + read(emit({ experimentalDecorators: true, emitDecoratorMetadata: true })) : plain;
}

const parses = (tsLib: TsModule, file: string, text: string): boolean =>
  ((parseSourceFile(tsLib, file, text, false) as SourceFileWithDiagnostics).parseDiagnostics?.length ?? 0) === 0;

function nodeSignature(tsLib: TsModule, tree: ts.SourceFile, text: string, node: ts.Node): string {
  const parts: Array<string | number> = [];
  (function walk(inner: ts.Node) {
    if (inner.kind >= tsLib.SyntaxKind.FirstJSDocNode && inner.kind <= tsLib.SyntaxKind.LastJSDocNode) return;
    const children = inner.getChildren(tree);
    parts.push(inner.kind);
    if (!children.length) parts.push(JSON.stringify(text.slice(inner.getStart(tree), inner.end)));
    else {
      parts.push('(');
      for (const child of children) walk(child);
      parts.push(')');
    }
  })(node);
  return parts.join(' ');
}

function isObjectAssignmentTarget(tsLib: TsModule, node: ts.Node): boolean {
  let child: ts.Node = node;
  let parent: ts.Node | undefined = child.parent;
  while (parent && tsLib.isParenthesizedExpression(parent)) {
    child = parent;
    parent = parent.parent;
  }
  if (!parent) return false;
  if (tsLib.isBinaryExpression(parent) && parent.left === child &&
      parent.operatorToken.kind >= tsLib.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= tsLib.SyntaxKind.LastAssignment) return true;
  if ((tsLib.isForOfStatement(parent) || tsLib.isForInStatement(parent)) && parent.initializer === child) return true;
  if (tsLib.isArrayLiteralExpression(parent) || tsLib.isSpreadElement(parent)) return isObjectAssignmentTarget(tsLib, parent);
  if (tsLib.isPropertyAssignment(parent) || tsLib.isShorthandPropertyAssignment(parent) || tsLib.isSpreadAssignment(parent)) {
    return isObjectAssignmentTarget(tsLib, parent.parent);
  }
  return false;
}

function flattenLogical(tsLib: TsModule, node: ts.Node, kind: number, out: ts.Node[] = []): ts.Node[] {
  if (tsLib.isBinaryExpression(node) && node.operatorToken.kind === kind) {
    flattenLogical(tsLib, node.left, kind, out);
    flattenLogical(tsLib, node.right, kind, out);
  } else {
    out.push(node);
  }
  return out;
}

function enclosingKey(tsLib: TsModule, node: ts.Node): string {
  const parts: string[] = [];
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if ((tsLib.isFunctionDeclaration(cur) || tsLib.isMethodDeclaration(cur) || tsLib.isClassDeclaration(cur)) && cur.name && tsLib.isIdentifier(cur.name)) {
      parts.push(cur.name.text);
    } else if (tsLib.isVariableDeclaration(cur) && tsLib.isIdentifier(cur.name)) {
      parts.push(cur.name.text);
    } else if (tsLib.isPropertyAssignment(cur) && tsLib.isIdentifier(cur.name)) {
      parts.push(cur.name.text);
    }
  }
  return parts.join('.');
}

function oldStructuresInSpan(
  tsLib: TsModule,
  oldTree: ts.SourceFile | null,
  oldText: string,
  oldBytes: ArrayLike<number> | null,
  span: ByteSpan | undefined,
): { logicalExpressions: Map<string, LogicalExprRecord[]>; objectLiterals: Map<string, Set<string>[]> } {
  const logicalExpressions = new Map<string, LogicalExprRecord[]>();
  const objectLiterals = new Map<string, Set<string>[]>();
  if (!oldTree || !oldBytes || !span || span[0] === span[1]) return { logicalExpressions, objectLiterals };
  const [from, to] = span;
  const overlaps = (node: ts.Node) => oldBytes[node.getStart(oldTree)] < to && oldBytes[node.end] > from;
  const pushTo = <T,>(map: Map<string, T[]>, key: string, value: T) => {
    let list = map.get(key);
    if (!list) map.set(key, list = []);
    list.push(value);
  };
  (function visit(node: ts.Node) {
    if (!overlaps(node)) return;
    if (tsLib.isBinaryExpression(node) && (node.operatorToken.kind === tsLib.SyntaxKind.AmpersandAmpersandToken ||
        node.operatorToken.kind === tsLib.SyntaxKind.BarBarToken)) {
      const opKind = node.operatorToken.kind;
      if (!tsLib.isBinaryExpression(node.parent) || node.parent.operatorToken.kind !== opKind) {
        pushTo(logicalExpressions, enclosingKey(tsLib, node), { opKind, terms: flattenLogical(tsLib, node, opKind).map(t => nodeSignature(tsLib, oldTree, oldText, t)) });
      }
    } else if (tsLib.isObjectLiteralExpression(node) && !isObjectAssignmentTarget(tsLib, node)) {
      const keys = new Set<string>();
      for (const prop of node.properties) {
        if (tsLib.isPropertyAssignment(prop) || tsLib.isShorthandPropertyAssignment(prop)) {
          const name = prop.name;
          if (tsLib.isIdentifier(name) || tsLib.isStringLiteral(name) || tsLib.isNumericLiteral(name)) keys.add(name.text);
        }
      }
      pushTo(objectLiterals, enclosingKey(tsLib, node), keys);
    } else {
      const parent = node.parent;
      const isValueExpr = parent && (
        (tsLib.isArrowFunction(parent) && parent.body === node) ||
        (tsLib.isReturnStatement(parent) && parent.expression === node) ||
        ((tsLib.isIfStatement(parent) || tsLib.isWhileStatement(parent) || tsLib.isDoStatement(parent)) && parent.expression === node) ||
        (tsLib.isConditionalExpression(parent) && parent.condition === node) ||
        (tsLib.isVariableDeclaration(parent) && parent.initializer === node) ||
        (tsLib.isPropertyAssignment(parent) && parent.initializer === node)
      );
      if (isValueExpr && tsLib.isExpression(node) && !tsLib.isFunctionLike(node) && !tsLib.isObjectLiteralExpression(node)) {
        pushTo(logicalExpressions, enclosingKey(tsLib, node), { opKind: null, terms: [nodeSignature(tsLib, oldTree, oldText, node)] });
      }
    }
    tsLib.forEachChild(node, visit);
  })(oldTree);
  return { logicalExpressions, objectLiterals };
}

function multisetAddedIndices(oldTerms: string[], newTermSigs: string[]): number[] | null {
  const remaining = new Map<string, number>();
  for (const sig of oldTerms) remaining.set(sig, (remaining.get(sig) ?? 0) + 1);
  const added: number[] = [];
  for (let i = 0; i < newTermSigs.length; i++) {
    const count = remaining.get(newTermSigs[i]) ?? 0;
    if (count > 0) remaining.set(newTermSigs[i], count - 1);
    else added.push(i);
  }
  for (const count of remaining.values()) if (count > 0) return null;
  return added;
}

function commaTokensOfObject(tsLib: TsModule, tree: ts.SourceFile, objNode: ts.ObjectLiteralExpression): ts.Node[] {
  const syntaxList = objNode.getChildren(tree).find(child => child.kind === tsLib.SyntaxKind.SyntaxList);
  if (!syntaxList) return [];
  return syntaxList.getChildren(tree).filter(child => child.kind === tsLib.SyntaxKind.CommaToken);
}

function needsSeparatorSpace(beforeChar: string | undefined, afterChar: string | undefined): boolean {
  if (!beforeChar || !afterChar) return false;
  if (/[\p{ID_Continue}$]/u.test(beforeChar) && /[\p{ID_Continue}$\\]/u.test(afterChar)) return true;
  if ((beforeChar === '+' && afterChar === '+') || (beforeChar === '-' && afterChar === '-')) return true;
  if (beforeChar === '/' && (afterChar === '/' || afterChar === '*')) return true;
  return false;
}

function subhunkEdits(
  tsLib: TsModule,
  file: string,
  current: Buffer,
  text: string,
  tree: ts.SourceFile,
  curBytes: ArrayLike<number>,
  oldTree: ts.SourceFile | null,
  oldText: string,
  oldBytes: ArrayLike<number> | null,
  change: UndoEdit,
  now: string,
  wholeCode: string,
  selected: (line: number) => boolean,
  seenCodes: Set<string>,
): SubhunkEdit[] {
  const [from, to] = change.edit;
  if (from === to) return [];
  const hasOld = Boolean(change.oldSpan && change.oldSpan[0] !== change.oldSpan[1]);
  const { logicalExpressions: oldLogicals, objectLiterals: oldObjects } = oldStructuresInSpan(tsLib, oldTree, oldText, oldBytes, change.oldSpan);
  const overlaps = (node: ts.Node) => curBytes[node.getStart(tree)] < to && curBytes[node.end] > from;
  // A pure addition only adds what lies wholly in its lines: a term or property it merely reaches into was there before.
  const added = (node: ts.Node) => curBytes[node.getStart(tree)] >= from && curBytes[node.end] <= to;
  const results: SubhunkEdit[] = [];
  const tryEmit = (delStartChar: number, delEndChar: number, kind: string, anchorNode: ts.Node) => {
    const startLine = tree.getLineAndCharacterOfPosition(anchorNode.getStart(tree)).line + 1;
    const endLine = tree.getLineAndCharacterOfPosition(anchorNode.end).line + 1;
    let inScope = false;
    for (let line = startLine; line <= endLine && !inScope; line++) inScope = selected(line);
    if (!inScope) return;
    const edit: ByteSpan = [curBytes[delStartChar], curBytes[delEndChar]];
    const sepSpace = needsSeparatorSpace(text[delStartChar - 1], text[delEndChar]);
    const replacement = sepSpace ? Buffer.from(' ') : Buffer.alloc(0);
    const undone = apply(current, { edit, replacement }).toString();
    if (!parses(tsLib, file, undone)) return;
    const undoneCode = code(tsLib, file, undone);
    if (undoneCode === now || undoneCode === wholeCode || seenCodes.has(undoneCode)) return;
    seenCodes.add(undoneCode);
    results.push({ edit, replacement, line: startLine, lines: [startLine, endLine], parses: true, subhunk: kind });
  };
  (function visit(node: ts.Node) {
    if (!overlaps(node)) return;
    if (tsLib.isBinaryExpression(node) && (node.operatorToken.kind === tsLib.SyntaxKind.AmpersandAmpersandToken ||
        node.operatorToken.kind === tsLib.SyntaxKind.BarBarToken)) {
      const opKind = node.operatorToken.kind;
      if (!tsLib.isBinaryExpression(node.parent) || node.parent.operatorToken.kind !== opKind) {
        const terms = flattenLogical(tsLib, node, opKind);
        if (terms.length >= 2) {
          const termSigs = terms.map(t => nodeSignature(tsLib, tree, text, t));
          const scopedOld = oldLogicals.get(enclosingKey(tsLib, node)) ?? [];
          let addedIndices: number[] | null = null;
          if (!hasOld) {
            addedIndices = terms.flatMap((term, idx) => (added(term) ? [idx] : []));
          } else if (scopedOld.length === 1) {
            const oldExpr = scopedOld[0];
            if (oldExpr.opKind === null || oldExpr.opKind === opKind) {
              const diff = multisetAddedIndices(oldExpr.terms, termSigs);
              if (diff && diff.length > 0) addedIndices = diff;
            }
          }
          if (addedIndices) {
            for (const i of addedIndices) {
              const term = terms[i];
              if (!overlaps(term)) continue;
              const delStart = i === 0 ? term.getStart(tree) : terms[i - 1].end;
              const delEnd = i === 0 ? terms[1].getStart(tree) : term.end;
              tryEmit(delStart, delEnd, 'logical-term', term);
            }
          }
        }
      }
    } else if (tsLib.isObjectLiteralExpression(node) && !isObjectAssignmentTarget(tsLib, node)) {
      const scopedOldObjs = oldObjects.get(enclosingKey(tsLib, node)) ?? [];
      // Only decompose added properties when we can match against at most one old object literal in the same scope
      // (avoiding cross-object shadowing) or when the hunk is a pure addition.
      if (!hasOld || scopedOldObjs.length === 1) {
        const oldKeys = hasOld ? scopedOldObjs[0] : new Set<string>();
        const props = node.properties;
        const commas = commaTokensOfObject(tsLib, tree, node);
        for (let i = 0; i < props.length; i++) {
          const prop = props[i];
          if ((!tsLib.isPropertyAssignment(prop) && !tsLib.isShorthandPropertyAssignment(prop)) || !overlaps(prop)) continue;
          if (!hasOld && !added(prop)) continue;
          const name = prop.name;
          if (!tsLib.isIdentifier(name) && !tsLib.isStringLiteral(name) && !tsLib.isNumericLiteral(name)) continue;
          if (oldKeys.has(name.text)) continue;
          const propStart = prop.getStart(tree);
          const afterLimit = i + 1 < props.length ? props[i + 1].getStart(tree) : node.end - 1;
          const trailingComma = commas.find(c => c.getStart(tree) >= prop.end && c.end <= afterLimit);
          if (trailingComma) {
            tryEmit(propStart, trailingComma.end, 'object-property', prop);
          } else if (i > 0) {
            const prevEnd = props[i - 1].end;
            const prevComma = commas.find(c => c.getStart(tree) >= prevEnd && c.end <= propStart);
            if (prevComma) tryEmit(prevComma.getStart(tree), prop.end, 'object-property', prop);
          } else {
            tryEmit(propStart, prop.end, 'object-property', prop);
          }
        }
      }
    }
    tsLib.forEachChild(node, visit);
  })(tree);
  return results;
}

// The trials for one file: every change in scope that changes what runs, put back alone, plus AST sub-hunks for
// added `&&`/`||` terms and added object properties, and all hunks together where one does not parse alone.
export function planUndo(file: string, old: Buffer, current: Buffer, patch: string, selected: (line: number) => boolean = () => true, tsLib: TsModule = loadTypeScript()): PlannedUndoTrial[] {
  const text = current.toString();
  const now = code(tsLib, file, text);
  const tree = parseSourceFile(tsLib, file, text) as SourceFileWithDiagnostics;
  const sound = (tree.parseDiagnostics?.length ?? 0) === 0;
  const oldText = old.toString();
  const oldTree = sound ? parseSourceFile(tsLib, file, oldText) as SourceFileWithDiagnostics : null;
  const oldSound = Boolean(oldTree && (oldTree.parseDiagnostics?.length ?? 0) === 0);
  const curBytes = sound ? byteOffsets(text) : null;
  const oldBytes = oldSound ? byteOffsets(oldText) : null;
  const trials: PlannedUndoTrial[] = [];
  const seenCodes = new Set<string>();
  let runtimeNow: string | null | undefined;
  // No test can tell apart two sources that differ in their types alone.
  const typesOnly = (undone: string): boolean => {
    if (!typeScriptFile.test(file)) return false;
    if (runtimeNow === undefined) runtimeNow = runtimeCode(tsLib, file, text);
    return runtimeNow !== null && runtimeCode(tsLib, file, undone) === runtimeNow;
  };
  const codeChanges: UndoEdit[] = [];
  for (const change of undoEdits(patch, old, current)) {
    let inScope = false;
    for (let line = change.lines[0]; line <= change.lines[1] && !inScope; line++) inScope = selected(line);
    if (!inScope) continue;
    const undone = apply(current, change).toString();
    const wholeCode = code(tsLib, file, undone);
    if (wholeCode === now) continue;
    codeChanges.push(change);
    if (typesOnly(undone)) continue;
    seenCodes.add(wholeCode);
    trials.push({ ...change, parses: !sound || parses(tsLib, file, undone) });
    if (sound && curBytes) {
      trials.push(...subhunkEdits(tsLib, file, current, text, tree, curBytes, oldSound ? oldTree : null, oldText, oldBytes, change, now, wholeCode, selected, seenCodes));
    }
  }
  // A change that does not parse alone may need any of the others, also one of types.
  if (codeChanges.length > 1 && trials.some(trial => !trial.parses)) {
    const all = [...codeChanges].sort((a, b) => b.edit[0] - a.edit[0]).reduce(apply, current);
    // The pieces of one change of types.
    if (typesOnly(all.toString())) return trials.filter(trial => trial.parses);
    trials.push({ edit: [0, current.length], replacement: all, line: codeChanges[0].line, together: true, parses: !sound || parses(tsLib, file, all.toString()) });
  }
  return trials;
}

function locate(current: Buffer, offset: number): { line: number; column: number } {
  const before = current.subarray(0, offset);
  let line = 1;
  let start = 0;
  for (let at = before.indexOf(10); at !== -1; at = before.indexOf(10, at + 1)) (line++, start = at + 1);
  return { line, column: before.subarray(start).toString().length + 1 };
}

function prepareUndoPlan(project: string, files: string[], options: UndoOptions): { root: string; revision: string; subjects: ScopeSubject[]; trials: UndoTrial[]; fileHunks: Map<string, FileHunkInfo> } {
  const root = canonicalPath(project);
  if (options.since === undefined) throw new Error('--undo-changes requires --since REV');
  let revision: string;
  try {
    revision = git(root, ['rev-parse', '--verify', '--end-of-options', options.since + '^{commit}']).toString().trim();
  } catch {
    throw new Error(`Cannot resolve Git revision: ${options.since}`);
  }
  const fromGit = (path: string) => sep === '/' ? path : path.replaceAll('/', sep);
  const changed = new Set(git(root, ['diff', '--name-only', '-z', '--relative', '--no-ext-diff', '--no-renames', revision, '--']).toString().split('\0').map(fromGit));
  const subjects: ScopeSubject[] = [];
  const trials: UndoTrial[] = [];
  const fileHunks = new Map<string, FileHunkInfo>();
  for (const { file, selected } of selectScope(root, files, { runner: options.runner, config: options.config, lines: options.lines, 'copy-exclude': options['copy-exclude'], 'copy-include': options['copy-include'], exclude: options.exclude, emptyScope: options.emptyScope })) {
    if (!changed.has(file)) continue;
    const pathspec = sep === '/' ? file : file.replaceAll(sep, '/');
    let old: Buffer;
    try {
      // As a checkout of the revision would write it: with the line ends the attributes of the path ask for.
      old = git(root, ['cat-file', '--filters', `${revision}:./${pathspec}`]);
    } catch {
      // The file is new since the revision: there is nothing to put back.
      continue;
    }
    const input = readFileSync(inside(root, file));
    const patch = git(root, ['diff', '--text', '--relative', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--unified=0', revision, '--', pathspec]).toString('latin1');
    const planned = planUndo(file, old, input, patch, selected);
    if (!planned.length) continue;
    subjects.push({ file, input, digest: sha(input), sites: [] });
    const singleHunks = planned.filter(trial => !trial.together && !trial.subhunk);
    fileHunks.set(file, { input, hunks: singleHunks, hasTogether: planned.some(trial => trial.together) });
    for (const trial of planned) {
      const location = { file, ...locate(input, trial.edit[0]), start: trial.edit[0], end: trial.edit[1] };
      trials.push({ ...trial, site: { id: sha(JSON.stringify([file, undoneRule, trial.edit, sha(trial.replacement)])).slice(0, 16), location },
        replacement: trial.replacement.toString(), original: input.subarray(trial.edit[0], trial.edit[1]).toString() });
    }
  }
  return { root, revision, subjects, trials, fileHunks };
}

function addedLinesSnippet(original: unknown, replacement: unknown): string | undefined {
  const origLines = String(original ?? '').split('\n').map(l => l.trim()).filter(Boolean);
  if (!origLines.length) return undefined;
  if (origLines.length === 1) return origLines[0];
  const replSet = new Set(String(replacement ?? '').split('\n').map(l => l.trim()).filter(Boolean));
  const diffLines = origLines.filter(l => !replSet.has(l));
  if (!diffLines.length) return undefined;
  // Prefer a semantically new line (not just a modified line with trailing `&&`/`||`) when present.
  const pureNew = diffLines.filter(l => ![...replSet].some(r => l.startsWith(r)));
  return (pureNew[0] ?? diffLines[0]);
}

function classifyUndoOutcome(
  trial: UndoTrial,
  result: UndoRunResult | null,
  baseline: UndoRunResult,
  options: UndoOptions,
  revision: string,
): { mutant: MutantRecord; unloadable: boolean; diagnostic: DiagnosticRecord | null; incomplete: boolean } {
  const snippet = addedLinesSnippet(trial.original, trial.replacement);
  const addedOnly = Boolean(trial.subhunk || String(trial.replacement ?? '').trim() === '');
  const mutant = { id: trial.site.id, site: trial.site.id, location: trial.site.location, rule: undoneRule, original: trial.original, edit: trial.edit,
    replacement: trial.replacement, since: revision, ...(trial.together ? { together: true } : {}),
    ...(trial.subhunk ? { subhunk: trial.subhunk } : {}),
    ...(snippet ? { snippet } : {}),
    ...(addedOnly ? { addedOnly: true } : {}) };
  if (!trial.parses) {
    return { mutant: { ...mutant, status: 'unsupported', statusReason: 'Put back alone, this change does not parse' }, unloadable: false, diagnostic: null, incomplete: false };
  }
  const runResult = result ?? { status: 'error' };
  // Only genuine module load failures (not post-load unhandled rejections or suite hook errors) count as `load_error`.
  // Rather than falsely reporting an unloadable single hunk as killed by tests, report `load_error` and fall back to
  // reverting all in-scope hunks of the file together when multiple hunks exist.
  const loadErrors = Array.isArray(runResult.moduleErrors)
    ? runResult.moduleErrors
    : ((runResult.errors?.length ?? 0) > 0 && Array.isArray(runResult.tests) && runResult.tests.length < (baseline.tests?.length ?? 0) ? runResult.errors ?? [] : []);
  const unloadable = options.runner !== 'playwright' && options.runner !== 'e2e' && runResult.status === 'error' && loadErrors.length > 0 && Array.isArray(runResult.tests);
  const status = unloadable ? 'load_error' : verdict(runResult, baseline);
  const failure = status === 'error' || status === 'timeout'
    ? runnerFailureReason(runResult)
    : undefined;
  const entry: MutantRecord = { ...mutant, status, evidence: 'reexecuted',
    ...(result?.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
    ...(failure ? { statusReason: failure.slice(0, 300) } : {}),
    ...(unloadable ? { statusReason: 'The suite did not load: ' + String(loadErrors[0]).split('\n')[0] } : {}),
    ...(status === 'killed' ? { tests: (runResult.tests ?? []).filter(test => test.status === 'failed').map(({ id, project, file, name }) => ({ id, project, file, name })) } : {}) };
  const diagnostic: DiagnosticRecord | null = status === 'survived'
    ? { kind: 'UNTESTED CHANGE', site: trial.site.id, location: trial.site.location, rule: undoneRule, since: revision,
      ...(trial.together ? { together: true } : {}), ...(trial.subhunk ? { subhunk: trial.subhunk } : {}),
      ...(snippet ? { snippet } : {}), ...(addedOnly ? { addedOnly: true } : {}),
      mutations: [{ rule: undoneRule, edit: trial.edit, replacement: trial.replacement, evidence: 'reexecuted' }] }
    : null;
  return { mutant: entry, unloadable, diagnostic, incomplete: status === 'error' };
}

function buildTogetherTrials(needsTogether: Set<string>, fileHunks: Map<string, FileHunkInfo>): UndoTrial[] {
  if (!needsTogether.size) return [];
  const tsLib = loadTypeScript();
  const extra: UndoTrial[] = [];
  for (const file of needsTogether) {
    const info = fileHunks.get(file);
    if (!info || info.hasTogether || info.hunks.length < 2) continue;
    const all = [...info.hunks].sort((a, b) => b.edit[0] - a.edit[0]).reduce(apply, info.input);
    const edit: ByteSpan = [0, info.input.length];
    const location = { file, ...locate(info.input, info.hunks[0].edit[0]), start: edit[0], end: edit[1] };
    extra.push({
      edit, replacement: all.toString(), original: info.input.toString(), together: true,
      parses: !parses(tsLib, file, info.input.toString()) || parses(tsLib, file, all.toString()),
      site: { id: sha(JSON.stringify([file, undoneRule, edit, sha(all)])).slice(0, 16), location },
    });
  }
  return extra;
}

const reusableBaseline = ({ existingBaseline }: UndoOptions): UndoRunResult | undefined =>
  (existingBaseline?.plain === true && existingBaseline.status === 'passed' && Array.isArray(existingBaseline.tests) ? existingBaseline : undefined);

function baselineTestCount(baseline: UndoRunResult, runner: string) {
  const tests = baseline.tests ?? [];
  return runner === 'e2e' ? tests.filter(test => test.status !== 'skipped').length : tests.length;
}

// A file the suite runs as a test is not the program: its assertions stay as they are in every trial. A `node:test`
// test names the module that registered it as its `file`, which can be a helper, and the file that ran as `testFile`.
function testFilesOf(baseline: UndoRunResult): (file: string) => boolean {
  const normalize = (path: unknown) => String(path ?? '').replaceAll('\\', '/');
  const files = new Set((baseline.tests ?? []).map(entry => normalize((entry as { testFile?: string }).testFile ?? entry.file)));
  return file => files.has(normalize(file));
}

// Announces a group of trials and returns what to call when one of them has its result.
function trialProgress(label: string, trials: UndoTrial[], options: UndoOptions, baselineMs = NaN, concurrency = 1): () => void {
  const total = trials.filter(trial => trial.parses).length;
  if (!total) return () => {};
  options.onProgress?.(`${label}: running ${total} trial(s)${formatInitialEta(baselineMs, total, concurrency)}...`);
  const started = Date.now();
  let completed = 0;
  return () => options.onProgress?.(`${label}: ${++completed}/${total} completed (${((Date.now() - started) / 1000).toFixed(1)}s elapsed)`);
}
const baselineProgress = 'Running baseline tests for undone changes...';
const undoLabel = 'Undone changes';
const togetherLabel = 'Undone changes (whole files)';

export function analyzeUndoneChanges(project: string, files: string[], options: UndoOptions, run: UndoRunner = { sourceTrials: sourceTrials as NonNullable<UndoRunner['sourceTrials']> }): UndoReport {
  const { root, revision, subjects, trials, fileHunks } = prepareUndoPlan(project, files, options);
  const report: UndoReport = { schemaVersion: 1, runner: options.runner ?? 'vitest', mutants: [], diagnostics: [], evaluation: 'no_sites', since: revision };
  if (!trials.length) return report;
  // A revert that fails may leave external state behind, like any failed trial.
  const factory = run.sourceTrials ?? (sourceTrials as NonNullable<UndoRunner['sourceTrials']>);
  const attempt = hookAfterFailedRuns(factory(root, subjects, { ...options, onCopy: trackCopyTime(report) }) as Parameters<typeof hookAfterFailedRuns>[0], root, options);
  const reused = reusableBaseline(options);
  if (!reused) options.onProgress?.(baselineProgress);
  const baselineStarted = Date.now();
  const baseline: UndoRunResult = reused ?? (attempt({ isBaseline: true }) as UndoRunResult);
  const baselineMs = reused ? undefined : Date.now() - baselineStarted;
  if (baseline.status !== 'passed') {
    const failed = failedTests(baseline);
    const baselineReport = {
      status: baseline.status,
      tests: baselineTestCount(baseline, report.runner),
      ...(baseline.statusReason ? { statusReason: baseline.statusReason } : {}),
      ...(baseline.files?.length ? { files: baseline.files } : {}),
      ...(baseline.fileErrors?.length ? { fileErrors: baseline.fileErrors } : {}),
      output: baseline.output, errors: baseline.errors, failedTests: failed,
    };
    const hints = [...new Set([
      ...(Array.isArray(baseline.hints) ? baseline.hints : []),
      ...detectTestSelectionBaselineHints(baselineReport, files, options),
    ])];
    return { ...report, evaluation: 'baseline_error', baseline: {
      ...baselineReport,
      ...(hints.length ? { hints } : {}),
    } };
  }
  report.evaluation = 'evaluated';
  const isTestFile = testFilesOf(baseline);
  const needsTogether = new Set<string>();
  const recordOutcome = (trial: UndoTrial, result: UndoRunResult | null) => {
    const { mutant, unloadable, diagnostic, incomplete } = classifyUndoOutcome(trial, result, baseline, options, revision);
    if (unloadable && !trial.together) needsTogether.add(trial.site.location.file);
    report.mutants.push(mutant);
    if (incomplete) report.evaluation = 'incomplete';
    if (diagnostic) report.diagnostics.push(diagnostic);
  };
  const runTrials = (label: string, group: UndoTrial[]) => {
    const completed = trialProgress(label, group, options, baselineMs);
    for (const trial of group) {
      // The first failing test answers whether the tests tell the change apart.
      const result = trial.parses ? (attempt({ trial, bail: true }) as UndoRunResult) : null;
      if (result) completed();
      recordOutcome(trial, result);
    }
  };
  runTrials(undoLabel, trials.filter(trial => !isTestFile(trial.site.location.file)));
  runTrials(togetherLabel, buildTogetherTrials(needsTogether, fileHunks));
  return applyAfterFailedTrialTotals(report, options);
}

const defaultUndoAsyncRun: UndoRunner = { sourceTrialsAsync: sourceTrialsAsync as NonNullable<UndoRunner['sourceTrialsAsync']> };

export async function analyzeUndoneChangesAsync(project: string, files: string[], options: UndoOptions, run: UndoRunner = defaultUndoAsyncRun): Promise<UndoReport> {
  const { root, revision, subjects, trials, fileHunks } = prepareUndoPlan(project, files, options);
  const report: UndoReport = { schemaVersion: 1, runner: options.runner ?? 'vitest', mutants: [], diagnostics: [], evaluation: 'no_sites', since: revision };
  if (!trials.length) return report;
  const runnerFactory = run.sourceTrialsAsync ?? run.sourceTrials ?? (sourceTrialsAsync as NonNullable<UndoRunner['sourceTrialsAsync']>);
  const concurrency = options.runner === 'playwright' || options.runner === 'e2e' ? 1 : (options.concurrency ?? Math.max(1, Math.min(8, availableParallelism() - 1)));
  const attempt = hookAfterFailedRunsAsync(runnerFactory(root, subjects, { ...options, concurrency, onCopy: trackCopyTime(report) }) as Parameters<typeof hookAfterFailedRunsAsync>[0], root, options);
  const reused = reusableBaseline(options);
  if (!reused) options.onProgress?.(baselineProgress);
  const baselineStarted = Date.now();
  const baseline: UndoRunResult = reused ?? (await attempt({ isBaseline: true }) as UndoRunResult);
  const baselineMs = reused ? undefined : Date.now() - baselineStarted;
  // A baseline or trial the signal stopped is an interruption: its changes are left unevaluated.
  const interrupted = (result: UndoRunResult | null) => options.signal?.aborted && !['passed', 'failed'].includes(result?.status ?? '');
  const statusReason = () => `Interrupted by signal (${options.signal?.reason || 'SIGTERM'})`;
  // With `parses: false` the classification returns the change's entry without reading a result.
  const unevaluated = (trial: UndoTrial): MutantRecord => ({ ...classifyUndoOutcome({ ...trial, parses: false }, null, baseline, options, revision).mutant,
    status: 'unevaluated', statusReason: statusReason() });
  if (baseline.status !== 'passed' && interrupted(baseline)) {
    return { ...report, evaluation: 'incomplete', mutants: trials.map(unevaluated) };
  }
  if (baseline.status !== 'passed') {
    const failed = failedTests(baseline);
    const baselineReport = {
      status: baseline.status,
      tests: baselineTestCount(baseline, report.runner),
      ...(baseline.statusReason ? { statusReason: baseline.statusReason } : {}),
      ...(baseline.files?.length ? { files: baseline.files } : {}),
      ...(baseline.fileErrors?.length ? { fileErrors: baseline.fileErrors } : {}),
      output: baseline.output, errors: baseline.errors, failedTests: failed,
    };
    const hints = [...new Set([
      ...(Array.isArray(baseline.hints) ? baseline.hints : []),
      ...detectTestSelectionBaselineHints(baselineReport, files, options),
    ])];
    return { ...report, evaluation: 'baseline_error', baseline: {
      ...baselineReport,
      ...(hints.length ? { hints } : {}),
    } };
  }
  report.evaluation = 'evaluated';
  const isTestFile = testFilesOf(baseline);
  const active = trials.filter(trial => !isTestFile(trial.site.location.file));
  const runTrials = (label: string, group: UndoTrial[]): Promise<Array<UndoRunResult | null>> => {
    const completed = trialProgress(label, group, options, baselineMs, concurrency);
    return inParallel(group, concurrency, async (trial: UndoTrial) => {
      if (!trial.parses) return null;
      // The first failing test answers whether the tests tell the change apart.
      const result = await attempt({ trial, bail: true }) as UndoRunResult;
      if (!interrupted(result)) completed();
      return result;
    });
  };
  const results = await runTrials(undoLabel, active);
  const needsTogether = new Set<string>();
  for (let i = 0; i < active.length; i++) {
    if (active[i].parses && interrupted(results[i])) {
      report.mutants.push(unevaluated(active[i]));
      report.evaluation = 'incomplete';
      continue;
    }
    const { mutant, unloadable, diagnostic, incomplete } = classifyUndoOutcome(active[i], results[i], baseline, options, revision);
    if (unloadable && !active[i].together) needsTogether.add(active[i].site.location.file);
    report.mutants.push(mutant);
    if (incomplete) report.evaluation = 'incomplete';
    if (diagnostic) report.diagnostics.push(diagnostic);
  }
  const togetherTrials = buildTogetherTrials(needsTogether, fileHunks);
  const togetherResults = await runTrials(togetherLabel, togetherTrials);
  for (let i = 0; i < togetherTrials.length; i++) {
    if (togetherTrials[i].parses && interrupted(togetherResults[i])) {
      report.mutants.push(unevaluated(togetherTrials[i]));
      report.evaluation = 'incomplete';
      continue;
    }
    const { mutant, diagnostic, incomplete } = classifyUndoOutcome(togetherTrials[i], togetherResults[i], baseline, options, revision);
    report.mutants.push(mutant);
    if (incomplete) report.evaluation = 'incomplete';
    if (diagnostic) report.diagnostics.push(diagnostic);
  }
  return applyAfterFailedTrialTotals(report, options);
}

// Adds the undone changes to the report of the profile that ran beside them.
export function withUndoneChanges<T extends Record<string, unknown>>(report: T, undone: UndoReport): T | Record<string, unknown> {
  if (report.evaluation === 'baseline_error') return report;
  if (undone.timings?.copyMs !== undefined) {
    const timings = report.timings as Record<string, number> | undefined;
    report = { ...report, timings: { ...timings, copyMs: (timings?.copyMs ?? 0) + undone.timings.copyMs } };
  }
  if (undone.evaluation === 'baseline_error') return { ...report, evaluation: 'baseline_error', baseline: undone.baseline };
  const mergedTrials = mergeHookTrials(report.trials, undone.trials);
  if (undone.evaluation === 'no_sites') return { ...report, changesSince: undone.since, ...(mergedTrials ? { trials: mergedTrials } : {}) };
  const mutants = Array.isArray(report.mutants) ? report.mutants : [];
  const diagnostics = Array.isArray(report.diagnostics) ? report.diagnostics : [];
  return {
    ...report, changesSince: undone.since,
    ...(mergedTrials ? { trials: mergedTrials } : {}),
    evaluation: report.evaluation === 'incomplete' || undone.evaluation === 'incomplete' ? 'incomplete' : 'evaluated',
    mutants: [...mutants, ...undone.mutants], diagnostics: [...diagnostics, ...undone.diagnostics],
  };
}
