import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type ts from 'typescript';
import { loadTypeScript, type TypeScriptApi } from './typescript-compiler.mjs';
import { canonicalPath } from './vitest.mjs';

const PRIMITIVE_PROTOTYPE_KEYS = new Set([
  '__proto__',
  ...Object.getOwnPropertyNames(Object.prototype),
  ...Object.getOwnPropertyNames(String.prototype),
  ...Object.getOwnPropertyNames(Number.prototype),
  ...Object.getOwnPropertyNames(Boolean.prototype),
  ...Object.getOwnPropertyNames(BigInt.prototype),
  ...Object.getOwnPropertyNames(Symbol.prototype),
]);

function isGuaranteedNonPrimitiveObject(ts: TypeScriptApi, checker: ts.TypeChecker, type: ts.Type): boolean {
  if (checker.isArrayType(type) || checker.isTupleType(type)) return true;
  if (type.getCallSignatures().length > 0 || type.getConstructSignatures().length > 0) return true;
  // Require at least one non-optional property that does not exist on built-in primitive prototypes;
  // `{}` and `{ toString(): string }` accept primitives like `0`, `""`, and `false` in TypeScript.
  for (const prop of type.getProperties()) {
    if (prop.flags & ts.SymbolFlags.Optional) continue;
    if (!PRIMITIVE_PROTOTYPE_KEYS.has(prop.name)) return true;
  }
  return false;
}

function canContainNullish(ts: TypeScriptApi, checker: ts.TypeChecker, type: ts.Type | undefined, kind: 'null' | 'undefined', seen = new Set<ts.Type>()): boolean {
  if (!type || seen.has(type)) return true;
  seen.add(type);
  const flags = type.flags;
  // `void` can hold arbitrary return values at runtime (e.g. `const f: () => void = () => false`).
  if (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Void)) return true;
  if (flags & ts.TypeFlags.Never) return false;
  if (kind === 'null' && (flags & ts.TypeFlags.Null)) return true;
  if (kind === 'undefined' && (flags & ts.TypeFlags.Undefined)) return true;
  if (type.isUnion()) return type.types.some(member => canContainNullish(ts, checker, member, kind, new Set(seen)));
  if (type.isIntersection()) return type.types.every(member => canContainNullish(ts, checker, member, kind, new Set(seen)));
  if (flags & (ts.TypeFlags.TypeParameter | ts.TypeFlags.IndexedAccess | ts.TypeFlags.Conditional | ts.TypeFlags.Substitution | ts.TypeFlags.TemplateLiteral)) {
    const constraint = checker.getBaseConstraintOfType(type);
    return constraint ? canContainNullish(ts, checker, constraint, kind, seen) : true;
  }
  return false;
}

