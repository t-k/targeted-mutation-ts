import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { thresholdGaps } from './threshold.mjs';
import { withTypeScriptSyntax } from './typescript-compiler.mjs';
import { parseSourceFile } from './typescript-source.mjs';
import type { SourceLocation, TrialRunResult } from './types.mjs';
import { inside, runVitest, withCopy } from './vitest.mjs';

interface ProtoTsModifier {
  kind: number;
}

interface ProtoTsNode {
  kind: number;
  pos: number;
  end: number;
  parent?: ProtoTsNode;
  text?: string;
  name?: ProtoTsNode;
  expression?: ProtoTsNode;
  operand?: ProtoTsNode;
  operator?: number;
  operatorToken?: { kind: number; getText(sf?: ProtoTsSourceFile): string };
  left?: ProtoTsNode;
  right?: ProtoTsNode;
  whenTrue?: ProtoTsNode;
  whenFalse?: ProtoTsNode;
  condition?: ProtoTsNode;
  initializer?: ProtoTsNode;
  dotDotDotToken?: unknown;
  asteriskToken?: unknown;
  modifiers?: readonly ProtoTsModifier[];
  parameters?: readonly ProtoTsNode[];
  body?: ProtoTsNode;
  statements?: readonly ProtoTsNode[];
  thenStatement?: ProtoTsNode;
  elseStatement?: ProtoTsNode;
  declarationList?: { flags: number; declarations: readonly ProtoTsNode[] };
  declarations?: readonly ProtoTsNode[];
  elements?: readonly ProtoTsNode[];
  importClause?: { isTypeOnly?: boolean; name?: ProtoTsNode & { text: string }; namedBindings?: ProtoTsNode };
  arguments?: readonly ProtoTsNode[];
  getStart(sf?: ProtoTsSourceFile): number;
  getText(sf?: ProtoTsSourceFile): string;
}

interface ProtoTsSourceFile extends ProtoTsNode {
  parseDiagnostics: readonly { messageText: unknown }[];
  statements: readonly ProtoTsNode[];
  getPositionOfLineAndCharacter(line: number, character: number): number;
}

interface ProtoTsCompiler {
  SyntaxKind: Record<string, number>;
  NodeFlags: Record<string, number>;
  flattenDiagnosticMessageText(diag: unknown, newLine: string): string;
  forEachChild(node: ProtoTsNode, cbNode: (node: ProtoTsNode) => unknown): void;
  isImportDeclaration(node: ProtoTsNode): node is ProtoTsNode & { importClause?: { isTypeOnly?: boolean; name?: ProtoTsNode & { text: string }; namedBindings?: ProtoTsNode } };
  isNamedImports(node: ProtoTsNode): node is ProtoTsNode & { elements: readonly (ProtoTsNode & { isTypeOnly?: boolean; name: ProtoTsNode & { text: string } })[] };
  isVariableStatement(node: ProtoTsNode): node is ProtoTsNode & { declarationList: { flags: number; declarations: readonly ProtoTsNode[] } };
  isIdentifier(node: ProtoTsNode): node is ProtoTsNode & { text: string };
  isBlock(node: ProtoTsNode): node is ProtoTsNode & { statements: readonly ProtoTsNode[] };
  isReturnStatement(node: ProtoTsNode): node is ProtoTsNode & { expression: ProtoTsNode | undefined };
  isBinaryExpression(node: ProtoTsNode): node is ProtoTsNode & { operatorToken: { kind: number; getText(sf?: ProtoTsSourceFile): string }; left: ProtoTsNode; right: ProtoTsNode };
  isNumericLiteral(node: ProtoTsNode): node is ProtoTsNode & { text: string };
  isStringLiteral(node: ProtoTsNode): node is ProtoTsNode & { text: string };
  isNoSubstitutionTemplateLiteral(node: ProtoTsNode): node is ProtoTsNode & { text: string };
  isPrefixUnaryExpression(node: ProtoTsNode): node is ProtoTsNode & { operator: number; operand: ProtoTsNode };
  isFunctionDeclaration(node: ProtoTsNode): node is ProtoTsNode & { name?: ProtoTsNode & { text: string }; parameters: readonly ProtoTsNode[]; body?: ProtoTsNode };
  isArrowFunction(node: ProtoTsNode): node is ProtoTsNode & { parameters: readonly ProtoTsNode[]; body?: ProtoTsNode };
  isIfStatement(node: ProtoTsNode): node is ProtoTsNode & { expression: ProtoTsNode; thenStatement: ProtoTsNode; elseStatement?: ProtoTsNode };
  isConditionalExpression(node: ProtoTsNode): node is ProtoTsNode & { condition: ProtoTsNode; whenTrue: ProtoTsNode; whenFalse: ProtoTsNode };
  isFunctionLike(node: ProtoTsNode): node is ProtoTsNode & { parameters?: readonly ProtoTsNode[] };
  isCallExpression(node: ProtoTsNode): node is ProtoTsNode & { expression: ProtoTsNode; arguments: readonly ProtoTsNode[] };
  isParenthesizedExpression(node: ProtoTsNode): node is ProtoTsNode & { expression: ProtoTsNode };
}

