'use strict';

const extensions = /\.(?:[cm]?[jt]s|[jt]sx)$/i;

function invalidModuleSyntax(ts, file, diagnostics) {
  return () => (tree) => {
    for (const statement of tree.statements) {
      const assignment = ts.isExportAssignment(statement) && statement.isExportEquals;
      const requireImport = ts.isImportEqualsDeclaration(statement) && !statement.isTypeOnly &&
        ts.isExternalModuleReference(statement.moduleReference);
      if (!assignment && !requireImport) continue;
      diagnostics.push({
        file, code: 'INCOMPATIBLE_MODULE_SYNTAX', severity: 'error',
        message: 'An ECMAScript module cannot emit a TypeScript import = require() or export = declaration',
        start: statement.getStart(tree), end: statement.end,
      });
    }
    return tree;
  };
}

function commonJsError(code, file) {
  try {
    require('node:vm').compileFunction(code, ['exports', 'require', 'module', '__filename', '__dirname'], { filename: file });
    return null;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { file, code: 'INVALID_COMMONJS_OUTPUT', severity: 'error', message: error.message, start: 0, end: 0 };
  }
}

const JSX_NUMERIC_ENTITY_RE = /&#(?:x([0-9a-fA-F]+)|([0-9]+));/g;

function findInvalidJsxEntity(source, file) {
  if (!/\.[jt]sx$/i.test(file) || !source.includes('&#')) return null;
  const ts = require('typescript');
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, false,
    /\.jsx$/i.test(file) ? ts.ScriptKind.JSX : ts.ScriptKind.TSX);
  let found = null;
  function scanSpan(raw, baseOffset) {
    JSX_NUMERIC_ENTITY_RE.lastIndex = 0;
    let match;
    while ((match = JSX_NUMERIC_ENTITY_RE.exec(raw)) !== null) {
      const codePoint = match[1] !== undefined
        ? Number.parseInt(match[1], 16)
        : Number.parseInt(match[2], 10);
      if (!Number.isSafeInteger(codePoint) || codePoint > 0x10ffff) {
        const start = baseOffset + match.index;
        found = {
          file,
          code: 'INVALID_JSX_ENTITY',
          severity: 'error',
          message: `Invalid JSX numeric character reference '${match[0]}': code point exceeds Unicode maximum (U+10FFFF)`,
          start,
          end: start + match[0].length,
        };
        return;
      }
    }
  }
  function walk(node) {
    if (found) return;
    if (ts.isJsxAttribute(node) && node.initializer && ts.isStringLiteral(node.initializer)) {
      const start = node.initializer.getStart(tree);
      scanSpan(source.slice(start, node.initializer.end), start);
      return;
    }
    if (ts.isJsxText(node)) {
      const start = node.getStart(tree);
      scanSpan(source.slice(start, node.end), start);
      return;
    }
    ts.forEachChild(node, walk);
  }
  walk(tree);
  return found;
}

function transform(source, { file, target, outputModule, jsx, sourceMap }, verifyRuntimeExports, fail) {
  const invalidEntity = findInvalidJsxEntity(source, file);
  if (invalidEntity) return fail('typescript', [invalidEntity]);
  const ts = require('typescript');
  const extraDiagnostics = [];
  const compilerFile = file.replace(/\.[cm]([jt]s)$/i, '.$1');
  const result = ts.transpileModule(source, {
    fileName: compilerFile,
    reportDiagnostics: true,
    transformers: outputModule === 'esm' ? { before: [invalidModuleSyntax(ts, file, extraDiagnostics)] } : undefined,
    compilerOptions: {
      target: target === 'esnext' ? ts.ScriptTarget.ESNext : ts.ScriptTarget[target === 'es6' ? 'ES2015' : target.toUpperCase()],
      module: { preserve: ts.ModuleKind.Preserve, esm: ts.ModuleKind.ESNext, cjs: ts.ModuleKind.CommonJS }[outputModule],
      jsx: { automatic: ts.JsxEmit.ReactJSX, classic: ts.JsxEmit.React, preserve: ts.JsxEmit.Preserve }[jsx],
      verbatimModuleSyntax: true,
      sourceMap,
      inlineSources: sourceMap,
    },
  });
  const diagnostics = result.diagnostics.map(diagnostic => ({
    file,
    code: diagnostic.code,
    severity: ts.DiagnosticCategory[diagnostic.category].toLowerCase(),
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
    start: diagnostic.start ?? 0,
    end: (diagnostic.start ?? 0) + (diagnostic.length ?? 0),
  }));
  diagnostics.push(...extraDiagnostics);
  if (diagnostics.some(diagnostic => diagnostic.severity === 'error')) return fail('typescript', diagnostics);
  const map = result.sourceMapText ? JSON.parse(result.sourceMapText) : null;
  if (map) {
    const { basename } = require('node:path');
    map.sources = [basename(file)];
    map.file = basename(file).replace(extensions, jsx === 'preserve' && /x$/i.test(file) ? '.jsx' :
      outputModule === 'cjs' && /\.c[jt]s$/i.test(file) ? '.cjs' :
        /\.m[jt]s$/i.test(file) && outputModule !== 'cjs' ? '.mjs' : '.js');
  }
  const code = map ? result.outputText.replace(/\/\/# sourceMappingURL=[^\r\n]*$/, '') : result.outputText;
  if (outputModule === 'cjs' && !(jsx === 'preserve' && /x$/i.test(file))) {
    const error = commonJsError(code, file);
    if (error) return fail('typescript', [...diagnostics, error]);
  }
  const output = { backend: 'typescript', code, sourceMap: map, diagnostics };
  return outputModule === 'cjs' ? output : verifyRuntimeExports(output, file);
}

function hasSplitDeclare(source, code) {
  const leading = /\bdeclare(?=[^\S\r\n\u2028\u2029]*(?:[\r\n\u2028\u2029]|\/[/*]))/g;
  const trivia = /(?:\s+|\/\/[^\r\n\u2028\u2029]*|\/\*[^]*?\*\/)*/y;
  const declaration = /(?:const|let|var|class|function|enum|namespace|module|type|interface|abstract|global)\b/y;
  const offsets = new Set();
  for (const { index } of source.matchAll(leading)) {
    if (code?.startsWith('declare', index)) continue;
    trivia.lastIndex = index + 'declare'.length;
    if (!/[\r\n\u2028\u2029]/.test(trivia.exec(source)[0])) continue;
    declaration.lastIndex = trivia.lastIndex;
    if (declaration.test(source)) offsets.add(index);
  }
  if (!offsets.size) return false;

  // Raw matches can be inside erased comments or template-literal types.
  let ts;
  try {
    ts = require('typescript');
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return true;
  }
  const tree = ts.createSourceFile('context.ts', source, ts.ScriptTarget.ESNext, false, ts.ScriptKind.TS);
  function check(node) {
    if (ts.isExpressionStatement(node) && ts.isIdentifier(node.expression) &&
        node.expression.escapedText === 'declare' && offsets.has(node.expression.getStart(tree))) return true;
    return ts.forEachChild(node, check);
  }
  return !!check(tree);
}

exports.transform = transform;
exports.hasSplitDeclare = hasSplitDeclare;
exports.findInvalidJsxEntity = findInvalidJsxEntity;
