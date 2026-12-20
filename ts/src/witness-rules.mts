import { loadTypeScript } from './typescript-compiler.mjs';
import { parseSourceFile } from './typescript-source.mjs';
import { orderRules, type SortConstraint, type WitnessParameter } from './witness-order.mjs';

const ts: any = loadTypeScript();

export const parseSource = (file: string, source: string): any => (parseSourceFile as any)(ts, file, source);

export function bare(node: any): any {
  while (node && ts.isParenthesizedExpression(node)) node = node.expression;
  return node;
}

export function integer(node: any): number | undefined {
  node = bare(node);
  if (!node) return undefined;
  const literal = ts.isNumericLiteral(node) ? node
    : ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)
      ? node.operand : null;
  if (!literal) return undefined;
  const value = Number(literal.text) * (literal === node ? 1 : -1);
  return Number.isSafeInteger(value) ? value : undefined;
}

const ordered = new Map<number, (left: number, right: number) => boolean>([
  [ts.SyntaxKind.LessThanToken, (left: number, right: number) => left < right],
  [ts.SyntaxKind.LessThanEqualsToken, (left: number, right: number) => left <= right],
  [ts.SyntaxKind.GreaterThanToken, (left: number, right: number) => left > right],
  [ts.SyntaxKind.GreaterThanEqualsToken, (left: number, right: number) => left >= right],
]);

function collectTypeDecls(tree: any): Map<string, any> {
  const decls = new Map<string, any>();
  const ambiguous = new Set<string>();
  for (const stmt of tree.statements) {
    if (ts.isInterfaceDeclaration(stmt) && stmt.name) {
      const name: string = stmt.name.text;
      if (stmt.typeParameters?.length || stmt.heritageClauses?.length || decls.has(name)) {
        ambiguous.add(name);
        decls.delete(name);
      } else if (!ambiguous.has(name)) {
        decls.set(name, stmt);
      }
    } else if (ts.isTypeAliasDeclaration(stmt) && stmt.name) {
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

function recordMembersOf(node: any, typeDecls: Map<string, any> | null, seen: Set<string>): any {
  if (!node) return null;
  if (ts.isTypeLiteralNode(node)) return node.members;
  if (ts.isInterfaceDeclaration(node)) return node.members;
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
    const name: string = node.typeName.text;
    if (seen.has(name)) return null;
    const decl = typeDecls?.get(name);
    if (!decl) return null;
    const nextSeen = new Set(seen);
    nextSeen.add(name);
    if (ts.isInterfaceDeclaration(decl)) return decl.members;
    if (ts.isTypeAliasDeclaration(decl)) return recordMembersOf(decl.type, typeDecls, nextSeen);
  }
  return null;
}

function parameterShape(type: any, typeDecls: Map<string, any> | null = null, seen: Set<string> = new Set()): any {
  if (!type) return null;
  if (type.kind === ts.SyntaxKind.StringKeyword) return 'string';
  if (type.kind === ts.SyntaxKind.NumberKeyword) return 'number';
  if (ts.isTypeOperatorNode(type) && type.operator === ts.SyntaxKind.ReadonlyKeyword) {
    return parameterShape(type.type, typeDecls, seen);
  }
  if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)) {
    const refName: string = type.typeName.text;
    if ((refName === 'Array' || refName === 'ReadonlyArray') && type.typeArguments?.length === 1) {
      const elem = type.typeArguments[0];
      if (elem.kind === ts.SyntaxKind.NumberKeyword) return 'array';
      const elemMembers = recordMembersOf(elem, typeDecls, seen);
      if (elemMembers) {
        const fields: [string, string][] = [];
        for (const member of elemMembers) {
          if (!ts.isPropertySignature(member) || member.questionToken || !member.name || !ts.isIdentifier(member.name) ||
              member.name.text === '__proto__' || ![ts.SyntaxKind.NumberKeyword, ts.SyntaxKind.StringKeyword].includes(member.type?.kind)) return null;
          fields.push([member.name.text, member.type.kind === ts.SyntaxKind.NumberKeyword ? 'number' : 'string']);
        }
        return fields.length && new Set(fields.map(([name]) => name)).size === fields.length
          ? { items: { record: Object.fromEntries(fields) } } : null;
      }
      return null;
    }
    if (!seen.has(refName) && typeDecls?.has(refName)) {
      const decl = typeDecls.get(refName);
      const nextSeen = new Set(seen);
      nextSeen.add(refName);
      if (ts.isTypeAliasDeclaration(decl)) return parameterShape(decl.type, typeDecls, nextSeen);
      if (ts.isInterfaceDeclaration(decl)) {
        const fields: string[] = decl.members.filter((member: any) => ts.isPropertySignature(member) && !member.questionToken &&
          member.name && ts.isIdentifier(member.name) && member.type?.kind === ts.SyntaxKind.NumberKeyword)
          .map((member: any) => member.name.text).filter((name: string) => name !== '__proto__');
        return fields.length ? fields : null;
      }
    }
  }
  if (ts.isArrayTypeNode(type) && type.elementType.kind === ts.SyntaxKind.NumberKeyword) return 'array';
  if (ts.isArrayTypeNode(type)) {
    const elemMembers = recordMembersOf(type.elementType, typeDecls, seen);
    if (elemMembers) {
      const fields: [string, string][] = [];
      for (const member of elemMembers) {
        if (!ts.isPropertySignature(member) || member.questionToken || !member.name || !ts.isIdentifier(member.name) ||
            member.name.text === '__proto__' || ![ts.SyntaxKind.NumberKeyword, ts.SyntaxKind.StringKeyword].includes(member.type?.kind)) return null;
        fields.push([member.name.text, member.type.kind === ts.SyntaxKind.NumberKeyword ? 'number' : 'string']);
      }
      return fields.length && new Set(fields.map(([name]) => name)).size === fields.length
        ? { items: { record: Object.fromEntries(fields) } } : null;
    }
    return null;
  }
  if (!ts.isTypeLiteralNode(type)) return null;
  const fields: string[] = type.members.filter((member: any) => ts.isPropertySignature(member) && !member.questionToken &&
    member.name && ts.isIdentifier(member.name) && member.type?.kind === ts.SyntaxKind.NumberKeyword)
    .map((member: any) => member.name.text).filter((name: string) => name !== '__proto__');
  return fields.length ? fields : null;
}

