import type { FunctionSummaryRow } from './types.mjs';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type ts from 'typescript';
import { loadTypeScript, type TypeScriptApi } from './typescript-compiler.mjs';
import { parseSourceFile } from './typescript-source.mjs';
import { inside } from './vitest.mjs';

const SCRIPT = /\.(?:[cm]?[jt]s|[jt]sx)$/i;

const collectionMethods = new Set(['map', 'flatMap', 'filter', 'some', 'every', 'reduce', 'reduceRight', 'find', 'findLast', 'findIndex', 'findLastIndex', 'forEach', 'sort', 'toSorted']);

// The name a function-like node goes by, or null for an anonymous one (whose enclosing function is used).
function functionName(ts: TypeScriptApi, node: ts.Node, tree: ts.SourceFile, hasNamedOuter: boolean): string | null | undefined {
  const nameOf = (name: ts.Node): string => (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)
    ? name.text
    : name.getText(tree));
  const withClass = (member: ts.Node, name: string): string => {
    const owner = member.parent;
    return (ts.isClassDeclaration(owner) || ts.isClassExpression(owner)) && owner.name ? `${owner.name.text}.${name}` : name;
  };
  if (ts.isConstructorDeclaration(node)) return withClass(node, 'constructor');
  if (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
    return withClass(node, nameOf(node.name));
  }
  if (ts.isFunctionDeclaration(node)) return node.name ? node.name.text : 'default';
  if (!ts.isFunctionExpression(node) && !ts.isArrowFunction(node)) return undefined;
  if (ts.isFunctionExpression(node) && node.name) return node.name.text;
  let value: ts.Node = node;
  for (;;) {
    const parent = value.parent;
    if (!parent) return null;
    if (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent)) {
      value = parent;
      continue;
    }
    if (hasNamedOuter && ts.isCallExpression(parent)) return null;
    // A component is the first argument. A comparator or an arbitrary callback is not the component.
    if (ts.isCallExpression(parent) && parent.arguments[0] === value) {
      const callee = parent.expression;
      const wrapper = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'React'
        ? callee.name : callee;
      if (ts.isIdentifier(wrapper) && (wrapper.text === 'memo' || wrapper.text === 'forwardRef')) {
        value = parent;
        continue;
      }
    }
    if (ts.isCallExpression(parent) && parent.arguments.some(arg => arg === value)) {
      const owner = parent.parent;
      const callee = parent.expression;
      // Keep collection callbacks and component comparators anonymous.
      if (ts.isPropertyAccessExpression(callee) && collectionMethods.has(callee.name.text)) return null;
      const first = parent.arguments[0];
      if (parent.arguments[1] === value && ts.isIdentifier(callee) && callee.text === 'memo' &&
          ts.isIdentifier(first) && /^[A-Z]/.test(first.text)) return null;
      if (ts.isPropertyAssignment(owner) && owner.initializer === parent) return nameOf(owner.name);
      if (ts.isVariableDeclaration(owner) && owner.initializer === parent && ts.isIdentifier(owner.name)) return owner.name.text;
    }
    break;
  }
  const parent = value.parent;
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text;
  if (ts.isPropertyAssignment(parent)) return nameOf(parent.name);
  if (ts.isPropertyDeclaration(parent)) return withClass(parent, nameOf(parent.name));
  if (ts.isExportAssignment(parent)) return 'default';
  if (ts.isBinaryExpression(parent) && parent.right === value && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    let target = parent.left;
    const path: string[] = [];
    while (ts.isPropertyAccessExpression(target)) {
      path.unshift(target.name.text);
      target = target.expression;
    }
    if (ts.isIdentifier(target)) return [target.text, ...path].join('.');
  }
  return null;
}

