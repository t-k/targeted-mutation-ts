import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { thresholdGaps } from './threshold.mjs';
import { withTypeScriptSyntax } from './typescript-compiler.mjs';
import { parseSourceFile } from './typescript-source.mjs';
import { inside, runVitest, withCopy } from './vitest.mjs';

function readThresholdSites(ts: any, source: string, file: string, operators: Set<string>, { allowNonLiteral = false } = {}): { error?: string; sites?: any[] } {
  const tree = (parseSourceFile as any)(ts, file, source);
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
        if (ts.isIdentifier(decl.name)) immutableIdentifiers.add(decl.name.text);
      }
    }
  }
  const sites: any[] = [];
  const extractBody = (fn: any) => {
    if (!fn.body) return null;
    if (!ts.isBlock(fn.body)) return fn.body;
    const [only] = fn.body.statements;
    return fn.body.statements.length === 1 && ts.isReturnStatement(only) ? only.expression : null;
  };
  const inspectFunction = (nameNode: any, fn: any) => {
    if (!ts.isIdentifier(nameNode) || fn.asteriskToken ||
        fn.modifiers?.some((modifier: any) => ![ts.SyntaxKind.ExportKeyword].includes(modifier.kind)) ||
        fn.parameters.length !== 1) return;

    const parameter = fn.parameters[0];
    const comparison = extractBody(fn);
    if (!ts.isIdentifier(parameter.name) || parameter.initializer || parameter.dotDotDotToken ||
        !comparison || !ts.isBinaryExpression(comparison) || !ts.isIdentifier(comparison.left) ||
        comparison.left.text !== parameter.name.text) return;
    const operator = comparison.operatorToken.getText(tree);
    if (!operators.has(operator)) return;

    const isConstantRef = (node: any) =>
      ts.isIdentifier(node) && node.text !== parameter.name.text && immutableIdentifiers.has(node.text);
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
    if (!statement.modifiers?.some((modifier: any) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (ts.isFunctionDeclaration(statement) && statement.name) {
      inspectFunction(statement.name, statement);
      continue;
    }
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;

    for (const declaration of statement.declarationList.declarations) {
      const arrow = declaration.initializer;
      if (arrow && ts.isArrowFunction(arrow)) inspectFunction(declaration.name, arrow);
    }
  }
  return { sites };
}

export function synthesizeExampleCall(subjectSource: any, subjectFile: any, cmpLineOrOffset: any, leftExpr: any, witnessValue: any, testSources: any[] = [], ts: any = null): string | undefined {
  if (typeof subjectSource !== 'string' || typeof leftExpr !== 'string' || witnessValue === undefined) return undefined;
  const run = (tsInstance: any): string | undefined => {
    const tree = (parseSourceFile as any)(tsInstance, subjectFile || 'subject.ts', subjectSource);
    if (tree.parseDiagnostics.length) return undefined;
    const cmpOffset = (cmpLineOrOffset && typeof cmpLineOrOffset === 'object' && typeof cmpLineOrOffset.line === 'number')
      ? tree.getPositionOfLineAndCharacter(Math.max(0, cmpLineOrOffset.line - 1), Math.max(0, (cmpLineOrOffset.column ?? 1) - 1))
      : cmpLineOrOffset;
    let fnName: string | null = null;
    let params: (string | null)[] | null = null;
    let enclosingFn: any = null;
    for (const stmt of tree.statements) {
      if (!stmt.modifiers?.some((m: any) => m.kind === tsInstance.SyntaxKind.ExportKeyword)) continue;
      let candidateName: string | null = null;
      let candidateFn: any = null;
      if (tsInstance.isFunctionDeclaration(stmt) && stmt.name) {
        candidateName = stmt.name.text;
        candidateFn = stmt;
      } else if (tsInstance.isVariableStatement(stmt) && (stmt.declarationList.flags & tsInstance.NodeFlags.Const)) {
        for (const decl of stmt.declarationList.declarations) {
          if (tsInstance.isIdentifier(decl.name) && decl.initializer && tsInstance.isArrowFunction(decl.initializer)) {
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
        params = candidateFn.parameters.map((p: any) => tsInstance.isIdentifier(p.name) ? p.name.text : null);
        break;
      }
    }
    if (!fnName || !params || !params.length) return undefined;
    // If the comparison is inside an early-return `if (cmp) return <lit>;` guard and a later return/ternary in
    // the same function can also return that exact literal (e.g. a downstream minimum-fee clamp returning 0),
    // synthesizing an unexecuted multi-arg call can produce a non-distinguishing example. Skip those cases.
    if (enclosingFn?.body && tsInstance.isBlock(enclosingFn.body)) {
      const litKey = (node: any) => {
        if (!node) return null;
        if (tsInstance.isNumericLiteral(node)) return `num:${Number(node.text)}`;
        if (tsInstance.isStringLiteral(node) || tsInstance.isNoSubstitutionTemplateLiteral(node)) return `str:${node.text}`;
        if (node.kind === tsInstance.SyntaxKind.TrueKeyword) return 'bool:true';
        if (node.kind === tsInstance.SyntaxKind.FalseKeyword) return 'bool:false';
        if (node.kind === tsInstance.SyntaxKind.NullKeyword) return 'null';
        return null;
      };
      const stmts = enclosingFn.body.statements;
      const guardIdx = stmts.findIndex((s: any) => tsInstance.isIfStatement(s) && s.expression.pos <= cmpOffset && cmpOffset <= s.expression.end);
      if (guardIdx >= 0) {
        const thenStmt = stmts[guardIdx].thenStatement;
        const retExpr = tsInstance.isReturnStatement(thenStmt)
          ? thenStmt.expression
          : (tsInstance.isBlock(thenStmt) && thenStmt.statements.length === 1 && tsInstance.isReturnStatement(thenStmt.statements[0])
            ? thenStmt.statements[0].expression
            : null);
        const guardLit = litKey(retExpr);
        if (guardLit) {
          let duplicateReturnLit = false;
          const scanRest = (node: any) => {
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
    let cmpNode: any = null;
    const findCmp = (node: any) => {
      if (node.pos <= cmpOffset && cmpOffset <= node.end) {
        if (tsInstance.isBinaryExpression(node)) cmpNode = node;
        tsInstance.forEachChild(node, findCmp);
      }
    };
    findCmp(enclosingFn);
    if (cmpNode) {
      for (let cur = cmpNode.parent; cur && cur !== enclosingFn; cur = cur.parent) {
        if (tsInstance.isFunctionLike(cur) && cur.parameters?.some((p: any) => tsInstance.isIdentifier(p.name) && p.name.text === trimmedLeft)) {
          return undefined;
        }
        if (tsInstance.isBlock(cur)) {
          for (const s of cur.statements) {
            if (tsInstance.isVariableStatement(s) && s.declarationList.declarations.some((d: any) => tsInstance.isIdentifier(d.name) && d.name.text === trimmedLeft)) {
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
      const testTree = (parseSourceFile as any)(tsInstance, 'test.ts', testText);
      let foundArgs: string[] | null = null;
      const walk = (node: any) => {
        if (foundArgs) return;
        if (tsInstance.isCallExpression(node) && tsInstance.isIdentifier(node.expression) &&
            node.expression.text === fnName && node.arguments.length >= paramIndex + 1 && node.arguments.length <= params.length) {
          const argTexts = node.arguments.map((a: any) => testText.slice(a.getStart(testTree), a.end).trim());
          if (argTexts.every((t: string) => t && !/[\n\r]/.test(t) && t.length <= 40)) {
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

// Detect zero-difference boundary guards (`if (a <= b) return 0; ... a - b` or `a >= b ? 0 : b - a`),
// where toggling `<=` <-> `<` or `>=` <-> `>` produces 0 in both branches when `a === b`.
export function isZeroDiffBoundaryEquivalent(subjectSource: any, subjectFile: any, location: any, operator: any, ts: any = null): boolean {
  if (typeof subjectSource !== 'string' || !location || (operator !== '<=' && operator !== '>=')) return false;
  const run = (tsInstance: any): boolean => {
    const tree = (parseSourceFile as any)(tsInstance, subjectFile || 'subject.ts', subjectSource);
    if (tree.parseDiagnostics.length) return false;
    const targetOffset = typeof location.line === 'number'
      ? tree.getPositionOfLineAndCharacter(Math.max(0, location.line - 1), Math.max(0, (location.column ?? 1) - 1))
      : null;
    if (targetOffset === null) return false;

    const unwrap = (node: any) => {
      let cur = node;
      while (cur && tsInstance.isParenthesizedExpression(cur)) cur = cur.expression;
      return cur;
    };
    const isZeroLit = (node: any) => {
      const n = unwrap(node);
      return Boolean(n && tsInstance.isNumericLiteral(n) && Number(n.text) === 0);
    };
    const isSimpleId = (node: any) => {
      const n = unwrap(node);
      return n && tsInstance.isIdentifier(n) ? n.text : null;
    };
    const isDiffOf = (node: any, a: string, b: string) => {
      const n = unwrap(node);
      if (!n || !tsInstance.isBinaryExpression(n) || n.operatorToken.kind !== tsInstance.SyntaxKind.MinusToken) return false;
      const l = isSimpleId(n.left);
      const r = isSimpleId(n.right);
      return (l === a && r === b) || (l === b && r === a);
    };

    let matched = false;
    const visit = (node: any) => {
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
            if (tsInstance.isConditionalExpression(p) && p.condition === node &&
                isZeroLit(p.whenTrue) && isDiffOf(p.whenFalse, lhsId, rhsId)) {
              matched = true;
              return;
            }
            // Pattern 2: `if (a <= b) return 0;` followed immediately in the same block by `const x = a - b` or `return a - b`
            if (tsInstance.isIfStatement(p) && p.expression === node && !p.elseStatement && tsInstance.isBlock(p.parent)) {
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
                  if (tsInstance.isIdentifier(decl.name) && isDiffOf(decl.initializer, lhsId, rhsId)) {
                    // Verify subsequent statements in the block do not shift the 0-difference by an additive
                    // offset (e.g. `return d + 1`) or return a non-zero constant, preserving 0 -> 0.
                    let safeZeroChain = true;
                    const scanZero = (n: any) => {
                      if (!safeZeroChain || !n) return;
                      if (tsInstance.isBinaryExpression(n) &&
                          (n.operatorToken.kind === tsInstance.SyntaxKind.PlusToken ||
                           n.operatorToken.kind === tsInstance.SyntaxKind.MinusToken)) {
                        safeZeroChain = false;
                        return;
                      }
                      if (tsInstance.isReturnStatement(n) && n.expression && tsInstance.isNumericLiteral(unwrap(n.expression)) && Number(unwrap(n.expression).text) !== 0) {
                        safeZeroChain = false;
                        return;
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

function scanThresholdSites(source: string, file: string, operators: Set<string>, options?: { allowNonLiteral?: boolean }): any[] {
  const { sites, error } = withTypeScriptSyntax((ts: any) => readThresholdSites(ts, source, file, operators, options));
  if (error !== undefined) throw new Error(error);
  return sites ?? [];
}

const comparisonOperators = new Set(['<', '<=', '>', '>=']);

export function comparisonThresholdSites(source: string, file: string): any[] {
  return scanThresholdSites(source, file, comparisonOperators);
}

export function callableComparisonSites(source: string, file: string): any[] {
  return scanThresholdSites(source, file, comparisonOperators, { allowNonLiteral: true });
}

export function thresholdSites(source: string, file: string, operator = '>='): any[] {
  return scanThresholdSites(source, file, new Set([operator])).map(({ operator: _, ...site }) => site);
}

function edit(source: string, start: number, end: number, replacement: string): string {
  return source.slice(0, start) + replacement + source.slice(end);
}

function moduleSpecifier(from: string, to: string): string {
  const path = relative(dirname(from), to);
  return JSON.stringify(path.startsWith('../') ? path : './' + path);
}

function sourceIdentifiers(ts: any, source: string, target: string): Set<string> {
  const tree = (parseSourceFile as any)(ts, target, source);
  const identifiers = new Set<string>();
  function visit(node: any) {
    if (ts.isIdentifier(node)) identifiers.add(node.text);
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return identifiers;
}

function instrument(source: string, sites: any[], target: string, root: string): string {
  const identifiers = withTypeScriptSyntax((ts: any) => sourceIdentifiers(ts, source, target));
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

function inventory(run: any, without?: string): string {
  return run.tests?.filter((test: any) => test.file !== without).map((test: any) => JSON.stringify([test.file, test.name, test.status])).sort().join('\n');
}

function verifyWitness(root: string, temp: string, target: string, site: any, gap: any, source: string, mutant: string, baseline: any) {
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
    const original = (runVitest as any)(root, temp);
    writeFileSync(target, mutant);
    const rewritten = (runVitest as any)(root, temp);
    function outcome(run: any, expected: string) {
      const tests = run.tests?.filter((test: any) => test.file === file);
      if (run.status === expected && tests?.length === 1 && tests[0].name === name && tests[0].status === expected &&
          inventory(run, file) === inventory(baseline)) return expected;
      return 'unconfirmed';
    }
    return { baselineWithWitness: outcome(original, 'passed'), rewriteWithWitness: outcome(rewritten, 'failed') };
  } finally {
    rmSync(witnessFile);
  }
}

function expectPassing(run: any, phase: string): void {
  if (run.status !== 'passed') throw new Error(`${phase} Vitest run: ${run.status}\n${run.output}`);
}

function location(source: string, file: string, site: any) {
  const before = source.slice(0, site.literalFrom);
  const lines = before.split(/\r\n|[\n\r\u2028\u2029]/);
  return { file, line: lines.length, column: (lines.at(-1)?.length ?? 0) + 1,
    start: Buffer.byteLength(before), end: Buffer.byteLength(source.slice(0, site.literalTo)) };
}

function readTrace(path: string): any[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

export function runPrototype(project: string, file: string, { spec }: { spec?: string } = {}): any {
  return withCopy(project, (root: string, temp: string) => {
    const target = inside(root, file);
    const name = relative(root, target);
    const source = readFileSync(target, 'utf8');
    const sites = thresholdSites(source, name);
    if (!sites.length) return { diagnostics: [] };

    const specification = spec ? JSON.parse(readFileSync(inside(root, spec), 'utf8')) : {};
    const baseline = (runVitest as any)(root, temp);
    expectPassing(baseline, 'Baseline');

    const trace = resolve(temp, 'trace.jsonl');
    writeFileSync(target, instrument(source, sites, target, root));
    const instrumented = runVitest(root, temp, { trace });
    expectPassing(instrumented, 'Instrumented baseline');
    if (inventory(instrumented) !== inventory(baseline)) throw new Error('Instrumented baseline changed the test inventory');
    const observations = readTrace(trace);
    const diagnostics: any[] = [];

    const candidates = sites.map(site => {
      const observed = observations.filter(([id]) => id === site.from).map(([, value]) => value);
      const contract = Object.hasOwn(specification, site.functionName) ? specification[site.functionName] : null;
      const specified = contract?.operator === '>=' && contract.threshold === site.threshold && Boolean(contract.rationale?.trim());
      return { site, specified, observed, request: {
        threshold: site.threshold, observations: observed,
        min: specified ? contract.min : undefined, max: specified ? contract.max : undefined,
      } };
    });
    const gaps = thresholdGaps(candidates.map(candidate => candidate.request));
    for (const [index, { site, specified, observed }] of candidates.entries()) {
      const gap = gaps[index];
      if (!gap) continue;

      const mutant = edit(source, site.literalFrom, site.literalTo, String(gap.alternate));
      writeFileSync(target, mutant);
      const rewrite = (runVitest as any)(root, temp);
      if (rewrite.status !== 'passed' || inventory(rewrite) !== inventory(baseline)) continue;

      const verification = {
        baseline: 'passed', instrumented: 'passed', rewrite: 'passed',
        ...verifyWitness(root, temp, target, site, gap, source, mutant, baseline),
      };

      diagnostics.push({
        kind: 'INPUT GAP',
        location: location(source, name, site),
        mutation: { original: source.slice(site.from, site.to), source: mutant.slice(site.from, site.to + String(gap.alternate).length - (site.literalTo - site.literalFrom)) },
        observedInputs: [...new Set(observed)].sort((a: any, b: any) => a - b),
        feasibleThresholds: gap.interval,
        witness: { input: gap.witness, original: gap.expected, mutant: gap.mutant, expectation: specified ? 'specification' : 'original' },
        suggestedTest: `expect(${site.functionName}(${gap.witness})).toBe(${gap.expected})`,
        verification,
      });
    }

    return { diagnostics };
  });
}
