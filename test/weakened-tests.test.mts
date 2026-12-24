import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeOperators } from '../src/operator-analysis.mjs';
import { renderMarkdown, renderText } from '../src/cli-output.mjs';
import { changedTestFiles, detectWeakenedTests, MAX_WEAKENED_TRIALS } from '../src/weakened-tests.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const cliBin = resolve(repoRoot, 'bin/tmt.mjs');
const PICT_ROWS = readFileSync(new URL('../verification/pict/weakened-truncation.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1).map(line => line.split('\t'));
const PICT_SEEDS = readFileSync(new URL('../verification/pict/weakened-truncation.seed.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1);

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

function makeTempProject() {
  const dir = mkdtempSync(resolve(tmpdir(), 'tmt-weakened-'));
  mkdirSync(resolve(dir, 'src'), { recursive: true });
  mkdirSync(resolve(dir, 'test'), { recursive: true });
  symlinkSync(resolve(repoRoot, 'node_modules'), resolve(dir, 'node_modules'));
  writeFileSync(resolve(dir, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(resolve(dir, '.gitignore'), 'node_modules/\n');
  writeFileSync(resolve(dir, 'src/eligibility.ts'), 'export const isAdult = (age: number) => age >= 18;\n');
  writeFileSync(resolve(dir, 'test/eligibility.test.ts'), [
    "import { expect, test } from 'vitest';",
    "import { isAdult } from '../src/eligibility.ts';",
    "test('checks adult boundary', () => {",
    '  expect(isAdult(17)).toBe(false);',
    '  expect(isAdult(18)).toBe(true);',
    '  expect(isAdult(20)).toBe(true);',
    '});',
  ].join('\n'));
  git(dir, ['init']);
  git(dir, ['add', '.']);
  git(dir, ['commit', '--no-gpg-sign', '-m', 'initial']);
  return dir;
}

describe('weakened-test detection (--since REV)', () => {
  it('detects when a test change lets a previously caught mutant survive', async () => {
    const dir = makeTempProject();
    try {
      const baseRev = git(dir, ['rev-parse', 'HEAD']).trim();
      // Weaken the test by removing the exact boundary check (18) and touching src so --since picks it up.
      writeFileSync(resolve(dir, 'src/eligibility.ts'), '// updated\nexport const isAdult = (age: number) => age >= 18;\n');
      writeFileSync(resolve(dir, 'test/eligibility.test.ts'), [
        "import { expect, test } from 'vitest';",
        "import { isAdult } from '../src/eligibility.ts';",
        "test('checks adult boundary', () => {",
        '  expect(isAdult(17)).toBe(false);',
        '  expect(isAdult(20)).toBe(true);',
        '});',
      ].join('\n'));

      const changed = changedTestFiles(dir, baseRev);
      assert.equal(changed.files.length, 1);
      assert.equal(changed.files[0].file, 'test/eligibility.test.ts');

      const report = await analyzeOperators(dir, ['src/eligibility.ts'], { mutators: 'targeted' });
      assert.equal(report.evaluation, 'evaluated');
      const withWeakened: any = await detectWeakenedTests(dir, report as any, { since: baseRev });

      assert.ok(withWeakened.weakened, 'expected weakened summary');
      assert.ok(withWeakened.weakened.count >= 1);
      assert.equal(withWeakened.weakened.unchecked, 0);
      assert.equal(withWeakened.weakened.checked, withWeakened.weakened.totalSurvivors);
      assert.ok(withWeakened.diagnostics.some(d => d.weakened?.since === baseRev));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns report unchanged with zero extra runs when no test files changed', async () => {
    const dir = makeTempProject();
    try {
      const baseRev = git(dir, ['rev-parse', 'HEAD']).trim();
      const fakeReport = { evaluation: 'evaluated', runner: 'vitest', mutants: [], diagnostics: [] };
      const out: any = await detectWeakenedTests(dir, fakeReport as any, { since: baseRev });
      assert.equal(out, fakeReport);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retains every required seed row in weakened-truncation PICT table and renders truncation warnings across formats', () => {
    const rows = new Set(PICT_ROWS.map(row => row.join('\t')));
    for (const seed of PICT_SEEDS) assert.ok(rows.has(seed), seed);

    for (const [survivors, weakenedFound, oldBaseline, aborted, outputFormat] of PICT_ROWS) {
      const unchecked = survivors === 'over_limit' && oldBaseline === 'passed' && aborted === 'false' ? 5 : 0;
      const count = weakenedFound === 'positive' ? 2 : 0;
      const report: any = {
        schemaVersion: 1,
        runner: 'vitest',
        evaluation: 'evaluated',
        extraction: [],
        mutants: [],
        diagnostics: [],
        ...(count > 0 || unchecked > 0
          ? {
            weakened: {
              since: 'abc1234567890',
              count,
              checked: MAX_WEAKENED_TRIALS,
              totalSurvivors: MAX_WEAKENED_TRIALS + unchecked,
              unchecked,
              changedTests: ['test/a.test.ts'],
            },
          }
          : {}),
      };
      if (outputFormat === 'text') {
        const out = renderText(report);
        assert.equal(out.includes('5 unchecked'), unchecked > 0, `${survivors}/${oldBaseline}/${aborted}: ${out}`);
      } else if (outputFormat === 'markdown') {
        const out = renderMarkdown(report);
        assert.equal(out.includes('5 unchecked'), unchecked > 0, `${survivors}/${oldBaseline}/${aborted}: ${out}`);
      } else {
        const parsed = JSON.parse(JSON.stringify(report));
        assert.equal(parsed.weakened?.unchecked ?? 0, unchecked);
      }
    }
  });

  it('reports unchecked survivors when more than MAX_WEAKENED_TRIALS replayable survivors exist (including 0 weakened in first 32 and CLI stderr)', async () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'tmt-weakened-cap-'));
    try {
      mkdirSync(resolve(dir, 'src'), { recursive: true });
      mkdirSync(resolve(dir, 'test'), { recursive: true });
      symlinkSync(resolve(repoRoot, 'node_modules'), resolve(dir, 'node_modules'));
      writeFileSync(resolve(dir, 'package.json'), JSON.stringify({ type: 'module' }));
      writeFileSync(resolve(dir, '.gitignore'), 'node_modules/\n');

      const totalFns = MAX_WEAKENED_TRIALS + 4;
      const srcLines = Array.from({ length: totalFns }, (_, i) => `export const f${i} = (n: number) => n >= ${i + 1};`);
      const srcContent = srcLines.join('\n') + '\n';
      writeFileSync(resolve(dir, 'src/many.ts'), srcContent);
      writeFileSync(resolve(dir, 'test/many.test.ts'), [
        "import { expect, test } from 'vitest';",
        "import * as many from '../src/many.ts';",
        "test('touches all functions', () => {",
        ...Array.from({ length: totalFns }, (_, i) => `  expect(many.f${i}(${i + 10})).toBe(true);`),
        '});',
      ].join('\n'));
      git(dir, ['init']);
      git(dir, ['add', '.']);
      git(dir, ['commit', '--no-gpg-sign', '-m', 'initial']);
      const baseRev = git(dir, ['rev-parse', 'HEAD']).trim();

      // Modify every function line so --since selects all functions, and touch the test file
      // without changing assertions (so 0 of first 32 are killed by old tests).
      const touchedLines = Array.from({ length: totalFns }, (_, i) => `export const f${i} = (n: number) => n >= ${i + 1}; // touched`);
      writeFileSync(resolve(dir, 'src/many.ts'), touchedLines.join('\n') + '\n');
      writeFileSync(resolve(dir, 'test/many.test.ts'), [
        "import { expect, test } from 'vitest';",
        "import * as many from '../src/many.ts';",
        "test('touches all functions (edited)', () => {",
        ...Array.from({ length: totalFns }, (_, i) => `  expect(many.f${i}(${i + 10})).toBe(true);`),
        '});',
      ].join('\n'));

      const touchedSrc = readFileSync(resolve(dir, 'src/many.ts'), 'utf8');
      const mutants: any[] = [];
      let cursor = 0;
      for (let i = 0; i < totalFns; i++) {
        const idx = touchedSrc.indexOf('>=', cursor);
        assert.ok(idx > 0);
        cursor = idx + 2;
        mutants.push({
          id: `m${i}`,
          location: { file: 'src/many.ts', line: i + 2, column: 30, start: idx, end: idx + 2 },
          edit: [idx, idx + 2],
          replacement: '>',
          status: 'survived',
        });
      }

      const syntheticReport: any = {
        schemaVersion: 1,
        runner: 'vitest',
        evaluation: 'evaluated',
        extraction: [],
        mutants,
        diagnostics: [],
      };

      const res: any = await detectWeakenedTests(dir, syntheticReport, { since: baseRev });
      assert.ok(res.weakened, 'expected weakened summary even when count is 0 if truncated');
      assert.equal(res.weakened.count, 0);
      assert.equal(res.weakened.checked, MAX_WEAKENED_TRIALS);
      assert.equal(res.weakened.totalSurvivors, totalFns);
      assert.equal(res.weakened.unchecked, totalFns - MAX_WEAKENED_TRIALS);
      assert.equal(res.weakened.limit, MAX_WEAKENED_TRIALS);
      assert.match(renderText(res), new RegExp(`${totalFns - MAX_WEAKENED_TRIALS} unchecked`));
      assert.match(renderMarkdown(res), new RegExp(`${totalFns - MAX_WEAKENED_TRIALS} unchecked`));
      // Interrupted report must suppress the cap-reached warning in text/Markdown.
      const interruptedView = { ...res, interrupted: true };
      assert.equal(renderText(interruptedView).includes('unchecked (limit'), false);
      assert.equal(renderMarkdown(interruptedView).includes('unchecked (limit'), false);

      // Aborted signal must not emit a misleading completed truncation summary.
      const abortController = new AbortController();
      abortController.abort();
      const abortedRes: any = await detectWeakenedTests(dir, syntheticReport, { since: baseRev, signal: abortController.signal });
      assert.equal(abortedRes.weakened, undefined);

      // Old baseline failure on >32 survivors must not claim any checked/unchecked completion.
      writeFileSync(resolve(dir, 'src/many.ts'), 'export const brokenOnlyInOldTests = 1;\n');
      const brokenOldBaseline: any = await detectWeakenedTests(dir, syntheticReport, { since: baseRev });
      assert.equal(brokenOldBaseline.weakened, undefined);
      writeFileSync(resolve(dir, 'src/many.ts'), touchedLines.join('\n') + '\n');

      // CLI end-to-end check: stderr and JSON both report unchecked survivors.
      const cli = spawnSync(process.execPath, [cliBin, 'analyze', dir, 'src/many.ts', '--since', baseRev, '--format', 'json'], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 60_000,
      });
      assert.equal(cli.status, 2, cli.stderr);
      const parsed = JSON.parse(cli.stdout);
      assert.ok(parsed.weakened, 'expected weakened summary in CLI JSON');
      assert.equal(parsed.weakened.checked, MAX_WEAKENED_TRIALS);
      assert.equal(parsed.weakened.limit, MAX_WEAKENED_TRIALS);
      assert.ok(parsed.weakened.totalSurvivors > MAX_WEAKENED_TRIALS);
      assert.equal(parsed.weakened.unchecked, parsed.weakened.totalSurvivors - MAX_WEAKENED_TRIALS);
      assert.match(cli.stderr, /Warning: Weakened-test check \(--since\) checked 32 of \d+ surviving mutant\(s\); \d+ unchecked \(limit 32\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
