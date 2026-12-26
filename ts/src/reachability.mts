import { byteOffsets } from './source-text.mjs';
import { loadTypeScript } from './typescript-compiler.mjs';
import { parseSourceFile } from './typescript-source.mjs';

export type ReachabilityConstraint =
  | { kind: 'nonNegative'; min: 0 }
  | { kind: 'remainder'; divisor: number; min: number; max: number }
  | { kind: 'bitmask'; mask: number }
  | { kind: 'step'; step: number };

export interface ThresholdGapLike {
  interval: [number, number];
  alternate?: number;
  witness?: number;
  expected?: boolean | undefined;
  mutant?: boolean | undefined;
  constraint?: string;
}

export interface RoundingEquivalence {
  kind: 'equivalent' | 'likely-equivalent';
  reason: string;
}

interface TsSymbolLike {
  flags: number;
  declarations?: TsNode[];
}

interface TsDiagnosticLike {
  messageText?: unknown;
}

interface TsNode {
  kind: number;
  pos: number;
  end: number;
  parent?: TsNode;
  text?: string;
  name?: TsNode;
  expression?: TsNode;
  operand?: TsNode;
  operator?: number;
  operatorToken?: { kind: number; getText?: (sf?: TsSourceFile) => string };
  left?: TsNode;
  right?: TsNode;
  whenTrue?: TsNode;
  whenFalse?: TsNode;
  initializer?: TsNode;
  incrementor?: TsNode;
  statement?: TsNode;
  statements?: readonly TsNode[];
  elements?: readonly TsNode[];
  arguments?: readonly TsNode[];
  declarations?: readonly TsNode[];
  declarationList?: TsNode;
  flags?: number;
  parameters?: readonly TsNode[];
  body?: TsNode;
  variableDeclaration?: TsNode;
  clauses?: readonly TsNode[];
  importClause?: { name?: TsNode; namedBindings?: TsNode };
  locals?: Map<string, TsSymbolLike>;
  getStart?: (sf?: TsSourceFile) => number;
}

interface TsSourceFile extends TsNode {
  parseDiagnostics: readonly TsDiagnosticLike[];
  statements: readonly TsNode[];
}

interface TsCompilerLike {
  SyntaxKind: Record<string, number>;
  NodeFlags: Record<string, number>;
  SymbolFlags: Record<string, number>;
  ScriptTarget: { Latest: number };
  createSourceFile(fileName: string, sourceText: string, languageVersion: number, setParentNodes?: boolean): TsSourceFile;
  bindSourceFile(file: TsSourceFile, options: Record<string, unknown>): void;
  getTokenAtPosition(file: TsSourceFile, position: number): TsNode;
  forEachChild(node: TsNode, cbNode: (node: TsNode) => unknown): void;
  isParenthesizedExpression(node: TsNode): node is TsNode & { expression: TsNode };
  isNumericLiteral(node: TsNode): node is TsNode & { text: string };
  isPrefixUnaryExpression(node: TsNode): node is TsNode & { operator: number; operand: TsNode };
  isPostfixUnaryExpression(node: TsNode): node is TsNode & { operator: number; operand: TsNode };
  isStringLiteral(node: TsNode): boolean;
  isNoSubstitutionTemplateLiteral(node: TsNode): boolean;
  isTemplateExpression(node: TsNode): boolean;
  isArrayLiteralExpression(node: TsNode): boolean;
  isNewExpression(node: TsNode): node is TsNode & { expression: TsNode };
  isIdentifier(node: TsNode): node is TsNode & { text: string };
  isCallExpression(node: TsNode): node is TsNode & { expression: TsNode; arguments: readonly TsNode[] };
  isOptionalChain(node: TsNode): boolean;
  isPropertyAccessExpression(node: TsNode): node is TsNode & { expression: TsNode; name: TsNode & { text: string } };
  isWithStatement(node: TsNode): boolean;
  isObjectBindingPattern(node: TsNode): node is TsNode & { elements: readonly TsNode[] };
  isArrayBindingPattern(node: TsNode): node is TsNode & { elements: readonly TsNode[] };
  isBindingElement(node: TsNode): node is TsNode & { name: TsNode };
  isFunctionLike(node: TsNode): node is TsNode & { name?: TsNode; parameters?: readonly TsNode[]; body?: TsNode };
  isVariableDeclarationList(node: TsNode): node is TsNode & { flags: number; declarations: readonly TsNode[] };
  isForStatement(node: TsNode): node is TsNode & { initializer?: TsNode; incrementor?: TsNode; statement: TsNode };
  isForOfStatement(node: TsNode): node is TsNode & { initializer: TsNode | undefined };
  isForInStatement(node: TsNode): node is TsNode & { initializer: TsNode | undefined };
  isSourceFile(node: TsNode): node is TsSourceFile;
  isCatchClause(node: TsNode): node is TsNode & { variableDeclaration: TsNode | undefined };
  isCaseBlock(node: TsNode): node is TsNode & { clauses: readonly TsNode[] };
  isFunctionDeclaration(node: TsNode): node is TsNode & { name?: TsNode & { text: string } };
  isClassDeclaration(node: TsNode): node is TsNode & { name?: TsNode & { text: string } };
  isVariableStatement(node: TsNode): node is TsNode & { declarationList: TsNode & { flags: number; declarations: readonly TsNode[] } };
  isBlock(node: TsNode): node is TsNode & { statements: readonly TsNode[] };
  isModuleBlock(node: TsNode): node is TsNode & { statements: readonly TsNode[] };
  isCaseClause(node: TsNode): node is TsNode & { statements: readonly TsNode[] };
  isDefaultClause(node: TsNode): node is TsNode & { statements: readonly TsNode[] };
  isImportDeclaration(node: TsNode): node is TsNode & { importClause?: { name?: TsNode & { text: string }; namedBindings?: TsNode } };
  isNamedImports(node: TsNode): node is TsNode & { elements: readonly (TsNode & { name: TsNode & { text: string } })[] };
  isNamespaceImport(node: TsNode): node is TsNode & { name: TsNode & { text: string } };
  isSpreadElement(node: TsNode): boolean;
  isBinaryExpression(node: TsNode): node is TsNode & { operatorToken: { kind: number }; left: TsNode; right: TsNode };
  isConditionalExpression(node: TsNode): node is TsNode & { whenTrue: TsNode; whenFalse: TsNode };
  isExpressionStatement(node: TsNode): node is TsNode & { expression: TsNode };
  isAssignmentTarget(node: TsNode): boolean;
  isFunctionExpression(node: TsNode): node is TsNode & { name?: TsNode & { text: string } };
  isClassExpression(node: TsNode): node is TsNode & { name?: TsNode & { text: string } };
  isTypeOnlyImportOrExportDeclaration(node: TsNode): boolean;
}

