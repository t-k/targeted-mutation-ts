import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createEmptyBucket, drainSpoolDirectory, snapshotCoverageIds } from '../src/playwright-bridge.mjs';
import { classifyPlaywrightWarmTrial, indexPlaywrightBaseline, sampleWarmVerdicts } from '../src/playwright-plan.mjs';
import { renderText } from '../src/cli-output.mjs';
import { computeCampaignContext, openCheckpoint } from '../src/checkpoint.mjs';

// A warm Playwright session keeps one webServer across trials. A server-side cache filled during the baseline can
// answer a request with what the original code produced while the edit is active, and the switch-off control run
// cannot see that. A warm `survived` verdict on an edit site the webServer process evaluated is therefore marked,
// sampled first by `--verify-trials`, and named in the text report.

test('snapshotCoverageIds lists the ids a server snapshot hit, static and per test, once each', () => {
  assert.deepEqual(snapshotCoverageIds([
    { mutantCoverage: { static: { 3: 1, 4: 0 }, perTest: { t1: { 5: 2, 6: 0 }, '': { 3: 1 } } } },
    { mutantCoverage: { static: {}, perTest: { t2: { 9: 1 } } } },
    null,
    { hitCount: 1 },
    { mutantCoverage: { static: { 11: 1 } } },
    { mutantCoverage: { perTest: { t3: null, t4: { 12: 1 } } } },
  ]), ['3', '5', '9', '11', '12']);
  assert.deepEqual(snapshotCoverageIds([]), []);
});

test('drainSpoolDirectory hands each server exit snapshot to onSnapshot while merging it', () => {
  const spool = mkdtempSync(join(tmpdir(), 'tmt-spool-'));
  try {
    writeFileSync(join(spool, 'exit-1.json'), JSON.stringify({ hitCount: 1, mutantCoverage: { static: { 7: 1 }, perTest: {} } }));
    const seen = [];
    const bucket = createEmptyBucket();
    assert.equal(drainSpoolDirectory(spool, bucket, { defaultTestId: 't1', onSnapshot: snapshot => seen.push(snapshot) }), true);
    assert.deepEqual(snapshotCoverageIds(seen), ['7']);
    assert.deepEqual(bucket.mutantCoverage.perTest, { t1: { 7: 1 } });
  } finally {
    rmSync(spool, { recursive: true, force: true });
  }
});

test('indexPlaywrightBaseline marks plans whose edit the webServer process evaluated during the baseline', () => {
  const passedTests = new Map([['t1', { id: 't1', status: 'passed' }]]);
  const indexed = indexPlaywrightBaseline([
    { testId: 't1', serverCooperating: true, hitCount: 3, serverCoverage: ['7'],
      coverage: { static: {}, perTest: { t1: { 7: 1, 8: 2 } } } },
  ], passedTests);
  assert.equal(indexed.planMutant('7').serverSide, true);
  assert.equal(indexed.planMutant('8').serverSide, false, 'a browser-only edit is not server-side');
  assert.deepEqual([...indexed.serverSideIds], ['7']);
});

test('indexPlaywrightBaseline ignores a malformed serverCoverage field', () => {
  const passedTests = new Map([['t1', { id: 't1', status: 'passed' }]]);
  const indexed = indexPlaywrightBaseline([
    { testId: 't1', serverCooperating: true, serverCoverage: '7' as any, coverage: { static: {}, perTest: { t1: { 7: 1 } } } },
    { testId: 't1', serverCooperating: true, serverCoverage: [8, null, '9'] as any, coverage: { static: {}, perTest: { t1: { 8: 1, 9: 1 } } } },
  ], passedTests);
  assert.equal(indexed.planMutant('7').serverSide, false);
  assert.equal(indexed.planMutant('8').serverSide, false, 'edit ids are strings');
  assert.equal(indexed.planMutant('9').serverSide, true);
});

test('indexPlaywrightBaseline treats an edit run during webServer startup as server-side', () => {
  const passedTests = new Map([['t1', { id: 't1', status: 'passed' }]]);
  const indexed = indexPlaywrightBaseline([
    { testId: 't1', serverCooperating: true, serverBootStatic: { 4: 1 }, coverage: { static: {}, perTest: {} } },
  ], passedTests);
  assert.deepEqual([indexed.planMutant('4').serverStatic, indexed.planMutant('4').serverSide], [true, true]);
});

