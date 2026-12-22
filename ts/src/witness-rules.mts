import type ts from 'typescript';
import { loadTypeScript } from './typescript-compiler.mjs';
import { parseSourceFile } from './typescript-source.mjs';
import { orderRules, type OrderProjection, type SortConstraint, type WitnessParameter } from './witness-order.mjs';

const tsCompiler: typeof ts = loadTypeScript();

export interface WitnessProposalEdit {
  path: Array<number | string>;
  next: unknown;
  original: unknown;
  mutant: unknown;
  insert?: boolean;
  append?: boolean;
}

export interface WitnessRule {
  rule: string;
  node: ts.Node;
  replacement: string;
  name?: string;
  parameters?: WitnessParameter[];
  constraints?: unknown[];
  order?: boolean;
  outcome?: (args: unknown[], expected: unknown) => string | null;
  propose: (args: unknown[], fixture?: { expected?: unknown; projection?: OrderProjection | null }) => WitnessProposalEdit[];
}

interface OperandRef {
  index?: number;
  field?: string;
  node?: ts.Node;
  text?: string;
  value?: number;
}

type TypeDeclNode = ts.InterfaceDeclaration | ts.TypeAliasDeclaration;

export const parseSource = (file: string, source: string): ts.SourceFile => parseSourceFile(tsCompiler, file, source);

export function bare(node: ts.Node): ts.Node;
export function bare(node: ts.Node | undefined): ts.Node | undefined;
export function bare(node: ts.Node | undefined): ts.Node | undefined {
  while (node && tsCompiler.isParenthesizedExpression(node)) node = node.expression;
  return node;
}

export function integer(node: ts.Node | undefined): number | undefined {
  node = bare(node);
  if (!node) return undefined;
  const literal = tsCompiler.isNumericLiteral(node) ? node
    : tsCompiler.isPrefixUnaryExpression(node) && node.operator === tsCompiler.SyntaxKind.MinusToken && tsCompiler.isNumericLiteral(node.operand)
      ? node.operand : null;
  if (!literal) return undefined;
  const value = Number(literal.text) * (literal === node ? 1 : -1);
  return Number.isSafeInteger(value) ? value : undefined;
}

const ordered = new Map<number, (left: number, right: number) => boolean>([
  [tsCompiler.SyntaxKind.LessThanToken, (left: number, right: number) => left < right],
  [tsCompiler.SyntaxKind.LessThanEqualsToken, (left: number, right: number) => left <= right],
  [tsCompiler.SyntaxKind.GreaterThanToken, (left: number, right: number) => left > right],
  [tsCompiler.SyntaxKind.GreaterThanEqualsToken, (left: number, right: number) => left >= right],
]);

function collectTypeDecls(tree: ts.SourceFile): Map<string, TypeDeclNode> {
  const decls = new Map<string, TypeDeclNode>();
  const ambiguous = new Set<string>();
  for (const stmt of tree.statements) {
    if (tsCompiler.isInterfaceDeclaration(stmt) && stmt.name) {
      const name: string = stmt.name.text;
      if (stmt.typeParameters?.length || stmt.heritageClauses?.length || decls.has(name)) {
        ambiguous.add(name);
        decls.delete(name);
      } else if (!ambiguous.has(name)) {
        decls.set(name, stmt);
      }
    } else if (tsCompiler.isTypeAliasDeclaration(stmt) && stmt.name) {
      const name: string = stmt.name.text;
      if (stmt.typeParameters?.length || decls.has(name)) {
        ambiguous.add(name);
        decls.delete(name);
      } else if (!ambiguous.has(name)) {
        decls.set(name, stmt);
      }
    }
  }
  return decls;
}

function recordMembersOf(node: ts.TypeNode | ts.InterfaceDeclaration | undefined, typeDecls: Map<string, TypeDeclNode> | null, seen: Set<string>): ts.NodeArray<ts.TypeElement> | null {
  if (!node) return null;
  if (tsCompiler.isTypeLiteralNode(node)) return node.members;
  if (tsCompiler.isInterfaceDeclaration(node)) return node.members;
  if (tsCompiler.isTypeReferenceNode(node) && tsCompiler.isIdentifier(node.typeName)) {
    const name: string = node.typeName.text;
    if (seen.has(name)) return null;
    const decl = typeDecls?.get(name);
    if (!decl) return null;
    const nextSeen = new Set(seen);
    nextSeen.add(name);
    if (tsCompiler.isInterfaceDeclaration(decl)) return decl.members;
    if (tsCompiler.isTypeAliasDeclaration(decl)) return recordMembersOf(decl.type, typeDecls, nextSeen);
  }
  return null;
}

