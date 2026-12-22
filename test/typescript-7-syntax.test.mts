import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { collectMutations } from '../src/builtin-mutations.mjs';
import { planUndo } from '../src/change-undone.mjs';
import { extract } from '../src/extract.mjs';
import { instrument, needsProbePreload } from '../src/probe.mjs';
import { comparisonThresholdSites } from '../src/prototype.mjs';
import { createTypeScriptExtractor } from '../src/typescript-extraction.mjs';
import { isImportSource, parseSourceFile } from '../src/typescript-source.mjs';
import { parseSource } from '../src/witness-rules.mjs';

const require = createRequire(import.meta.url);
const full = createTypeScriptExtractor(require('typescript'));
const projected = createTypeScriptExtractor(require('../build/typescript-syntax/typescript-syntax.cjs'));
const rows = readFileSync(new URL('../verification/pict/typescript-7-1.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
const compare = 'const compare = (n: number) => n >= 18;';

for (const row of rows) {
  const [syntax, dialect, mode, trivia, suffix] = row.split('\t');
  test(`TypeScript 7.1: ${row.replaceAll('\t', ' ')}`, () => {
    const gap = { Space: ' ', Unicode: ' /* 🐈 */ ', Newline: '\r\n' }[trivia];
    const prefix = {
      Source: `import${gap}source${gap}mod${gap}from${gap}"./lib.wasm";`,
      Dynamic: `const mod = import.source(${gap}"./lib.wasm");`,
      Ambient: `declare module "*.txt"${gap}with { type:${gap}"text" } { const text: string; export default text; }`,
      Ordinary: `import source${gap}from "./source";`,
      BadSource: `import source${gap}mod, { value } from "./lib.wasm";`,
      BadAttribute: `declare module "*.txt" with { type:${gap}false } {}`,
    }[syntax];
    const source = prefix + '\n' + compare + (suffix === 'Invalid' ? '\nconst broken = ;' : '');
    const options = { file: dialect === 'TS' ? 'case.ts' : 'case.tsx', mode: mode.toLowerCase() };
    const expected = full(source, options);
    assert.deepEqual(projected(source, options), expected);
    const result = extract(source, options);
    assert.deepEqual(result.candidates, expected.candidates);
    const invalid = suffix === 'Invalid' || syntax.startsWith('Bad') || (mode === 'Script' && ['Source', 'Ordinary'].includes(syntax));
    if (invalid) {
      assert.equal(result.path, 'diagnostic');
      assert.deepEqual(result.candidates, []);
      assert.ok(result.diagnostics.length);
      if (suffix === 'Invalid') assert.ok(result.diagnostics.some(d => d.start === Buffer.byteLength(source) - 1));
    } else {
      const at = Buffer.byteLength(source.slice(0, source.indexOf('>=')));
      assert.deepEqual(expected.candidates, [{
        rule: 'comparison-boundary/v1', operator: '>=', replacement: '>',
        edit: [at, at + 2], left: [at - 2, at - 1], right: [at + 3, at + 5],
      }]);
    }
  });
}

test('source imports bind only the default name and preserve the original runtime source', () => {
  const prefix = 'import source /* 🚀 */ wasm from "./lib.wasm" with { type: "bytes" };\n';
  const source = prefix + 'export ' + compare + '\nexport { wasm };';
  assert.equal(full(source, { file: 'case.ts', mode: 'module' }).path, 'fallback');
  const tree: any = parseSource('case.ts', source);
  assert.deepEqual(tree.parseDiagnostics, []);
  assert.equal(tree.statements[0].importClause.name.parent, tree.statements[0].importClause);
  assert.equal(tree.statements[0].importClause.name.text, 'wasm');
  assert.equal(tree.statements[0].moduleSpecifier.text, './lib.wasm');
  assert.equal(tree.statements[0].attributes.elements[0].value.text, 'bytes');
  const [site] = comparisonThresholdSites(source, 'case.ts');
  assert.equal(source.slice(site.from, site.to), 'n >= 18');
  const edits = collectMutations(source, 'case.ts');
  assert.ok(edits.some(m => m.name === 'EqualityOperator' && m.replacement === 'n > 18'));
  assert.ok(edits.every(m => m.start >= prefix.length));
  const root = join(import.meta.dirname, 'no-package');
  assert.equal(needsProbePreload(root, join(root, 'case.ts'), Buffer.from(prefix + compare)), false);
  assert.equal(full(prefix + 'export { source };', { mode: 'module' }).path, 'diagnostic');
});

test('import.source specifiers stay untouched while ordinary source calls remain mutable', () => {
  const input = 'const wasm = import.source("wasm"); import.source(`./wasm`); import.source(`./${name}`); const text = other.source("text"); const literal = "regular";';
  const strings = collectMutations(input, 'case.ts').filter(m => m.name === 'StringLiteral');
  assert.deepEqual(strings.map(m => input.slice(m.start, m.end)), ['"text"', '"regular"']);
});

test('ambient modules distinguish attributes and preserve duplicate checks for matching declarations', () => {
  const declaration = attributes => `declare module "*" with { ${attributes} } { const content: string; export default content; }\n`;
  const first = declaration('type: "text", mode: "raw"');
  const options = { file: 'formats.d.ts', mode: 'script' };
  for (const parser of [full, projected]) {
    assert.equal(parser(first + declaration('type: "css"'), options).path, 'fallback');
    assert.equal(parser(first + declaration('"mode": "raw", type: "text",'), options).path, 'diagnostic');
    assert.equal(parser('declare module "*" with {};', options).path, 'fallback');
    assert.equal(parser('declare module "*" with {type: "text"}', options).path, 'fallback');
    assert.equal(parser('declare module "*" with {type: "text", type: "css"} {}', options).path, 'diagnostic');
  }
});

test('source imports preserve comparison spans across bindings, trivia and module paths', () => {
  for (const binding of ['wasm', 'from', 'type', 'source', '海']) {
    for (const separator of [' ', '/**/', '\n', ' /* 🐈 */\r\n', ' // note\n']) {
      for (const specifier of ['"a"', "'猫.wasm'"]) {
        const prefix = ['import', 'source', binding, 'from', specifier].join(separator) + ';\n';
        const source = prefix + compare + '\n' + `export { ${binding} };`;
        const result = full(source, { file: 'file.mts', mode: 'module' });
        const [candidate] = result.candidates;
        assert.ok(candidate, source);
        assert.equal(candidate.edit[0], Buffer.byteLength(source.slice(0, source.indexOf('>='))), source);
        assert.equal(Buffer.from(source).subarray(...candidate.edit).toString(), '>=', source);
      }
    }
  }
});

test('recovery leaves unrelated syntax and invalid imports visible', () => {
  for (const snippet of [
    'import source mod = require("x");', 'import source * as mod from "x";', 'import source { mod } from "x";',
    'import source mod from variable;', 'declare module A with { type: "text" } {}',
    'declare module "*" with { type "text" } {}', 'declare module "*" with { type: "text",, } {}',
    'declare module "*" with { type: "text" } { const broken = ; }',
    'function nested() { import source mod from "x"; }',
    'const message = \'import source x from "y";\'; const broken = ;',
  ]) {
    const source = snippet + '\n' + compare;
    assert.equal(full(source, { file: 'bad.ts', mode: 'module' }).path, 'diagnostic', source);
  }
  const ordinary = 'import source from "x"; import source other from "y"; export { source, other };';
  assert.equal(full(ordinary, { file: 'case.ts', mode: 'module' }).path, 'fallback');
});

test('empty attributes share bindings with the unqualified module and nonempty attributes survive TSX repairs', () => {
  const body = '{ const item: string; export default item; }\n';
  const first = 'declare module "*" ' + body;
  const empty = 'declare module "*" with {} ' + body;
  const css = 'declare module "*" with { type: "css" } ' + body;
  const text = 'declare module "*" with { type: "text" } ' + body;
  for (const parser of [full, projected]) {
    assert.equal(parser(first + empty, { file: 'index.d.ts', mode: 'script' }).path, 'diagnostic');
    assert.equal(parser(first + css, { file: 'index.d.ts', mode: 'script' }).path, 'fallback');
    const mixed = css + text + 'const fn = <T>(value: T) => value;\n' + compare;
    assert.equal(parser(mixed, { file: 'case.tsx', mode: 'module' }).candidates.length, 1);
  }
});

test('invalid attribute tokens and unterminated strings still produce diagnostics', () => {
  for (const attributes of [
    'type: "\\xZZ"', 'type: "broken\n', 'type: "txt" mode: "css"', '42: "text"', 'type: "text", "type": "text"',
    'type: "txt" + mode: "css"', 'type: "txt";;', 'type: "txt";,', 'type: "txt"; type: "json"',
    'type?: "txt"', 'readonly type: "txt"', 'type: "txt" | "css"', '["type"]: "txt"',
  ]) {
    const input = 'declare module "*" with { ' + attributes + ' } {}';
    for (const parser of [full, projected]) assert.equal(parser(input, { file: 'index.d.ts', mode: 'script' }).path, 'diagnostic', input);
  }
});

test('ambient attributes use type member separators without changing the module identity', () => {
  const module = attrs => 'declare module "*.txt" with { ' + attrs + ' } { const text: string; export default text; }\n';
  const canonical = module('mode: "raw", type: "text"');
  const options = { file: 'index.d.ts', mode: 'script' };
  for (const separator of [';', ', ', '\n', '\r\n', ' /* 🐈\n */ ']) {
    const first = module('type: "text"' + separator + 'mode: "raw";');
    for (const parser of [full, projected]) {
      assert.equal(parser(first, options).path, 'fallback', first);
      assert.equal(parser(first + canonical.replace('raw', 'other'), options).path, 'fallback', first);
      assert.match(parser(first + canonical, options).diagnostics[0].message, /Identifier 'text' has already been declared/);
    }
  }
});

test('source imports require modern import attributes while ordinary imports retain legacy assertions', () => {
  const options = { file: 'case.ts', mode: 'module' };
  for (const parser of [full, projected]) {
    assert.equal(parser('import data from "pkg" assert { type: "json" };', options).path, 'fallback');
    assert.equal(parser('import source data from "pkg" assert { type: "json" };', options).path, 'diagnostic');
    assert.equal(parser('import source data from "pkg" with { type: "json"; };', options).path, 'diagnostic');
    assert.equal(parser('import source data from "pkg" with { type: "json" };', options).path, 'fallback');
  }
});

test('phase changes are undoable while trivia inside imports and attribute order are immaterial', () => {
  const plan = (before, after) => planUndo('sample.ts', Buffer.from(before + '\n'), Buffer.from(after + '\n'), '@@ -1 +1 @@\n-' + before + '\n+' + after + '\n');
  const ordinary = 'import wasm from "a";';
  const phased = 'import source wasm from "a";';
  const assets = 'declare module "*" with { type: "text", mode: "raw" } {}';
  for (const [before, after] of [[ordinary, phased], [phased, ordinary], [assets, assets.replace('text', 'css')]]) {
    const trials = plan(before, after);
    assert.deepEqual(trials.map(trial => trial.parses), [true], after);
    assert.equal(trials[0].replacement.toString(), before + '\n');
  }
  assert.deepEqual(plan(phased, 'import /* 🚀 */ source wasm from "a";'), []);
  assert.deepEqual(plan(assets, 'declare module "*" with { mode: "raw", type: "text" } {}'), []);
});

test('multiple source imports preserve each binding and the correct module name', () => {
  const source = 'import source a from "./a"\nimport source b from "./b"\nexport { a, b };\n' + compare;
  const tree: any = parseSource('case.ts', source);
  assert.deepEqual(tree.statements.slice(0, 2).map(n => [n.importClause.name.text, n.moduleSpecifier.text]), [['a', './a'], ['b', './b']]);
  assert.equal(full(source, { file: 'case.ts', mode: 'module' }).candidates.length, 1);
});

test('a dynamic source import needs a direct call with a specifier and at most one options argument', () => {
  const options = { file: 'case.ts', mode: 'module' };
  for (const parser of [full, projected]) {
    for (const value of ['import.source("m")', 'import.source("m", { with: { type: "text" } })', 'import.source("a")?.then(x => x)', 'import.source("x", { ...options })', 'import.meta', 'obj.source()']) {
      assert.equal(parser('const a = ' + value, options).path, 'fallback', value);
    }
    for (const value of ['import()', 'import.source', 'fn(import.source)', 'import.source()', 'import.source(...args)', 'import.source("x", ...options)', 'import.s\\u006furce("m")', 'import.source("m", {}, 1)', '(import.source)("m")', 'import.source?.("m")', 'import.source<T>("m")']) {
      const result = parser('const a = ' + value, options);
      assert.equal(result.path, 'diagnostic', value);
      if (value === 'import.source') assert.match(result.diagnostics[0].message, /'import.source' requires a direct call/);
      if (value.includes('\\u')) assert.match(result.diagnostics[0].message, /escape characters/);
      if (value.includes('...')) assert.match(result.diagnostics[0].message, /Unexpected token '\.\.\.'/);
      if (value.endsWith('{}, 1)')) assert.match(result.diagnostics[0].message, /found '1'/);
      if (value.endsWith('()')) assert.match(result.diagnostics[0].message, /Unexpected token '\)'/);
    }
  }
});

test('ambient shorthand declarations may follow one another without semicolons', () => {
  const first = 'declare module "*.txt" with { type: "text" }';
  const second = 'declare module "*.css" with { type: "css" }';
  const options = { mode: 'script', file: 'formats.d.ts' };
  for (const parser of [full, projected]) {
    assert.equal(parser(first + '\n' + second, options).path, 'fallback');
    assert.equal(parser(first.replace('with', 'w\\u0069th'), options).path, 'diagnostic');
  }
});

test('quoted, reserved and contextual attribute names all contribute to module identity', () => {
  const declaration = attrs => `declare module "*" with { ${attrs} } { const data: string; export default data; }\n`;
  const options = { file: 'config.d.ts', mode: 'script' };
  for (const key of ['break', 'with', 'default', 'defer', 'identifier', '"content-type"']) {
    const quoted = key.startsWith('"') ? key : JSON.stringify(key);
    const first = declaration(key + ': "one"');
    for (const parser of [full, projected]) {
      assert.equal(parser(first + declaration(quoted + ': "two"'), options).path, 'fallback', key);
      const collision = parser(first + declaration(quoted + ': "one"'), options);
      assert.match(collision.diagnostics[0].message, /Identifier 'data' has already been declared/, key);
    }
  }
});

test('only exact declaration syntax is eligible for recovery', () => {
  for (const snippet of [
    'import supply x from "a";',
    'import s\\u006furce x from "a";',
    'import source x to "a";',
    'import source class from "a";',
    'import source x from invalid;',
    '{ import source x from "pkg"; }',
    'with (outer) { import source x from "pkg"; }',
    'declare namespace Wrapper { import source x from "pkg"; }',
    'declare module "*" with [ type: "text" } {}',
    'declare module "*" with { type = "text" } {}',
    'declare module "*" with { type: "text", type: "text" } {}',
    'declare module Foo with { type: "text" } {}',
    'declare module "exact" with { type: "text" } {}',
    'declare module "*.foo*" with { type: "text" } {}',
    'const jsx = <div>import source x from "y";</div>; const broken = ;',
    'const text = "declare module foo with {}"; /* import source x from "m" */ const broken = ;',
  ]) {
    const tree = parseSource('case.tsx', snippet);
    assert.equal(tree.text, snippet, snippet);
    assert.equal(full(snippet, { file: 'case.tsx', mode: 'module' }).path, 'diagnostic', snippet);
  }
});

test('ordinary files keep the single parse path and avoid an extra scanner', () => {
  const ts = require('typescript');
  const counted = { ...ts,
    createScanner() { assert.fail('unexpected recovery scan'); },
    createSourceFile(...args) {
      calls++;
      return ts.createSourceFile(...args);
    },
  };
  let calls = 0;
  for (const input of ['const source = "from"', 'import source from "from";', 'import { source } from "from";', 'import "side-effects";', 'import ordinary from "ordinary";']) {
    assert.equal((parseSourceFile(counted, 'file.ts', input) as any).text, input);
  }
  assert.equal(calls, 5);
});

test('recovery retains line terminators and UTF-16 positions for downstream tools', () => {
  for (const newline of ['\r', '\n', '\r\n', '\u2028', '\u2029']) {
    const prefix = 'declare module "*" with {' + newline + ' "🧵": "📦"' + newline + '} {}' + newline;
    const input = prefix + compare;
    const tree: any = parseSource('file.ts', input);
    assert.deepEqual(tree.parseDiagnostics, []);
    assert.equal(tree.text.length, input.length);
    assert.deepEqual(tree.getLineAndCharacterOfPosition(prefix.length), { line: 3, character: 0 });
    const result = full(input, { file: 'file.ts', mode: 'module' });
    assert.equal(result.candidates[0].edit[0], Buffer.byteLength(prefix + compare.slice(0, compare.indexOf('>='))));
  }
});

test('a dynamic source import alone does not switch an implicit CommonJS file to ESM', () => {
  const root = join(import.meta.dirname, 'no-package');
  const name = 'implicit.ts';
  const file = join(root, name);
  const input = Buffer.from('module.exports = n => n >= 1; const load = () => import.source("./a.wasm");');
  const sites = extract(input, { file: name, mode: 'script' }).candidates.map(candidate => ({ ...candidate, id: 'cmp' }));
  assert.equal(sites.length, 1);
  const binding = needsProbePreload(root, file, input) ? '__probe' : undefined;
  const output = instrument(root, name, input, sites, binding);
  assert.match(output, /__probe\.loaded/);
  assert.doesNotMatch(output, /import \{/);
  assert.ok(output.includes('import.source("./a.wasm")'));
  assert.equal(needsProbePreload(root, file, Buffer.from('const m = await import.source("x");')), false);
  assert.equal(needsProbePreload(root, file, Buffer.from('const u = import.meta.url;')), false);
});

test('only the source meta-property of import denotes a dynamic source import', () => {
  const ts = require('typescript');
  for (const [source, expected] of [['import.source("pkg")', true], ['import.meta', false], ['new.target', false], ['other.source', false]] as const) {
    const tree: any = parseSource('case.ts', source);
    const node = tree.statements[0].expression;
    assert.equal(isImportSource(ts, ts.isCallExpression(node) ? node.expression : node), expected, source);
  }
});

test('a multiline attribute list cannot insert a semicolon after its closing brace', () => {
  for (const prefix of ['declare module "*"\nwith { type: "text" }', 'declare module "*" with {\ntype: "text"\n}']) {
    const options = { file: 'formats.d.ts', mode: 'script' };
    for (const parser of [full, projected]) {
      assert.equal(parser(prefix + ' declare const x: number;', options).path, 'diagnostic');
      assert.equal(parser(prefix + '\ndeclare const x: number;', options).path, 'fallback');
    }
  }
});

test('source imports in ambient module blocks preserve their bindings and export names', () => {
  for (const header of ['declare module "wrapper"', 'declare module "*.data"', 'declare module "*.txt" with { type: "text" }']) {
    for (const name of ['item', 'from']) {
      const code = header + ' { import source ' + name + ' from\n"pkg"; import source other from "lib"; export { ' + name + ', other }; }';
      const options = { file: 'index.d.ts', mode: 'script' };
      for (const parser of [full, projected]) assert.equal(parser(code, options).path, 'fallback', code);
      const body = (parseSource('index.d.ts', code).statements[0] as any).body;
      assert.deepEqual(body.statements.slice(0, 2).map(n => n.importClause.name.text), [name, 'other']);
    }
  }
  const ambiguous = 'declare module "wrapper" { import source from from\n"pkg"; export { from }; }';
  assert.equal((parseSource('index.d.ts', ambiguous).statements[0] as any).body.statements[0].importClause.name.text, 'from');
});