export function functionParts(statement: any): [any, any][] {
  if (!statement.modifiers?.some((modifier: any) => modifier.kind === ts.SyntaxKind.ExportKeyword) ||
      statement.modifiers.some((modifier: any) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) return [];
  if (ts.isFunctionDeclaration(statement) && statement.name) return [[statement.name, statement]];
  if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) return [];
  return statement.declarationList.declarations.filter((decl: any) => decl.initializer && ts.isArrowFunction(decl.initializer) &&
    ts.isIdentifier(decl.name)).map((decl: any) => [decl.name, decl.initializer]);
}

function bodyExpression(fn: any): any {
  if (!fn.body || fn.asteriskToken || fn.modifiers?.length && fn.modifiers.some((modifier: any) => modifier.kind === ts.SyntaxKind.AsyncKeyword)) return null;
  if (!ts.isBlock(fn.body)) return bare(fn.body);
  const [statement] = fn.body.statements;
  return fn.body.statements.length === 1 && ts.isReturnStatement(statement) ? bare(statement.expression) : null;
}

function reference(node: any, parameters: WitnessParameter[]): any {
  node = bare(node);
  if (ts.isIdentifier(node)) {
    const index = parameters.findIndex(param => param.name === node.text);
    return parameters[index]?.shape === 'number' ? { index, node, text: node.text } : null;
  }
  if (ts.isPropertyAccessExpression(node) && !node.questionDotToken && ts.isIdentifier(node.expression)) {
    const index = parameters.findIndex(param => param.name === node.expression.text);
    const field: string = node.name.text;
    const shape = parameters[index]?.shape;
    return Array.isArray(shape) && shape.includes(field) ? { index, field, node, text: node.getText() } : null;
  }
  const value = integer(node);
  return value === undefined ? null : { value };
}

const read = (args: any[], ref: any): any => ref.index === undefined ? ref.value
  : ref.field === undefined ? args[ref.index] : args[ref.index][ref.field];

