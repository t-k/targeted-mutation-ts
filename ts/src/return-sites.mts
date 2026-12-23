import type ts from 'typescript';
import { loadTypeScript } from './typescript-compiler.mjs';
import type { TypeScriptApi } from './typescript-compiler.mjs';
import { parseSourceFile } from './typescript-source.mjs';
import type { ByteSpan } from './types.mjs';

// Not part of the compiler's public declarations.
interface TokenApi { getTokenAtPosition(tree: ts.SourceFile, position: number): ts.Node }
type FunctionNode = ts.FunctionLikeDeclaration & { body: ts.ConciseBody };

// Where a function gives its caller something: a value, a thrown error, or nothing, by a bare `return` or its end.
export type ReturnPlace = { kind: 'value' | 'throw'; span: ByteSpan } | { kind: 'nothing'; at: number; bare: boolean };

export interface ReturnSite {
  key: string;
  name?: string;
  async: boolean;
  // Set for an exported function that a test can call with these arguments.
  parameters?: string[];
  places: ReturnPlace[];
}

// The function whose returned values tell whether an edit leaves it: the nearest one with a name, as a callback
// returns to the code around it. Null where there is none, or where it returns nothing worth comparing.
export function returnSiteLookup(file: string, text: string, compiler: TypeScriptApi = loadTypeScript() as unknown as TypeScriptApi): (start: number, end: number) => ReturnSite | null {
  const ts = compiler;
  const K = ts.SyntaxKind;
  const tree = parseSourceFile(ts, file, text, true);
  const known = new Map<FunctionNode, ReturnSite | null>();
  const begin = (node: ts.Node): number => node.getStart(tree);
  const hasModifier = (node: ts.Node, kind: ts.SyntaxKind): boolean =>
    Boolean(ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((modifier) => modifier.kind === kind));

  const hasBody = (node: ts.Node): node is FunctionNode => ts.isFunctionLike(node) && Boolean((node as FunctionNode).body);

  function nameOf(fn: FunctionNode): string | undefined {
    if (ts.isFunctionDeclaration(fn)) return fn.name?.text ?? 'default';
    if (ts.isMethodDeclaration(fn) || ts.isAccessor(fn)) return fn.name.getText(tree);
    if (ts.isConstructorDeclaration(fn)) return 'constructor';
    let holder = fn.parent;
    while (ts.isParenthesizedExpression(holder) || ts.isAsExpression(holder) || ts.isSatisfiesExpression(holder)) holder = holder.parent;
    if (ts.isVariableDeclaration(holder) || ts.isPropertyAssignment(holder) || ts.isPropertyDeclaration(holder)) return holder.name.getText(tree);
    if (ts.isExportAssignment(holder)) return 'default';
    return ts.isBinaryExpression(holder) && holder.operatorToken.kind === K.EqualsToken ? holder.left.getText(tree) : undefined;
  }

  // The places in the function itself, or null where one of them has no room for the note.
  function placesOf(fn: FunctionNode): ReturnPlace[] | null {
    if (!ts.isBlock(fn.body)) return [{ kind: 'value', span: [begin(fn.body), fn.body.end] }];
    const places: ReturnPlace[] = [];
    let complete = true;
    const visit = (node: ts.Node, caught: boolean): void => {
      if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
      if (ts.isReturnStatement(node)) {
        const bare = begin(node) + 'return'.length;
        if (node.expression) places.push({ kind: 'value', span: [begin(node.expression), node.expression.end] });
        else if (node.end > bare) places.push({ kind: 'nothing', at: bare, bare: true });
        else complete = false;
      }
      // What the function catches itself does not leave it.
      if (ts.isThrowStatement(node) && node.expression && !caught) places.push({ kind: 'throw', span: [begin(node.expression), node.expression.end] });
      if (ts.isTryStatement(node)) {
        visit(node.tryBlock, caught || Boolean(node.catchClause));
        if (node.catchClause) visit(node.catchClause, caught);
        if (node.finallyBlock) {
          // A `return` or `throw` inside `finally` overrides any earlier abrupt completion from `try`/`catch`.
          const overrides = (inner: ts.Node): boolean => {
            if (ts.isFunctionLike(inner) || ts.isClassLike(inner)) return false;
            if (ts.isReturnStatement(inner) || ts.isThrowStatement(inner)) return true;
            return ts.forEachChild(inner, overrides) ?? false;
          };
          if (overrides(node.finallyBlock)) complete = false;
          else visit(node.finallyBlock, caught);
        }
        return;
      }
      ts.forEachChild(node, (child) => visit(child, caught));
    };
    ts.forEachChild(fn.body, (child) => visit(child, false));
    if (!places.some(({ kind }) => kind === 'value')) return null;
    const last = fn.body.statements.at(-1);
    if (last && !ts.isReturnStatement(last) && !ts.isThrowStatement(last)) {
      if (last.end < fn.body.end - 1) places.push({ kind: 'nothing', at: last.end, bare: false });
      else complete = false;
    }
    return complete ? places : null;
  }

  function isExported(fn: FunctionNode): boolean {
    if (ts.isFunctionDeclaration(fn)) return Boolean(fn.name) && ts.isSourceFile(fn.parent) && hasModifier(fn, K.ExportKeyword) && !hasModifier(fn, K.DefaultKeyword);
    const declaration = fn.parent, statement = declaration?.parent?.parent;
    return ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) && ts.isVariableStatement(statement) &&
      ts.isSourceFile(statement.parent) && hasModifier(statement, K.ExportKeyword);
  }

  // The parameters still hold what the caller gave when the function returns: none is assigned or hidden.
  function parametersOf(fn: FunctionNode): string[] | undefined {
    if (!isExported(fn)) return undefined;
    const names: string[] = [];
    for (const { name, dotDotDotToken } of fn.parameters) {
      if (!ts.isIdentifier(name) || dotDotDotToken || name.text === 'this') return undefined;
      names.push(name.text);
    }
    let plain = true;
    const isWritten = (node: ts.Node): boolean => {
      const { parent } = node;
      if ((parent as ts.NamedDeclaration).name === node) return !ts.isPropertyAccessExpression(parent) && !ts.isPropertyAssignment(parent);
      if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) return [K.PlusPlusToken, K.MinusMinusToken].includes(parent.operator);
      if (ts.isBinaryExpression(parent)) return parent.left === node && parent.operatorToken.kind >= K.FirstAssignment && parent.operatorToken.kind <= K.LastAssignment;
      if ((ts.isForInStatement(parent) || ts.isForOfStatement(parent)) && parent.initializer === node) return true;
      return ts.isPropertyAssignment(parent) && inPattern(parent) || ts.isArrayLiteralExpression(parent) && inPattern(parent);
    };
    const inPattern = (node: ts.Node): boolean => {
      for (let at = node; at !== fn; at = at.parent) {
        if ((ts.isObjectLiteralExpression(at) || ts.isArrayLiteralExpression(at)) && ts.isBinaryExpression(at.parent) &&
            at.parent.left === at && at.parent.operatorToken.kind === K.EqualsToken) return true;
        if ((ts.isObjectLiteralExpression(at) || ts.isArrayLiteralExpression(at)) && ts.isForOfStatement(at.parent) && at.parent.initializer === at) return true;
      }
      return false;
    };
    const visit = (node: ts.Node): void => {
      if (node.kind === K.ThisKeyword || ts.isIdentifier(node) && (node.text === 'arguments' || names.includes(node.text) &&
          (ts.isShorthandPropertyAssignment(node.parent) ? inPattern(node.parent) : isWritten(node)))) plain = false;
      if (plain) ts.forEachChild(node, visit);
    };
    visit(fn.body);
    return plain ? names : undefined;
  }

  function siteOf(fn: FunctionNode): ReturnSite | null {
    if (fn.asteriskToken || !fn.body || ts.isConstructorDeclaration(fn) || ts.isSetAccessor(fn)) return null;
    const places = placesOf(fn);
    if (!places) return null;
    const name = nameOf(fn), parameters = parametersOf(fn);
    return { key: `${file}:${begin(fn)}`, ...(name === undefined ? {} : { name }), async: hasModifier(fn, K.AsyncKeyword), ...(parameters ? { parameters } : {}), places };
  }

  return (start, end) => {
    if (tree.parseDiagnostics.length) return null;
    let found: FunctionNode | null = null;
    for (let node = (ts as unknown as TokenApi).getTokenAtPosition(tree, start); node; node = node.parent) {
      if (!hasBody(node) || begin(node) >= start || node.end < end) continue;
      found = node;
      if (nameOf(node) !== undefined) break;
    }
    if (!found) return null;
    if (!known.has(found)) known.set(found, siteOf(found));
    return known.get(found)!;
  };
}
