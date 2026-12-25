import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderText } from '../src/cli-output.mjs';
import { summarizeWorkerStops } from '../src/standard-plan.mjs';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));
const repoNodeModules = fileURLToPath(new URL('../node_modules', import.meta.url));

test('New 8: summarizeWorkerStops aggregates control-failed, control-hits-changed, multi-test, and runner-error stops', () => {
  const workspace = '/tmp/project';
  const tests = new Map([
    ['t-a', { id: 't-a', file: 'src/tags.test.tsx', name: 'renders tag list' }],
    ['t-b', { id: 't-b', file: 'src/serialize.test.ts', name: 'serializes nested object' }],
    ['t-c', { id: 't-c', file: 'src/serialize.test.ts', name: 'serializes empty input' }],
    ['t-d', { id: 't-d', file: 'src/serialize.test.ts', name: 'round-trips dates' }],
    ['t-e', { id: 't-e', file: 'src/serialize.test.ts', name: 'handles null values' }],
  ]);
  const modTags = JSON.stringify(['', '/tmp/project/src/tags.test.tsx']);
  const modSer = JSON.stringify(['', '/tmp/project/src/serialize.test.ts']);
  const modErr = JSON.stringify(['', '/tmp/project/src/broken.test.ts']);

  const events = [
    { module: modTags, stop: 'm1', reason: 'control', detail: 'control-failed', failedTests: ['t-a'], tests: ['t-a'] },
    { module: modTags, stop: 'm2', reason: 'control', detail: 'control-failed', failedTests: ['t-a'], tests: ['t-a'] },
    { module: modTags, stop: 'm3', reason: 'control', detail: 'control-failed', failedTests: ['t-a'], tests: ['t-a'] },
    { module: modTags, stop: 'm4', reason: 'control', detail: 'control-failed', failedTests: ['t-a'], tests: ['t-a'] },
    { module: modTags, stop: 'm5', reason: 'control', detail: 'control-failed', failedTests: ['t-a'], tests: ['t-a'] },
    { module: modTags, stop: 'm6', reason: 'control', detail: 'control-failed', failedTests: ['t-a'], tests: ['t-a'] },
    { module: modSer, stop: 'm7', reason: 'control', detail: 'control-hits-changed', tests: ['t-b'], expectedHits: 3, actualHits: 1 },
    { module: modSer, stop: 'm8', reason: 'control', detail: 'control-hits-changed', tests: ['t-b'], expectedHits: 3, actualHits: 1 },
    { module: modSer, stop: 'm8b', reason: 'control', detail: 'control-hits-changed', tests: ['t-b'], expectedHits: 5, actualHits: 2 },
    { module: modSer, stop: 'm9', reason: 'control', detail: 'control-hits-changed', tests: ['t-b', 't-c', 't-d', 't-e'], expectedHits: 10, actualHits: 8 },
    { module: modSer, stop: 'm10', reason: 'control', detail: 'control-hits-changed', tests: ['t-d', 't-e'], expectedHits: 7, actualHits: 0 },
    { module: modErr, stop: null, activeMutant: 'm11', reason: 'boom', detail: 'runner-error' },
  ];

  const summary = summarizeWorkerStops(events, tests, workspace);
  assert.deepEqual(summary, [
    {
      detail: 'control-failed',
      file: 'src/tags.test.tsx',
      test: 'renders tag list',
      count: 6,
      mutants: ['m1', 'm2', 'm3', 'm4', 'm5'],
    },
    {
      detail: 'control-hits-changed',
      file: 'src/serialize.test.ts',
      test: 'serializes nested object',
      count: 2,
      mutants: ['m7', 'm8'],
      expectedHits: 3,
      actualHits: 1,
    },
    {
      detail: 'control-hits-changed',
      file: 'src/serialize.test.ts',
      tests: ['round-trips dates', 'handles null values'],
      testCount: 2,
      count: 1,
      mutants: ['m10'],
      expectedHits: 7,
      actualHits: 0,
    },
    {
      detail: 'control-hits-changed',
      file: 'src/serialize.test.ts',
      tests: ['serializes nested object', 'serializes empty input', 'round-trips dates'],
      testCount: 4,
      count: 1,
      mutants: ['m9'],
      expectedHits: 10,
      actualHits: 8,
    },
    {
      detail: 'control-hits-changed',
      file: 'src/serialize.test.ts',
      test: 'serializes nested object',
      count: 1,
      mutants: ['m8b'],
      expectedHits: 5,
      actualHits: 2,
    },
    {
      detail: 'runner-error',
      file: 'src/broken.test.ts',
      count: 1,
      mutants: ['m11'],
    },
  ]);

  assert.deepEqual(summarizeWorkerStops([], tests, workspace), []);
});

