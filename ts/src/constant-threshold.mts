import type ts from 'typescript';
import { loadTypeScript } from './typescript-compiler.mjs';
import type { TypeScriptApi } from './typescript-compiler.mjs';
import { parseSourceFile } from './typescript-source.mjs';
import type { ParsedSourceFile } from './typescript-source.mjs';

// Not part of the compiler's public declarations.
interface BinderApi {
  bindSourceFile(tree: ts.SourceFile, options: ts.CompilerOptions): void;
  getTokenAtPosition(tree: ts.SourceFile, position: number): ts.Node;
}
interface Scope { locals?: ReadonlyMap<string, ts.Symbol> }

// Whether the expression at a place in the file is a constant by its text. A threshold that is a parameter, a
// clock or another record's field also has one value when a single test reaches it, and then says nothing.
export function constantThresholdLookup(file: string, input: Buffer | string, compiler: TypeScriptApi = loadTypeScript() as unknown as TypeScriptApi): (start: number, end: number) => boolean {
  const ts = compiler;
  const internal = compiler as unknown as BinderApi;
  const K = ts.SyntaxKind;
  let tree: ParsedSourceFile | undefined;
  const arithmetic = new Set<ts.SyntaxKind>([K.PlusToken, K.MinusToken, K.AsteriskToken, K.AsteriskAsteriskToken, K.SlashToken, K.PercentToken]);
  const constantName = (name: string): boolean => /^[A-Z][A-Z0-9_]*$/.test(name) && name !== 'NaN';

  function initializerOf(identifier: ts.Identifier): ts.Expression | 'other' | undefined {
    for (let scope: ts.Node = identifier.parent; scope; scope = scope.parent) {
      if ((ts.isFunctionExpression(scope) || ts.isClassExpression(scope)) && scope.name?.text === identifier.text) return 'other';
      const symbol = (scope as Scope).locals?.get(identifier.text);
      if (!symbol) continue;
      const declaration = symbol.declarations?.[0];
      if (declaration && ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) &&
          ts.isVariableDeclarationList(declaration.parent) && declaration.parent.flags & ts.NodeFlags.Const) return declaration.initializer ?? 'other';
      return declaration && (ts.isImportSpecifier(declaration) || ts.isImportClause(declaration)) ? undefined : 'other';
    }
    return undefined;
  }

  function isConstant(node: ts.Node | undefined, depth = 0): boolean {
    if (!node || depth > 8) return false;
    const constant = (inner: ts.Node | undefined): boolean => isConstant(inner, depth + 1);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression?.(node) ||
        ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node)) return constant(node.expression);
    if (ts.isNumericLiteral(node) || ts.isBigIntLiteral(node) || ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return true;
    if (ts.isPrefixUnaryExpression(node)) return (node.operator === K.PlusToken || node.operator === K.MinusToken) && constant(node.operand);
    if (ts.isBinaryExpression(node)) return arithmetic.has(node.operatorToken.kind) && constant(node.left) && constant(node.right);
    if (ts.isIdentifier(node)) {
      const initializer = initializerOf(node);
      return initializer === undefined ? constantName(node.text) : initializer !== 'other' && constant(initializer);
    }
    if (ts.isPropertyAccessExpression(node)) return ts.isIdentifier(node.name) && constantName(node.name.text) && !node.questionDotToken;
    if (ts.isNewExpression(node)) {
      return ts.isIdentifier(node.expression) && node.expression.text === 'Date' && initializerOf(node.expression) === undefined &&
        Boolean(node.arguments?.length) && node.arguments!.every((argument) => constant(argument));
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(tree).replace(/\s+/g, '');
      return ['BigInt', 'Number', 'Date.parse', 'Date.UTC'].includes(callee) && node.arguments.length > 0 && node.arguments!.every((argument) => constant(argument));
    }
    return false;
  }

  return (start, end) => {
    if (!tree) {
      tree = parseSourceFile(ts, file, input.toString('utf8'));
      if (!tree.parseDiagnostics.length) internal.bindSourceFile(tree, {});
    }
    if (tree.parseDiagnostics.length) return false;
    let node = internal.getTokenAtPosition(tree, start);
    while (node && node.end < end) node = node.parent;
    while (node && node.parent && node.parent.getStart(tree) === start && node.parent.end === end) node = node.parent;
    return Boolean(node) && node.getStart(tree) === start && node.end === end && isConstant(node);
  };
}
