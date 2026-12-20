import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatBaselineElapsed, formatDurationEstimate, formatInitialEta } from '../src/cli-output.mjs';
import { selectScope } from '../src/scope.mjs';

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

    if (concurrencyKey === 'Multi' && runnableKey !== 'One') {
      assert.match(out, /with 4 workers\)$/);
    } else {
      assert.doesNotMatch(out, /workers/);
    }

    const expectedMap = {
      'Zero:One:1': ' (est. <1s)',
      'Zero:Few:1': ' (est. <1s)',
      'Zero:Many:1': ' (est. <1s)',
      'Zero:Few:4': ' (est. <1s with 4 workers)',
      'Zero:Many:4': ' (est. <1s with 4 workers)',
      'SubSecond:One:1': ' (est. <1s)',
      'SubSecond:Few:1': ' (est. ~4s)',
      'SubSecond:Many:1': ' (est. ~40s)',
      'SubSecond:Few:4': ' (est. ~1s with 4 workers)',
      'SubSecond:Many:4': ' (est. ~10s with 4 workers)',
      'Seconds:One:1': ' (est. ~4s)',
      'Seconds:Few:1': ' (est. ~42s)',
      'Seconds:Many:1': ' (est. ~7m)',
      'Seconds:Few:4': ' (est. ~13s with 4 workers)',
      'Seconds:Many:4': ' (est. ~1m 45s with 4 workers)',
      'Long:One:1': ' (est. ~2m)',
      'Long:Few:1': ' (est. ~20m)',
      'Long:Many:1': ' (est. ~3h 20m)',
      'Long:Few:4': ' (est. ~6m with 4 workers)',
      'Long:Many:4': ' (est. ~50m with 4 workers)',
    };
    const effectiveWorkers = concurrencyKey === 'Multi' && runnableKey !== 'One' ? 4 : 1;
    const key = `${baselineKey}:${runnableKey}:${effectiveWorkers}`;
    assert.equal(out, expectedMap[key], `unexpected ETA for ${key}`);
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
  assert.equal(formatDurationEstimate(5_500_000), '~1h 31m');
  assert.equal(formatDurationEstimate(3_640_000), '~1h');
});

test('formatInitialEta and formatBaselineElapsed validate edge inputs accurately', () => {
  assert.equal(formatInitialEta(-10, 5, 2), '');
  assert.equal(formatInitialEta(Number.POSITIVE_INFINITY, 5, 2), '');
  assert.equal(formatInitialEta(2000, Number.POSITIVE_INFINITY, 2), '');
  assert.equal(formatInitialEta(60_000, 1, 32), ' (est. ~1m)');
  assert.equal(formatInitialEta(10_000, 3, 2), ' (est. ~20s with 2 workers)');
  assert.equal(formatInitialEta(2000, 4, Number.POSITIVE_INFINITY), ' (est. ~8s)');
  assert.equal(formatInitialEta(2000, 4, 2.9), ' (est. ~4s with 2 workers)');
  assert.equal(formatInitialEta(2000, 4, 1.9), ' (est. ~8s)');
  assert.equal(formatBaselineElapsed(-1), '');
  assert.equal(formatBaselineElapsed(Number.NaN), '');
  assert.equal(formatBaselineElapsed(Number.POSITIVE_INFINITY), '');
  assert.equal(formatBaselineElapsed(0), ', 0.0s');
  assert.equal(formatBaselineElapsed(4200), ', 4.2s');
});

