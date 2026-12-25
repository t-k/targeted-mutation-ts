import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runVitest, runVitestAsync } from '../src/vitest.mjs';
import { renderText, renderMarkdown } from '../src/cli-output.mjs';

function fixture(t, version, script) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt reporter ')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'node_modules/vitest');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version }));
  writeFileSync(join(dir, 'vitest.mjs'), script);
  return root;
}

test('Vitest 3 can load the reporter with filesystem access restricted to the copied root', async t => {
  const root = fixture(t, '3.2.6', `
    import { relative, resolve } from 'node:path';
    import { pathToFileURL } from 'node:url';
    const file = resolve(process.argv[process.argv.indexOf('--reporter') + 1]);
    if (relative(process.cwd(), file).startsWith('..')) throw Error('ERR_LOAD_URL');
    const { default: Reporter } = await import(pathToFileURL(file));
    new Reporter().onTestRunEnd([], [], 'passed');
  `);
  const run = await runVitestAsync(root, root, { product: true });
  assert.deepEqual(run.errors, ['No tests were collected.'], run.output);
  assert.deepEqual(readdirSync(root).filter(name => name.startsWith('.tmt-reporter-')), []);
});

test('silent legacy reporter exit explains the absent report and hook', t => {
  const root = fixture(t, '1.6.1', '');
  const run = runVitest(root, root, { product: true });
  assert.equal(run.status, 'error');
  assert.match(run.output, /Vitest 1\.6\.1.*exit code 0.*vitest.json.*onTestRunEnd/);
});

test('reporter failure retains both streams and exit details in baseline formats', t => {
  const root = fixture(t, '4.1.12', "console.error('ERR_LOAD_URL'); console.log('details'); process.exitCode = 7");
  const baseline = runVitest(root, root, { product: true });
  const report = { evaluation: 'baseline_error', baseline: { ...baseline, errors: ['collection failed'] } };
  for (const output of [baseline.output, renderText(report), renderMarkdown(report)]) {
    assert.match(output, /Vitest 4\.1\.12.*exit code 7.*vitest.json/);
    assert.match(output, /ERR_LOAD_URL/);
    assert.match(output, /details/);
  }
});

test('stderr error survives tail truncation even after long stdout', t => {
  const root = fixture(t, '4.1.12', "for (let i = 0; i < 30; i++) console.log('line-' + i); console.error('ERR_LOAD_URL'); process.exitCode = 1");
  const baseline = runVitest(root, root, { product: true });
  const report = { evaluation: 'baseline_error', baseline };
  for (const output of [renderText(report), renderMarkdown(report)]) {
    assert.match(output, /ERR_LOAD_URL/);
  }
});

test('operandRecording false note only claims reachability unavailable when reachability is false', () => {
  const sessionReport = {
    evaluation: 'evaluated',
    runner: 'vitest',
    mutants: [],
    diagnostics: [],
    capabilities: { operandRecording: false, thresholdSynthesis: false, reachability: true },
  };
  for (const output of [renderText(sessionReport), renderMarkdown(sessionReport)]) {
    assert.match(output, /threshold\/margin synthesis unavailable/);
    assert.doesNotMatch(output, /reachability classification unavailable/);
  }
  const noReachReport = {
    ...sessionReport,
    capabilities: { operandRecording: false, thresholdSynthesis: false, reachability: false },
  };
  for (const output of [renderText(noReachReport), renderMarkdown(noReachReport)]) {
    assert.match(output, /threshold\/margin synthesis and reachability classification unavailable/);
  }
});

test('a Vitest child inherits a heap limit and reports OOM before a missing report', async t => {
  const root = fixture(t, '4.1.12', `
    console.log(process.env.NODE_OPTIONS);
    console.error('FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory');
    process.exitCode = 1;
  `);
  const run = await runVitestAsync(root, root, { product: true });
  assert.equal(run.status, 'error');
  assert.match(run.statusReason!, /OOM/);
  assert.match(run.output, /--max[-_]old[-_]space[-_]size/);
});

test('Vitest preserves assertion failures with OOM logs and budgets concurrent workers', async t => {
  const root = fixture(t, '4.1.12', `
    import { writeFileSync } from 'node:fs';
    console.error('ERR_WORKER_OUT_OF_MEMORY', process.env.NODE_OPTIONS);
    writeFileSync(process.env.TMT_REPORT, JSON.stringify({ tests: [{status:'failed'}], errors: [], reason:'failed' }));
    process.exitCode = 1;
  `);
  const run = await runVitestAsync(root, root, { product: true, workers: 2, concurrency: 16 });
  assert.equal(run.status, 'failed', run.output);
  const { trialNodeOptions } = await import('../src/trial-memory.mjs');
  assert.ok(run.output.includes(trialNodeOptions(process.env.NODE_OPTIONS, 32)), run.output);
});

test('a warm Vitest process that aborts before baseline explains how to recover', async t => {
  const { analyzeConventional } = await import('../src/conventional.mjs');
  const root = fixture(t, '4.1.12', '');
  writeFileSync(join(root, 'age.mjs'), 'export const adult = age => age >= 18;');
  writeFileSync(join(root, 'node_modules/vitest/node.js'), "console.error('ERR_WORKER_OUT_OF_MEMORY'); process.exit(134)");
  const report = await analyzeConventional(root, ['age.mjs'], { concurrency: 16 });
  assert.equal(report.evaluation, 'baseline_error');
  assert.match(JSON.stringify(report.baseline), /OOM.*--concurrency.*NODE_OPTIONS/);
});
