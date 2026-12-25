import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyNodeTestEvents } from '../src/node-test.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { isMinMaxBoundary } from '../src/prototype.mjs';
import { trialNodeOptions, oomReason } from '../src/trial-memory.mjs';

test('min/max boundary hints require the compared references in both arms', () => {
  for (const op of ['<', '<=', '>', '>=']) {
    for (const [left, arms, expected] of [['a', 'a:b', true], ['a', 'b:a', true], ['x.a', 'b:x.a', true],
      ['a', 'a:c', false], ['get()', 'get():b', false], ['x[i++]', 'b:x[i++]', false], ['NaN', 'NaN:b', false],
      ['Number(a)', 'Number(a):b', false]] as const) {
      const src = 'const v = ' + left + ' ' + op + ' b ? ' + arms;
      assert.equal(isMinMaxBoundary(src, 'x.ts', { line: 1, column: src.indexOf(op) + 1 }, op), expected, src);
    }
  }
});

test('trial heap budgets reserve memory, respect flags and recognize V8 failures', () => {
  const bytes = 3072 * 1024 ** 2;
  assert.equal(trialNodeOptions('--trace-warnings', 2, bytes), '--trace-warnings --max-old-space-size=768');
  assert.equal(trialNodeOptions('', 1, bytes), '--max-old-space-size=1536');
  assert.equal(trialNodeOptions('', 9, bytes), '--max-old-space-size=170');
  assert.equal(trialNodeOptions('', 16, bytes), '--max-old-space-size=128');
  assert.equal(trialNodeOptions('', 1, bytes * 4), '--max-old-space-size=4096');
  for (const flags of ['--max-old-space-size=8192', '--max_old_space_size 512']) assert.equal(trialNodeOptions(flags, 2, bytes), flags);
  assert.match(oomReason('FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory')!, /OOM/);
  assert.equal(oomReason('AssertionError'), undefined);
  assert.equal(oomReason("assert.match('FATAL ERROR: Reached heap limit')"), undefined);
});

test('node:test file OOM is an infrastructure error even during a trial', () => {
  const report = { events: [], fileStderr: { 'test.js': 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory' } };
  const result = classifyNodeTestEvents(report, 1, ['test.js'], { trial: true });
  assert.equal(result.status, 'error');
  assert.match(result.statusReason!, /OOM/);
});

test('a tied min/max comparison carries the hint through analysis', t => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-minmax-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'max.mjs'), 'export const max = (a,b) => a < b ? b : a');
  writeFileSync(join(root, 'test.js'), "import test from 'node:test'; import {max} from './max.mjs'; test('tie',()=>max(2,2))");
  const report = JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url)),
    'analyze', root, 'max.mjs', '--runner', 'node', '--test', 'test.js', '--format', 'json', '--no-fail-on-gaps'], { encoding: 'utf8' }));
  assert.equal(report.diagnostics.find(d => d.rule === 'comparison-boundary/v1')?.equivalenceHint, 'likely-equivalent');
});

test('node:test assertion failures take priority over logged OOM strings', () => {
  const report = { events: [{ type: 'test:fail', name: 'assert', file: 'test.js', error: { code: 'ERR_ASSERTION' } }],
    summary: { success: false }, fileStderr: { 'test.js': 'ERR_WORKER_OUT_OF_MEMORY' } };
  assert.equal(classifyNodeTestEvents(report, 1, ['test.js']).status, 'failed');
  assert.match(classifyNodeTestEvents(report, 134, ['test.js']).statusReason!, /OOM/);
});

test('warm sessions reserve a shared heap and offer OOM recovery advice', async () => {
  const { warmNodeOptions, warmOomReason } = await import('../src/trial-memory.mjs');
  for (const [mb, expected] of [[1024, 768], [3072, 2048], [16384, 4096], [128 * 1024, 4096]]) {
    assert.equal(warmNodeOptions('', mb * 1024 ** 2), '--max-old-space-size=' + expected);
  }
  assert.equal(warmNodeOptions('--max-old-space-size=512'), '--max-old-space-size=512');
  assert.match(warmOomReason('ERR_WORKER_OUT_OF_MEMORY')!, /OOM.*--concurrency.*NODE_OPTIONS/);
});
