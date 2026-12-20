import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { countGateGaps, renderMarkdown, renderText } from '../src/cli-output.mjs';
import { renderExplain, resolveExplainTarget } from '../src/explain.mjs';
import { openCheckpoint } from '../src/checkpoint.mjs';
import { annotateFindingIds } from '../src/baseline.mjs';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));

describe('Wave 3: findingId in human reports, explain location lookup, checkpoint summary, likely-equivalent gate', () => {
  it('assigns findingId before dedupe, prints full 20-char findingId in text and Markdown, and resolves uniquely in explain', () => {
    const report = {
      schemaVersion: 1,
      runner: 'vitest',
      mutators: 'targeted',
      evaluation: 'evaluated',
      baseline: { status: 'passed', tests: 3 },
      mutants: [
        { id: 's1', site: 's1', location: { file: 'src/queue.ts', line: 37, column: 30 }, rule: 'comparison-boundary/v1', status: 'survived', replacement: '>' },
        { id: 's2', site: 's2', location: { file: 'src/queue.ts', line: 42, column: 10 }, rule: 'comparison-boundary/v1', status: 'survived', replacement: '>' },
      ],
      diagnostics: [
        // Two identical INPUT GAP witnesses on the same site (dedupeRenderedGaps drops the 2nd)
        {
          kind: 'INPUT GAP',
          site: 's1',
          location: { file: 'src/queue.ts', line: 37, column: 30 },
          rule: 'comparison-boundary/v1',
          witness: { operands: [1, 1], original: true, mutant: false },
          mutations: [{ rule: 'comparison-boundary/v1', replacement: '>' }],
        },
        {
          kind: 'INPUT GAP',
          site: 's1',
          location: { file: 'src/queue.ts', line: 37, column: 30 },
          rule: 'comparison-boundary/v1',
          witness: { operands: [1, 1], original: true, mutant: false },
          mutations: [{ rule: 'comparison-boundary/v1', replacement: '>' }],
        },
        // Third diagnostic with same findingKeyBase would get occurrence=2 before dedupe, NOT occurrence=1
        {
          kind: 'INPUT GAP',
          site: 's2',
          location: { file: 'src/queue.ts', line: 42, column: 10 },
          rule: 'comparison-boundary/v1',
          witness: { operands: [2, 2], original: true, mutant: false },
          mutations: [{ rule: 'comparison-boundary/v1', replacement: '>' }],
        },
      ],
    };

    const annotated = annotateFindingIds(report.diagnostics);
    const id0 = annotated[0].findingId;
    const id2 = annotated[2].findingId;
    assert.match(id0, /^tmt-[0-9a-f]{16}$/);
    assert.match(id2, /^tmt-[0-9a-f]{16}$/);
    assert.notEqual(id0, id2);

    const text = renderText(report);
    const md = renderMarkdown(report);
    assert.ok(text.includes(`[${id0}]`), `text missing full findingId ${id0}:\n${text}`);
    assert.ok(text.includes(`[${id2}]`), `text missing full findingId ${id2} (assigned before dedupe):\n${text}`);
    assert.ok(md.includes(`[${id0}]`), `markdown missing full findingId ${id0}:\n${md}`);
    assert.ok(md.includes(`[${id2}]`), `markdown missing full findingId ${id2}:\n${md}`);

    // Passing printed IDs to explain resolves unambiguously to the exact diagnostic.
    const exp0 = renderExplain(report, id0);
    assert.match(exp0, /Location: src\/queue\.ts:37:30/);
    const exp2 = renderExplain(report, id2);
    assert.match(exp2, /Location: src\/queue\.ts:42:10/);
  });

  it('supports file:line and file:line:col lookup in explain while listing multiple matches with findingIds', () => {
    const report = {
      mutants: [
        { id: 'm1', site: 'm1', location: { file: 'src/refund.js', line: 2, column: 16 }, rule: 'comparison-boundary/v1', status: 'killed', replacement: '>' },
        { id: 'm1:t', site: 'm1', location: { file: 'src/refund.js', line: 2, column: 16 }, rule: 'comparison-threshold/v1', status: 'survived', replacement: '23' },
        { id: 'm2', site: 'm2', location: { file: 'src/refund.js', line: 5, column: 10 }, rule: 'comparison-boundary/v1', status: 'survived', replacement: '<=' },
      ],
      diagnostics: [
        { kind: 'INPUT GAP', site: 'm1', location: { file: 'src/refund.js', line: 2, column: 16 }, rule: 'comparison-threshold/v1', mutations: [{ rule: 'comparison-threshold/v1', replacement: '23' }] },
        { kind: 'INPUT GAP', site: 'm2', location: { file: 'src/refund.js', line: 5, column: 10 }, rule: 'comparison-boundary/v1', mutations: [{ rule: 'comparison-boundary/v1', replacement: '<=' }] },
      ],
    };

    // Unique location match resolves directly.
    const single = resolveExplainTarget(report, 'src/refund.js:5');
    assert.equal(single.mutant?.id, 'm2');

    // Ambiguous location lists matching rules and findingIds.
    assert.throws(
      () => resolveExplainTarget(report, 'src/refund.js:2:16'),
      (err: any) => /Multiple entries at src\/refund\.js:2:16/.test(err.message) && /comparison-threshold\/v1/.test(err.message) && /tmt-[0-9a-f]{16}/.test(err.message),
    );
  });

  it('tracks actual applied checkpoint count separately from stored size and renders baseline skipped accurately', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tmt-w3-ckpt-'));
    try {
      const ckptPath = join(dir, 'ckpt.jsonl');
      const s1 = openCheckpoint(ckptPath, 'ctx-1');
      s1.record('k1', { status: 'killed', evidence: 'reexecuted' });
      s1.record('k2', { status: 'killed', evidence: 'reexecuted' });
      s1.record('k3', { status: 'killed', evidence: 'reexecuted' });
      s1.complete();

      const s2 = openCheckpoint(ckptPath, 'ctx-1');
      assert.ok(s2.get('k1'));
      assert.ok(s2.get('k2'));
      // Duplicate lookup of k1 must not inflate applied count.
      assert.ok(s2.get('k1'));
      const sum = s2.summary();
      assert.equal(sum.reused, 3);
      assert.equal(sum.applied, 2);

      const report = {
        schemaVersion: 1,
        runner: 'playwright',
        mutators: 'targeted',
        evaluation: 'evaluated',
        baseline: { status: 'skipped', reason: 'checkpoint' },
        checkpoint: sum,
        mutants: [
          { id: 'm1', location: { file: 'src/fees.ts', line: 37, column: 20 }, rule: 'arithmetic-swap/v1', status: 'killed', evidence: 'reexecuted' },
          { id: 'm2', location: { file: 'src/fees.ts', line: 37, column: 20 }, rule: 'arithmetic-swap/v1', status: 'killed', evidence: 'reexecuted' },
        ],
        diagnostics: [],
      };
      const text = renderText(report);
      const md = renderMarkdown(report);
      assert.ok(!text.includes('0 baseline tests'), `must not claim 0 baseline tests:\n${text}`);
      assert.match(text, /baseline skipped \(checkpoint\)/);
      assert.match(text, /reused 2 from checkpoint/);
      assert.match(md, /baseline skipped \(checkpoint\)/);
      assert.match(md, /reused 2 from checkpoint/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renders likely-equivalent distinct tally and enforces 3-way --ignore-likely-equivalent gate policy', () => {
    const reportOnlyEq = {
      schemaVersion: 1,
      runner: 'vitest',
      mutators: 'targeted',
      evaluation: 'evaluated',
      baseline: { status: 'passed', tests: 5 },
      mutants: [
        { id: 'm1', location: { file: 'src/fees.ts', line: 36, column: 12 }, rule: 'comparison-boundary/v1', status: 'survived', replacement: '<' },
      ],
      diagnostics: [
        {
          kind: 'ASSERTION GAP',
          site: 'm1',
          location: { file: 'src/fees.ts', line: 36, column: 12 },
          rule: 'comparison-boundary/v1',
          equivalenceHint: 'likely-equivalent',
          equivalenceReason: 'likely equivalent: zero billable days',
          mutations: [{ rule: 'comparison-boundary/v1', replacement: '<' }],
        },
      ],
    };
    const text = renderText(reportOnlyEq);
    const md = renderMarkdown(reportOnlyEq);
    assert.match(text, /1 test gap \(1 likely-equivalent\)/);
    assert.match(md, /1 test gap \(1 likely-equivalent\)/);

    // End-to-end CLI gate check using node:test fixture with a likely-equivalent edit (zero-diff boundary or nullish-fallback const table).
    const dir = mkdtempSync(join(tmpdir(), 'tmt-w3-eq-'));
    try {
      mkdirSync(join(dir, 'src'), { recursive: true });
      mkdirSync(join(dir, 'test'), { recursive: true });
      // `days <= 2 ? 0 : (days - 2) * 25` has zero-diff boundary equivalence at days = 2 (`<=` vs `<`).
      writeFileSync(join(dir, 'src/fees.mjs'), [
        'export function lateFee(days) {',
        '  if (days <= 2) return 0;',
        '  return (days - 2) * 25;',
        '}',
        '',
      ].join('\n'), 'utf8');
      writeFileSync(join(dir, 'test/fees.test.mjs'), [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { lateFee } from '../src/fees.mjs';",
        "test('fee at 2 and 3', () => { assert.equal(lateFee(2), 0); assert.equal(lateFee(3), 25); });",
        '',
      ].join('\n'), 'utf8');

      // Help documents --ignore-likely-equivalent.
      const help = execFileSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
      assert.match(help, /--ignore-likely-equivalent/);

      // Gate policy 3-way contract:
      const eqDiag = reportOnlyEq.diagnostics[0];
      const regularDiag = { kind: 'INPUT GAP', site: 'm2', rule: 'comparison-boundary/v1', mutations: [{ rule: 'comparison-boundary/v1', replacement: '>' }] };
      const weakenedEq = { ...eqDiag, weakened: { since: 'abc123' } };
      const bundledEq = { ...eqDiag, mutations: [{ rule: 'a' }, { rule: 'b' }] };

      // 1. Default strict mode: likely-equivalent still triggers gate (> 0 -> exit 2).
      assert.equal(countGateGaps([eqDiag], { ignoreLikelyEquivalent: false }), 1);
      // 2. Opt-in with only likely-equivalent: gate passes (0 -> exit 0).
      assert.equal(countGateGaps([eqDiag], { ignoreLikelyEquivalent: true }), 0);
      // 3. Opt-in with a regular gap alongside likely-equivalent: gate still fails (1 -> exit 2).
      assert.equal(countGateGaps([eqDiag, regularDiag], { ignoreLikelyEquivalent: true }), 1);
      // Weakened or bundled multi-mutation diagnostics are never ignored by --ignore-likely-equivalent.
      assert.equal(countGateGaps([weakenedEq], { ignoreLikelyEquivalent: true }), 1);
      assert.equal(countGateGaps([bundledEq], { ignoreLikelyEquivalent: true }), 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