function collectNonNullishFalsy(ts: TypeScriptApi, checker: ts.TypeChecker, type: ts.Type | undefined, out = new Set<string>(), seen = new Set<ts.Type>()): Set<string> | 'any' {
  if (!type || seen.has(type)) return 'any';
  seen.add(type);
  const flags = type.flags;
  // `void` can hold arbitrary return values at runtime (e.g. `() => void` returning `false` or `0`).
  if (flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Void)) return 'any';
  if (flags & (ts.TypeFlags.Never | ts.TypeFlags.Null | ts.TypeFlags.Undefined)) return out;
  if (type.isUnion()) {
    for (const member of type.types) {
      if (collectNonNullishFalsy(ts, checker, member, out, new Set(seen)) === 'any') return 'any';
    }
    return out;
  }
  if (type.isIntersection()) {
    if (type.types.some(member => member.flags & ts.TypeFlags.Never)) return out;
    // Branded primitives (e.g. `string & { __brand: 'id' }`) still carry the primitive's runtime values,
    // so over-approximating by collecting from all constituents is sound.
    for (const member of type.types) {
      if (collectNonNullishFalsy(ts, checker, member, out, new Set(seen)) === 'any') return 'any';
    }
    return out;
  }
  if (flags & (ts.TypeFlags.TypeParameter | ts.TypeFlags.IndexedAccess | ts.TypeFlags.Conditional | ts.TypeFlags.Substitution)) {
    const constraint = checker.getBaseConstraintOfType(type);
    return constraint ? collectNonNullishFalsy(ts, checker, constraint, out, seen) : 'any';
  }
  if (flags & (ts.TypeFlags.String | ts.TypeFlags.TemplateLiteral | ts.TypeFlags.StringMapping)) {
    out.add('string');
    return out;
  }
  if (flags & ts.TypeFlags.StringLiteral) {
    if ((type as ts.StringLiteralType).value === '') out.add('string');
    return out;
  }
  if (flags & ts.TypeFlags.Boolean) {
    out.add('boolean');
    return out;
  }
  if (flags & ts.TypeFlags.BooleanLiteral) {
    if (checker.typeToString(type) === 'false') out.add('boolean');
    return out;
  }
  if (flags & ts.TypeFlags.BigInt) {
    out.add('bigint');
    return out;
  }
  if (flags & ts.TypeFlags.BigIntLiteral) {
    if ((type as ts.BigIntLiteralType).value?.base10Value === '0') out.add('bigint');
    return out;
  }
  if (flags & ts.TypeFlags.Number) {
    out.add('number_zero');
    out.add('number_nan');
    return out;
  }
  if (flags & ts.TypeFlags.NumberLiteral) {
    // Numeric enum types accept arbitrary numbers (including 0 and NaN) without a TypeScript error.
    if (flags & (ts.TypeFlags.Enum | ts.TypeFlags.EnumLiteral)) {
      out.add('number_zero');
      out.add('number_nan');
    } else if ((type as ts.NumberLiteralType).value === 0 || Object.is((type as ts.NumberLiteralType).value, -0)) {
      out.add('number_zero');
    } else if (Number.isNaN((type as ts.NumberLiteralType).value)) {
      out.add('number_nan');
    }
    return out;
  }
  if (flags & (ts.TypeFlags.ESSymbol | ts.TypeFlags.UniqueESSymbol | ts.TypeFlags.NonPrimitive)) {
    return out;
  }
  if (flags & ts.TypeFlags.Object) {
    return isGuaranteedNonPrimitiveObject(ts, checker, type) ? out : 'any';
  }
  return 'any';
}

function falsyLabelsFromSet(falsy: Set<string> | 'any'): string[] | null {
  if (falsy === 'any') return null;
  const labels: string[] = [];
  if (falsy.has('number_zero')) labels.push('0');
  if (falsy.has('bigint')) labels.push('0n');
  if (falsy.has('string')) labels.push("''");
  if (falsy.has('boolean')) labels.push('false');
  if (falsy.has('number_nan')) labels.push('NaN');
  return labels;
}

function isDeclaredByLibrary(type: ts.Type, names: readonly string[]): boolean {
  const symbol = type.getSymbol();
  return Boolean(symbol && names.includes(symbol.name) && symbol.declarations?.some(decl => decl.getSourceFile().isDeclarationFile));
}

function everyMember(type: ts.Type, holds: (member: ts.Type) => boolean): boolean {
  return type.isUnion() ? type.types.every(holds) : holds(type);
}

// Whether the type is one of the library's maps or a class that extends one; null where the type does not say.
function mapKind(ts: TypeScriptApi, checker: ts.TypeChecker, type: ts.Type): boolean | null {
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) return null;
  if (type.isUnion()) {
    const kinds = type.types.filter(member => !(member.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined))).map(member => mapKind(ts, checker, member));
    return kinds.includes(true) ? true : kinds.includes(null) ? null : false;
  }
  if (type.flags & ts.TypeFlags.TypeParameter) {
    const constraint = checker.getBaseConstraintOfType(type);
    return constraint ? mapKind(ts, checker, constraint) : null;
  }
  if (isDeclaredByLibrary(type, ['Map', 'ReadonlyMap'])) return true;
  return type.isClassOrInterface() && checker.getBaseTypes(type).some(base => mapKind(ts, checker, base) === true);
}