export interface ThresholdSite {
  operator: string;
  functionName: string;
  threshold: number | null;
  isLiteral: boolean;
  operand: string;
  from: number;
  to: number;
  literalFrom: number;
  literalTo: number;
}

type SiteWithoutOperator = Omit<ThresholdSite, 'operator'> & { threshold: number };

interface PrototypeGap {
  interval: [number, number];
  alternate: number;
  witness: number;
  expected: boolean;
  mutant: boolean;
}

interface PrototypeRunResult extends TrialRunResult {
  output?: string;
}

interface PrototypeContract {
  operator?: string;
  threshold?: number;
  rationale?: string;
  min?: number;
  max?: number;
}

export interface PrototypeDiagnostic {
  kind: 'INPUT GAP';
  location: SourceLocation;
  mutation: { original: string; source: string };
  observedInputs: (number | null)[];
  feasibleThresholds: [number, number];
  witness: { input: number; original: boolean; mutant: boolean; expectation: 'specification' | 'original' };
  suggestedTest: string;
  verification: {
    baseline: string;
    instrumented: string;
    rewrite: string;
    baselineWithWitness: string;
    rewriteWithWitness: string;
  };
}

interface LineColOffset {
  line?: number;
  column?: number;
}

function readThresholdSites(ts: ProtoTsCompiler, source: string, file: string, operators: Set<string>, { allowNonLiteral = false } = {}): { error?: string; sites?: ThresholdSite[] } {
  const tree = parseSourceFile(ts, file, source) as ProtoTsSourceFile;
  if (tree.parseDiagnostics.length) {
    return { error: ts.flattenDiagnosticMessageText(tree.parseDiagnostics[0].messageText, '\n') };
  }
  const immutableIdentifiers = new Set<string>();
  for (const statement of tree.statements) {
    if (ts.isImportDeclaration(statement) && statement.importClause && !statement.importClause.isTypeOnly) {
      if (statement.importClause.name) immutableIdentifiers.add(statement.importClause.name.text);
      const bindings = statement.importClause.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const spec of bindings.elements) {
          if (!spec.isTypeOnly) immutableIdentifiers.add(spec.name.text);
        }
      }
    } else if (ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const)) {
      for (const decl of statement.declarationList.declarations) {
        if (decl.name && ts.isIdentifier(decl.name)) immutableIdentifiers.add(decl.name.text);
      }
    }
  }
  const sites: ThresholdSite[] = [];
  const extractBody = (fn: ProtoTsNode): ProtoTsNode | null | undefined => {
    if (!fn.body) return null;
    if (!ts.isBlock(fn.body)) return fn.body;
    const [only] = fn.body.statements;
    return fn.body.statements.length === 1 && ts.isReturnStatement(only) ? only.expression : null;
  };
  const inspectFunction = (nameNode: ProtoTsNode, fn: ProtoTsNode & { parameters: readonly ProtoTsNode[] }) => {
    if (!ts.isIdentifier(nameNode) || fn.asteriskToken ||
        fn.modifiers?.some((modifier) => ![ts.SyntaxKind.ExportKeyword].includes(modifier.kind)) ||
        fn.parameters.length !== 1) return;

    const parameter = fn.parameters[0];
    const comparison = extractBody(fn);
    if (!parameter.name || !ts.isIdentifier(parameter.name) || parameter.initializer || parameter.dotDotDotToken ||
        !comparison || !ts.isBinaryExpression(comparison) || !ts.isIdentifier(comparison.left) ||
        comparison.left.text !== parameter.name.text) return;
    const operator = comparison.operatorToken.getText(tree);
    if (!operators.has(operator)) return;

    const isConstantRef = (node: ProtoTsNode) =>
      ts.isIdentifier(node) && node.text !== parameter.name!.text && immutableIdentifiers.has(node.text);
    const literal = comparison.right;
    const numeric = ts.isNumericLiteral(literal)
      ? literal : ts.isPrefixUnaryExpression(literal) && literal.operator === ts.SyntaxKind.MinusToken &&
        ts.isNumericLiteral(literal.operand) ? literal.operand : undefined;
    let threshold: number | null = null;
    let isLiteral = false;
    if (numeric) {
      const value = Number(numeric.text);
      const parsed = numeric === literal ? value : -value;
      if (!Number.isSafeInteger(parsed)) return;
      threshold = parsed;
      isLiteral = true;
    } else if (!allowNonLiteral || !isConstantRef(literal)) {
      return;
    }
    sites.push({
      operator,
      functionName: nameNode.getText(tree),
      threshold,
      isLiteral,
      operand: comparison.left.getText(tree),
      from: comparison.getStart(tree),
      to: comparison.end,
      literalFrom: literal.getStart(tree),
      literalTo: literal.end,
    });
  };
  for (const statement of tree.statements) {
    if (!statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.isFunctionDeclaration(statement) && statement.name) {
      inspectFunction(statement.name, statement);
      continue;
    }
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;

    for (const declaration of statement.declarationList.declarations) {
      const arrow = declaration.initializer;
      if (declaration.name && arrow && ts.isArrowFunction(arrow)) inspectFunction(declaration.name, arrow);
    }
  }
  return { sites };
}

