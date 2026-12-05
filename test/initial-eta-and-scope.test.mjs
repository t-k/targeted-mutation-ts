import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatDurationEstimate, formatInitialEta } from '../src/cli-output.mjs';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));

const etaRows = readFileSync(new URL('../verification/pict/initial-eta.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1).map(row => row.split('\t'));
const etaSeeds = readFileSync(new URL('../verification/pict/initial-eta.seed.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1);

test('initial-eta PICT table contains all seed rows', () => {
  const rowSet = new Set(etaRows.map(cols => cols.join('\t')));
  for (const seed of etaSeeds) {
    assert.ok(rowSet.has(seed), `missing seed row in initial-eta.tsv: ${seed}`);
  }
});

const BASELINE_MS = {
  Invalid: Number.NaN,
  Zero: 0,
  SubSecond: 400,
  Seconds: 4200,
  Long: 120_000,
};
const RUNNABLE_COUNT = {
  Zero: 0,
  One: 1,
  Few: 10,
  Many: 100,
};
const CONCURRENCY = {
  Default: undefined,
  One: 1,
  Multi: 4,
  Invalid: 0,
};

for (const [baselineKey, runnableKey, concurrencyKey] of etaRows) {
  test(`formatInitialEta PICT: ${baselineKey} / ${runnableKey} / ${concurrencyKey}`, () => {
    const baselineMs = BASELINE_MS[baselineKey];
    const runnableCount = RUNNABLE_COUNT[runnableKey];
    const concurrency = CONCURRENCY[concurrencyKey];
    const out = formatInitialEta(baselineMs, runnableCount, concurrency);

    if (baselineKey === 'Invalid' || runnableKey === 'Zero') {
      assert.equal(out, '');
      return;
    }

    assert.ok(out.startsWith(' (est. '), `expected ETA prefix, got: ${JSON.stringify(out)}`);
    assert.ok(out.endsWith(')'), `expected ETA closing paren, got: ${JSON.stringify(out)}`);
    assert.ok(!/NaN|Infinity|-/.test(out), `unexpected invalid number in ETA: ${out}`);

    if (concurrencyKey === 'Multi') {
      assert.match(out, /with 4 workers\)$/);
    } else {
      assert.doesNotMatch(out, /workers/);
    }
  });
}

test('formatDurationEstimate handles sub-second, minute, and hour rounding boundaries', () => {
  assert.equal(formatDurationEstimate(-1), '');
  assert.equal(formatDurationEstimate(Number.NaN), '');
  assert.equal(formatDurationEstimate(Number.POSITIVE_INFINITY), '');
  assert.equal(formatDurationEstimate(0), '<1s');
  assert.equal(formatDurationEstimate(999), '<1s');
  assert.equal(formatDurationEstimate(1000), '~1s');
  assert.equal(formatDurationEstimate(59_400), '~59s');
  assert.equal(formatDurationEstimate(59_500), '~1m');
  assert.equal(formatDurationEstimate(61_000), '~1m 1s');
  assert.equal(formatDurationEstimate(3_599_499), '~59m 59s');
  assert.equal(formatDurationEstimate(3_599_500), '~1h');
  assert.equal(formatDurationEstimate(3_660_000), '~1h 1m');
});

test('Node runner emits initial ETA on stderr only when --progress is enabled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-eta-node-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'test'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'eta-node-app', type: 'module' }));
    writeFileSync(join(dir, 'src/math.mjs'), 'export const isAdult = age => age >= 18;\n');
    writeFileSync(join(dir, 'test/math.test.mjs'), [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'import { isAdult } from "../src/math.mjs";',
      'test("adult", () => { assert.equal(isAdult(18), true); assert.equal(isAdult(17), false); });',
      '',
    ].join('\n'));

    const withProgress = spawnSync(process.execPath, [
      cli, 'analyze', dir, 'src/math.mjs', '--runner', 'node', '--concurrency', '2', '--progress', '--format', 'json',
    ], { encoding: 'utf8' });
    assert.equal(withProgress.status, 0, withProgress.stderr);
    assert.match(withProgress.stderr, /\[tmt\] Baseline passed \(\d+ tests, \d+\.\ds\)\. Running \d+ .* \(est\. (?:<1s|~\d+[smh])/);

    const withoutProgress = spawnSync(process.execPath, [
      cli, 'analyze', dir, 'src/math.mjs', '--runner', 'node', '--format', 'json',
    ], { encoding: 'utf8' });
    assert.equal(withoutProgress.status, 0, withoutProgress.stderr);
    assert.equal(withoutProgress.stderr, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Vitest runner emits initial ETA on stderr when --progress is enabled', () => {
  const run = spawnSync(process.execPath, [
    cli, 'analyze', 'fixtures/eligibility', 'src/eligibility.ts', '--mutators', 'full', '--concurrency', '2', '--progress', '--format', 'json',
  ], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /\[tmt\] Baseline passed \(\d+ tests, \d+\.\ds\)\. Running \d+ mutant\(s\) \(est\. (?:<1s|~\d+[smh]).*with 2 workers\)/);
});
