import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { samplePriorKilledMap } from '../src/baseline.mjs';
import { computeCampaignContextDetails } from '../src/checkpoint.mjs';
import { renderMarkdown, renderText } from '../src/cli-output.mjs';
import { diffLocatorSnapshots } from '../src/playwright-plan.mjs';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));

describe('Wave 4: --markdown-summary, --sample-prior-killed, and Playwright locator diff hints', () => {
  it('wraps detailed gaps in a collapsible <details> block under renderMarkdown({ summaryOnly: true })', () => {
    const report = {
      schemaVersion: 1,
      runner: 'vitest',
      mutators: 'targeted',
      evaluation: 'evaluated',
      baseline: { status: 'passed', tests: 10 },
      mutants: [
        { id: 'm1', location: { file: 'src/fees.ts', line: 36, column: 12 }, rule: 'comparison-boundary/v1', status: 'survived', replacement: '<' },
      ],
      diagnostics: [
        {
          kind: 'INPUT GAP',
          site: 'm1',
          location: { file: 'src/fees.ts', line: 36, column: 12 },
          rule: 'comparison-boundary/v1',
          witness: { operands: [2, 2], original: true, mutant: false },
          mutations: [{ rule: 'comparison-boundary/v1', replacement: '<' }],
        },
      ],
    };
    const full = renderMarkdown(report);
    const compact = renderMarkdown(report, { summaryOnly: true });
    assert.ok(!full.includes('<details>'));
    assert.match(compact, /\| `src\/fees\.ts` \|/);
    assert.match(compact, /<details>/);
    assert.match(compact, /<summary>Test gaps \(1\)<\/summary>/);
    assert.match(compact, /<\/details>/);
  });

  it('deterministically removes N unique prior-killed entries for independent sampling re-evaluation', () => {
    const e1 = { tests: [{ name: 't1' }], source: 'unit.json' };
    const e2 = { tests: [{ name: 't2' }], source: 'unit.json' };
    const e3 = { tests: [{ name: 't3' }], source: 'unit.json' };
    const map = new Map([
      ['src/a.ts:1:2:r:a:b', e1],
      ['src/a.ts:swap:1:b', e1],
      ['src/b.ts:1:2:r:a:b', e2],
      ['src/c.ts:1:2:r:a:b', e3],
    ]);
    // Sampling 0 keeps all entries.
    assert.equal(samplePriorKilledMap(map, 0).size, map.size);

    // Sampling 1 removes all keys belonging to 1 unique entry, deterministically.
    const sampled1 = samplePriorKilledMap(map, 1);
    const sampled1Again = samplePriorKilledMap(map, 1);
    assert.deepEqual([...sampled1.keys()], [...sampled1Again.keys()]);
    const uniqueLeft = new Set(sampled1.values());
    assert.equal(uniqueLeft.size, 2);

    // Sampling >= total unique entries clears the map so every prior-killed edit is re-evaluated.
    assert.equal(samplePriorKilledMap(map, 10).size, 0);
  });

  it('computes concise Playwright locator text diffs and renders uiDiff hints in text and Markdown', () => {
    const baseline = {
      'role=status': 'Late fee added: 200',
      'testid=total': '200',
    };
    const mutant = {
      'role=status': 'Late fee added: 300',
      'testid=total': '200',
    };
    const diffs = diffLocatorSnapshots(baseline, mutant);
    assert.deepEqual(diffs, [
      { locator: 'role=status', originalText: 'Late fee added: 200', editedText: 'Late fee added: 300' },
    ]);

    const report = {
      schemaVersion: 1,
      runner: 'playwright',
      mutators: 'targeted',
      evaluation: 'evaluated',
      baseline: { status: 'passed', tests: 3 },
      mutants: [{ id: 'm1', location: { file: 'src/fees.ts', line: 37, column: 20 }, rule: 'arithmetic-swap/v1', status: 'survived', replacement: '+' }],
      diagnostics: [{
        kind: 'ASSERTION GAP',
        site: 'm1',
        location: { file: 'src/fees.ts', line: 37, column: 20 },
        rule: 'arithmetic-swap/v1',
        expression: 'days - GRACE_DAYS',
        mutations: [{ rule: 'arithmetic-swap/v1', replacement: '(days + GRACE_DAYS)' }],
        uiDiffs: diffs,
      }],
    };
    const text = renderText(report);
    const md = renderMarkdown(report);
    assert.match(text, /UI diff \(role=status\): "Late fee added: 200" -> "Late fee added: 300"/);
    assert.match(md, /UI diff \(role=status\): "Late fee added: 200" -> "Late fee added: 300"/);

    // CLI help lists all Wave 4 options.
    const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
    assert.match(help, /--markdown-summary/);
    assert.match(help, /--sample-prior-killed/);
    assert.match(help, /--playwright-locator-hints/);
  });

  it('keys checkpoint campaign context by --playwright-locator-hints so off/on caches never collide', () => {
    const targets = [{ file: 'src/fees.ts', input: Buffer.from('export const f = (a: number) => a - 2;\n') }];
    const off = computeCampaignContextDetails(targets, { runner: 'playwright', 'playwright-locator-hints': false });
    const on = computeCampaignContextDetails(targets, { runner: 'playwright', 'playwright-locator-hints': true });
    assert.notEqual(off.optionsHash, on.optionsHash);
    assert.notEqual(off.context, on.context);
  });
});