// The object types an argument may stand for. For a type parameter that is its constraint: what the call infers for
// it is the type of the argument itself, where nothing is optional.
function expectedMembers(ts: TypeScriptApi, checker: ts.TypeChecker, literal: ts.ObjectLiteralExpression): ts.Type[] {
  let argument: ts.Expression = literal;
  while (ts.isParenthesizedExpression(argument.parent)) argument = argument.parent;
  const call = argument.parent;
  let expected = checker.getContextualType(literal);
  if (ts.isCallExpression(call) || ts.isNewExpression(call)) {
    const parameter = checker.getResolvedSignature(call)?.getDeclaration()?.parameters[call.arguments?.indexOf(argument) ?? -1];
    const declared = parameter && !parameter.dotDotDotToken ? checker.getTypeAtLocation(parameter) : undefined;
    if (declared && declared.flags & ts.TypeFlags.TypeParameter) expected = checker.getBaseConstraintOfType(declared);
  }
  if (!expected) return [];
  return (expected.isUnion() ? expected.types : [expected]).filter(member => member.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection));
}

function hasLocalValueBinding(ts: TypeScriptApi, checker: ts.TypeChecker, node: ts.Node, name: string): boolean {
  if (typeof checker.resolveName === 'function') {
    const sym = checker.resolveName(name, node, ts.SymbolFlags.Value, false);
    if (sym?.declarations?.some(decl => !decl.getSourceFile().isDeclarationFile)) return true;
  }
  if (typeof checker.getSymbolsInScope === 'function') {
    const inScope = checker.getSymbolsInScope(node, ts.SymbolFlags.Value);
    for (const sym of inScope) {
      if (sym.name === name && sym.declarations?.some(decl => !decl.getSourceFile().isDeclarationFile)) {
        return true;
      }
    }
  }
  return false;
}

function hasLocalUndefinedBinding(ts: TypeScriptApi, checker: ts.TypeChecker, node: ts.Node): boolean {
  return hasLocalValueBinding(ts, checker, node, 'undefined');
}

function isUncheckedIndexedRead(ts: TypeScriptApi, checker: ts.TypeChecker, node: ts.Node | undefined): boolean {
  while (node && ts.isParenthesizedExpression(node)) node = node.expression;
  if (!node) return false;
  if (ts.isElementAccessExpression(node)) return true;
  if (ts.isPropertyAccessExpression(node)) {
    const recvType = checker.getTypeAtLocation(node.expression);
    if (recvType && checker.getIndexTypeOfType(recvType, ts.IndexKind.String) && !recvType.getProperty(node.name.text)) {
      return true;
    }
  }
  if (ts.isIdentifier(node)) {
    const sym = checker.getSymbolAtLocation(node);
    const decl = sym?.valueDeclaration;
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer && isUncheckedIndexedRead(ts, checker, decl.initializer)) {
      return true;
    }
  }
  return false;
}

function indexExpressions(ts: TypeScriptApi, sourceFile: ts.SourceFile): Map<string, ts.Node> {
  const nodes = new Map<string, ts.Node>();
  (function walk(node: ts.Node) {
    if (!ts.isParenthesizedExpression(node)) {
      const start = node.getStart(sourceFile);
      const key = `${start}:${node.end}`;
      if (!nodes.has(key)) nodes.set(key, node);
    }
    ts.forEachChild(node, walk);
  })(sourceFile);
  return nodes;
}