test('Node runner emits initial ETA on stderr only when --progress is enabled, and omits ETA when 0 runnable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-eta-node-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'test'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'eta-node-app', type: 'module' }));
    writeFileSync(join(dir, 'src/math.mjs'), 'export const isAdult = age => age >= 18;\n');
    writeFileSync(join(dir, 'src/ignored.mjs'), '// tmt:ignore all\nexport const check = x => x > 1;\n');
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
    assert.doesNotThrow(() => JSON.parse(withProgress.stdout));
    assert.match(withProgress.stderr, /\[tmt\] Baseline passed \(\d+ tests, \d+\.\ds\)\. Running \d+ .* \(est\. (?:<1s|~\d+[smh])/);

    const withoutProgress = spawnSync(process.execPath, [
      cli, 'analyze', dir, 'src/math.mjs', '--runner', 'node', '--concurrency', '2', '--format', 'json',
    ], { encoding: 'utf8' });
    assert.equal(withoutProgress.status, 0, withoutProgress.stderr);
    assert.doesNotThrow(() => JSON.parse(withoutProgress.stdout));
    assert.equal(withoutProgress.stderr, '');

    const allIgnored = spawnSync(process.execPath, [
      cli, 'analyze', dir, 'src/ignored.mjs', '--runner', 'node', '--audit', '--progress', '--format', 'json',
    ], { encoding: 'utf8' });
    assert.equal(allIgnored.status, 0, allIgnored.stderr);
    assert.match(allIgnored.stderr, /\[tmt\] Baseline passed \(\d+ tests, \d+\.\ds\)\. Running 0 mutant\(s\)\.\.\./);
    assert.doesNotMatch(allIgnored.stderr, /\(est\./);

    const ckptPath = join(dir, 'audit.ckpt.jsonl');
    const auditFirst = spawnSync(process.execPath, [
      cli, 'analyze', dir, 'src/math.mjs', '--runner', 'node', '--audit', '--checkpoint', ckptPath, '--progress', '--format', 'json',
    ], { encoding: 'utf8' });
    assert.equal(auditFirst.status, 0, auditFirst.stderr);
    const auditSecond = spawnSync(process.execPath, [
      cli, 'analyze', dir, 'src/math.mjs', '--runner', 'node', '--audit', '--checkpoint', ckptPath, '--progress', '--format', 'json',
    ], { encoding: 'utf8' });
    assert.equal(auditSecond.status, 0, auditSecond.stderr);
    const auditSecondReport = JSON.parse(auditSecond.stdout);
    assert.equal(auditSecondReport.checkpoint?.records?.applied ?? 0, 0);
    assert.match(auditSecond.stderr, /\[tmt\] Baseline passed \(\d+ tests, \d+\.\ds\)\. Running [1-9]\d* mutant\(s\) \(est\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Vitest runner emits initial ETA on stderr when --progress is enabled and uses serial ETA for --isolated-trials', () => {
  const parallel = spawnSync(process.execPath, [
    cli, 'analyze', 'fixtures/eligibility', 'src/eligibility.ts', '--mutators', 'full', '--concurrency', '2', '--progress', '--format', 'json',
  ], { encoding: 'utf8' });
  assert.equal(parallel.status, 0, parallel.stderr);
  const parallelReport = JSON.parse(parallel.stdout);
  assert.equal(Object.hasOwn(parallelReport.baseline ?? {}, 'elapsedMs'), false);
  assert.match(parallel.stderr, /\[tmt\] Baseline passed \(\d+ tests, \d+\.\ds\)\. Running \d+ mutant\(s\) \(est\. (?:<1s|~\d+[smh]).*with 2 workers\)/);

  const isolated = spawnSync(process.execPath, [
    cli, 'analyze', 'fixtures/eligibility', 'src/eligibility.ts', '--mutators', 'full', '--isolated-trials', '--concurrency', '4', '--progress', '--format', 'json',
  ], { encoding: 'utf8' });
  assert.equal(isolated.status, 0, isolated.stderr);
  assert.match(isolated.stderr, /\[tmt\] Baseline passed \(\d+ tests, \d+\.\ds\)\. Running \d+ mutant\(s\) \(est\. (?:<1s|~\d+[smh])[^)]*\)\.\.\./);
  assert.doesNotMatch(isolated.stderr, /with \d+ workers/);
});

const scopeRows = readFileSync(new URL('../verification/pict/scope-unmatched-lines.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1).map(row => row.split('\t'));
const scopeSeeds = readFileSync(new URL('../verification/pict/scope-unmatched-lines.seed.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1);

test('scope-unmatched-lines PICT table contains all seed rows', () => {
  const rowSet = new Set(scopeRows.map(cols => cols.join('\t')));
  for (const seed of scopeSeeds) {
    assert.ok(rowSet.has(seed), `missing seed row in scope-unmatched-lines.tsv: ${seed}`);
  }
});

for (const [filesArg, linesArg, excludeArg, sinceArg] of scopeRows) {
  test(`selectScope PICT: files=${filesArg} lines=${linesArg} exclude=${excludeArg} since=${sinceArg}`, () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-scope-pict-')));
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
    try {
      mkdirSync(join(root, 'src'), { recursive: true });
      writeFileSync(join(root, 'src/a.ts'), 'export const a = (x: number) => x > 1;\n');
      writeFileSync(join(root, 'src/b.ts'), 'export const b = (x: number) => x > 2;\n');
      if (sinceArg !== 'None') {
        git('init', '-q');
        git('add', '.');
        git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init');
        if (sinceArg === 'Modified') {
          writeFileSync(join(root, 'src/a.ts'), 'export const a = (x: number) => x > 10;\n');
          writeFileSync(join(root, 'src/b.ts'), 'export const b = (x: number) => x > 20;\n');
        }
      }

      const files = filesArg === 'MatchingFile'
        ? ['src/a.ts']
        : filesArg === 'DisjointFile'
          ? ['src/b.ts']
          : [];
      const emptyScope = filesArg === 'EmptyDir';
      const lines = linesArg === 'TargetA' ? ['src/a.ts:1'] : [];
      const exclude = excludeArg === 'TargetA'
        ? ['src/a.ts']
        : excludeArg === 'OtherFile'
          ? ['src/b.ts']
          : [];
      const options = {
        lines,
        exclude,
        emptyScope,
        ...(sinceArg !== 'None' ? { since: 'HEAD' } : {}),
      };

      const expectExcludedError = linesArg === 'TargetA' && excludeArg === 'TargetA';
      const expectDisjointError = linesArg === 'TargetA' && !expectExcludedError && (filesArg === 'DisjointFile' || filesArg === 'EmptyDir');

      if (expectExcludedError) {
        assert.throws(() => selectScope(root, files, options), /All --lines target files were excluded by exclude patterns: src\/a\.ts/);
        return;
      }
      if (expectDisjointError) {
        assert.throws(() => selectScope(root, files, options), /--lines target\(s\) did not match any selected source files: src\/a\.ts/);
        return;
      }

      const selected = selectScope(root, files, options).map(s => s.file.replaceAll('\\', '/'));
      if (emptyScope || sinceArg === 'Clean') {
        assert.deepEqual(selected, []);
      } else if (linesArg === 'TargetA') {
        assert.deepEqual(selected, ['src/a.ts']);
      } else if (filesArg === 'MatchingFile') {
        assert.deepEqual(selected, excludeArg === 'TargetA' ? [] : ['src/a.ts']);
      } else if (filesArg === 'DisjointFile') {
        assert.deepEqual(selected, excludeArg === 'OtherFile' ? [] : ['src/b.ts']);
      } else {
        const expected = ['src/a.ts', 'src/b.ts'].filter(f => !exclude.includes(f));
        assert.deepEqual(selected, expected);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('CLI analyze exits 1 on unmatched --lines without --require-exercised, and exits 0 on clean --since', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-scope-cli-')));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'test'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'scope-cli-app', type: 'module' }));
    writeFileSync(join(root, 'src/a.mjs'), 'export const a = x => x > 1;\n');
    writeFileSync(join(root, 'src/b.mjs'), 'export const b = x => x > 2;\n');
    writeFileSync(join(root, 'test/a.test.mjs'), 'import test from "node:test"; test("ok", () => {});\n');
    git('init', '-q');
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init');

    const disjoint = spawnSync(process.execPath, [
      cli, 'analyze', root, 'src/b.mjs', '--runner', 'node', '--lines', 'src/a.mjs:1', '--format', 'json',
    ], { encoding: 'utf8' });
    assert.equal(disjoint.status, 1);
    assert.match(disjoint.stderr, /--lines target\(s\) did not match any selected source files: src\/a\.mjs/);

    const excluded = spawnSync(process.execPath, [
      cli, 'analyze', root, '--runner', 'node', '--lines', 'src/a.mjs:1', '--exclude', 'src/a.mjs', '--format', 'json',
    ], { encoding: 'utf8' });
    assert.equal(excluded.status, 1);
    assert.match(excluded.stderr, /All --lines target files were excluded by exclude patterns: src\/a\.mjs/);

    const partialDisjoint = spawnSync(process.execPath, [
      cli, 'analyze', root, 'src/a.mjs', '--runner', 'node', '--lines', 'src/a.mjs:1', '--lines', 'src/b.mjs:1', '--format', 'json',
    ], { encoding: 'utf8' });
    assert.equal(partialDisjoint.status, 1);
    assert.match(partialDisjoint.stderr, /--lines target\(s\) did not match any selected source files: src\/b\.mjs/);

    const partialExcluded = spawnSync(process.execPath, [
      cli, 'analyze', root, '--runner', 'node', '--lines', 'src/a.mjs:1', '--lines', 'src/b.mjs:1', '--exclude', 'src/b.mjs', '--format', 'json',
    ], { encoding: 'utf8' });
    assert.equal(partialExcluded.status, 1);
    assert.match(partialExcluded.stderr, /--lines target\(s\) were excluded by exclude patterns: src\/b\.mjs/);

    writeFileSync(join(root, 'src/c.mjs'), 'export const c = x => x > 3;\n');
    const mixedUnmatched = spawnSync(process.execPath, [
      cli, 'analyze', root, 'src/a.mjs', '--runner', 'node',
      '--lines', 'src/a.mjs:1', '--lines', 'src/b.mjs:1', '--lines', 'src/c.mjs:1',
      '--exclude', 'src/c.mjs', '--format', 'json',
    ], { encoding: 'utf8' });
    assert.equal(mixedUnmatched.status, 1);
    assert.match(mixedUnmatched.stderr, /--lines target\(s\) did not match any selected source files: src\/b\.mjs; excluded by exclude patterns: src\/c\.mjs/);

    mkdirSync(join(root, 'notes'), { recursive: true });
    writeFileSync(join(root, 'notes/readme.md'), '# empty\n');
    const emptyDirMixed = spawnSync(process.execPath, [
      cli, 'analyze', root, 'notes', '--runner', 'node',
      '--lines', 'src/b.mjs:1', '--lines', 'src/c.mjs:1',
      '--exclude', 'src/c.mjs', '--format', 'json',
    ], { encoding: 'utf8' });
    assert.equal(emptyDirMixed.status, 1);
    assert.match(emptyDirMixed.stderr, /--lines target\(s\) did not match any selected source files: src\/b\.mjs; excluded by exclude patterns: src\/c\.mjs/);

    const cleanSince = spawnSync(process.execPath, [
      cli, 'analyze', root, 'src/a.mjs', '--runner', 'node', '--lines', 'src/a.mjs:1', '--since', 'HEAD', '--format', 'json',
    ], { encoding: 'utf8' });
    assert.equal(cleanSince.status, 0, cleanSince.stderr);
    const report = JSON.parse(cleanSince.stdout);
    assert.equal(report.evaluation, 'no_sites');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