function stripParens(node: TsNode | undefined, ts: TsCompilerLike): TsNode | undefined {
  while (node && ts.isParenthesizedExpression(node)) node = node.expression;
  return node;
}

function intLiteral(node: TsNode | undefined, ts: TsCompilerLike): number | undefined {
  node = stripParens(node, ts);
  if (!node) return undefined;
  if (ts.isNumericLiteral(node)) {
    const value = Number(node.text);
    return Number.isSafeInteger(value) ? value : undefined;
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) {
    const value = -Number(node.operand.text);
    return Number.isSafeInteger(value) ? value : undefined;
  }
  return undefined;
}

const sizeNames = ['length', 'size', 'byteLength'];
const typedArrays = ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array',
  'Float16Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array'];
// Which of the size properties a built-in value made by `new <name>(...)` has.
const constructedSizes = new Map<string, string[]>([
  ['Map', ['size']], ['Set', ['size']], ['Array', ['length']],
  ['ArrayBuffer', ['byteLength']], ['SharedArrayBuffer', ['byteLength']], ['DataView', ['byteLength']],
  ...typedArrays.map((name): [string, string[]] => [name, ['length', 'byteLength']]),
]);
// Calls of built-in functions that always return an array (or a string, for `String`).
const arrayFactories: Record<string, string[]> = { Object: ['keys', 'values', 'entries', 'getOwnPropertyNames', 'getOwnPropertySymbols'], Array: ['from', 'of'], Reflect: ['ownKeys'] };

// Whether `receiver.<property>` reads the size of a built-in value written in place. The name alone proves nothing:
// any object of the program's own may have a `length` or `size` that is negative.
function builtinSizeReceiver(receiver: TsNode | undefined, property: string, ts: TsCompilerLike, isGlobal: (name: string) => boolean): boolean {
  receiver = stripParens(receiver, ts);
  if (!receiver) return false;
  if (ts.isStringLiteral(receiver) || ts.isNoSubstitutionTemplateLiteral(receiver) || ts.isTemplateExpression(receiver) ||
      ts.isArrayLiteralExpression(receiver)) {
    return property === 'length';
  }
  if (ts.isNewExpression(receiver) && ts.isIdentifier(receiver.expression)) {
    const name = receiver.expression.text;
    return !!constructedSizes.get(name)?.includes(property) && isGlobal(name);
  }
  if (ts.isCallExpression(receiver) && !ts.isOptionalChain(receiver) && property === 'length') {
    const callee = receiver.expression;
    if (ts.isIdentifier(callee)) return callee.text === 'String' && isGlobal('String');
    if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && ts.isIdentifier(callee.name)) {
      // Own entries only: `constructor.from(x)` must not find `Object.prototype.constructor` in the table.
      const name = callee.expression.text;
      return Object.hasOwn(arrayFactories, name) && arrayFactories[name].includes(callee.name.text) && isGlobal(name);
    }
  }
  return false;
}