function isWithinRoot(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

function normalizePath(filePath: string): string {
  return existsSync(filePath) ? canonicalPath(filePath) : resolve(filePath);
}

interface MissingConfig {
  configPath: string;
  missing: true;
  error?: undefined;
  strictNullChecks: false;
}

interface FailedConfig {
  configPath: string;
  missing?: undefined;
  error: true;
  strictNullChecks: false;
}

interface LoadedConfig {
  configPath: string;
  missing?: undefined;
  error?: undefined;
  parsed: ts.ParsedCommandLine;
  compilerOptions: ts.CompilerOptions;
  strictNullChecks: boolean;
  noUncheckedIndexedAccess: boolean;
  projectReferences: readonly ts.ProjectReference[];
  fileNames: Set<string>;
}

// Only a loaded config has the `parsed` key, so `in` tells it apart with and without strictNullChecks.
type ConfigInfo = MissingConfig | FailedConfig | LoadedConfig;
type ConfigCache = Map<string, ConfigInfo>;

function readParsedConfig(ts: TypeScriptApi, configPath: string, cache: ConfigCache): ConfigInfo {
  const key = normalizePath(configPath);
  if (cache.has(key)) return cache.get(key)!;
  if (!existsSync(key)) {
    const missing: MissingConfig = { configPath: key, missing: true, strictNullChecks: false };
    cache.set(key, missing);
    return missing;
  }
  const read = ts.readConfigFile(key, ts.sys.readFile);
  if (read.error || !read.config) {
    const failed: FailedConfig = { configPath: key, error: true, strictNullChecks: false };
    cache.set(key, failed);
    return failed;
  }
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(key));
  const compilerOptions = parsed.options ?? {};
  const strictNullChecks = resolveStrictNullChecks(compilerOptions, key);
  const fileNames = new Set((parsed.fileNames ?? []).map(normalizePath));
  const info: LoadedConfig = {
    configPath: key,
    parsed,
    compilerOptions,
    strictNullChecks,
    noUncheckedIndexedAccess: compilerOptions.noUncheckedIndexedAccess === true,
    projectReferences: parsed.projectReferences ?? [],
    fileNames,
  };
  cache.set(key, info);
  return info;
}

