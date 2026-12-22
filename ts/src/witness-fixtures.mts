import { statSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import type TS from 'typescript';
import { loadTypeScript } from './typescript-compiler.mjs';
import { canonicalPath } from './vitest.mjs';
import { bare, integer, type WitnessProposalEdit, type WitnessRule } from './witness-rules.mjs';
import { orderProjection, type OrderProjection, type RecordShape, type WitnessParameter, type WitnessShape } from './witness-order.mjs';

// Compiler internals the public typings leave out.
type BoundNode = TS.Node & { locals?: Map<TS.__String, TS.Symbol> };
type ParsedSource = TS.SourceFile & { parseDiagnostics: readonly unknown[] };

const ts: typeof TS & { bindSourceFile(file: TS.SourceFile, options: TS.CompilerOptions): void } = loadTypeScript();

export interface ImportedBinding {
  name: string;
  module: string;
}

export interface RegisteredTest {
  name: string;
  callback: TS.ArrowFunction | TS.FunctionExpression;
  imports: Map<string, ImportedBinding>;
}

// A literal argument: its node and value, with the parts of an array or object kept for edits.
export interface LiteralDatum {
  node: TS.Node;
  value: unknown;
  items?: LiteralDatum[];
  fields?: Map<string, LiteralDatum>;
}

export interface FixtureCall {
  file: string;
  name: string;
  module: string;
  bindingName: string;
  expectEnd: number;
  args: LiteralDatum[];
  expected: string | number | boolean;
  projection: OrderProjection | null;
  suffix: string;
}

// Callers hold discovered rules under narrower types of their own, so the rule's fields are optional here.
export interface FixtureCandidate {
  name?: string;
  order?: boolean;
  parameters?: WitnessParameter[];
  propose?: WitnessRule['propose'];
}

export interface SourceRewrite {
  start: number;
  end: number;
  original: string;
  replacement: string;
}

export interface WitnessProposal extends WitnessProposalEdit {
  fixture: FixtureCall;
  arguments: unknown[];
  rewrite?: SourceRewrite;
  distance: number;
}

// Every shape, with the parts only some of them have readable as undefined on the others.
type LiteralShape = WitnessShape & { items?: RecordShape; record?: Record<string, string> };
type Indexed = Record<string | number, unknown>;

function literal(node: TS.Node, shape: LiteralShape): LiteralDatum | null {
  node = bare(node);
  if (shape === 'string') return ts.isStringLiteral(node) ? { node, value: node.text } : null;
  if (shape === 'number') {
    const value = integer(node);
    return value === undefined ? null : { node, value };
  }
  if ((shape === 'array' || shape.items) && ts.isArrayLiteralExpression(node) && node.elements.length <= 256) {
    const items = node.elements.map(item => literal(item, (shape.items ?? 'number') as LiteralShape)) as LiteralDatum[];
    return (items as Array<LiteralDatum | null>).includes(null) ? null : { node, value: items.map(item => item.value), items };
  }
  if ((!Array.isArray(shape) && !shape.record) || !ts.isObjectLiteralExpression(node)) return null;
  const fields = new Map<string, LiteralDatum>();
  for (const field of node.properties) {
    if (!ts.isPropertyAssignment(field) || !ts.isIdentifier(field.name) || fields.has(field.name.text) ||
        field.name.text === '__proto__') return null;
    const type = shape.record ? Object.hasOwn(shape.record, field.name.text) && shape.record[field.name.text] : 'number';
    if (!type) return null;
    const datum = literal(field.initializer, type as LiteralShape);
    if (!datum) return null;
    fields.set(field.name.text, datum);
  }
  if ((shape.record ? Object.keys(shape.record) : shape as string[]).some((field: string) => !fields.has(field))) return null;
  return { node, value: Object.fromEntries([...fields].map(([key, datum]) => [key, datum.value])), fields };
}

export function importedBindings(tree: TS.SourceFile): Map<string, ImportedBinding> {
  if (!(tree as BoundNode).locals) ts.bindSourceFile(tree, {});
  const names = new Map<string, ImportedBinding>();
  for (const declaration of tree.statements) {
    if (!ts.isImportDeclaration(declaration) || !ts.isStringLiteral(declaration.moduleSpecifier) ||
        declaration.importClause?.isTypeOnly) continue;
    const bindings = declaration.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const item of bindings.elements) {
      if (item.isTypeOnly) continue;
      names.set(item.name.text, { name: (item.propertyName ?? item.name).text, module: declaration.moduleSpecifier.text });
    }
  }
  return names;
}

const moduleExtensions = ['.mjs', '.js', '.cjs', '.mts', '.ts', '.cts', '.jsx', '.tsx', '.json'];

export function importMatches(file: string, specifier: string, subject: string, project?: string): boolean {
  if (!specifier.startsWith('.')) return false;
  const root = project ?? '.';
  const path = resolve(root, dirname(file), specifier);
  const source = resolve(root, subject);
  const canonicalSource = project && statSync(source, { throwIfNoEntry: false })?.isFile() ? canonicalPath(source) : source;
  if (project && statSync(path, { throwIfNoEntry: false })?.isFile()) return canonicalPath(path) === canonicalSource;
  const extension = extname(path);
  const substitutes: Record<string, string[]> = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };
  const candidates = Object.hasOwn(substitutes, extension)
    ? substitutes[extension].map(ext => path.slice(0, -extension.length) + ext)
    : moduleExtensions.includes(extension) ? []
      : [...moduleExtensions.map(ext => path + ext), ...moduleExtensions.map(ext => resolve(path, 'index' + ext))];
  if (!project) return canonicalSource === path || candidates.includes(canonicalSource);
  const existing = new Set(candidates.filter(candidate => statSync(candidate, { throwIfNoEntry: false })?.isFile())
    .map(candidate => canonicalPath(candidate)));
  return existing.size === 1 && existing.has(canonicalSource);
}

