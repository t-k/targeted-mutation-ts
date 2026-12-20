import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { collectMutations } from '../src/builtin-mutations.mjs';
import { planUndo } from '../src/change-undone.mjs';
import { extract } from '../src/extract.mjs';
import { needsProbePreload } from '../src/probe.mjs';
import { comparisonThresholdSites } from '../src/prototype.mjs';
import { createTypeScriptExtractor } from '../src/typescript-extraction.mjs';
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
  const tree = parseSource('case.ts', source);
  assert.deepEqual(tree.parseDiagnostics, []);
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
  const input = 'const wasm = import.source("wasm"); import.source(`./wasm`); import.source(`./${name}`); const text = other.source("text");';
  const strings = collectMutations(input, 'case.ts').filter(m => m.name === 'StringLiteral');
  assert.deepEqual(strings.map(m => input.slice(m.start, m.end)), ['"text"']);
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
  ]) {
    const input = 'declare module "*" with { ' + attributes + ' } {}';
    for (const parser of [full, projected]) assert.equal(parser(input, { file: 'index.d.ts', mode: 'script' }).path, 'diagnostic', input);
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
  const tree = parseSource('case.ts', source);
  assert.deepEqual(tree.statements.slice(0, 2).map(n => [n.importClause.name.text, n.moduleSpecifier.text]), [['a', './a'], ['b', './b']]);
  assert.equal(full(source, { file: 'case.ts', mode: 'module' }).candidates.length, 1);
});

test('a dynamic source import needs a direct call with a specifier and at most one options argument', () => {
  const options = { file: 'case.ts', mode: 'module' };
  for (const parser of [full, projected]) {
    for (const value of ['import.source("m")', 'import.source("m", { with: { type: "text" } })', 'import.source("a")?.then(x => x)', 'import.meta', 'obj.source()']) {
      assert.equal(parser('const a = ' + value, options).path, 'fallback', value);
    }
    for (const value of ['import.source', 'import.source()', 'import.source(...args)', 'import.source("m", {}, 1)', '(import.source)("m")', 'import.source?.("m")', 'import.source<T>("m")']) {
      assert.equal(parser('const a = ' + value, options).path, 'diagnostic', value);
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