function resolveProjectTypeScriptMajor(configPath: string): number | null {
  try {
    const projectRequire = createRequire(configPath);
    const pkgPath = projectRequire.resolve('typescript/package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const match = typeof pkg?.version === 'string' ? /^(\d+)\./.exec(pkg.version.trim()) : null;
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function resolveStrictNullChecks(compilerOptions: ts.CompilerOptions, configPath: string): boolean {
  if (compilerOptions.strictNullChecks === true) return true;
  if (compilerOptions.strictNullChecks === false) return false;
  if (compilerOptions.strict === true) return true;
  if (compilerOptions.strict === false) return false;
  // TypeScript 6+ enables `strict` (and thus `strictNullChecks`) by default when omitted.
  // Only rely on that default when the project's own resolved TypeScript is 6+.
  const major = resolveProjectTypeScriptMajor(configPath);
  return major !== null && major >= 6;
}

function resolveReferenceConfigPath(refPath: string): string {
  const resolved = resolve(refPath);
  const st = statSync(resolved, { throwIfNoEntry: false });
  if (st?.isDirectory()) return resolve(resolved, 'tsconfig.json');
  return resolved;
}

function findConfigViaReferences(ts: TypeScriptApi, configPath: string, absFile: string, cache: ConfigCache, visited = new Set<string>()): string | null {
  const key = normalizePath(configPath);
  if (visited.has(key)) return null;
  visited.add(key);
  const info = readParsedConfig(ts, key, cache);
  if (!('parsed' in info)) return null;
  for (const ref of info.projectReferences) {
    const refConfigPath = resolveReferenceConfigPath(ref.path);
    if (!existsSync(refConfigPath)) continue;
    const refInfo = readParsedConfig(ts, refConfigPath, cache);
    if (!('parsed' in refInfo)) continue;
    if (refInfo.fileNames.has(absFile)) return refInfo.configPath;
    if (refInfo.projectReferences.length) {
      const nested = findConfigViaReferences(ts, refInfo.configPath, absFile, cache, visited);
      if (nested) return nested;
    }
  }
  return null;
}

function collectAncestorConfigsInRoot(ts: TypeScriptApi, realRoot: string, startDir: string): string[] {
  const configs: string[] = [];
  let dir = startDir;
  while (isWithinRoot(realRoot, dir)) {
    const candidate = resolve(dir, 'tsconfig.json');
    if (ts.sys.fileExists(candidate)) configs.push(normalizePath(candidate));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return configs;
}

function resolveConfigForFile(ts: TypeScriptApi, realRoot: string, absFile: string, explicitConfigPath: string | null, cache: ConfigCache): string | null {
  if (explicitConfigPath) return explicitConfigPath;
  const ancestors = collectAncestorConfigsInRoot(ts, realRoot, dirname(absFile));
  if (!ancestors.length) {
    const fallback = ts.findConfigFile(realRoot, ts.sys.fileExists, 'tsconfig.json');
    if (fallback) ancestors.push(normalizePath(fallback));
  }
  if (!ancestors.length) return null;

  // Walk from nearest ancestor upward: if a config has projectReferences, prefer an owning
  // referenced config before falling back to an ancestor config that merely includes absFile.
  for (const configPath of ancestors) {
    const info = readParsedConfig(ts, configPath, cache);
    if (!('parsed' in info)) continue;
    if (info.projectReferences.length) {
      const fromRef = findConfigViaReferences(ts, configPath, absFile, cache);
      if (fromRef) return fromRef;
    }
    if (info.fileNames.has(absFile)) {
      return configPath;
    }
  }

  // Fallback to the nearest ancestor tsconfig so warnings report the actual config checked.
  return ancestors[0];
}

function isMutableBindingDeclaration(ts: TypeScriptApi, decl: ts.Node | undefined): boolean {
  if (!decl) return false;
  if (ts.isParameter(decl)) return true;
  if (ts.isVariableDeclaration(decl)) return (decl.parent.flags & ts.NodeFlags.Const) === 0;
  if (ts.isBindingElement(decl)) {
    let cur: ts.Node = decl.parent;
    while (cur && (ts.isObjectBindingPattern(cur) || ts.isArrayBindingPattern(cur) || ts.isBindingElement(cur))) {
      cur = cur.parent;
    }
    return isMutableBindingDeclaration(ts, cur);
  }
  return false;
}

function soundTypeAtLocation(ts: TypeScriptApi, checker: ts.TypeChecker, node: ts.Node): ts.Type {
  let inner = node;
  while (inner && ts.isParenthesizedExpression(inner)) inner = inner.expression;
  if (inner && ts.isIdentifier(inner)) {
    const sym = checker.getSymbolAtLocation(inner);
    const decl = sym?.valueDeclaration;
    if (isMutableBindingDeclaration(ts, decl)) {
      const declaredType = checker.getTypeOfSymbolAtLocation(sym!, decl!);
      if (declaredType) return declaredType;
    }
  } else if (inner && ts.isPropertyAccessExpression(inner)) {
    const sym = checker.getSymbolAtLocation(inner);
    const decl = sym?.valueDeclaration;
    if (decl && (ts.isPropertySignature(decl) || ts.isPropertyDeclaration(decl) || ts.isPropertyAssignment(decl) || ts.isShorthandPropertyAssignment(decl))) {
      const declaredType = checker.getTypeOfSymbolAtLocation(sym!, decl!);
      if (declaredType) return declaredType;
    }
  }
  return checker.getTypeAtLocation(node);
}

export interface TypeEquivalence {
  isNullishEqualityEquivalent(subjectStart: number, subjectEnd: number, differsFor: string): boolean;
  isNullishFallbackEquivalent(leftStart: number, leftEnd: number, rightFalsy: string): boolean;
  possibleNullishFallbackFalsy(leftStart: number, leftEnd: number): string[] | null;
  hasLocalNaNBinding(nodeStart: number, nodeEnd: number): boolean;
  // No value is left for the expression where it stands.
  isNever(nodeStart: number, nodeEnd: number): boolean;
  // A key whose type lists its values (literals, `keyof T`, a unique symbol) or that is an index.
  isLiteralKey(nodeStart: number, nodeEnd: number): boolean;
  isRegExp(nodeStart: number, nodeEnd: number): boolean;
  isMap(nodeStart: number, nodeEnd: number): boolean | null;
  // Which of these properties the type expected of an object literal lets the caller leave out.
  optionalProperties(nodeStart: number, nodeEnd: number, names: string[]): string[];
}

type FileLookup = (absFile: string, resolved: string) => TypeEquivalence | null;

interface CheckedFile {
  checker: ts.TypeChecker;
  nodes: Map<string, ts.Node>;
}

function buildGroupContext(ts: TypeScriptApi, info: LoadedConfig, absTargets: string[], addElapsed: (ms: number) => void): FileLookup {
  const { compilerOptions, noUncheckedIndexedAccess, parsed } = info;
  const ambientDts = (parsed.fileNames ?? []).filter(file => file.endsWith('.d.ts'));
  const rootNames = [...new Set([...absTargets, ...ambientDts])];
  if (!rootNames.length) return () => null;
  let program: ts.Program | null = null;
  let checker: ts.TypeChecker | null = null;
  const sourceCache = new Map<string, CheckedFile | null>();

  const ensureLoaded = (absFile: string, resolved: string): CheckedFile | null => {
    if (sourceCache.has(absFile)) return sourceCache.get(absFile)!;
    const t0 = performance.now();
    if (!program) {
      program = ts.createProgram(rootNames, { ...compilerOptions, strictNullChecks: true, noEmit: true });
      checker = program.getTypeChecker();
    }
    const sourceFile = program.getSourceFile(absFile) ?? program.getSourceFile(resolved);
    const entry = sourceFile ? { checker, nodes: indexExpressions(ts, sourceFile) } as CheckedFile : null;
    sourceCache.set(absFile, entry);
    addElapsed(performance.now() - t0);
    return entry;
  };

  const fileCache = new Map<string, TypeEquivalence>();
  return (absFile: string, resolved: string) => {
    if (fileCache.has(absFile)) return fileCache.get(absFile)!;
    const helper: TypeEquivalence = {
      isNullishEqualityEquivalent(subjectStart: number, subjectEnd: number, differsFor: string) {
        if (differsFor !== 'null' && differsFor !== 'undefined') return false;
        const loaded = ensureLoaded(absFile, resolved);
        if (!loaded) return false;
        const node = loaded.nodes.get(`${subjectStart}:${subjectEnd}`);
        if (!node) return false;
        // Without `noUncheckedIndexedAccess`, indexed reads (`xs[i]`, `rec.missing`, or variables initialized from them) can evaluate to `undefined` at runtime.
        if (!noUncheckedIndexedAccess && differsFor === 'undefined' && isUncheckedIndexedRead(ts, loaded.checker, node)) return false;
        // If `undefined` is locally shadowed in scope, `x === undefined` / `=== undefined` does not compare against the built-in value.
        if (hasLocalUndefinedBinding(ts, loaded.checker, node)) return false;
        const type = soundTypeAtLocation(ts, loaded.checker, node);
        if (!type) return false;
        return !canContainNullish(ts, loaded.checker, type, differsFor);
      },
      isNullishFallbackEquivalent(leftStart: number, leftEnd: number, rightFalsy: string) {
        const loaded = ensureLoaded(absFile, resolved);
        if (!loaded) return false;
        const node = loaded.nodes.get(`${leftStart}:${leftEnd}`);
        if (!node) return false;
        const type = soundTypeAtLocation(ts, loaded.checker, node);
        if (!type) return false;
        const falsy = collectNonNullishFalsy(ts, loaded.checker, type);
        if (falsy === 'any') return false;
        if (falsy.size === 0) return true;
        if (falsy.size === 1) {
          if (falsy.has('string') && rightFalsy === "''") return true;
          if (falsy.has('boolean') && rightFalsy === 'false') return true;
          if (falsy.has('bigint') && rightFalsy === '0n') return true;
        }
        return false;
      },
      possibleNullishFallbackFalsy(leftStart: number, leftEnd: number) {
        const loaded = ensureLoaded(absFile, resolved);
        if (!loaded) return null;
        const node = loaded.nodes.get(`${leftStart}:${leftEnd}`);
        if (!node) return null;
        const type = soundTypeAtLocation(ts, loaded.checker, node);
        if (!type) return null;
        return falsyLabelsFromSet(collectNonNullishFalsy(ts, loaded.checker, type));
      },
      hasLocalNaNBinding(nodeStart: number, nodeEnd: number) {
        const loaded = ensureLoaded(absFile, resolved);
        if (!loaded) return false;
        const node = loaded.nodes.get(`${nodeStart}:${nodeEnd}`);
        return node ? hasLocalValueBinding(ts, loaded.checker, node, 'NaN') : false;
      },
      isNever(nodeStart: number, nodeEnd: number) {
        const loaded = ensureLoaded(absFile, resolved);
        const node = loaded?.nodes.get(`${nodeStart}:${nodeEnd}`);
        return Boolean(node && loaded!.checker.getTypeAtLocation(node).flags & ts.TypeFlags.Never);
      },
      isLiteralKey(nodeStart: number, nodeEnd: number) {
        const loaded = ensureLoaded(absFile, resolved);
        const node = loaded?.nodes.get(`${nodeStart}:${nodeEnd}`);
        if (!node) return false;
        const listed = ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLike | ts.TypeFlags.UniqueESSymbol | ts.TypeFlags.Index;
        return everyMember(soundTypeAtLocation(ts, loaded!.checker, node), member => Boolean(member.flags & listed));
      },
      isRegExp(nodeStart: number, nodeEnd: number) {
        const loaded = ensureLoaded(absFile, resolved);
        const node = loaded?.nodes.get(`${nodeStart}:${nodeEnd}`);
        return Boolean(node) && everyMember(soundTypeAtLocation(ts, loaded!.checker, node!), member => isDeclaredByLibrary(member, ['RegExp']));
      },
      isMap(nodeStart: number, nodeEnd: number) {
        const loaded = ensureLoaded(absFile, resolved);
        const node = loaded?.nodes.get(`${nodeStart}:${nodeEnd}`);
        return node ? mapKind(ts, loaded!.checker, soundTypeAtLocation(ts, loaded!.checker, node)) : null;
      },
      optionalProperties(nodeStart: number, nodeEnd: number, names: string[]) {
        const loaded = ensureLoaded(absFile, resolved);
        const node = loaded?.nodes.get(`${nodeStart}:${nodeEnd}`);
        if (!node || !ts.isObjectLiteralExpression(node)) return [];
        const expected = expectedMembers(ts, loaded!.checker, node);
        return names.filter(name => {
          const declared = expected.map(member => loaded!.checker.getPropertyOfType(member, name)).filter(symbol => symbol !== undefined);
          return declared.length > 0 && declared.every(symbol => symbol.flags & ts.SymbolFlags.Optional);
        });
      },
    };
    fileCache.set(absFile, helper);
    return helper;
  };
}

export interface CreateTypeContextOptions {
  tsconfig?: string;
  onWarning?: (message: string) => void;
  silent?: boolean;
  ts?: TypeScriptApi;
}

export interface TypeContext {
  strictNullChecks: boolean;
  warnings: string[];
  forFile: (file: string) => TypeEquivalence | null;
  elapsedMs?: () => number;
}

export function createTypeContext(root: string, targetFiles: string[] = [], { tsconfig, onWarning, silent = false, ts = loadTypeScript() }: CreateTypeContextOptions = {}): TypeContext {
  const initStarted = performance.now();
  let totalElapsedMs = 0;
  const addElapsed = (ms: number) => { totalElapsedMs += ms; };
  const realRoot = existsSync(root) ? canonicalPath(root) : resolve(root);
  const configCache: ConfigCache = new Map();
  const warnings: string[] = [];
  const seenWarnings = new Set<string>();
  const warn = (message: string) => {
    if (silent || seenWarnings.has(message)) return;
    seenWarnings.add(message);
    warnings.push(message);
    onWarning?.(message);
  };
  const labelConfig = (configPath: string) => {
    const rel = relative(realRoot, configPath);
    return rel && !isAbsolute(rel) && !rel.startsWith('..' + sep) ? rel : configPath;
  };
  const explicitConfigPath = tsconfig ? resolve(realRoot, tsconfig) : null;

  if (!targetFiles.length) {
    const configPath = explicitConfigPath ?? ts.findConfigFile(realRoot, ts.sys.fileExists, 'tsconfig.json');
    if (!configPath || !existsSync(configPath)) {
      warn(explicitConfigPath
        ? `--type-check: tsconfig file not found (${tsconfig}); skipping type-based suppression.`
        : '--type-check: no tsconfig.json found; skipping type-based suppression.');
      return { strictNullChecks: false, warnings, forFile: () => null };
    }
    const info = readParsedConfig(ts, configPath, configCache);
    if (info.error) {
      warn(`--type-check: failed to read ${labelConfig(configPath)}; skipping type-based suppression.`);
      return { strictNullChecks: false, warnings, forFile: () => null };
    }
    if (!info.strictNullChecks) {
      warn(`--type-check: strictNullChecks is not enabled in ${labelConfig(configPath)}; skipping type-based suppression.`);
    }
    return { strictNullChecks: info.strictNullChecks, warnings, forFile: () => null };
  }

  const grouped = new Map<string, string[]>();
  const fileToConfig = new Map<string, string | null>();
  for (const file of targetFiles) {
    const resolved = resolve(realRoot, file);
    const absFile = normalizePath(resolved);
    const configPath = resolveConfigForFile(ts, realRoot, absFile, explicitConfigPath, configCache);
    if (!configPath) {
      warn(`--type-check: no tsconfig.json found for ${file}; skipping type-based suppression.`);
      fileToConfig.set(absFile, null);
      continue;
    }
    const key = normalizePath(configPath);
    fileToConfig.set(absFile, key);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key)!.push(absFile);
  }

  const groupLookups = new Map<string, FileLookup>();
  let anyStrictNullChecks = false;
  for (const [configPath, absTargets] of grouped) {
    const info = readParsedConfig(ts, configPath, configCache);
    if (info.missing) {
      warn(`--type-check: tsconfig file not found (${tsconfig ?? labelConfig(configPath)}); skipping type-based suppression.`);
      groupLookups.set(configPath, () => null);
      continue;
    }
    if (info.error) {
      warn(`--type-check: failed to read ${labelConfig(configPath)}; skipping type-based suppression.`);
      groupLookups.set(configPath, () => null);
      continue;
    }
    if (!info.strictNullChecks) {
      warn(`--type-check: strictNullChecks is not enabled in ${labelConfig(configPath)}; skipping type-based suppression.`);
      groupLookups.set(configPath, () => null);
      continue;
    }
    anyStrictNullChecks = true;
    groupLookups.set(configPath, buildGroupContext(ts, info, absTargets, addElapsed));
  }

  function forFile(file: string): TypeEquivalence | null {
    const resolved = resolve(realRoot, file);
    const absFile = normalizePath(resolved);
    const configKey = fileToConfig.get(absFile);
    if (!configKey) return null;
    const lookup = groupLookups.get(configKey);
    return lookup ? lookup(absFile, resolved) : null;
  }

  addElapsed(performance.now() - initStarted);
  return { strictNullChecks: anyStrictNullChecks, warnings, forFile, elapsedMs: () => totalElapsedMs };
}
