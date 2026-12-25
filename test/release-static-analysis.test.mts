import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { planFocusedTrials } from '../src/analysis.mjs';
import { extract } from '../src/extract.mjs';
import { summarizeByFunction } from '../src/function-summary.mjs';

const rows = readFileSync(new URL('../verification/pict/bound-intrinsics.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
const file = 'check.ts';
const receivers = {
  Map: 'new Map(n).size', Set: 'new Set(n).size', Array: 'Array.from(n).length', Object: 'Object.keys(n).length',
  Math: 'Math.abs(n)', String: 'String(n).length', Bytes: 'new Uint8Array(n).byteLength', Literal: '[n].length',
};

function boundary(source) {
  const input = Buffer.from(source);
  const sites = extract(input, { file, mode: 'module' }).candidates.map(site => ({ ...site, id: 'site' }));
  assert.equal(sites.length, 1, source);
  const identity = { id: 't', file: 'test.ts', project: '', status: 'passed' };
  const observations = [{ loaded: ['site'] }, { site: 'site', operator: '>=', identity, operands: [2, -1], result: true }];
  const trials = planFocusedTrials([{ file, input, sites }], observations as any, { tests: [identity] }, {}, false);
  return trials.find(t => t.rule === 'comparison-boundary/v1');
}

for (const row of rows) {
  const [receiver, binding, form] = row.split('\t');
  test(`builtin constraints: ${receiver} / ${binding} / ${form}`, () => {
    const name = { Literal: 'Array', Bytes: 'Uint8Array' }[receiver] ?? receiver;
    const prefix = {
      Import: `import { other as ${name} } from 'pkg';`,
      Class: `class ${name} {}`,
      Namespace: `namespace ${name} { export const id = 0; }`,
      Write: `${name} = other;`,
      TypeOnly: `import type { ${name} } from 'pkg';`,
      Sibling: `function other(${name}) { return ${name}; }`,
    }[binding] ?? '';
    const parameter = { Parameter: ', ' + name, Pattern: ', { local: ' + name + ' }' }[binding] ?? '';
    const expression = receivers[receiver] + (form === 'Plain' ? '' : ' % 4');
    const source = `/* 🧪 */ ${prefix} export function check(n${parameter}) { return ${expression} >= -1; }`;
    const known = receiver === 'Literal' || ['Global', 'Sibling', 'TypeOnly'].includes(binding);
    const expected = form === 'Plain' ? (known ? { kind: 'nonNegative', min: 0 } : null)
      : { kind: 'remainder', divisor: 4, min: known ? 0 : -3, max: 3 };
    assert.deepEqual(boundary(source).reachability, expected, source);
  });
}

test('named expressions, hoisting, catch bindings and assignments can shadow built-in values', () => {
  for (const source of [
    'const C = class Map { check(n) { return new Map(n).size >= -1; } };',
    'const f = function Map(n) { return new Map(n).size >= -1; };',
    'function check(n) { return new Map(n).size >= -1; var Map; }',
    'try {} catch (Map) { new Map(n).size >= -1; }',
    '({ Map } = other); new Map(n).size >= -1;',
    'for (const Map of maps) { new Map(n).size >= -1; }',
    'import * as Math from "other"; Math.abs(n) >= -1;',
    'export const Math = other; Math.abs(n) >= -1;',
  ]) assert.equal(boundary(source).reachability, null, source);
});

test('function summaries distinguish wrapped components and assigned methods from unrelated callbacks', t => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-function-names-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cases = [
    ['const A = memo(p => p.x > 0);', 'A'],
    ['const B = React.memo(forwardRef((p, ref) => p.x > 0));', 'B'],
    ['exports.ready = n => n > 0;', 'exports.ready'],
    ['Model.prototype.ok = (n => n > 0) as Test;', 'Model.prototype.ok'],
    ['fn = function (n) { return n > 0; };', 'fn'],
    ['const table = { accept: React.memo(n => n > 0) };', 'accept'],
    ['const table = { pageRange: memo(getDeps, ctx => ctx.x > 0) };', 'pageRange'],
    ['const visible = derive(input, function (n) { return n > 0; });', 'visible'],
    ['class Form { send = memo(n => n > 0); }', 'Form.send'],
    ['const D = memo(function named(p) { return p.x > 0; });', 'named'],
    ['const E = memo(Widget, (l, r) => l.x > 0);', '(top level)'],
    ['function Comp() { const ok = items.some(i => i > 0); }', 'Comp'],
    ['function List() { const rows = items.filter(x => x.ok); }', 'List'],
    ['function View() { const value = useMemo(() => n > 0, []); }', 'View'],
    ['const rows = items.filter(x => x.ok);', '(top level)'],
    ['const data = items.map(i => i.x > 0);', '(top level)'],
    ['const done = (() => value > 0)();', '(top level)'],
    ['model[key] = n => n > 0;', '(top level)'],
    ['export default React.memo(p => p.x > 0);', 'default'],
  ];
  writeFileSync(join(root, file), cases.map(([source]) => source).join('\n'));
  for (const [i, [source, name]] of cases.entries()) {
    const location = { file, line: i + 1, column: source.indexOf(source.includes('x.ok') ? 'x.ok' : '> 0') + 1 };
    const [summary] = summarizeByFunction({ mutants: [{ status: 'survived', location }] }, root);
    assert.deepEqual([summary.function, summary.line, summary.survived], [name, i + 1, 1], source);
  }
});