// A size read by its name only, for the hints that say "likely".
function hasSizeName(node: TsNode | undefined, ts: TsCompilerLike): boolean {
  node = stripParens(node, ts);
  return Boolean(node) && ts.isPropertyAccessExpression(node!) && sizeNames.includes(node.name.text);
}

function isNonNegativeExpr(node: TsNode | undefined, ts: TsCompilerLike, isGlobal: (name: string) => boolean = () => true): boolean {
  node = stripParens(node, ts);
  if (!node) return false;
  if (ts.isPropertyAccessExpression(node) && !ts.isOptionalChain(node) && sizeNames.includes(node.name.text)) {
    return builtinSizeReceiver(node.expression, node.name.text, ts, isGlobal);
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'Math' &&
      node.expression.name.text === 'abs') {
    return isGlobal('Math');
  }
  return false;
}

function positiveFiniteLiteral(node: TsNode | undefined, ts: TsCompilerLike): boolean {
  node = stripParens(node, ts);
  if (!node || !ts.isNumericLiteral(node)) return false;
  const value = Number(node.text);
  return Number.isFinite(value) && value > 0;
}

// Soundly checks whether an AST expression always produces a non-negative number (never finite negative and never -0),
// or NaN / +Infinity (where Math.floor and Math.trunc also agree).
function hasWithAncestor(node: TsNode | undefined, ts: TsCompilerLike): boolean {
  for (let cur = node?.parent; cur; cur = cur.parent) {
    if (ts.isWithStatement(cur)) return true;
  }
  return false;
}

function bindingNamesInPattern(name: TsNode | undefined, ts: TsCompilerLike, out: string[]): void {
  if (!name) return;
  if (ts.isIdentifier(name)) {
    out.push(name.text);
  } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) bindingNamesInPattern(el.name, ts, out);
    }
  }
}

function hasHoistedVarDecl(scopeNode: TsNode | undefined, target: string, ts: TsCompilerLike): boolean {
  let found = false;
  const walk = (node: TsNode | undefined): void => {
    if (found || !node) return;
    if (node !== scopeNode && ts.isFunctionLike(node)) return;
    if (ts.isVariableDeclarationList(node) && !(node.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const))) {
      for (const decl of node.declarations) {
        const names: string[] = [];
        bindingNamesInPattern(decl.name, ts, names);
        if (names.includes(target)) { found = true; return; }
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(scopeNode);
  return found;
}

// Resolve an identifier to its lexical `const` initializer only when declared earlier in an enclosing block
// with no shadowing (including for/for-of/for-in/hoisted var), TDZ, `with`, or reassignment.
function resolveConstInitializer(ident: TsNode | undefined, ts: TsCompilerLike): TsNode | null {
  if (!ident || !ts.isIdentifier(ident) || !ident.parent || hasWithAncestor(ident, ts)) return null;
  const target = ident.text;
  const refPos = ident.pos;
  for (let cur: TsNode = ident; cur?.parent; cur = cur.parent) {
    const parent = cur.parent;
    if (ts.isForStatement(parent) || ts.isForOfStatement(parent) || ts.isForInStatement(parent)) {
      const init = parent.initializer;
      if (init && ts.isVariableDeclarationList(init)) {
        for (const decl of init.declarations) {
          const names: string[] = [];
          bindingNamesInPattern(decl.name, ts, names);
          if (names.includes(target)) return null;
        }
      }
    }
    if (ts.isFunctionLike(parent)) {
      if (hasHoistedVarDecl(parent.body, target, ts)) return null;
      if (parent.parameters) {
        for (const param of parent.parameters) {
          const names: string[] = [];
          bindingNamesInPattern(param.name, ts, names);
          if (names.includes(target)) return null;
        }
      }
      if (parent.name && ts.isIdentifier(parent.name) && parent.name.text === target) return null;
    }
    if (ts.isSourceFile(parent) && hasHoistedVarDecl(parent, target, ts)) return null;
    if (ts.isCatchClause(parent) && parent.variableDeclaration) {
      const names: string[] = [];
      bindingNamesInPattern(parent.variableDeclaration.name, ts, names);
      if (names.includes(target)) return null;
    }
    if (ts.isCaseBlock(parent)) {
      // All case/default clauses in a switch share one lexical scope; bail if any clause declares `target`
      // unless it's a single prior const in the current clause (already checked below).
      for (const clause of parent.clauses ?? []) {
        if (clause === cur) continue;
        for (const stmt of clause.statements ?? []) {
          if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === target) return null;
          if (ts.isClassDeclaration(stmt) && stmt.name?.text === target) return null;
          if (ts.isVariableStatement(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
              const names: string[] = [];
              bindingNamesInPattern(decl.name, ts, names);
              if (names.includes(target)) return null;
            }
          }
        }
      }
    }
    if (ts.isBlock(parent) || ts.isSourceFile(parent) || ts.isModuleBlock(parent) || ts.isCaseClause(parent) || ts.isDefaultClause(parent)) {
      const stmts = parent.statements ?? [];
      for (let i = stmts.length - 1; i >= 0; i--) {
        const stmt = stmts[i];
        if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === target) return null;
        if (ts.isClassDeclaration(stmt) && stmt.name?.text === target) return null;
        if (ts.isImportDeclaration(stmt)) {
          const ic = stmt.importClause;
          if (ic?.name?.text === target) return null;
          if (ic?.namedBindings && ts.isNamedImports(ic.namedBindings)) {
            if (ic.namedBindings.elements.some((el) => el.name?.text === target)) return null;
          } else if (ic?.namedBindings && ts.isNamespaceImport(ic.namedBindings) && ic.namedBindings.name.text === target) {
            return null;
          }
        }
        if (ts.isVariableStatement(stmt)) {
          const isConst = Boolean(stmt.declarationList.flags & ts.NodeFlags.Const);
          for (const decl of stmt.declarationList.declarations) {
            const names: string[] = [];
            bindingNamesInPattern(decl.name, ts, names);
            if (!names.includes(target)) continue;
            if (!isConst || !decl.name || !ts.isIdentifier(decl.name) || !decl.initializer) return null;
            if (stmt.end > refPos) return null;
            return decl.initializer;
          }
        }
      }
    }
  }
  return null;
}