// The innermost named function around `position`, with the line it starts on; null at the top level.
function enclosingFunction(ts: TypeScriptApi, tree: ts.SourceFile, position: number): { name: string; line: number } | null {
  let found: { name: string; line: number } | null = null;
  const visit = (node: ts.Node): void => {
    if (position < node.getStart(tree) || position >= node.end) return;
    let name = functionName(ts, node, tree, found !== null);
    if (name && found && ts.isMethodDeclaration(node) && ts.isObjectLiteralExpression(node.parent)) {
      name = `${found.name}.${name}`;
    }
    if (name) {
      const anchor = ts.isArrowFunction(node) || ts.isFunctionExpression(node) ? node.parent : node;
      found = { name, line: tree.getLineAndCharacterOfPosition(anchor.getStart(tree)).line + 1 };
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(tree, visit);
  return found;
}

interface SourcePosition {
  line: number;
  column?: number;
}

function positionOf(tree: ts.SourceFile, text: string, { line, column }: SourcePosition): number {
  const starts = tree.getLineStarts();
  const lineStart = starts[Math.min(Math.max(1, line), starts.length) - 1];
  const lineEnd = line < starts.length ? starts[line] - 1 : text.length;
  if (Number.isInteger(column) && column! >= 1) return Math.min(lineStart + column! - 1, lineEnd);
  const indent = (/^[ \t]*/.exec(text.slice(lineStart, lineEnd)) ?? [''])[0].length;
  return lineStart + indent;
}

// Survivors, gaps, timeouts, and unreached edits counted per file and enclosing function, most survivors and gaps first.
// The function is found in the project's own source (`root`); a file that cannot be read is "(unknown)".
// Code-unit order, as for shards: the same table on every machine whatever its locale.
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export type { FunctionSummaryRow } from './types.mjs';

// Reports can come from a file written by an earlier version, so every field may be absent.
interface ReportEntry {
  status?: string;
  location?: Partial<SourcePosition> & { file?: string };
  [key: string]: unknown;
}

interface SummarizedReport {
  mutants?: readonly ReportEntry[];
  diagnostics?: readonly ReportEntry[];
}

interface ParsedFile {
  text: string;
  tree: ts.SourceFile;
}

export function summarizeByFunction(report: SummarizedReport | null | undefined, root: string, ts: TypeScriptApi = loadTypeScript()): FunctionSummaryRow[] {
  const trees = new Map<string, ParsedFile | null>();
  const treeFor = (file: string): ParsedFile | null => {
    if (!trees.has(file)) {
      let entry: ParsedFile | null = null;
      if (SCRIPT.test(file)) {
        try {
          const text = readFileSync(inside(root, resolve(root, file)), 'utf8');
          entry = { text, tree: parseSourceFile(ts, file, text) };
        } catch {
          entry = null;
        }
      }
      trees.set(file, entry);
    }
    return trees.get(file) ?? null;
  };
  const rows = new Map<string, FunctionSummaryRow>();
  const rowFor = (location: ReportEntry['location']): FunctionSummaryRow => {
    const file = String(location?.file ?? '(unknown)');
    const line = Number.isInteger(location?.line) ? location!.line! : 0;
    const parsed = location?.file ? treeFor(file) : null;
    const where: { name: string; line?: number } = parsed && line > 0
      ? enclosingFunction(ts, parsed.tree, positionOf(parsed.tree, parsed.text, location as SourcePosition)) ?? { name: '(top level)' }
      : { name: '(unknown)' };
    const key = JSON.stringify([file, where.name, where.line ?? null]);
    let row = rows.get(key);
    if (!row) {
      row = { file, function: where.name, line: where.line ?? line, edits: 0, killed: 0, survived: 0, gaps: 0, timeout: 0, unreached: 0 };
      rows.set(key, row);
    } else if (where.line === undefined && line < row.line) {
      row.line = line;
    }
    return row;
  };
  for (const mutant of report?.mutants ?? []) {
    const row = rowFor(mutant.location);
    row.edits++;
    if (mutant.status === 'killed') row.killed++;
    else if (mutant.status === 'survived') row.survived++;
    else if (mutant.status === 'timeout') row.timeout++;
    else if (mutant.status === 'unreached') row.unreached++;
  }
  for (const gap of report?.diagnostics ?? []) rowFor(gap.location).gaps++;
  const visible = [...rows.values()]
    .filter(row => row.survived + row.gaps + row.unreached + row.timeout > 0)
    .sort((a, b) => (b.survived + b.gaps) - (a.survived + a.gaps) || b.unreached - a.unreached ||
      compareText(a.file, b.file) || a.line - b.line || compareText(a.function, b.function));
  const omittedKilled = [...rows.values()].filter(row => row.function !== '(top level)' && row.function !== '(unknown)' && row.edits > 0 && row.edits === row.killed && !row.gaps).length;
  // Keep display metadata out of the JSON array and enumerable keys.
  return Object.defineProperty(visible, 'omittedKilled', { value: omittedKilled });
}