function warmTrial(plan, { status = 'passed', testStatus = 'passed' } = {}) {
  const passedTests = new Map([['t1', { id: 't1', project: 'chromium', file: 'e2e/a.spec.ts', name: 'A', status: 'passed' }]]);
  const records = [{ testId: 't1', coverage: { static: {}, perTest: { t1: { 7: 1 } } } }];
  return classifyPlaywrightWarmTrial({
    activeId: '7',
    plan: { hitLimit: 100, perTestHits: new Map([['t1', 1]]), ...plan },
    trialPass: { status, totalHits: 1, tests: [{ id: 't1', status: testStatus }] },
    controlPass: { status: 'passed', tests: [{ id: 't1', status: 'passed' }], records },
    executedTestIds: ['t1'],
    passedTests,
  });
}

test('a warm survivor on a server-side edit is marked warmServer', () => {
  assert.deepEqual(warmTrial({ serverSide: true }), { verdict: 'settled', result: { status: 'survived', warmServer: true } });
});

test('a warm survivor on a browser-only edit and a warm kill on a server-side edit are not marked', () => {
  assert.deepEqual(warmTrial({ serverSide: false }), { verdict: 'settled', result: { status: 'survived' } });
  const killed = warmTrial({ serverSide: true }, { status: 'failed', testStatus: 'failed' });
  assert.equal(killed.result.status, 'killed');
  assert.equal(killed.result.warmServer, undefined);
});

test('sampleWarmVerdicts verifies warm server survivors before spreading the rest of the budget', () => {
  const entries = [
    { id: 'a' }, { id: 'b', warmServer: true }, { id: 'c' }, { id: 'd' }, { id: 'e', warmServer: true }, { id: 'f' },
  ];
  assert.deepEqual(sampleWarmVerdicts(entries, 1), ['b']);
  assert.deepEqual(sampleWarmVerdicts(entries, 2), ['b', 'e']);
  assert.deepEqual(sampleWarmVerdicts(entries, 4), ['b', 'e', 'a', 'd']);
  assert.deepEqual(sampleWarmVerdicts(entries, 10), ['b', 'e', 'a', 'c', 'd', 'f']);
  assert.deepEqual(sampleWarmVerdicts(entries, 0), []);
  assert.deepEqual(sampleWarmVerdicts(entries, -1), []);
  assert.deepEqual(sampleWarmVerdicts([], 3), []);
  assert.deepEqual(sampleWarmVerdicts([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }], 2), ['a', 'c'],
    'without server survivors the sample is the evenly spread one --verify-trials always took');
});

test('the text report names warm server survivors and how to confirm them', () => {
  const location = { file: 'src/price.ts', line: 1, column: 1, start: 0, end: 1 };
  const report = {
    runner: 'playwright', evaluation: 'evaluated', baseline: { status: 'passed', tests: 1 }, diagnostics: [],
    mutants: [
      { id: 'a', site: 'a', rule: 'comparison-boundary/v1', location, status: 'survived', warmServer: true },
      { id: 'b', site: 'b', rule: 'comparison-boundary/v1', location, status: 'survived' },
      { id: 'c', site: 'c', rule: 'comparison-boundary/v1', location, status: 'killed', warmServer: true, tests: [] },
    ],
  };
  const text = renderText(report);
  assert.match(text, /1 survivor was decided on a warm webServer; a server-side cache can hide an edit there\. Confirm with --verify-trials 1 or --isolated-trials\./);
  const none = renderText({ ...report, mutants: report.mutants.slice(1) });
  assert.doesNotMatch(none, /warm webServer/);
});