// Untyped property accesses like `.length` / `.size` / `.byteLength` and `Math.sqrt(-0) === -0` are excluded here
// so distinguishable mutations on custom objects or signed-zero chains are never suppressed.
export function isProvablyNonNegativeNode(node: TsNode | undefined, ts: TsCompilerLike = loadTypeScript(), depth = 0, seen = new Set<TsNode>()): boolean {
  if (!node || depth > 12) return false;
  node = stripParens(node, ts);
  if (!node) return false;
  if (ts.isIdentifier(node)) {
    const init = resolveConstInitializer(node, ts);
    if (!init || seen.has(init)) return false;
    seen.add(init);
    return isProvablyNonNegativeNode(init, ts, depth + 1, seen);
  }
  if (ts.isNumericLiteral(node)) {
    const value = Number(node.text);
    return Number.isFinite(value) && value >= 0;
  }
  if (ts.isCallExpression(node) && !ts.isOptionalChain(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'Math' &&
      ts.isIdentifier(node.expression.name)) {
    const fn = node.expression.name.text;
    const args = node.arguments;
    if (fn === 'abs' || fn === 'hypot' || fn === 'clz32') return true;
    if (fn === 'max' && args.length >= 1 && !args.some(ts.isSpreadElement)) {
      return args.some((arg) => isProvablyNonNegativeNode(arg, ts, depth + 1, seen));
    }
    if (fn === 'min' && args.length >= 1 && !args.some(ts.isSpreadElement)) {
      return args.every((arg) => isProvablyNonNegativeNode(arg, ts, depth + 1, seen));
    }
    if (['floor', 'ceil', 'round', 'trunc'].includes(fn) && args.length === 1 && !ts.isSpreadElement(args[0])) {
      return isProvablyNonNegativeNode(args[0], ts, depth + 1, seen);
    }
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (op === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken) return true;
    if (op === ts.SyntaxKind.PercentToken) {
      return isProvablyNonNegativeNode(node.left, ts, depth + 1, seen);
    }
    if (op === ts.SyntaxKind.PlusToken || op === ts.SyntaxKind.AsteriskToken) {
      return isProvablyNonNegativeNode(node.left, ts, depth + 1, seen) && isProvablyNonNegativeNode(node.right, ts, depth + 1, seen);
    }
    if (op === ts.SyntaxKind.SlashToken) {
      return isProvablyNonNegativeNode(node.left, ts, depth + 1, seen) && positiveFiniteLiteral(node.right, ts);
    }
  }
  if (ts.isConditionalExpression(node)) {
    return isProvablyNonNegativeNode(node.whenTrue, ts, depth + 1, seen) && isProvablyNonNegativeNode(node.whenFalse, ts, depth + 1, seen);
  }
  return false;
}

function isLikelyNonNegativeDomainNode(node: TsNode | undefined, ts: TsCompilerLike, depth = 0): boolean {
  if (!node || depth > 12) return false;
  node = stripParens(node, ts);
  if (!node || ts.isNumericLiteral(node)) return false;
  if (hasSizeName(node, ts) || isNonNegativeExpr(node, ts) || isProvablyNonNegativeNode(node, ts, depth)) return true;
  if (ts.isCallExpression(node) && !ts.isOptionalChain(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'Math' &&
      ts.isIdentifier(node.expression.name) && node.expression.name.text === 'sqrt') {
    return true;
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (op === ts.SyntaxKind.PlusToken) {
      const left = stripParens(node.left, ts);
      const right = stripParens(node.right, ts);
      return (isLikelyNonNegativeDomainNode(node.left, ts, depth + 1) || Boolean(left && ts.isNumericLiteral(left))) &&
        (isLikelyNonNegativeDomainNode(node.right, ts, depth + 1) || Boolean(right && ts.isNumericLiteral(right)));
    }
    if (op === ts.SyntaxKind.SlashToken || op === ts.SyntaxKind.AsteriskToken) {
      return isLikelyNonNegativeDomainNode(node.left, ts, depth + 1) || isLikelyNonNegativeDomainNode(node.right, ts, depth + 1);
    }
  }
  return false;
}

// Classify whether `Math.floor(arg)` and `Math.trunc(arg)` are provably equivalent or likely equivalent.
export function classifyRoundingEquivalence(argNode: TsNode | undefined, ts: TsCompilerLike = loadTypeScript()): RoundingEquivalence | null {
  const node = stripParens(argNode, ts);
  if (!node) return null;
  if (isProvablyNonNegativeNode(node, ts)) {
    return {
      kind: 'equivalent',
      reason: 'Equivalent mutant: argument is provably non-negative, so Math.floor and Math.trunc return the same value',
    };
  }
  if (isLikelyNonNegativeDomainNode(node, ts)) {
    return {
      kind: 'likely-equivalent',
      reason: 'likely equivalent: Math.floor and Math.trunc agree on non-negative values; only a negative value or divisor makes this expression negative',
    };
  }
  return null;
}

export function classifyRoundingEquivalenceText(exprText: unknown, ts: TsCompilerLike = loadTypeScript()): RoundingEquivalence | null {
  if (typeof exprText !== 'string' || !exprText.trim()) return null;
  const sf = ts.createSourceFile('round.ts', `(${exprText});`, ts.ScriptTarget.Latest, true);
  if (sf.parseDiagnostics.length || sf.statements.length !== 1 || !ts.isExpressionStatement(sf.statements[0])) {
    return null;
  }
  return classifyRoundingEquivalence(sf.statements[0].expression, ts);
}

// Bind the file lazily, only when a constraint relies on a built-in name. A parsed LHS alone has no enclosing scope.
export function subjectReachability(file: string, input: Buffer | string, ts: TsCompilerLike = loadTypeScript()): (lhs: string, position: number) => ReachabilityConstraint | null {
  let tree: TsSourceFile | undefined;
  const written = new Set<string>();
  function isGlobal(name: string, position: number): boolean {
    if (!tree) {
      tree = parseSourceFile(ts, file, input.toString('utf8')) as TsSourceFile;
      if (tree.parseDiagnostics.length) return false;
      ts.bindSourceFile(tree, {});
      function writes(node: TsNode): void {
        if (ts.isIdentifier(node) && ts.isAssignmentTarget(node)) written.add(node.text);
        ts.forEachChild(node, writes);
      }
      writes(tree);
    }
    if (tree.parseDiagnostics.length || written.has(name)) return false;
    for (let scope: TsNode | undefined = ts.getTokenAtPosition(tree, position); scope; scope = scope.parent) {
      if (ts.isWithStatement(scope)) return false;
      if ((ts.isFunctionExpression(scope) || ts.isClassExpression(scope)) && scope.name?.text === name) return false;
      const local = scope.locals?.get(name);
      if (!local) continue;
      if (local.flags & (ts.SymbolFlags.Value | ts.SymbolFlags.ExportValue)) return false;
      if (local.flags & ts.SymbolFlags.Alias && local.declarations?.some((d) => !ts.isTypeOnlyImportOrExportDeclaration(d))) return false;
    }
    return true;
  }
  return (lhs: string, position: number) => extractReachability(lhs, ts, name => isGlobal(name, position));
}

// Extract a sound integer reachability constraint from the outer operator of a comparison's LHS.
export function extractReachability(lhsText: unknown, ts: TsCompilerLike = loadTypeScript(), isGlobal?: (name: string) => boolean): ReachabilityConstraint | null {
  if (typeof lhsText !== 'string' || !lhsText.trim()) return null;
  const wrapped = `(${lhsText});`;
  const sf = ts.createSourceFile('lhs.ts', wrapped, ts.ScriptTarget.Latest, true);
  if (sf.parseDiagnostics.length || sf.statements.length !== 1 || !ts.isExpressionStatement(sf.statements[0])) {
    return null;
  }
  const node = stripParens(sf.statements[0].expression, ts);
  if (!node) return null;

  if (isNonNegativeExpr(node, ts, isGlobal)) {
    return { kind: 'nonNegative', min: 0 };
  }

  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    const leftLit = intLiteral(node.left, ts);
    const rightLit = intLiteral(node.right, ts);

    if (op === ts.SyntaxKind.PercentToken && rightLit !== undefined && rightLit > 0) {
      const nonNeg = isNonNegativeExpr(node.left, ts, isGlobal);
      return { kind: 'remainder', divisor: rightLit, min: nonNeg ? 0 : -(rightLit - 1), max: rightLit - 1 };
    }

    if (op === ts.SyntaxKind.AmpersandToken) {
      const mask = rightLit !== undefined ? rightLit : leftLit;
      if (mask !== undefined && mask >= 0 && mask <= 0x7fffffff) {
        return { kind: 'bitmask', mask };
      }
    }

    if (op === ts.SyntaxKind.LessThanLessThanToken && rightLit !== undefined && rightLit >= 1 && rightLit <= 30) {
      return { kind: 'step', step: 1 << rightLit };
    }
  }

  return null;
}

export function isReachable(value: number, constraint: ReachabilityConstraint | null | undefined): boolean {
  if (!Number.isSafeInteger(value)) return false;
  if (!constraint) return true;
  switch (constraint.kind) {
    case 'nonNegative':
      return value >= constraint.min;
    case 'remainder':
      return value >= constraint.min && value <= constraint.max;
    case 'bitmask':
      return value >= 0 && value <= constraint.mask && ((value & ~constraint.mask) === 0);
    case 'step':
      return value % constraint.step === 0;
    default:
      return true;
  }
}

// Find the smallest reachable integer >= start (up to limit), or null if none exists.
export function nextReachableAtOrAbove(start: number, limit: number, constraint: ReachabilityConstraint | null | undefined): number | null {
  if (start > limit) return null;
  if (!constraint) return start;
  switch (constraint.kind) {
    case 'nonNegative': {
      const v = Math.max(start, constraint.min);
      return v <= limit ? v : null;
    }
    case 'remainder': {
      const v = Math.max(start, constraint.min);
      const hi = Math.min(limit, constraint.max);
      return v <= hi ? v : null;
    }
    case 'step': {
      const s = constraint.step;
      const rem = ((start % s) + s) % s;
      const v = rem === 0 ? start : start + (s - rem);
      return Number.isSafeInteger(v) && v <= limit ? v : null;
    }
    case 'bitmask': {
      const mask = constraint.mask;
      const lo = Math.max(0, start);
      const hi = Math.min(mask, limit);
      if (lo > hi) return null;
      // Compute smallest v >= lo such that (v & ~mask) === 0 via bit trick:
      // For any bit in lo that is outside mask, clear lower bits and carry into the lowest mask bit above it.
      let v = lo;
      const bad = v & ~mask;
      if (bad !== 0) {
        const highestBadBit = 1 << (31 - Math.clz32(bad));
        // Find lowest mask bit strictly above highestBadBit that is not already set in v.
        const aboveFreeMask = (mask & ~v) & (~((highestBadBit << 1) - 1));
        if (aboveFreeMask === 0) return null;
        const carryBit = aboveFreeMask & -aboveFreeMask;
        v = (v & ~(carryBit - 1)) | carryBit;
      }
      return v <= hi ? v : null;
    }
    default:
      return start;
  }
}

// Find the largest reachable integer <= end (down to floor), or null if none exists.
export function prevReachableAtOrBelow(end: number, floor: number, constraint: ReachabilityConstraint | null | undefined): number | null {
  if (end < floor) return null;
  if (!constraint) return end;
  switch (constraint.kind) {
    case 'nonNegative': {
      const lo = Math.max(floor, constraint.min);
      return end >= lo ? end : null;
    }
    case 'remainder': {
      const lo = Math.max(floor, constraint.min);
      const v = Math.min(end, constraint.max);
      return v >= lo ? v : null;
    }
    case 'step': {
      const s = constraint.step;
      const rem = ((end % s) + s) % s;
      const v = end - rem;
      return Number.isSafeInteger(v) && v >= floor ? v : null;
    }
    case 'bitmask': {
      const mask = constraint.mask;
      const lo = Math.max(0, floor);
      const hi = Math.min(mask, end);
      if (lo > hi) return null;
      let v = hi;
      const bad = v & ~mask;
      if (bad !== 0) {
        const highestBadBit = 1 << (31 - Math.clz32(bad));
        // Keep bits above highestBadBit masked by `mask`, and set all mask bits below highestBadBit.
        v = (v & ~(highestBadBit - 1) & ~highestBadBit & mask) | (mask & (highestBadBit - 1));
      }
      return v >= lo ? v : null;
    }
    default:
      return end;
  }
}

function evaluateOp(operator: string, lhs: number, rhs: number): boolean | undefined {
  switch (operator) {
    case '<': return lhs < rhs;
    case '<=': return lhs <= rhs;
    case '>': return lhs > rhs;
    case '>=': return lhs >= rhs;
  }
}

// Filter a thresholdGap result using an extracted reachability constraint.
// Returns null when no reachable integer can distinguish any feasible alternate threshold from `threshold`.
export function filterReachableThresholdGap(gap: ThresholdGapLike | null | undefined, constraint: ReachabilityConstraint | null | undefined, threshold: number, operator: string, observations: number[] = []): ThresholdGapLike | null | undefined {
  if (!gap || !constraint) return gap;
  // Soundness guard: only apply the constraint if every observed LHS value actually obeys it.
  if (observations.length > 0 && observations.some(v => !isReachable(v, constraint))) {
    return gap;
  }
  const [lo, hi] = gap.interval;
  const upper = operator === '>' || operator === '<=';

  // Check both directions from threshold inside [lo, hi] for the nearest reachable distinguishing witness.
  // For upper-inclusive (`>` / `<=`):
  //   - alt > threshold separates values v in (threshold, alt] -> need reachable v in [threshold + 1, hi].
  //   - alt < threshold separates values v in (alt, threshold] -> need reachable v in [lo + 1, threshold].
  // For lower-inclusive (`<` / `>=`):
  //   - alt < threshold separates values v in [alt, threshold) -> need reachable v in [lo, threshold - 1].
  //   - alt > threshold separates values v in [threshold, alt) -> need reachable v in [threshold, hi - 1].
  const checkAbove = () => {
    if (threshold >= hi) return null;
    if (upper) {
      const v = nextReachableAtOrAbove(threshold + 1, hi, constraint);
      if (v === null) return null;
      return { alternate: v, witness: v };
    }
    const v = nextReachableAtOrAbove(threshold, hi - 1, constraint);
    if (v === null) return null;
    return { alternate: v + 1, witness: v };
  };

  const checkBelow = () => {
    if (lo >= threshold) return null;
    if (upper) {
      const v = prevReachableAtOrBelow(threshold, lo + 1, constraint);
      if (v === null) return null;
      return { alternate: v - 1, witness: v };
    }
    const v = prevReachableAtOrBelow(threshold - 1, lo, constraint);
    if (v === null) return null;
    return { alternate: v, witness: v };
  };

  const chosen = upper ? (checkAbove() ?? checkBelow()) : (checkBelow() ?? checkAbove());
  if (!chosen) return null;
  return {
    interval: gap.interval,
    alternate: chosen.alternate,
    witness: chosen.witness,
    expected: evaluateOp(operator, chosen.witness, threshold),
    mutant: evaluateOp(operator, chosen.witness, chosen.alternate),
    constraint: constraint.kind,
  };
}

// Check whether the exact equality boundary `lhs === threshold` is reachable under the constraint.
export function isBoundaryReachable(constraint: ReachabilityConstraint | null | undefined, threshold: number, observations: number[] = []): boolean {
  if (!constraint) return true;
  if (observations.length > 0 && observations.some(v => !isReachable(v, constraint))) return true;
  return isReachable(threshold, constraint);
}

export function createLoopCounterLookup(input: Buffer | string, ts: TsCompilerLike = loadTypeScript()) {
  let text: string | undefined;
  let offsets: Uint32Array | undefined;
  let tree: TsSourceFile | undefined;
  const source = () => text ??= input.toString('utf8');

  // Site boundaries are UTF-8 byte offsets. Fill the unused low-surrogate slots before binary search.
  function charOffset(byte: number): number {
    if (!offsets) {
      offsets = byteOffsets(source());
      for (let i = 1; i < offsets.length; i++) {
        if (offsets[i] === 0) offsets[i] = offsets[i - 1]!;
      }
    }
    let low = 0;
    let high = offsets.length - 1;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (offsets[mid]! < byte) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  function lookup(siteOffset: number, lhsText: unknown) {
    if (typeof lhsText !== 'string' || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(lhsText.trim())) return null;
    // Keep TS parsing even for TSX subjects, including cached diagnostics.
    tree ??= parseSourceFile(ts, 'loop.ts', source()) as TsSourceFile;
    return loopCounterAt(tree, siteOffset, lhsText.trim(), ts);
  }
  return { charOffset, lookup };
}

export function extractLoopCounterNonNegative(sourceText: string, siteOffset: number, lhsText: unknown, ts: TsCompilerLike = loadTypeScript()): { kind: 'nonNegative'; min: 0 } | null {
  return createLoopCounterLookup(sourceText, ts).lookup(siteOffset, lhsText);
}

// Check for a non-negative, monotonically incremented counter without downward mutation in the body.
function loopCounterAt(sf: TsSourceFile, siteOffset: number, name: string, ts: TsCompilerLike): { kind: 'nonNegative'; min: 0 } | null {
  if (sf.parseDiagnostics.length) return null;

  function initNonNegative(forNode: TsNode & { initializer?: TsNode }): boolean {
    const init = forNode.initializer;
    if (!init || !ts.isVariableDeclarationList(init)) return false;
    for (const decl of init.declarations) {
      if (decl.name && ts.isIdentifier(decl.name) && decl.name.text === name && decl.initializer) {
        const val = intLiteral(decl.initializer, ts);
        if (val !== undefined && val >= 0) return true;
      }
    }
    return false;
  }

  function incrementorNonDecreasing(forNode: TsNode & { incrementor?: TsNode }): boolean {
    const inc = stripParens(forNode.incrementor, ts);
    if (!inc) return false;
    if ((ts.isPostfixUnaryExpression(inc) || ts.isPrefixUnaryExpression(inc)) &&
        inc.operator === ts.SyntaxKind.PlusPlusToken &&
        ts.isIdentifier(inc.operand) && inc.operand.text === name) {
      return true;
    }
    if (ts.isBinaryExpression(inc) && inc.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken &&
        ts.isIdentifier(inc.left) && inc.left.text === name) {
      const step = intLiteral(inc.right, ts);
      return step !== undefined && step >= 0;
    }
    return false;
  }

  function bodyMutatesName(body: TsNode): boolean {
    let mutated = false;
    (function walk(node: TsNode): void {
      if (mutated) return;
      if (ts.isBinaryExpression(node) &&
          node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
        const left = stripParens(node.left, ts);
        if (left && ts.isIdentifier(left) && left.text === name) {
          mutated = true;
          return;
        }
      }
      if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
          (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
        const operand = stripParens(node.operand, ts);
        if (operand && ts.isIdentifier(operand) && operand.text === name) {
          mutated = true;
          return;
        }
      }
      ts.forEachChild(node, walk);
    })(body);
    return mutated;
  }

  const bindsName = (binding: TsNode | undefined): boolean => {
    const names: string[] = [];
    bindingNamesInPattern(binding, ts, names);
    return names.includes(name);
  };
  const statementDeclares = (stmt: TsNode): boolean => ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name?.text === name) ||
    (ts.isVariableStatement(stmt) && stmt.declarationList.declarations.some((decl) => bindsName(decl.name)));
  // Whether `scope` itself declares `name` for the code inside it.
  function declaresName(scope: TsNode): boolean {
    if (ts.isBlock(scope) || ts.isCaseClause(scope) || ts.isDefaultClause(scope)) return scope.statements.some(statementDeclares);
    if (ts.isCaseBlock(scope)) return scope.clauses.some((clause) => (clause.statements ?? []).some(statementDeclares));
    if (ts.isCatchClause(scope)) return Boolean(scope.variableDeclaration) && bindsName(scope.variableDeclaration!.name);
    if (ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope)) {
      const init = scope.initializer;
      return Boolean(init) && ts.isVariableDeclarationList(init!) && init.declarations.some((decl) => bindsName(decl.name));
    }
    if (ts.isClassExpression(scope)) return scope.name?.text === name;
    if (ts.isFunctionLike(scope)) {
      return (scope.parameters ?? []).some((param) => bindsName(param.name)) ||
        (ts.isFunctionExpression(scope) && scope.name?.text === name) ||
        (scope.body !== undefined && hasHoistedVarDecl(scope.body, name, ts));
    }
    return false;
  }

  let found = false;
  (function visit(node: TsNode, shadowed = false): void {
    if (found) return;
    if (node.pos <= siteOffset && siteOffset <= node.end) {
      if (ts.isForStatement(node) && initNonNegative(node) && incrementorNonDecreasing(node) && !bodyMutatesName(node.statement)) {
        // Verify no scope around `siteOffset` inside the loop body declares `name` again: a declaration anywhere in
        // such a scope (before the site too, as a sibling statement) hides the counter there.
        let innerShadowed = false;
        (function checkShadow(inner: TsNode): void {
          if (innerShadowed || inner === node.initializer) return;
          if (inner.pos <= siteOffset && siteOffset <= inner.end) {
            if (declaresName(inner)) {
              innerShadowed = true;
              return;
            }
            ts.forEachChild(inner, checkShadow);
          }
        })(node.statement);
        if (!innerShadowed) {
          found = true;
          return;
        }
      }
      ts.forEachChild(node, (child) => visit(child, shadowed));
    }
  })(sf);

  return found ? { kind: 'nonNegative', min: 0 } : null;
}