test('New 8: duplicate test names and multi-project modules stay separated by testId and moduleKey', () => {
  const workspace = '/tmp/project';
  const tests = new Map([
    ['id-a', { id: 'id-a', file: 'src/dup.test.ts', name: 'same name' }],
    ['id-b', { id: 'id-b', file: 'src/dup.test.ts', name: 'same name' }],
    ['id-c', { id: 'id-c', file: 'src/dup.test.ts', name: 'other test' }],
    ['proj2-a', { id: 'proj2-a', file: 'src/dup.test.ts', name: 'same name' }],
  ]);
  const modProj1 = JSON.stringify(['unit', '/tmp/project/src/dup.test.ts']);
  const modProj2 = JSON.stringify(['browser', '/tmp/project/src/dup.test.ts']);

  const multi = summarizeWorkerStops([
    { module: modProj1, stop: 'm1', reason: 'control', detail: 'control-hits-changed', tests: ['id-a', 'id-c'], expectedHits: 2, actualHits: 1 },
    { module: modProj1, stop: 'm2', reason: 'control', detail: 'control-hits-changed', tests: ['id-c', 'id-a'], expectedHits: 2, actualHits: 1 },
    { module: modProj1, stop: 'm3', reason: 'control', detail: 'control-hits-changed', tests: ['id-b', 'id-c'], expectedHits: 2, actualHits: 1 },
    { module: modProj1, stop: 'm4', reason: 'control', detail: 'control-hits-changed', tests: ['id-a', 'id-b', 'id-c'], expectedHits: 2, actualHits: 1 },
  ], tests, workspace);
  assert.equal(multi.length, 3);
  assert.equal(multi[0].count, 2);
  assert.equal(multi[0].testCount, 2);
  assert.deepEqual(multi[0].mutants, ['m1', 'm2']);
  assert.deepEqual(multi.slice(1).map(s => s.testCount).sort(), [2, 3]);

  const projects = summarizeWorkerStops([
    { module: modProj1, stop: 'p1', reason: 'control', detail: 'control-failed', failedTests: ['id-a'], tests: ['id-a'] },
    { module: modProj2, stop: 'p2', reason: 'control', detail: 'control-failed', failedTests: ['proj2-a'], tests: ['proj2-a'] },
  ], tests, workspace);
  assert.equal(projects.length, 2);
  assert.deepEqual(projects.map(p => p.mutants), [['p1'], ['p2']]);
});