function parameterShape(type: ts.TypeNode | undefined, typeDecls: Map<string, TypeDeclNode> | null = null, seen: Set<string> = new Set()): WitnessParameter['shape'] | null {
  if (!type) return null;
  if (type.kind === tsCompiler.SyntaxKind.StringKeyword) return 'string';
  if (type.kind === tsCompiler.SyntaxKind.NumberKeyword) return 'number';
  if (tsCompiler.isTypeOperatorNode(type) && type.operator === tsCompiler.SyntaxKind.ReadonlyKeyword) {
    return parameterShape(type.type, typeDecls, seen);
  }
  if (tsCompiler.isTypeReferenceNode(type) && tsCompiler.isIdentifier(type.typeName)) {
    const refName: string = type.typeName.text;
    if ((refName === 'Array' || refName === 'ReadonlyArray') && type.typeArguments?.length === 1) {
      const elem = type.typeArguments[0];
      if (elem.kind === tsCompiler.SyntaxKind.NumberKeyword) return 'array';
      const elemMembers = recordMembersOf(elem, typeDecls, seen);
      if (elemMembers) {
        const fields: [string, string][] = [];
        for (const member of elemMembers) {
          if (!tsCompiler.isPropertySignature(member) || member.questionToken || !member.name || !tsCompiler.isIdentifier(member.name) ||
              member.name.text === '__proto__' || (member.type?.kind !== tsCompiler.SyntaxKind.NumberKeyword && member.type?.kind !== tsCompiler.SyntaxKind.StringKeyword)) return null;
          fields.push([member.name.text, member.type.kind === tsCompiler.SyntaxKind.NumberKeyword ? 'number' : 'string']);
        }
        return fields.length && new Set(fields.map(([name]) => name)).size === fields.length
          ? { items: { record: Object.fromEntries(fields) } } : null;
      }
      return null;
    }
    if (!seen.has(refName) && typeDecls?.has(refName)) {
      const decl = typeDecls.get(refName)!;
      const nextSeen = new Set(seen);
      nextSeen.add(refName);
      if (tsCompiler.isTypeAliasDeclaration(decl)) return parameterShape(decl.type, typeDecls, nextSeen);
      if (tsCompiler.isInterfaceDeclaration(decl)) {
        const fields: string[] = decl.members
          .filter((member): member is ts.PropertySignature => tsCompiler.isPropertySignature(member) && !member.questionToken &&
            Boolean(member.name) && tsCompiler.isIdentifier(member.name) && member.type?.kind === tsCompiler.SyntaxKind.NumberKeyword)
          .map(member => (member.name as ts.Identifier).text)
          .filter(name => name !== '__proto__');
        return fields.length ? fields : null;
      }
    }
  }
  if (tsCompiler.isArrayTypeNode(type) && type.elementType.kind === tsCompiler.SyntaxKind.NumberKeyword) return 'array';
  if (tsCompiler.isArrayTypeNode(type)) {
    const elemMembers = recordMembersOf(type.elementType, typeDecls, seen);
    if (elemMembers) {
      const fields: [string, string][] = [];
      for (const member of elemMembers) {
        if (!tsCompiler.isPropertySignature(member) || member.questionToken || !member.name || !tsCompiler.isIdentifier(member.name) ||
            member.name.text === '__proto__' || (member.type?.kind !== tsCompiler.SyntaxKind.NumberKeyword && member.type?.kind !== tsCompiler.SyntaxKind.StringKeyword)) return null;
        fields.push([member.name.text, member.type.kind === tsCompiler.SyntaxKind.NumberKeyword ? 'number' : 'string']);
      }
      return fields.length && new Set(fields.map(([name]) => name)).size === fields.length
        ? { items: { record: Object.fromEntries(fields) } } : null;
    }
    return null;
  }
  if (!tsCompiler.isTypeLiteralNode(type)) return null;
  const fields: string[] = type.members
    .filter((member): member is ts.PropertySignature => tsCompiler.isPropertySignature(member) && !member.questionToken &&
      Boolean(member.name) && tsCompiler.isIdentifier(member.name) && member.type?.kind === tsCompiler.SyntaxKind.NumberKeyword)
    .map(member => (member.name as ts.Identifier).text)
    .filter(name => name !== '__proto__');
  return fields.length ? fields : null;
}