export function synthesizeExampleCall(subjectSource: unknown, subjectFile: unknown, cmpLineOrOffset: number | LineColOffset | null | undefined, leftExpr: unknown, witnessValue: unknown, testSources: unknown[] = [], ts: ProtoTsCompiler | null = null): string | undefined {
  if (typeof subjectSource !== 'string' || typeof leftExpr !== 'string' || witnessValue === undefined) return undefined;
  const run = (tsInstance: ProtoTsCompiler): string | undefined => {
    const fileLabel = typeof subjectFile === 'string' && subjectFile ? subjectFile : 'subject.ts';
    const tree = parseSourceFile(tsInstance, fileLabel, subjectSource) as ProtoTsSourceFile;
    if (tree.parseDiagnostics.length) return undefined;
    const cmpOffset = (cmpLineOrOffset && typeof cmpLineOrOffset === 'object' && typeof cmpLineOrOffset.line === 'number')
      ? tree.getPositionOfLineAndCharacter(Math.max(0, cmpLineOrOffset.line - 1), Math.max(0, (cmpLineOrOffset.column ?? 1) - 1))
      : cmpLineOrOffset;
    if (typeof cmpOffset !== 'number') return undefined;
    let fnName: string | null = null;
    let params: (string | null)[] | null = null;
    let enclosingFn: (ProtoTsNode & { parameters: readonly ProtoTsNode[] }) | null = null;
    for (const stmt of tree.statements) {
      if (!stmt.modifiers?.some((m) => m.kind === tsInstance.SyntaxKind.ExportKeyword)) continue;
      let candidateName: string | null = null;
      let candidateFn: (ProtoTsNode & { parameters: readonly ProtoTsNode[] }) | null = null;
      if (tsInstance.isFunctionDeclaration(stmt) && stmt.name) {
        candidateName = stmt.name.text;
        candidateFn = stmt;
      } else if (tsInstance.isVariableStatement(stmt) && (stmt.declarationList.flags & tsInstance.NodeFlags.Const)) {
        for (const decl of stmt.declarationList.declarations) {
          if (decl.name && tsInstance.isIdentifier(decl.name) && decl.initializer && tsInstance.isArrowFunction(decl.initializer)) {
            if (decl.initializer.pos <= cmpOffset && cmpOffset <= decl.initializer.end) {
              candidateName = decl.name.text;
              candidateFn = decl.initializer;
              break;
            }
          }
        }
      }
      if (candidateFn && candidateFn.pos <= cmpOffset && cmpOffset <= candidateFn.end) {
        fnName = candidateName;
        enclosingFn = candidateFn;
        params = candidateFn.parameters.map((p) => p.name && tsInstance.isIdentifier(p.name) ? p.name.text : null);
        break;
      }
    }
    if (!fnName || !params || !params.length) return undefined;
    // If the comparison is inside an early-return `if (cmp) return <lit>;` guard and a later return/ternary in
    // the same function can also return that exact literal (e.g. a downstream minimum-fee clamp returning 0),
    // synthesizing an unexecuted multi-arg call can produce a non-distinguishing example. Skip those cases.
    if (enclosingFn?.body && tsInstance.isBlock(enclosingFn.body)) {
      const litKey = (node: ProtoTsNode | null | undefined): string | null => {
        if (!node) return null;
        if (tsInstance.isNumericLiteral(node)) return `num:${Number(node.text)}`;
        if (tsInstance.isStringLiteral(node) || tsInstance.isNoSubstitutionTemplateLiteral(node)) return `str:${node.text}`;
        if (node.kind === tsInstance.SyntaxKind.TrueKeyword) return 'bool:true';
        if (node.kind === tsInstance.SyntaxKind.FalseKeyword) return 'bool:false';
        if (node.kind === tsInstance.SyntaxKind.NullKeyword) return 'null';
        return null;
      };
      const stmts = enclosingFn.body.statements;
      const guardIdx = stmts.findIndex((s) => tsInstance.isIfStatement(s) && s.expression.pos <= cmpOffset && cmpOffset <= s.expression.end);
      if (guardIdx >= 0) {
        const guardStmt = stmts[guardIdx];
        const thenStmt = guardStmt.thenStatement!;
        const retExpr = tsInstance.isReturnStatement(thenStmt)
          ? thenStmt.expression
          : (tsInstance.isBlock(thenStmt) && thenStmt.statements.length === 1 && tsInstance.isReturnStatement(thenStmt.statements[0])
            ? thenStmt.statements[0].expression
            : null);
        const guardLit = litKey(retExpr);
        if (guardLit) {
          let duplicateReturnLit = false;
          const scanRest = (node: ProtoTsNode | undefined): void => {
            if (duplicateReturnLit || !node) return;
            if (tsInstance.isReturnStatement(node) && node.expression) {
              if (litKey(node.expression) === guardLit) { duplicateReturnLit = true; return; }
              if (tsInstance.isConditionalExpression(node.expression) &&
                  (litKey(node.expression.whenTrue) === guardLit || litKey(node.expression.whenFalse) === guardLit)) {
                duplicateReturnLit = true;
                return;
              }
            }
            tsInstance.forEachChild(node, scanRest);
          };
          for (let i = guardIdx + 1; i < stmts.length; i++) scanRest(stmts[i]);
          if (duplicateReturnLit) return undefined;
        }
      }
    }
    const trimmedLeft = leftExpr.trim();
    const paramIndex = params.indexOf(trimmedLeft);
    if (paramIndex < 0) return undefined;
    // Reject when `trimmedLeft` at `cmpOffset` is shadowed by an inner function/arrow/block binding
    // (e.g. `check(x, values) { return values.some(x => x <= 10); }`).
    let cmpNode: ProtoTsNode | null = null;
    const findCmp = (node: ProtoTsNode): void => {
      if (node.pos <= cmpOffset && cmpOffset <= node.end) {
        if (tsInstance.isBinaryExpression(node)) cmpNode = node;
        tsInstance.forEachChild(node, findCmp);
      }
    };
    findCmp(enclosingFn!);
    if (cmpNode) {
      for (let cur = (cmpNode as ProtoTsNode).parent; cur && cur !== enclosingFn; cur = cur.parent) {
        if (tsInstance.isFunctionLike(cur) && cur.parameters?.some((p) => p.name && tsInstance.isIdentifier(p.name) && p.name.text === trimmedLeft)) {
          return undefined;
        }
        if (tsInstance.isBlock(cur)) {
          for (const s of cur.statements) {
            if (tsInstance.isVariableStatement(s) && s.declarationList.declarations.some((d) => d.name && tsInstance.isIdentifier(d.name) && d.name.text === trimmedLeft)) {
              return undefined;
            }
          }
        }
      }
    }
    const formattedWitness = typeof witnessValue === 'number' || typeof witnessValue === 'boolean'
      ? String(witnessValue)
      : JSON.stringify(witnessValue);
    if (params.length === 1) return `${fnName}(${formattedWitness})`;
    for (const testText of testSources) {
      if (typeof testText !== 'string' || !testText.includes(fnName)) continue;
      const testTree = parseSourceFile(tsInstance, 'test.ts', testText) as ProtoTsSourceFile;
      let foundArgs: string[] | null = null;
      const walk = (node: ProtoTsNode): void => {
        if (foundArgs) return;
        if (tsInstance.isCallExpression(node) && tsInstance.isIdentifier(node.expression) &&
            node.expression.text === fnName && node.arguments.length >= paramIndex + 1 && node.arguments.length <= params!.length) {
          const argTexts = node.arguments.map((a) => testText.slice(a.getStart(testTree), a.end).trim());
          if (argTexts.every((t) => t && !/[\n\r]/.test(t) && t.length <= 40)) {
            argTexts[paramIndex] = formattedWitness;
            foundArgs = argTexts;
            return;
          }
        }
        tsInstance.forEachChild(node, walk);
      };
      walk(testTree);
      if (foundArgs) return `${fnName}(${(foundArgs as string[]).join(', ')})`;
    }
    return undefined;
  };
  return ts ? run(ts) : withTypeScriptSyntax(run);
}

