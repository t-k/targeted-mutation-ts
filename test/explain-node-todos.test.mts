import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { renderTodos } from '../src/explain.mjs';

test('node todo syntax follows the extension and package type (PICT and fixed seed)', t => {
  const root = mkdtempSync(join(tmpdir(), 'node-todos-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rows = readFileSync(new URL('../verification/pict/node-todos.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
  let seed = 3742;
  const pick = (values: string[]) => values[(seed = (seed * 16807) % 2147483647) % values.length];
  for (let i = 0; i < 64; i++) rows.push([pick(['js', 'mjs', 'cjs', 'ts']), pick(['commonjs', 'module', 'absent']), 'node'].join('\t'));
  rows.push('js\tmissing\tnode');
  for (const row of rows) {
    const [ext, type, runner] = row.split('\t');
    if (type === 'missing') rmSync(join(root, 'package.json'));
    else writeFileSync(join(root, 'package.json'), type === 'absent' ? '{}' : JSON.stringify({ type }));
    const output = renderTodos({ runner, diagnostics: [{ location: { file: 'lib.js', line: 1 } }] }, `todo.cjs.js.${seed}.${ext}`, root);
    const esm = runner !== 'node' || ['mjs', 'ts'].includes(ext) || (ext === 'js' && type === 'module');
    assert.equal(output.includes('// Use:'), runner === 'node');
    if (runner === 'node') assert.ok(output.includes(esm ? 'import assert from' : "const assert = require('node:assert/strict')"));
    if (!esm) assert.ok(output.includes('const { describe, it } = test;'));
    assert.match(output, esm ? /^import \{ describe, it \} from/m : /^const test = require\('node:test'\);/m, row);
  }
});

test('the CLI emits a runnable CommonJS todo file', t => {
  const root = mkdtempSync(join(tmpdir(), 'node-todo-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), '{"type":"commonjs"}');
  writeFileSync(join(root, 'lib.js'), 'module.exports = x => x >= 10;');
  writeFileSync(join(root, 'test.js'), "require('node:test')('far', () => require('./lib')(20));");
  const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));
  const output = join(root, 'todo.test.js');
  const result = spawnSync(process.execPath, [cli, 'analyze', root, 'lib.js', '--runner', 'node', '--test', 'test.js', '--emit-todos', output], { encoding: 'utf8' });
  assert.equal(result.status, 2, result.stderr);
  const run = spawnSync(process.execPath, [output], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout);
  assert.match(readFileSync(output, 'utf8'), /it\.todo\(/);
});

test('node todo syntax follows the nearest package.json from the output path and survives malformed manifests', t => {
  const root = mkdtempSync(join(tmpdir(), 'node-todo-nearest-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  const cjsDir = join(root, 'cjs-sub');
  const esmDir = join(root, 'cjs-sub', 'esm-sub');
  const brokenDir = join(root, 'broken');
  mkdirSync(esmDir, { recursive: true });
  mkdirSync(brokenDir, { recursive: true });
  writeFileSync(join(cjsDir, 'package.json'), '{}');
  writeFileSync(join(esmDir, 'package.json'), '\uFEFF{"type":"module"}');
  writeFileSync(join(brokenDir, 'package.json'), '{not-json');
  const report = { runner: 'node', diagnostics: [{ location: { file: 'lib.js', line: 1 } }] };
  assert.match(renderTodos(report, join(cjsDir, 'nested', 'todo.js'), root), /^const test = require\('node:test'\);/m);
  assert.match(renderTodos(report, join(esmDir, 'todo.js'), root), /^import \{ describe, it \} from/m);
  assert.match(renderTodos(report, join(brokenDir, 'todo.js'), root), /^const test = require\('node:test'\);/m);
});