export function functionParts(statement: ts.Statement): [ts.Identifier, ts.FunctionDeclaration | ts.ArrowFunction][] {
  if (!tsCompiler.canHaveModifiers(statement)) return [];
  const modifiers = tsCompiler.getModifiers(statement);
  if (!modifiers?.some(modifier => modifier.kind === tsCompiler.SyntaxKind.ExportKeyword) ||
      modifiers.some(modifier => modifier.kind === tsCompiler.SyntaxKind.DefaultKeyword)) return [];
  if (tsCompiler.isFunctionDeclaration(statement) && statement.name) return [[statement.name, statement]];
  if (!tsCompiler.isVariableStatement(statement) || !(statement.declarationList.flags & tsCompiler.NodeFlags.Const)) return [];
  return statement.declarationList.declarations
    .filter((decl): decl is ts.VariableDeclaration & { name: ts.Identifier; initializer: ts.ArrowFunction } =>
      Boolean(decl.initializer) && tsCompiler.isArrowFunction(decl.initializer!) && tsCompiler.isIdentifier(decl.name))
    .map(decl => [decl.name, decl.initializer]);
}

function bodyExpression(fn: ts.FunctionDeclaration | ts.ArrowFunction): ts.Node | null {
  if (!fn.body || fn.asteriskToken) return null;
  const modifiers = tsCompiler.canHaveModifiers(fn) ? tsCompiler.getModifiers(fn) : undefined;
  if (modifiers?.some(modifier => modifier.kind === tsCompiler.SyntaxKind.AsyncKeyword)) return null;
  if (!tsCompiler.isBlock(fn.body)) return bare(fn.body) ?? null;
  const [statement] = fn.body.statements;
  return fn.body.statements.length === 1 && tsCompiler.isReturnStatement(statement) && statement.expression ? bare(statement.expression) ?? null : null;
}

function reference(node: ts.Node, parameters: WitnessParameter[]): OperandRef | null {
  node = bare(node)!;
  if (tsCompiler.isIdentifier(node)) {
    const index = parameters.findIndex(param => param.name === node.text);
    return parameters[index]?.shape === 'number' ? { index, node, text: node.text } : null;
  }
  if (tsCompiler.isPropertyAccessExpression(node) && !node.questionDotToken && tsCompiler.isIdentifier(node.expression)) {
    const index = parameters.findIndex(param => param.name === (node.expression as ts.Identifier).text);
    const field: string = node.name.text;
    const shape = parameters[index]?.shape;
    return Array.isArray(shape) && shape.includes(field) ? { index, field, node, text: node.getText() } : null;
  }
  const value = integer(node);
  return value === undefined ? null : { value };
}

const read = (args: unknown[], ref: OperandRef): number => ref.index === undefined ? ref.value!
  : ref.field === undefined ? args[ref.index] as number : (args[ref.index] as Record<string, number>)[ref.field];

function comparisonRules(parameters: WitnessParameter[], expression: ts.BinaryExpression): WitnessRule[] {
  const evaluate = ordered.get(expression.operatorToken.kind);
  if (!evaluate) return [];
  const leftRef = reference(expression.left, parameters);
  const rightRef = reference(expression.right, parameters);
  if (!leftRef || !rightRef) return [];
  const refs: [OperandRef, OperandRef] = [leftRef, rightRef];
  return refs.flatMap((ref, side) => {
    if (!ref.node || ref.index === undefined) return [];
    const other = refs[1 - side];
    const shape = parameters[ref.index].shape;
    const alternatives: { index: number; field?: string; text: string }[] = ref.field === undefined
      ? parameters.flatMap((parameter, index) => index !== ref.index && parameter.shape === 'number'
        ? [{ index, text: parameter.name }] : [])
      : Array.isArray(shape) ? shape.filter(field => field !== ref.field)
        .map(field => ({ index: ref.index!, field, text: parameters[ref.index!].name + '.' + field })) : [];
    const refNode = ref.node;
    return alternatives.filter(alternate => alternate.index !== other.index || alternate.field !== other.field).map(alternate => ({
      rule: 'substitute-number/v1', node: refNode, replacement: alternate.text,
      propose(args: unknown[]): WitnessProposalEdit[] {
        const value = read(args, other);
        const original = evaluate(read(args, refs[0]), read(args, refs[1]));
        return [value - 1, value, value + 1].filter(Number.isSafeInteger).flatMap(next => {
          const mutated = refs.map((operand, index) => index === side ? next : read(args, operand)) as [number, number];
          const mutant = evaluate(...mutated);
          return original === mutant || next === read(args, alternate) ? [] : [{
            path: alternate.field === undefined ? [alternate.index] : [alternate.index, alternate.field],
            next, original, mutant,
          }];
        });
      },
    }));
  });
}