function comparisonRules(parameters: WitnessParameter[], expression: any): any[] {
  const evaluate = ordered.get(expression.operatorToken.kind);
  if (!evaluate) return [];
  const refs = [reference(expression.left, parameters), reference(expression.right, parameters)];
  if (refs.includes(null)) return [];
  return refs.flatMap((ref: any, side: number) => {
    if (!ref.node) return [];
    const other = refs[1 - side];
    const alternatives: { index: number; field?: string; text: string }[] = ref.field === undefined
      ? parameters.flatMap((parameter, index) => index !== ref.index && parameter.shape === 'number'
        ? [{ index, text: parameter.name }] : [])
      : parameters[ref.index].shape.filter((field: string) => field !== ref.field)
        .map((field: string) => ({ index: ref.index, field, text: parameters[ref.index].name + '.' + field }));
    return alternatives.filter(alternate => alternate.index !== other.index || alternate.field !== other.field).map(alternate => ({
      rule: 'substitute-number/v1', node: ref.node, replacement: alternate.text,
      propose(args: any[]): any[] {
        const value = read(args, other);
        const original = evaluate(...(refs.map((operand: any) => read(args, operand)) as [number, number]));
        return [value - 1, value, value + 1].filter(Number.isSafeInteger).flatMap(next => {
          const mutated = refs.map((operand: any, index: number) => index === side ? next : read(args, operand)) as [number, number];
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

function indexRule(parameters: WitnessParameter[], call: any): any {
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee) || callee.questionDotToken || call.questionDotToken ||
      callee.name.text !== 'indexOf' || !ts.isIdentifier(callee.expression) || call.arguments.length !== 1 ||
      !ts.isIdentifier(call.arguments[0])) return null;
  const list = parameters.findIndex(parameter => parameter.name === callee.expression.text && parameter.shape === 'array');
  const target = parameters.findIndex(parameter => parameter.name === call.arguments[0].text && parameter.shape === 'number');
  if (list < 0 || target < 0) return null;
  return {
    rule: 'first-to-last-index/v1', node: callee.name, replacement: 'lastIndexOf',
    outcome(args: any[], expected: any): string | null {
      const index = args[list].indexOf(args[target]);
      if (index !== expected) return null;
      return index < 0 ? 'missing' : 'found';
    },
    propose(args: any[]): any[] {
      const items = args[list], key = args[target];
      const original = items.indexOf(key);
      if (original < 0 || items.lastIndexOf(key) !== original) return [];
      const index = original + 1;
      return [{ path: [list, index], next: key, original, mutant: index, insert: index === items.length }];
    },
  };
}

function maskRule(parameters: WitnessParameter[], expression: any): any {
  const masked = bare(expression.left);
  if (expression.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken || integer(expression.right) !== 0 ||
      !ts.isBinaryExpression(masked) || masked.operatorToken.kind !== ts.SyntaxKind.AmpersandToken) return null;
  const flags = reference(masked.left, parameters), mask = reference(masked.right, parameters);
  if (!flags?.node || !mask?.node || flags.field !== undefined || mask.field !== undefined || flags.index === mask.index) return null;
  return {
    rule: 'any-to-all-flags/v1', node: expression, replacement: `(${masked.getText()}) === ${mask.text}`,
    propose(args: any[]): any[] {
      const f = read(args, flags), m = read(args, mask);
      if (f < 0 || f > 0x7fffffff || m <= 0 || m > 0x7fffffff || (f & m) !== m) return [];
      const bit = m & -m;
      if (bit !== m) return [{ path: [flags.index], next: f ^ bit, original: true, mutant: false }];
      for (let spare = 1; spare <= 0x40000000; spare *= 2) {
        if ((spare & f) === 0) return [{ path: [mask.index], next: m | spare, original: true, mutant: false }];
      }
      return [];
    },
  };
}

function methodCall(node: any, method: string, count: number): boolean {
  return ts.isCallExpression(node) && !node.questionDotToken && node.arguments.length === count &&
    ts.isPropertyAccessExpression(node.expression) && !node.expression.questionDotToken && node.expression.name.text === method;
}

function sumRule(parameters: WitnessParameter[], expression: any): any {
  if (!methodCall(expression, 'reduce', 2) || integer(expression.arguments[1]) !== 0) return null;
  const reduce = expression.arguments[0], slice = expression.expression.expression;
  if (!methodCall(slice, 'slice', 2) || integer(slice.arguments[0]) !== 0 ||
      !ts.isIdentifier(slice.expression.expression) || !ts.isArrowFunction(reduce) || reduce.modifiers?.length ||
      reduce.parameters.length !== 2 || reduce.parameters.some((param: any) => !ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken)) return null;
  const add = bodyExpression(reduce);
  if (!add || !ts.isBinaryExpression(add) || add.operatorToken.kind !== ts.SyntaxKind.PlusToken ||
      !ts.isIdentifier(add.left) || !ts.isIdentifier(add.right) ||
      add.left.text !== reduce.parameters[0].name.text || add.right.text !== reduce.parameters[1].name.text) return null;
  const list = parameters.findIndex(param => param.shape === 'array' && param.name === slice.expression.expression.text);
  const count = reference(slice.arguments[1], parameters);
  if (list < 0 || !count?.node || count.field !== undefined) return null;
  return {
    rule: 'include-next-element/v1', node: count.node, replacement: `${count.text} + 1`,
    propose(args: any[]): any[] {
      const n = read(args, count), items = args[list];
      if (n < 0 || n >= items.length || items[n] !== 0) return [];
      const original = items.slice(0, n).reduce((sum: number, value: number) => sum + value, 0);
      return Number.isSafeInteger(original) && Number.isSafeInteger(original + 1)
        ? [{ path: [list, n], next: 1, original, mutant: original + 1 }] : [];
    },
  };
}

function lengthRule(parameters: WitnessParameter[], expression: any): any {
  if (!ts.isPropertyAccessExpression(expression) || expression.questionDotToken || expression.name.text !== 'length') return null;
  const receiver = expression.expression;
  let points = false;
  let parameter = receiver;
  if (ts.isCallExpression(receiver) && !receiver.questionDotToken && receiver.arguments.length === 1 &&
      ts.isPropertyAccessExpression(receiver.expression) && !receiver.expression.questionDotToken &&
      ts.isIdentifier(receiver.expression.expression) && receiver.expression.expression.text === 'Array' &&
      receiver.expression.name.text === 'from') {
    points = true;
    parameter = receiver.arguments[0];
  }
  if (!ts.isIdentifier(parameter)) return null;
  const index = parameters.findIndex(param => param.name === parameter.text && param.shape === 'string');
  if (index < 0) return null;
  const { text } = parameter;
  return {
    rule: points ? 'code-point-to-utf8-length/v1' : 'code-unit-to-code-point-length/v1',
    node: expression,
    replacement: points ? `Buffer.byteLength(${text}, 'utf8')` : `Array.from(${text}).length`,
    propose(args: any[], fixture: any): any[] {
      const value: string = args[index];
      if (!/^[\x00-\x7f]*$/.test(value) || fixture.expected !== value.length) return [];
      const next = (points ? 'é' : '😀') + value.slice(1);
      const codePoints = [...next].length;
      const original = points ? codePoints : next.length;
      return [{ path: [index], next, original, mutant: points ? Buffer.byteLength(next) : codePoints,
        append: original !== fixture.expected }];
    },
  };
}

function roundingRule(parameters: WitnessParameter[], expression: any): any {
  if (!ts.isCallExpression(expression) || expression.questionDotToken || expression.arguments.length !== 1 ||
      !ts.isPropertyAccessExpression(expression.expression) || expression.expression.questionDotToken ||
      !ts.isIdentifier(expression.expression.expression) || expression.expression.expression.text !== 'Math') return null;
  const method = expression.expression.name.text;
  if (method !== 'floor' && method !== 'trunc') return null;
  const div = bare(expression.arguments[0]);
  if (!div || !ts.isBinaryExpression(div) || div.operatorToken.kind !== ts.SyntaxKind.SlashToken) return null;
  const divisor = integer(div.right);
  if (divisor === undefined || divisor < 2) return null;
  const mul = bare(div.left);
  if (!mul || !ts.isBinaryExpression(mul) || mul.operatorToken.kind !== ts.SyntaxKind.AsteriskToken) return null;
  const first = reference(mul.left, parameters);
  const second = reference(mul.right, parameters);
  if (!first?.node || !second?.node || first.field !== undefined || second.field !== undefined || first.index === second.index) return null;
  const roundFn = method === 'floor' ? Math.floor : Math.trunc;
  return {
    rule: 'divide-before-multiply/v1',
    node: expression,
    replacement: `Math.${method}(${first.text} / ${divisor}) * ${second.text}`,
    propose(args: any[]): any[] {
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
          return [{ path: [first.index], next: a1, original, mutant, append: true }];
        }
      }
      return [];
    },
  };
}

function templateKeyRules(parameters: WitnessParameter[], expression: any): any[] {
  if (!ts.isTemplateExpression(expression) || expression.templateSpans.length < 2) return [];
  const parts: { index: number; shape: any; literalText: string }[] = [];
  for (const span of expression.templateSpans) {
    const expr = bare(span.expression);
    if (!ts.isIdentifier(expr)) return [];
    const index = parameters.findIndex(p => p.name === expr.text && (p.shape === 'string' || p.shape === 'number'));
    if (index < 0) return [];
    parts.push({ index, shape: parameters[index].shape, literalText: span.literal.text });
  }
  const headText: string = expression.head.text;
  const render = (args: any[], omitPos: number): string => {
    let out = headText;
    for (let i = 0; i < parts.length; i++) {
      if (i !== omitPos) out += String(args[parts[i].index]);
      out += parts[i].literalText;
    }
    return out;
  };
  return parts.map((part, omitPos) => {
    const span = expression.templateSpans[omitPos];
    // Replace `${param}` with empty string inside the template literal by editing the whole template.
    let replacement = '`' + expression.head.rawText;
    for (let i = 0; i < expression.templateSpans.length; i++) {
      const s = expression.templateSpans[i];
      if (i !== omitPos) replacement += '${' + s.expression.getText() + '}';
      replacement += s.literal.rawText;
    }
    replacement += '`';
    return {
      rule: 'composite-key-omit/v1',
      node: expression,
      replacement,
      propose(args: any[]): any[] {
        const current = args[part.index];
        const next = part.shape === 'string' ? `${current}_alt` : current + 1;
        if (part.shape === 'number' && !Number.isSafeInteger(next)) return [];
        const mutatedArgs = args.map((v, idx) => (idx === part.index ? next : v));
        const original = render(mutatedArgs, -1);
        const mutant = render(mutatedArgs, omitPos);
        return original === mutant ? [] : [{ path: [part.index], next, original, mutant, append: true }];
      },
    };
  });
}

function joinKeyRules(parameters: WitnessParameter[], expression: any): any[] {
  if (!methodCall(expression, 'join', 1) || !ts.isStringLiteral(expression.arguments[0])) return [];
  const arrayExpr = bare(expression.expression.expression);
  if (!ts.isArrayLiteralExpression(arrayExpr) || arrayExpr.elements.length < 2) return [];
  const sepText: string = expression.arguments[0].text;
  const parts: { index: number; shape: any; text: string }[] = [];
  for (const el of arrayExpr.elements) {
    const inner = bare(el);
    if (!ts.isIdentifier(inner)) return [];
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
      propose(args: any[]): any[] {
        const current = args[part.index];
        const next = part.shape === 'string' ? `${current}_alt` : current + 1;
        if (part.shape === 'number' && !Number.isSafeInteger(next)) return [];
        const mutatedArgs = args.map((v, idx) => (idx === part.index ? next : v));
        const original = parts.map(p => String(mutatedArgs[p.index])).join(sepText);
        const mutant = parts.filter((_, i) => i !== omitPos).map(p => String(mutatedArgs[p.index])).join(sepText);
        return original === mutant ? [] : [{ path: [part.index], next, original, mutant, append: true }];
      },
    };
  });
}

export function discoverWitnessRules(tree: any, sortConstraints: SortConstraint[] = []): any[] {
  if (tree.parseDiagnostics.length) return [];
  const javascript = tree.scriptKind === ts.ScriptKind.JS || tree.scriptKind === ts.ScriptKind.JSX;
  const typeDecls = collectTypeDecls(tree);
  const result: any[] = [];
  for (const statement of tree.statements) {
    for (const [name, fn] of functionParts(statement)) {
      if (fn.parameters.some((param: any) => !ts.isIdentifier(param.name) || param.initializer || param.dotDotDotToken || param.questionToken)) continue;
      const expression = bodyExpression(fn);
      if (!expression) continue;
      const index = javascript && methodCall(expression, 'indexOf', 1) &&
        ts.isIdentifier(expression.expression.expression) && ts.isIdentifier(expression.arguments[0])
        ? new Map<string, string>([[expression.expression.expression.text, 'array'], [expression.arguments[0].text, 'number']])
        : null;
      const parameters: WitnessParameter[] = fn.parameters.map((param: any) => {
        const name: string = param.name.text;
        const type = param.type ?? (javascript ? ts.getJSDocType(param) : undefined);
        return { name, shape: type ? parameterShape(type, typeDecls) : index?.get(name) };
      });
      if (parameters.some(param => !param.shape)) continue;
      const rules = ts.isBinaryExpression(expression) ? [...comparisonRules(parameters, expression), maskRule(parameters, expression)].filter(Boolean)
        : ts.isCallExpression(expression) ? [indexRule(parameters, expression), sumRule(parameters, expression),
          roundingRule(parameters, expression), ...joinKeyRules(parameters, expression),
          ...orderRules(parameters, expression, sortConstraints.filter(entry => entry.function === name.text))].filter(Boolean)
          : ts.isTemplateExpression(expression) ? templateKeyRules(parameters, expression)
            : [lengthRule(parameters, expression)].filter(Boolean);
      for (const rule of rules) result.push({ ...rule, name: name.text, parameters });
    }
  }
  return result;
}