test('a checkpoint keeps the warm server marker of a survivor, so a resumed run still reports it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-ckpt-warm-'));
  try {
    const file = join(dir, 'checkpoint.jsonl');
    const context = computeCampaignContext([{ file: 'src/a.ts', input: Buffer.from('export const x = 1;') }], { mutators: 'targeted' });
    const first = openCheckpoint(file, context);
    assert.equal(first.record('warm', { status: 'survived', warmServer: true }), true);
    assert.equal(first.record('plain', { status: 'survived' }), true);
    const resumed = openCheckpoint(file, context);
    assert.equal(resumed.get('warm').warmServer, true);
    assert.equal(resumed.get('plain').warmServer, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// PICT: edit side x warm verdict x --verify-trials budget x checkpoint (verification/pict/playwright-warm-server.pict).
const warmServerRows = readFileSync(new URL('../verification/pict/playwright-warm-server.tsv', import.meta.url), 'utf8')
  .trim().split('\n').slice(1).map(line => line.split('\t'));

test('PICT warm server table has every required case', () => {
  const table = new Set(warmServerRows.map(row => row.join('\t')));
  const seeds = readFileSync(new URL('../verification/pict/playwright-warm-server.seed.tsv', import.meta.url), 'utf8')
    .trim().split('\n').slice(1);
  for (const seed of seeds) assert.ok(table.has(seed), seed);
});

for (const [side, warmVerdict, budget, checkpoint] of warmServerRows) {
  test(`PICT warm server: ${side} ${warmVerdict} budget=${budget} ${checkpoint}`, () => {
    const passedTests = new Map([['t1', { id: 't1', project: 'chromium', file: 'e2e/a.spec.ts', name: 'A', status: 'passed' }]]);
    const perTest = { t1: { 7: 1 } };
    const indexed = indexPlaywrightBaseline([{
      testId: 't1', serverCooperating: true, hitCount: 1, coverage: { static: {}, perTest },
      serverCoverage: side === 'Browser' ? [] : ['7'],
    }], passedTests);
    const plan = indexed.planMutant('7');
    const killed = warmVerdict === 'Killed';
    const classified = classifyPlaywrightWarmTrial({
      activeId: '7', plan,
      trialPass: { status: killed ? 'failed' : 'passed', totalHits: 1, tests: [{ id: 't1', status: killed ? 'failed' : 'passed' }] },
      controlPass: warmVerdict === 'ControlDiffers'
        ? { status: 'failed', tests: [{ id: 't1', status: 'failed' }], records: [] }
        : { status: 'passed', tests: [{ id: 't1', status: 'passed' }], records: [{ testId: 't1', coverage: { static: {}, perTest } }] },
      executedTestIds: ['t1'], passedTests,
    });
    const marked = warmVerdict === 'Survived' && side !== 'Browser';
    if (warmVerdict === 'ControlDiffers') {
      assert.equal(classified.verdict, 'fallback');
      return;
    }
    assert.equal(classified.result.status, killed ? 'killed' : 'survived');
    assert.equal(classified.result.warmServer === true, marked);

    let outcome: any = classified.result;
    if (checkpoint === 'Resumed') {
      const dir = mkdtempSync(join(tmpdir(), 'tmt-ckpt-pict-'));
      try {
        const file = join(dir, 'checkpoint.jsonl');
        const context = computeCampaignContext([{ file: 'src/a.ts', input: Buffer.from('x') }], { mutators: 'targeted' });
        openCheckpoint(file, context).record('k', outcome);
        outcome = openCheckpoint(file, context).get('k');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      assert.equal(outcome.warmServer === true, marked);
    }

    const entries = [{ id: 'other-1' }, { id: 'edit', warmServer: outcome.warmServer === true }, { id: 'other-2' }];
    const count = { Zero: 0, One: 1, All: entries.length }[budget];
    const sampled = sampleWarmVerdicts(entries, count);
    assert.equal(sampled.length, count);
    if (marked && count > 0) assert.equal(sampled[0], 'edit');

    const location = { file: 'src/a.ts', line: 1, column: 1, start: 0, end: 1 };
    const text = renderText({ runner: 'playwright', evaluation: 'evaluated', baseline: { status: 'passed', tests: 1 }, diagnostics: [],
      mutants: [{ id: 'edit', site: 'edit', rule: 'comparison-boundary/v1', location, ...outcome }] });
    assert.equal(/warm webServer/.test(text), marked);
  });
}

const samples = readFileSync(new URL('../verification/pict/playwright-combined-verification.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
for (const row of samples) {
  const [planned, derived, budget] = row.split('\t');
  test(`Playwright verification across planned and derived edits: ${planned} ${derived} ${budget}`, () => {
    const group = (kind, prefix) => ({ Empty: [], Kill: [false], Survivor: [true], Mixed: [false, true] })[kind]
      .map((warmServer, index) => ({ id: prefix + index, warmServer }));
    const entries = [...group(planned, 'id:'), ...group(derived, 'extra:')];
    const selected = sampleWarmVerdicts(entries, Number(budget));
    assert.equal(selected.length, Math.min(Number(budget), entries.length));
    assert.equal(new Set(selected).size, selected.length);
    assert.ok(selected.every(id => entries.some(entry => entry.id === id)));
    const servers = entries.filter(entry => entry.warmServer).map(entry => entry.id);
    assert.deepEqual(selected.slice(0, servers.length), servers.slice(0, Number(budget)));
  });
}