function indexRule(parameters: WitnessParameter[], call: ts.CallExpression): WitnessRule | null {
  const callee = call.expression;
  if (!tsCompiler.isPropertyAccessExpression(callee) || callee.questionDotToken || call.questionDotToken ||
      callee.name.text !== 'indexOf' || !tsCompiler.isIdentifier(callee.expression) || call.arguments.length !== 1 ||
      !tsCompiler.isIdentifier(call.arguments[0])) return null;
  const list = parameters.findIndex(parameter => parameter.name === callee.expression.getText() && parameter.shape === 'array');
  const target = parameters.findIndex(parameter => parameter.name === call.arguments[0].getText() && parameter.shape === 'number');
  if (list < 0 || target < 0) return null;
  return {
    rule: 'first-to-last-index/v1', node: callee.name, replacement: 'lastIndexOf',
    outcome(args: unknown[], expected: unknown): string | null {
      const index = (args[list] as number[]).indexOf(args[target] as number);
      if (index !== expected) return null;
      return index < 0 ? 'missing' : 'found';
    },
    propose(args: unknown[]): WitnessProposalEdit[] {
      const items = args[list] as number[];
      const key = args[target] as number;
      const original = items.indexOf(key);
      if (original < 0 || items.lastIndexOf(key) !== original) return [];
      const index = original + 1;
      return [{ path: [list, index], next: key, original, mutant: index, insert: index === items.length }];
    },
  };
}

function maskRule(parameters: WitnessParameter[], expression: ts.BinaryExpression): WitnessRule | null {
  const masked = bare(expression.left);
  if (expression.operatorToken.kind !== tsCompiler.SyntaxKind.ExclamationEqualsEqualsToken || integer(expression.right) !== 0 ||
      !masked || !tsCompiler.isBinaryExpression(masked) || masked.operatorToken.kind !== tsCompiler.SyntaxKind.AmpersandToken) return null;
  const flags = reference(masked.left, parameters), mask = reference(masked.right, parameters);
  if (!flags?.node || !mask?.node || flags.field !== undefined || mask.field !== undefined || flags.index === mask.index || flags.index === undefined || mask.index === undefined) return null;
  const flagsIndex = flags.index;
  const maskIndex = mask.index;
  return {
    rule: 'any-to-all-flags/v1', node: expression, replacement: `(${masked.getText()}) === ${mask.text}`,
    propose(args: unknown[]): WitnessProposalEdit[] {
      const f = read(args, flags), m = read(args, mask);
      if (f < 0 || f > 0x7fffffff || m <= 0 || m > 0x7fffffff || (f & m) !== m) return [];
      const bit = m & -m;
      if (bit !== m) return [{ path: [flagsIndex], next: f ^ bit, original: true, mutant: false }];
      for (let spare = 1; spare <= 0x40000000; spare *= 2) {
        if ((spare & f) === 0) return [{ path: [maskIndex], next: m | spare, original: true, mutant: false }];
      }
      return [];
    },
  };
}

function methodCall(node: ts.Node, method: string, count: number): node is ts.CallExpression & { expression: ts.PropertyAccessExpression } {
  return tsCompiler.isCallExpression(node) && !node.questionDotToken && node.arguments.length === count &&
    tsCompiler.isPropertyAccessExpression(node.expression) && !node.expression.questionDotToken && node.expression.name.text === method;
}

