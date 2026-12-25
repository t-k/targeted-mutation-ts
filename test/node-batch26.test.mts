import { renderText } from '../src/cli-output.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { analyzeOperators } from '../src/operator-analysis.mjs';

function fixture(t, source, body) {
  const root = mkdtempSync(join(tmpdir(), 'node-batch26-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'check.mjs'), source);
  writeFileSync(join(root, 'check.test.mjs'), "import test from 'node:test'; import { ok } from './check.mjs';\n" + body);
  return root;
}
const options = { runner: 'node', test: ['check.test.mjs'], mutators: 'targeted', concurrency: 1 };
const rows = ['default\tparent\t1', 'default\tlate\t1', 'isolated\tparent\t1', 'isolated\tlate\t1', 'audit\tparent\t1', 'audit\tlate\t1', 'default\tparent\t2', 'audit\tlate\t2', 'isolated\tlate\t2'];
for (const row of rows) {
  const [mode, failure, value] = row.split('\t');
  test(row, async t => {
    const root = fixture(t, `export const ok = x => x >= ${value};`,
      failure === 'parent' ? `test('P', async t => { if (!ok(${value})) throw Error('failed'); await t.test('child', () => {}); });`
        : `test('P', () => { if (!ok(${value})) setTimeout(() => { throw Error('late'); }, 5); });`);
    const report = await analyzeOperators(root, ['check.mjs'], { ...options, audit: mode === 'audit', 'isolated-trials': mode === 'isolated' });
    assert.equal(report.mutants.find(m => m.replacement === '>')?.status, 'killed');
  });
}

for (const [name, source, mode] of [
  ['comparison', 'x >= 1 && x < 4', {}],
  ['isolated logical edits', 'x && x || x', { 'isolated-trials': true }],
  ['audit rewrites', 'x >= 1 && x < 4', { audit: true }],
] as const) {
  test(`checkpoint contains completed ${name} before interruption`, async t => {
    const root = fixture(t, `export const ok = x => ${source};`, "test('check', () => { if (!ok(1)) throw Error(); });");
    const checkpoint = join(root, 'progress.jsonl');
    const controller = new AbortController();
    const outcomes = () => readFileSync(checkpoint, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(e => e.event === 'outcome');
    let saved;
    await analyzeOperators(root, ['check.mjs'], { ...options, ...mode, checkpoint, deterministic: name === 'comparison', signal: controller.signal, onProgress(message) {
      if (message.startsWith('Mutants: 1/')) {
        saved = outcomes();
        controller.abort();
      }
    } });
    assert.equal(saved?.length, 1);
    if ('audit' in mode) return; // Audit always reruns every edit.
    const report = await analyzeOperators(root, ['check.mjs'], { ...options, ...mode, checkpoint });
    const summary = report.checkpoint as { reused: number; applied: number; recorded: number };
    assert.ok(summary.reused >= 1 && summary.applied >= 1);
    assert.ok(summary.recorded > 0);
    assert.equal(new Set(outcomes().map(o => o.key)).size, outcomes().length);
  });
}

function cli(root, ...args) {
  return spawnSync(process.execPath, ['bin/tmt.mjs', 'analyze', root, 'check.mjs', '--runner', 'node', '--test', 'check.test.mjs', '--format', 'json', ...args], { encoding: 'utf8' });
}
test('empty scope skips a failing baseline and warns once for deterministic', async t => {
  const root = fixture(t, 'export const ok = x => x;', "throw Error('must not run');");
  const messages = [];
  await analyzeOperators(root, ['check.mjs'], { ...options, onProgress: message => messages.push(message) });
  assert.ok(!messages.some(message => message.includes('baseline tests')), messages.join('\n'));
  const result = cli(root, '--deterministic');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).evaluation, 'no_sites');
  assert.equal(result.stderr.match(/--deterministic/g)?.length, 1);
});
for (const mode of ['default', 'audit', 'unparsed']) test(`baseline timeout starts once in ${mode}`, async t => {
  const root = fixture(t, 'export const ok = x => x >= 1;', '');
  const marker = join(root, 'runs');
  writeFileSync(join(root, 'check.test.mjs'), `import test from 'node:test';
    import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(marker)}, 'x');
    test('slow', () => new Promise(resolve => setTimeout(resolve, 5000)));`);
  const files = ['check.mjs'];
  if (mode === 'unparsed') {
    writeFileSync(join(root, 'broken.mjs'), 'export const = ;');
    files.push('broken.mjs');
  }
  const report = await analyzeOperators(root, files, { ...options, audit: mode === 'audit', 'baseline-timeout': 2 });
  assert.equal(report.evaluation, 'baseline_error');
  assert.equal(report.baseline.status, 'timeout');
  assert.equal(readFileSync(marker, 'utf8'), 'x');
  assert.deepEqual(report.selection.tests, options.test);
  const hints = (report.baseline.hints as string[]).join(' ');
  assert.match(hints, /--baseline-timeout/);
  assert.match(hints, /--test/);
});

test('individual timeout falls back to plain rewrites', async t => {
  const root = fixture(t, 'export const ok = x => x >= 1;', `
    test('slow', { timeout: 100 }, async () => {
      if (process.env.TMT_NODE_OBS_DIR) await new Promise(resolve => setTimeout(resolve, 300));
      if (!ok(1)) throw Error();
    });`);
  const report = await analyzeOperators(root, ['check.mjs'], options);
  assert.equal(report.instrumented?.status, 'timeout');
  assert.equal(report.mutants.find(m => m.replacement === '>')?.status, 'killed');
});

for (const audit of [false, true]) test(`empty shard skips baseline (audit=${audit})`, async t => {
  const root = fixture(t, 'export const ok = x => x >= 1;', "throw Error('must not run');");
  const report = await analyzeOperators(root, ['check.mjs'], { ...options, audit, shard: '99/100', sharding: 'slice' });
  assert.equal(report.evaluation, 'no_sites');
  assert.equal(report.baseline, undefined);
});

for (const [name, body, expected] of [
  ['test name', "test('ENOENT SyntaxError', () => { if (!ok(1)) late('ordinary'); });", 'killed'],
  ['file timer', "test('pass', () => {}); if (!ok(1)) late('ordinary');", 'killed'],
  ['assertion and ENOENT', "import assert from 'node:assert/strict'; test('fail', () => { if (!ok(1)) { late('ENOENT'); assert.fail(); } });", 'error'],
  ['mixed errors', "test('pass', () => { if (!ok(1)) { late('ENOENT'); late('ordinary'); } });", 'error'],
]) test(`late exception from ${name}`, async t => {
  const root = fixture(t, 'export const ok = x => x >= 1;', `
    function late(message) { setTimeout(() => { throw Error(message); }, 10); }
    ${body}`);
  const report = await analyzeOperators(root, ['check.mjs'], { ...options, 'isolated-trials': true });
  assert.equal(report.mutants.find(m => m.replacement === '>')?.status, expected);
});

for (const isolated of [false, true]) {
  for (const scenario of ['first', 'second', 'both', 'missing']) {
    test(`duplicate parents: ${scenario}, isolated=${isolated}`, async t => {
      const root = fixture(t, 'export const ok = x => x >= 1;', `
        for (const which of ['first', 'second']) test('P', async t => {
          if (!ok(1)) {
            if ('${scenario}' === 'missing' && which === 'first') return;
            if ('${scenario}' === which || ${scenario === 'both' || scenario === 'missing'}) throw Error('failed');
          }
          await t.test('child', () => {});
        });`);
      const report = await analyzeOperators(root, ['check.mjs'], { ...options, 'isolated-trials': isolated });
      assert.equal(report.mutants.find(m => m.replacement === '>')?.status, scenario === 'missing' ? 'unstable' : 'killed');
    });
  }
}

test('plain individual timeout points to the test setting', async t => {
  const root = fixture(t, 'export const ok = x => x >= 1;', `
    test('slow', { timeout: 30 }, async () => { ok(1); await new Promise(resolve => setTimeout(resolve, 100)); });`);
  const report = await analyzeOperators(root, ['check.mjs'], options);
  assert.equal(report.baseline.status, 'timeout');
  const hints = (report.baseline.hints as string[]).join(' ');
  assert.match(hints, /individual test/i);
  assert.doesNotMatch(hints, /--baseline-timeout/);
  assert.doesNotMatch(renderText({ evaluation: 'baseline_error', baseline: report.baseline }), /--baseline-timeout/);
});