// Only a hint: getters, coercion and signed zero can make tied operands distinguishable.
export function isMinMaxBoundary(source: unknown, file: string, location: LineColOffset, operator: unknown, allowZeroLiteral = true): boolean {
  if (typeof source !== 'string' || !source.includes('?') || !comparisonOperators.has(String(operator))) return false;
  return withTypeScriptSyntax((ts: ProtoTsCompiler) => {
    const tree = parseSourceFile(ts, file, source) as ProtoTsSourceFile;
    if (tree.parseDiagnostics.length || !location.line) return false;
    const offset = tree.getPositionOfLineAndCharacter(location.line - 1, (location.column ?? 1) - 1);
    function unwrap(node: ProtoTsNode): ProtoTsNode {
      while (ts.isParenthesizedExpression(node)) node = node.expression;
      return node;
    }
    function reference(node: ProtoTsNode): string | undefined {
      const operand = unwrap(node);
      const text = operand.getText(tree);
      if (ts.isNumericLiteral(operand)) return allowZeroLiteral || Number(operand.text) !== 0 ? text : undefined;
      if (ts.isPrefixUnaryExpression(operand) && operand.operator === ts.SyntaxKind.MinusToken &&
          ts.isNumericLiteral(operand.operand)) return Number(operand.operand.text) === 0 ? undefined : text;
      if (/^[a-zA-Z_$][\w$]*(?:\.[a-zA-Z_$][\w$]*)*$/.test(text) && !text.split('.').includes('NaN') &&
          !/^(?:true|false|null|undefined|this|Infinity)$/.test(text)) return text;
    }
    let found = false;
    function visit(node: ProtoTsNode): void {
      if (found || offset < node.pos || offset >= node.end) return;
      if (ts.isConditionalExpression(node)) {
        const condition = unwrap(node.condition);
        if (ts.isBinaryExpression(condition) && condition.operatorToken.getText(tree) === operator &&
            offset >= condition.left.end && offset < condition.right.getStart(tree)) {
          const a = reference(condition.left), b = reference(condition.right);
          const yes = reference(node.whenTrue), no = reference(node.whenFalse);
          found = Boolean(a && b && ((a === yes && b === no) || (a === no && b === yes)));
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    return found;
  });
}

// Detect zero-difference boundary guards (`if (a <= b) return 0; ... a - b` or `a >= b ? 0 : b - a`),
// where toggling `<=` <-> `<` or `>=` <-> `>` produces 0 in both branches when `a === b`.
export function isZeroDiffBoundaryEquivalent(subjectSource: unknown, subjectFile: unknown, location: LineColOffset | null | undefined, operator: unknown, ts: ProtoTsCompiler | null = null): boolean {
  if (typeof subjectSource !== 'string' || !location || (operator !== '<=' && operator !== '>=')) return false;
  const run = (tsInstance: ProtoTsCompiler): boolean => {
    const fileLabel = typeof subjectFile === 'string' && subjectFile ? subjectFile : 'subject.ts';
    const tree = parseSourceFile(tsInstance, fileLabel, subjectSource) as ProtoTsSourceFile;
    if (tree.parseDiagnostics.length) return false;
    const targetOffset = typeof location.line === 'number'
      ? tree.getPositionOfLineAndCharacter(Math.max(0, location.line - 1), Math.max(0, (location.column ?? 1) - 1))
      : null;
    if (targetOffset === null) return false;

    const unwrap = (node: ProtoTsNode | null | undefined): ProtoTsNode | null | undefined => {
      let cur = node;
      while (cur && tsInstance.isParenthesizedExpression(cur)) cur = cur.expression;
      return cur;
    };
    const isZeroLit = (node: ProtoTsNode | null | undefined): boolean => {
      const n = unwrap(node);
      return Boolean(n && tsInstance.isNumericLiteral(n) && Number(n.text) === 0);
    };
    const isSimpleId = (node: ProtoTsNode | null | undefined): string | null => {
      const n = unwrap(node);
      return n && tsInstance.isIdentifier(n) ? n.text : null;
    };
    const isDiffOf = (node: ProtoTsNode | null | undefined, a: string, b: string): boolean => {
      const n = unwrap(node);
      if (!n || !tsInstance.isBinaryExpression(n) || n.operatorToken.kind !== tsInstance.SyntaxKind.MinusToken) return false;
      const l = isSimpleId(n.left);
      const r = isSimpleId(n.right);
      return (l === a && r === b) || (l === b && r === a);
    };

    let matched = false;
    const visit = (node: ProtoTsNode): void => {
      if (matched) return;
      if (tsInstance.isBinaryExpression(node) && node.pos <= targetOffset && targetOffset <= node.end) {
        const opKind = node.operatorToken.kind;
        const isLeOrGe = (operator === '<=' && opKind === tsInstance.SyntaxKind.LessThanEqualsToken) ||
          (operator === '>=' && opKind === tsInstance.SyntaxKind.GreaterThanEqualsToken);
        if (isLeOrGe) {
          const lhsId = isSimpleId(node.left);
          const rhsId = isSimpleId(node.right);
          if (lhsId && rhsId) {
            const p = node.parent;
            // Pattern 1: `a >= b ? 0 : b - a` / `a <= b ? 0 : a - b`
            if (p && tsInstance.isConditionalExpression(p) && p.condition === node &&
                isZeroLit(p.whenTrue) && isDiffOf(p.whenFalse, lhsId, rhsId)) {
              matched = true;
              return;
            }
            // Pattern 2: `if (a <= b) return 0;` followed immediately in the same block by `const x = a - b` or `return a - b`
            if (p && tsInstance.isIfStatement(p) && p.expression === node && !p.elseStatement && p.parent && tsInstance.isBlock(p.parent)) {
              const thenStmt = p.thenStatement;
              const retExpr = tsInstance.isReturnStatement(thenStmt)
                ? thenStmt.expression
                : (tsInstance.isBlock(thenStmt) && thenStmt.statements.length === 1 && tsInstance.isReturnStatement(thenStmt.statements[0])
                  ? thenStmt.statements[0].expression
                  : null);
              if (isZeroLit(retExpr)) {
                const stmts = p.parent.statements;
                const idx = stmts.indexOf(p);
                const next = idx >= 0 ? stmts[idx + 1] : null;
                if (next && tsInstance.isReturnStatement(next) && isDiffOf(next.expression, lhsId, rhsId)) {
                  matched = true;
                  return;
                }
                if (next && tsInstance.isVariableStatement(next) && next.declarationList.declarations.length === 1) {
                  const decl = next.declarationList.declarations[0];
                  if (decl.name && tsInstance.isIdentifier(decl.name) && isDiffOf(decl.initializer, lhsId, rhsId)) {
                    // Verify subsequent statements in the block do not shift the 0-difference by an additive
                    // offset (e.g. `return d + 1`) or return a non-zero constant, preserving 0 -> 0.
                    let safeZeroChain = true;
                    const scanZero = (n: ProtoTsNode | undefined): void => {
                      if (!safeZeroChain || !n) return;
                      if (tsInstance.isBinaryExpression(n) &&
                          (n.operatorToken.kind === tsInstance.SyntaxKind.PlusToken ||
                           n.operatorToken.kind === tsInstance.SyntaxKind.MinusToken)) {
                        safeZeroChain = false;
                        return;
                      }
                      if (tsInstance.isReturnStatement(n) && n.expression) {
                        const unwrappedRet = unwrap(n.expression);
                        if (unwrappedRet && tsInstance.isNumericLiteral(unwrappedRet) && Number(unwrappedRet.text) !== 0) {
                          safeZeroChain = false;
                          return;
                        }
                      }
                      tsInstance.forEachChild(n, scanZero);
                    };
                    for (let j = idx + 2; j < stmts.length; j++) scanZero(stmts[j]);
                    if (safeZeroChain) {
                      matched = true;
                      return;
                    }
                  }
                }
              }
            }
          }
        }
      }
      tsInstance.forEachChild(node, visit);
    };
    visit(tree);
    return matched;
  };
  return ts ? run(ts) : withTypeScriptSyntax(run);
}

function scanThresholdSites(source: string, file: string, operators: Set<string>, options?: { allowNonLiteral?: boolean }): ThresholdSite[] {
  const { sites, error } = withTypeScriptSyntax((ts: ProtoTsCompiler) => readThresholdSites(ts, source, file, operators, options));
  if (error !== undefined) throw new Error(error);
  return sites ?? [];
}

const comparisonOperators = new Set(['<', '<=', '>', '>=']);

export function comparisonThresholdSites(source: string, file: string): ThresholdSite[] {
  return scanThresholdSites(source, file, comparisonOperators);
}

export function callableComparisonSites(source: string, file: string): ThresholdSite[] {
  return scanThresholdSites(source, file, comparisonOperators, { allowNonLiteral: true });
}

export function thresholdSites(source: string, file: string, operator = '>='): SiteWithoutOperator[] {
  return scanThresholdSites(source, file, new Set([operator])).map(({ operator: _, ...site }) => site as SiteWithoutOperator);
}

function edit(source: string, start: number, end: number, replacement: string): string {
  return source.slice(0, start) + replacement + source.slice(end);
}

function moduleSpecifier(from: string, to: string): string {
  const path = relative(dirname(from), to);
  return JSON.stringify(path.startsWith('../') ? path : './' + path);
}

function sourceIdentifiers(ts: ProtoTsCompiler, source: string, target: string): Set<string> {
  const tree = parseSourceFile(ts, target, source) as ProtoTsSourceFile;
  const identifiers = new Set<string>();
  function visit(node: ProtoTsNode): void {
    if (ts.isIdentifier(node)) identifiers.add(node.text);
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return identifiers;
}

function instrument(source: string, sites: SiteWithoutOperator[], target: string, root: string): string {
  const identifiers = withTypeScriptSyntax((ts: ProtoTsCompiler) => sourceIdentifiers(ts, source, target));
  let alias = '__tmtThreshold';
  while (identifiers.has(alias)) alias += '_';

  const runtime = resolve(root, `.tmt-observation-${randomUUID()}.mjs`);
  writeFileSync(runtime, `import { appendFileSync } from 'node:fs';
export function record(site, value, threshold) {
  const result = value >= threshold;
  appendFileSync(process.env.TMT_TRACE, JSON.stringify([site, Number.isSafeInteger(value) ? value : null]) + '\\n');
  return result;
}
`, { flag: 'wx' });
  let result = source;
  for (const site of sites.toReversed()) {
    const literal = source.slice(site.literalFrom, site.literalTo);
    result = edit(result, site.from, site.to, `${alias}(${site.from}, ${site.operand}, ${literal})`);
  }
  return result + `\nimport { record as ${alias} } from ${moduleSpecifier(target, runtime)};\n`;
}

function inventory(run: PrototypeRunResult, without?: string): string | undefined {
  return run.tests?.filter((test) => test.file !== without).map((test) => JSON.stringify([test.file, test.name, test.status])).sort().join('\n');
}

function verifyWitness(root: string, temp: string, target: string, site: SiteWithoutOperator, gap: PrototypeGap, source: string, mutant: string, baseline: PrototypeRunResult) {
  const dir = resolve(root, 'test');
  mkdirSync(dir, { recursive: true });
  const witnessFile = resolve(inside(root, dir), `tmt-witness-${randomUUID()}.test.ts`);
  const file = relative(root, witnessFile);
  const name = 'TMT generated threshold witness';
  writeFileSync(witnessFile, `import { it, expect } from 'vitest';
import { ${site.functionName} as subject } from ${moduleSpecifier(witnessFile, target)};
it(${JSON.stringify(name)}, () => expect(subject(${gap.witness})).toBe(${gap.expected}));
`, { flag: 'wx' });
  try {
    writeFileSync(target, source);
    const original = runVitest(root, temp) as PrototypeRunResult;
    writeFileSync(target, mutant);
    const rewritten = runVitest(root, temp) as PrototypeRunResult;
    function outcome(run: PrototypeRunResult, expected: string): string {
      const tests = run.tests?.filter((test) => test.file === file);
      if (run.status === expected && tests?.length === 1 && tests[0].name === name && tests[0].status === expected &&
          inventory(run, file) === inventory(baseline)) return expected;
      return 'unconfirmed';
    }
    return { baselineWithWitness: outcome(original, 'passed'), rewriteWithWitness: outcome(rewritten, 'failed') };
  } finally {
    rmSync(witnessFile);
  }
}

function expectPassing(run: PrototypeRunResult, phase: string): void {
  if (run.status !== 'passed') throw new Error(`${phase} Vitest run: ${run.status}\n${run.output}`);
}

function location(source: string, file: string, site: SiteWithoutOperator): SourceLocation {
  const before = source.slice(0, site.literalFrom);
  const lines = before.split(/\r\n|[\n\r\u2028\u2029]/);
  return { file, line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1,
    start: Buffer.byteLength(before), end: Buffer.byteLength(source.slice(0, site.literalTo)) };
}

function readTrace(path: string): [number, number | null][] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as [number, number | null]);
}

export function runPrototype(project: string, file: string, { spec }: { spec?: string } = {}): { diagnostics: PrototypeDiagnostic[] } {
  return withCopy(project, (root: string, temp: string) => {
    const target = inside(root, file);
    const name = relative(root, target);
    const source = readFileSync(target, 'utf8');
    const sites = thresholdSites(source, name);
    if (!sites.length) return { diagnostics: [] };

    const specification = (spec ? JSON.parse(readFileSync(inside(root, spec), 'utf8')) : {}) as Record<string, PrototypeContract>;
    const baseline = runVitest(root, temp) as PrototypeRunResult;
    expectPassing(baseline, 'Baseline');

    const trace = resolve(temp, 'trace.jsonl');
    writeFileSync(target, instrument(source, sites, target, root));
    const instrumented = runVitest(root, temp, { trace }) as PrototypeRunResult;
    expectPassing(instrumented, 'Instrumented baseline');
    if (inventory(instrumented) !== inventory(baseline)) throw new Error('Instrumented baseline changed the test inventory');
    const observations = readTrace(trace);
    const diagnostics: PrototypeDiagnostic[] = [];

    const candidates = sites.map(site => {
      const observed = observations.filter(([id]) => id === site.from).map(([, value]) => value);
      const contract = Object.hasOwn(specification, site.functionName) ? specification[site.functionName] : null;
      const specified = contract?.operator === '>=' && contract.threshold === site.threshold && Boolean(contract.rationale?.trim());
      return { site, specified, observed, request: {
        threshold: site.threshold, observations: observed as number[],
        min: specified ? contract!.min : undefined, max: specified ? contract!.max : undefined,
      } };
    });
    const gaps = thresholdGaps(candidates.map(candidate => candidate.request)) as (PrototypeGap | null | undefined)[];
    for (const [index, { site, specified, observed }] of candidates.entries()) {
      const gap = gaps[index];
      if (!gap) continue;

      const mutant = edit(source, site.literalFrom, site.literalTo, String(gap.alternate));
      writeFileSync(target, mutant);
      const rewrite = runVitest(root, temp) as PrototypeRunResult;
      if (rewrite.status !== 'passed' || inventory(rewrite) !== inventory(baseline)) continue;

      const verification = {
        baseline: 'passed', instrumented: 'passed', rewrite: 'passed',
        ...verifyWitness(root, temp, target, site, gap, source, mutant, baseline),
      };

      diagnostics.push({
        kind: 'INPUT GAP',
        location: location(source, name, site),
        mutation: { original: source.slice(site.from, site.to), source: mutant.slice(site.from, site.to + String(gap.alternate).length - (site.literalTo - site.literalFrom)) },
        observedInputs: [...new Set(observed)].sort((a, b) => (a ?? 0) - (b ?? 0)),
        feasibleThresholds: gap.interval,
        witness: { input: gap.witness, original: gap.expected, mutant: gap.mutant, expectation: specified ? 'specification' : 'original' },
        suggestedTest: `expect(${site.functionName}(${gap.witness})).toBe(${gap.expected})`,
        verification,
      });
    }

    return { diagnostics };
  });
}