function sumRule(parameters: WitnessParameter[], expression: ts.CallExpression): WitnessRule | null {
  if (!methodCall(expression, 'reduce', 2) || integer(expression.arguments[1]) !== 0) return null;
  const reduce = expression.arguments[0], slice = expression.expression.expression;
  if (!methodCall(slice, 'slice', 2) || integer(slice.arguments[0]) !== 0 ||
      !tsCompiler.isIdentifier(slice.expression.expression) || !tsCompiler.isArrowFunction(reduce) || reduce.modifiers?.length ||
      reduce.parameters.length !== 2 || reduce.parameters.some(param => !tsCompiler.isIdentifier(param.name) || param.initializer || param.dotDotDotToken)) return null;
  const add = bodyExpression(reduce);
  if (!add || !tsCompiler.isBinaryExpression(add) || add.operatorToken.kind !== tsCompiler.SyntaxKind.PlusToken ||
      !tsCompiler.isIdentifier(add.left) || !tsCompiler.isIdentifier(add.right) ||
      add.left.text !== (reduce.parameters[0].name as ts.Identifier).text || add.right.text !== (reduce.parameters[1].name as ts.Identifier).text) return null;
  const list = parameters.findIndex(param => param.shape === 'array' && param.name === (slice.expression.expression as ts.Identifier).text);
  const count = reference(slice.arguments[1], parameters);
  if (list < 0 || !count?.node || count.field !== undefined) return null;
  return {
    rule: 'include-next-element/v1', node: count.node, replacement: `${count.text} + 1`,
    propose(args: unknown[]): WitnessProposalEdit[] {
      const n = read(args, count), items = args[list] as number[];
      if (n < 0 || n >= items.length || items[n] !== 0) return [];
      const original = items.slice(0, n).reduce((sum: number, value: number) => sum + value, 0);
      return Number.isSafeInteger(original) && Number.isSafeInteger(original + 1)
        ? [{ path: [list, n], next: 1, original, mutant: original + 1 }] : [];
    },
  };
}

function lengthRule(parameters: WitnessParameter[], expression: ts.Node): WitnessRule | null {
  if (!tsCompiler.isPropertyAccessExpression(expression) || expression.questionDotToken || expression.name.text !== 'length') return null;
  const receiver = expression.expression;
  let points = false;
  let parameter: ts.Node = receiver;
  if (tsCompiler.isCallExpression(receiver) && !receiver.questionDotToken && receiver.arguments.length === 1 &&
      tsCompiler.isPropertyAccessExpression(receiver.expression) && !receiver.expression.questionDotToken &&
      tsCompiler.isIdentifier(receiver.expression.expression) && receiver.expression.expression.text === 'Array' &&
      receiver.expression.name.text === 'from') {
    points = true;
    parameter = receiver.arguments[0];
  }
  if (!tsCompiler.isIdentifier(parameter)) return null;
  const index = parameters.findIndex(param => param.name === parameter.text && param.shape === 'string');
  if (index < 0) return null;
  const { text } = parameter;
  return {
    rule: points ? 'code-point-to-utf8-length/v1' : 'code-unit-to-code-point-length/v1',
    node: expression,
    replacement: points ? `Buffer.byteLength(${text}, 'utf8')` : `Array.from(${text}).length`,
    propose(args: unknown[], fixture?: { expected?: unknown }): WitnessProposalEdit[] {
      const value = args[index] as string;
      if (!/^[\x00-\x7f]*$/.test(value) || fixture?.expected !== value.length) return [];
      const next = (points ? 'é' : '😀') + value.slice(1);
      const codePoints = [...next].length;
      const original = points ? codePoints : next.length;
      return [{ path: [index], next, original, mutant: points ? Buffer.byteLength(next) : codePoints,
        append: original !== fixture?.expected }];
    },
  };
}