function callbackImports(callback: RegisteredTest['callback'], imports: Map<string, ImportedBinding>): Map<string, ImportedBinding> {
  return new Map([...imports].filter(([name]) => {
    const local = (callback as BoundNode).locals?.get(ts.escapeLeadingUnderscores(name));
    return name !== callback.name?.text && !(local?.flags! & ts.SymbolFlags.Value);
  }));
}

export function* registeredTests(statements: Iterable<TS.Statement>, imports: Map<string, ImportedBinding>, parents: string[] = []): Generator<RegisteredTest> {
  for (const statement of statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression) || statement.expression.questionDotToken) continue;
    const { expression, arguments: args } = statement.expression;
    const registration = ts.isIdentifier(expression) ? imports.get(expression.text) : undefined;
    if (registration?.module !== 'vitest' || args.length !== 2) continue;
    const [title, callback] = args;
    if (!ts.isStringLiteralLike(title) || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) ||
        callback.parameters.length || callback.asteriskToken) continue;
    const path = [...parents, title.text];
    if (registration.name === 'it' || registration.name === 'test') {
      yield { name: path.join(' > '), callback, imports: callbackImports(callback, imports) };
    } else if ((registration.name === 'describe' || registration.name === 'suite') && ts.isBlock(callback.body)) {
      yield* registeredTests(callback.body.statements, callbackImports(callback, imports), path);
    }
  }
}

export function fixtureCalls(tree: TS.SourceFile, file: string, candidate: FixtureCandidate, subject: string, project?: string): FixtureCall[] {
  if ((tree as ParsedSource).parseDiagnostics.length) return [];
  const results: FixtureCall[] = [];
  for (const { name, callback: { body }, imports } of registeredTests(tree.statements, importedBindings(tree))) {
    const assertion = ts.isBlock(body) ? body.statements.length === 1 && ts.isExpressionStatement(body.statements[0])
      ? body.statements[0].expression : null : body;
    if (!assertion || !ts.isCallExpression(assertion) || assertion.arguments.length !== 1 ||
        !ts.isPropertyAccessExpression(assertion.expression) || assertion.expression.name.text !== 'toBe') continue;
    const expect = assertion.expression.expression;
    if (!ts.isCallExpression(expect) || !ts.isIdentifier(expect.expression) || expect.arguments.length !== 1) continue;
    const match = imports.get(expect.expression.text);
    if (match?.module !== 'vitest' || match.name !== 'expect') continue;
    const root = bare(expect.arguments[0]);
    const projection = candidate.order ? orderProjection(root) : null;
    if (candidate.order && !projection) continue;
    const call = projection?.call ?? root;
    if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression) || call.arguments.length !== candidate.parameters!.length) continue;
    const binding = imports.get(call.expression.text);
    if (!binding || binding.name !== candidate.name || !importMatches(file, binding.module, subject, project)) continue;
    const arguments_ = call.arguments.map((arg, index) => literal(arg, candidate.parameters![index].shape as LiteralShape));
    if (arguments_.includes(null)) continue;
    const expected = bare(assertion.arguments[0]);
    const value = expected.kind === ts.SyntaxKind.TrueKeyword ? true
      : expected.kind === ts.SyntaxKind.FalseKeyword ? false : ts.isStringLiteral(expected) ? expected.text : integer(expected);
    if (value === undefined) continue;
    results.push({ file, name, module: binding.module, bindingName: call.expression.text,
      expectEnd: expect.arguments[0].getEnd(), args: arguments_ as LiteralDatum[], expected: value, projection,
      suffix: projection ? `.map(row => row.${projection.field}).join(${JSON.stringify(projection.separator)})` : '' });
  }
  return results;
}

export function witnessProposals(candidate: FixtureCandidate, fixtures: FixtureCall[]): WitnessProposal[] {
  return fixtures.flatMap(fixture => {
    const args = fixture.args.map(datum => datum.value);
    return candidate.propose!(args, fixture).flatMap((proposal): WitnessProposal[] => {
      if (!proposal.append && !Object.is(proposal.original, fixture.expected)) return [];
      const datum = fixture.args[proposal.path[0] as number];
      const previous = proposal.path.slice(1).reduce<LiteralDatum | undefined>((current, item) => current?.items?.[item as number] ?? current?.fields?.get(item as string), datum);
      const arguments_ = structuredClone(args);
      const parent = proposal.path.slice(0, -1).reduce<unknown>((value, index) => (value as Indexed)[index], arguments_) as Indexed;
      parent[proposal.path.at(-1)!] = proposal.next;
      const node = previous?.node;
      const pos = datum.node.getEnd() - 1;
      // Null stands for "no rewrite"; callers only test whether there is one.
      const rewrite = (proposal.append ? null
        : node ? { start: node.getStart(), end: node.getEnd(), original: node.getText(), replacement: JSON.stringify(proposal.next) }
        : proposal.insert && datum.items!.length && !(datum.node as TS.ArrayLiteralExpression).elements.hasTrailingComma
          ? { start: pos, end: pos, original: '', replacement: ', ' + proposal.next } : null) as SourceRewrite | undefined;
      const distance = previous && typeof proposal.next === 'number' ? Math.abs((previous.value as number) - proposal.next) : previous ? 1 : Infinity;
      return [{ ...proposal, fixture, arguments: arguments_, rewrite, distance }];
    });
  }).sort((a, b) => Number(!!b.rewrite) - Number(!!a.rewrite) || a.distance - b.distance);
}