test('New 8: renderText prints top 3 workerStops by default and all entries with --verbose', () => {
  const report = {
    runner: 'vitest',
    evaluation: 'evaluated',
    mutants: [],
    diagnostics: [],
    trials: {
      isolated: 20,
      fallbackReasons: { 'worker-stopped': 16, 'control-differs': 4 },
      workerStopReasons: { 'control-failed': 12, 'control-hits-changed': 4 },
      workerStops: [
        { detail: 'control-failed', file: 'src/tags.test.tsx', test: 'renders tag list', count: 9, mutants: ['m1', 'm2', 'm3', 'm4'] },
        { detail: 'control-hits-changed', file: 'src/serialize.test.ts', test: 'serializes nested object', count: 5, mutants: ['m7'], expectedHits: 3, actualHits: 1 },
        { detail: 'control-hits-changed', file: 'src/serialize.test.ts', tests: ['t1', 't2', 't3'], testCount: 5, count: 2, mutants: ['m9'], expectedHits: 10, actualHits: 8 },
        { detail: 'runner-error', file: 'src/broken.test.ts', count: 1 },
      ],
    },
  };

  const compact = renderText(report, { verbose: false });
  assert.match(compact, /Worker stops:\n  control-failed x9: src\/tags\.test\.tsx > renders tag list \(after: m1, m2, m3, \+1 more\)/);
  assert.match(compact, /control-hits-changed x5: src\/serialize\.test\.ts > serializes nested object \[hits: 3 -> 1\] \(after: m7\)/);
  assert.match(compact, /control-hits-changed x2: src\/serialize\.test\.ts \(t1; t2; t3, \+2 more\) \[hits: 10 -> 8\] \(after: m9\)/);
  assert.doesNotMatch(compact, /runner-error x1: src\/broken\.test\.ts/);
  assert.match(compact, /\.\.\. \+1 more worker stop location\(s\) \(pass --verbose to list all 4\)/);

  const verbose = renderText(report, { verbose: true });
  assert.match(verbose, /runner-error x1: src\/broken\.test\.ts/);
  assert.doesNotMatch(verbose, /pass --verbose to list all/);

  // Even when isolated === 0 (e.g., another test file killed the mutant in-worker), workerStops still render.
  const zeroIsolated = renderText({
    runner: 'vitest',
    evaluation: 'evaluated',
    mutants: [],
    diagnostics: [],
    trials: {
      inWorker: 3,
      isolated: 0,
      workerStops: [
        { detail: 'control-failed', file: 'src/tags.test.tsx', test: 'renders tag list', count: 1, mutants: ['m1'] },
      ],
    },
  });
  assert.match(zeroIsolated, /Worker stops:\n  control-failed x1: src\/tags\.test\.tsx > renders tag list \(after: m1\)/);
});