function roundingRule(parameters: WitnessParameter[], expression: ts.CallExpression): WitnessRule | null {
  if (!tsCompiler.isCallExpression(expression) || expression.questionDotToken || expression.arguments.length !== 1 ||
      !tsCompiler.isPropertyAccessExpression(expression.expression) || expression.expression.questionDotToken ||
      !tsCompiler.isIdentifier(expression.expression.expression) || expression.expression.expression.text !== 'Math') return null;
  const method = expression.expression.name.text;
  if (method !== 'floor' && method !== 'trunc') return null;
  const div = bare(expression.arguments[0]);
  if (!div || !tsCompiler.isBinaryExpression(div) || div.operatorToken.kind !== tsCompiler.SyntaxKind.SlashToken) return null;
  const divisor = integer(div.right);
  if (divisor === undefined || divisor < 2) return null;
  const mul = bare(div.left);
  if (!mul || !tsCompiler.isBinaryExpression(mul) || mul.operatorToken.kind !== tsCompiler.SyntaxKind.AsteriskToken) return null;
  const first = reference(mul.left, parameters);
  const second = reference(mul.right, parameters);
  if (!first?.node || !second?.node || first.field !== undefined || second.field !== undefined || first.index === second.index || first.index === undefined) return null;
  const firstIndex = first.index;
  const roundFn = method === 'floor' ? Math.floor : Math.trunc;
  return {
    rule: 'divide-before-multiply/v1',
    node: expression,
    replacement: `Math.${method}(${first.text} / ${divisor}) * ${second.text}`,
    propose(args: unknown[]): WitnessProposalEdit[] {
      const a0 = read(args, first);
      const b0 = read(args, second);
      if (!Number.isSafeInteger(a0) || !Number.isSafeInteger(b0) || !Number.isSafeInteger(a0 * b0)) return [];
      if (roundFn((a0 * b0) / divisor) !== roundFn(a0 / divisor) * b0) return [];
      const candidates = new Set<number>();
      const limit = Math.min(divisor - 1, 64);
      for (let delta = 1; delta <= limit; delta++) candidates.add(delta);
      if (b0 !== 0) {
        const step = Math.ceil(divisor / Math.abs(b0));
        if (step >= 1 && step < divisor) candidates.add(step);
        if (step + 1 >= 1 && step + 1 < divisor) candidates.add(step + 1);
      }
      for (const delta of [...candidates].sort((x, y) => x - y)) {
        const a1 = a0 + delta;
        if (!Number.isSafeInteger(a1) || !Number.isSafeInteger(a1 * b0)) continue;
        const original = roundFn((a1 * b0) / divisor);
        const mutant = roundFn(a1 / divisor) * b0;
        if (Number.isSafeInteger(original) && Number.isSafeInteger(mutant) && original !== mutant) {
          return [{ path: [firstIndex], next: a1, original, mutant, append: true }];
        }
      }
      return [];
    },
  };
}

function templateKeyRules(parameters: WitnessParameter[], expression: ts.TemplateExpression): WitnessRule[] {
  if (!tsCompiler.isTemplateExpression(expression) || expression.templateSpans.length < 2) return [];
  const parts: { index: number; shape: WitnessParameter['shape']; literalText: string }[] = [];
  for (const span of expression.templateSpans) {
    const expr = bare(span.expression);
    if (!expr || !tsCompiler.isIdentifier(expr)) return [];
    const index = parameters.findIndex(p => p.name === expr.text && (p.shape === 'string' || p.shape === 'number'));
    if (index < 0) return [];
    parts.push({ index, shape: parameters[index].shape, literalText: span.literal.text });
  }
  const headText: string = expression.head.text;
  const render = (args: unknown[], omitPos: number): string => {
    let out = headText;
    for (let i = 0; i < parts.length; i++) {
      if (i !== omitPos) out += String(args[parts[i].index]);
      out += parts[i].literalText;
    }
    return out;
  };
  return parts.map((part, omitPos) => {
    // Replace `${param}` with empty string inside the template literal by editing the whole template.
    let replacement = '`' + (expression.head.rawText ?? '');
    for (let i = 0; i < expression.templateSpans.length; i++) {
      const s = expression.templateSpans[i];
      if (i !== omitPos) replacement += '${' + s.expression.getText() + '}';
      replacement += s.literal.rawText ?? '';
    }
    replacement += '`';
    return {
      rule: 'composite-key-omit/v1',
      node: expression,
      replacement,
      propose(args: unknown[]): WitnessProposalEdit[] {
        const current = args[part.index];
        const next = part.shape === 'string' ? `${String(current)}_alt` : (current as number) + 1;
        if (part.shape === 'number' && !Number.isSafeInteger(next)) return [];
        const mutatedArgs = args.map((v, idx) => (idx === part.index ? next : v));
        const original = render(mutatedArgs, -1);
        const mutant = render(mutatedArgs, omitPos);
        return original === mutant ? [] : [{ path: [part.index], next, original, mutant, append: true }];
      },
    };
  });
}

function joinKeyRules(parameters: WitnessParameter[], expression: ts.CallExpression): WitnessRule[] {
  if (!methodCall(expression, 'join', 1) || !tsCompiler.isStringLiteral(expression.arguments[0])) return [];
  const arrayExpr = bare(expression.expression.expression);
  if (!arrayExpr || !tsCompiler.isArrayLiteralExpression(arrayExpr) || arrayExpr.elements.length < 2) return [];
  const sepText: string = expression.arguments[0].text;
  const parts: { index: number; shape: WitnessParameter['shape']; text: string }[] = [];
  for (const el of arrayExpr.elements) {
    const inner = bare(el);
    if (!inner || !tsCompiler.isIdentifier(inner)) return [];
    const index = parameters.findIndex(p => p.name === inner.text && (p.shape === 'string' || p.shape === 'number'));
    if (index < 0) return [];
    parts.push({ index, shape: parameters[index].shape, text: inner.text });
  }
  return parts.map((part, omitPos) => {
    const remaining = parts.filter((_, i) => i !== omitPos).map(p => p.text).join(', ');
    const replacement = `[${remaining}].join(${expression.arguments[0].getText()})`;
    return {
      rule: 'composite-key-omit/v1',
      node: expression,
      replacement,
      propose(args: unknown[]): WitnessProposalEdit[] {
        const current = args[part.index];
        const next = part.shape === 'string' ? `${String(current)}_alt` : (current as number) + 1;
        if (part.shape === 'number' && !Number.isSafeInteger(next)) return [];
        const mutatedArgs = args.map((v, idx) => (idx === part.index ? next : v));
        const original = parts.map(p => String(mutatedArgs[p.index])).join(sepText);
        const mutant = parts.filter((_, i) => i !== omitPos).map(p => String(mutatedArgs[p.index])).join(sepText);
        return original === mutant ? [] : [{ path: [part.index], next, original, mutant, append: true }];
      },
    };
  });
}

export function discoverWitnessRules(tree: ts.SourceFile, sortConstraints: SortConstraint[] = []): WitnessRule[] {
  if ((tree as ts.SourceFile & { parseDiagnostics?: unknown[] }).parseDiagnostics?.length) return [];
  const scriptKind = (tree as ts.SourceFile & { scriptKind?: ts.ScriptKind }).scriptKind;
  const javascript = scriptKind === tsCompiler.ScriptKind.JS || scriptKind === tsCompiler.ScriptKind.JSX;
  const typeDecls = collectTypeDecls(tree);
  const result: WitnessRule[] = [];
  for (const statement of tree.statements) {
    for (const [name, fn] of functionParts(statement)) {
      if (fn.parameters.some(param => !tsCompiler.isIdentifier(param.name) || param.initializer || param.dotDotDotToken || param.questionToken)) continue;
      const expression = bodyExpression(fn);
      if (!expression) continue;
      const index = javascript && methodCall(expression, 'indexOf', 1) &&
        tsCompiler.isIdentifier(expression.expression.expression) && tsCompiler.isIdentifier(expression.arguments[0])
        ? new Map<string, WitnessParameter['shape']>([[expression.expression.expression.text, 'array'], [expression.arguments[0].text, 'number']])
        : null;
      const parameters: WitnessParameter[] = fn.parameters.map(param => {
        const paramName: string = (param.name as ts.Identifier).text;
        const type = param.type ?? (javascript ? tsCompiler.getJSDocType(param) : undefined);
        const shape = type ? parameterShape(type, typeDecls) : index?.get(paramName);
        return { name: paramName, shape: shape as WitnessParameter['shape'] };
      });
      if (parameters.some(param => !param.shape)) continue;
      const rules = tsCompiler.isBinaryExpression(expression) ? [...comparisonRules(parameters, expression), maskRule(parameters, expression)].filter((r): r is WitnessRule => r !== null)
        : tsCompiler.isCallExpression(expression) ? [indexRule(parameters, expression), sumRule(parameters, expression),
          roundingRule(parameters, expression), ...joinKeyRules(parameters, expression),
          ...orderRules(parameters, expression, sortConstraints.filter(entry => entry.function === name.text))].filter((r): r is WitnessRule => r !== null)
          : tsCompiler.isTemplateExpression(expression) ? templateKeyRules(parameters, expression)
            : [lengthRule(parameters, expression)].filter((r): r is WitnessRule => r !== null);
      for (const rule of rules) result.push({ ...rule, name: name.text, parameters });
    }
  }
  return result;
}