test('PICT matrix: verification/pict/dogfood-v0104-worker-stops.tsv covers all 24 combinations cleanly', () => {
  const tsv = readFileSync(new URL('../verification/pict/dogfood-v0104-worker-stops.tsv', import.meta.url), 'utf8').trim();
  const rows = tsv.split('\n').slice(1).map(line => line.split('\t'));
  assert.equal(rows.length, 24);

  const workspace = '/tmp/pict-ws';
  for (const [rowIndex, [detail, attribution, lookup, verboseMode, volume]] of rows.entries()) {
    const entryCount = volume === 'within-limit' ? 2 : volume === 'exceeds-default-3' ? 5 : 12;
    const tests = new Map();
    const events = [];
    for (let i = 0; i < entryCount; i++) {
      const file = `src/mod-${i}.test.ts`;
      const mod = JSON.stringify(['', `${workspace}/${file}`]);
      const id1 = `tid-${i}-1`;
      const id2 = `tid-${i}-2`;
      if (lookup === 'resolved') {
        tests.set(id1, { id: id1, file, name: `test ${i}a` });
        tests.set(id2, { id: id2, file, name: `test ${i}b` });
      }
      const event = {
        module: mod,
        stop: detail === 'runner-error' ? null : `mut-${rowIndex}-${i}`,
        reason: detail === 'runner-error' ? 'boom' : 'control',
        detail,
        ...(attribution === 'failed-single' ? { failedTests: [id1], tests: [id1] } : {}),
        ...(attribution === 'failed-multiple' ? { failedTests: [id1, id2], tests: [id1, id2] } : {}),
        ...(attribution === 'tests-single' ? { tests: [id1] } : {}),
        ...(attribution === 'tests-multiple' ? { tests: [id1, id2] } : {}),
        ...(detail === 'control-hits-changed' ? { expectedHits: 4, actualHits: 2 } : {}),
      };
      events.push(event);
    }

    const stops = summarizeWorkerStops(events, tests, workspace);
    const expectedCap = Math.min(attribution === 'failed-multiple' ? entryCount * 2 : entryCount, 10);
    assert.equal(stops.length, expectedCap, `row ${rowIndex} (${detail}/${attribution}/${volume})`);
    for (const stop of stops) {
      assert.equal(stop.detail, detail);
      assert.ok(stop.file.startsWith('src/mod-'));
      if (detail === 'control-hits-changed') {
        assert.equal(stop.expectedHits, 4);
        assert.equal(stop.actualHits, 2);
      }
      if (attribution === 'failed-single' || attribution === 'failed-multiple' || attribution === 'tests-single') {
        assert.equal(typeof stop.test, 'string');
        if (lookup === 'resolved') assert.match(stop.test, /^test \d+[ab]$/);
        else assert.match(stop.test, /^tid-\d+-[12]$/);
      } else if (attribution === 'tests-multiple') {
        assert.ok(Array.isArray(stop.tests) && stop.tests.length === 2);
        assert.equal(stop.testCount, 2);
      } else {
        assert.equal(stop.test, undefined);
        assert.equal(stop.tests, undefined);
      }
    }

    const text = renderText({
      runner: 'vitest',
      evaluation: 'evaluated',
      mutants: [],
      diagnostics: [],
      trials: {
        isolated: entryCount,
        fallbackReasons: { 'worker-stopped': entryCount },
        workerStopReasons: { [detail]: entryCount },
        workerStops: stops,
      },
    }, { verbose: verboseMode === 'verbose' });
    assert.match(text, new RegExp(`${detail} x1:`));
    if (verboseMode === 'default' && stops.length > 3) {
      assert.match(text, /pass --verbose to list all/);
    } else {
      assert.doesNotMatch(text, /pass --verbose to list all/);
    }
  }
});

test('New 8 integration: Vitest session records leaking test name and triggering mutant in trials.workerStops', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-worker-stop-diag-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    symlinkSync(repoNodeModules, join(dir, 'node_modules'), 'dir');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'worker-stop-diag', type: 'module' }));
    writeFileSync(join(dir, 'src/cache.ts'), [
      'export function compute(value: number, limit: number): number {',
      '  if (value > limit) {',
      '    (globalThis as Record<string, unknown>).__tmtLeakFlag = true;',
      '    return value;',
      '  }',
      '  return limit;',
      '}',
      '',
    ].join('\n'));
    writeFileSync(join(dir, 'src/cache.test.ts'), [
      "import { expect, test } from 'vitest';",
      "import { compute } from './cache.ts';",
      '',
      "test('keeps global leak flag unset on boundary call', () => {",
      '  expect((globalThis as Record<string, unknown>).__tmtLeakFlag).toBeUndefined();',
      '  expect(compute(5, 5)).toBe(5);',
      '});',
      '',
    ].join('\n'));

    const res = spawnSync(process.execPath, [cli, 'analyze', dir, 'src/cache.ts', '--format', 'json'], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(res.status, 2, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
    const report = JSON.parse(res.stdout);
    assert.equal(report.evaluation, 'evaluated');
    assert.ok(Array.isArray(report.trials?.workerStops) && report.trials.workerStops.length >= 1, JSON.stringify(report.trials));
    const stop = report.trials.workerStops[0];
    assert.equal(stop.detail, 'control-failed');
    assert.equal(stop.file, 'src/cache.test.ts');
    assert.equal(stop.test, 'keeps global leak flag unset on boundary call');
    assert.ok(stop.count >= 1);
    assert.ok(Array.isArray(stop.mutants) && stop.mutants.length >= 1);

    const rendered = renderText(report);
    assert.match(rendered, /control-failed x\d+: src\/cache\.test\.ts > keeps global leak flag unset on boundary call \(after: /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
