import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { describe, it } from 'node:test';
import { collectMutations } from '../src/builtin-mutations.mjs';
import { groupBaselineErrors, renderMarkdown, renderText, summarizeReport } from '../src/cli-output.mjs';
import { diagnoseProject, playwrightChromiumProject } from '../src/doctor.mjs';
import { renderExplain, resolveExplainTarget } from '../src/explain.mjs';
import { createPersistentSession } from '../src/node-persistent-session.mjs';
import { shouldWarnWideRelatedSelection } from '../src/since-related.mjs';

const BIN = join(import.meta.dirname, '../bin/tmt.mjs');

function makePrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

describe('Proposal #2: explain suffix match, nearby lines, and concise missing-arg usage', () => {
  const report = {
    runner: 'vitest',
    mutants: [
      { id: 'm1', site: 'm1', status: 'survived', rule: 'equality-constant/v1', location: { file: 'packages/ui/src/node-toolbar.ts', line: 15, column: 5 }, original: 'a === 1', replacement: '(a, 1, false)' },
      { id: 'm2', site: 'm2', status: 'survived', rule: 'equality-constant/v1', location: { file: 'packages/ui/src/node-toolbar.ts', line: 23, column: 7 }, original: 'b === 2', replacement: '(b, 2, false)' },
      { id: 'm3', site: 'm3', status: 'survived', rule: 'equality-constant/v1', location: { file: 'packages/ui/src/node-toolbar.ts', line: 30, column: 3 }, original: 'c === 3', replacement: '(c, 3, false)' },
      { id: 'm4', site: 'm4', status: 'survived', rule: 'equality-constant/v1', location: { file: 'packages/ui/src/node-toolbar.ts', line: 60, column: 3 }, original: 'd === 4', replacement: '(d, 4, false)' },
      { id: 'm5', site: 'm5', status: 'survived', rule: 'equality-constant/v1', location: { file: 'src/foobar.ts', line: 10, column: 2 }, original: 'e === 5', replacement: '(e, 5, false)' },
    ],
    diagnostics: [],
  };

  it('resolves unique / boundary suffix path queries', () => {
    const target = resolveExplainTarget(report, 'node-toolbar.ts:23');
    assert.equal(target.primaryId, 'm2');
    const rendered = renderExplain(report, 'src/node-toolbar.ts:23');
    assert.match(rendered, /Location: packages\/ui\/src\/node-toolbar\.ts:23:7/);
  });

  it('lists candidates when suffix matches multiple files', () => {
    const multi = {
      ...report,
      mutants: [
        ...report.mutants,
        { id: 'm6', site: 'm6', status: 'survived', rule: 'equality-constant/v1', location: { file: 'packages/admin/src/node-toolbar.ts', line: 23, column: 4 } },
      ],
    };
    assert.throws(
      () => resolveExplainTarget(multi, 'node-toolbar.ts:23'),
      /Multiple entries matched node-toolbar\.ts:23:.*packages\/ui\/src\/node-toolbar\.ts:23:7.*packages\/admin\/src\/node-toolbar\.ts:23:4/,
    );
  });

  it('does not falsely match partial filename suffixes without / boundary', () => {
    assert.throws(
      () => resolveExplainTarget(report, 'bar.ts:10'),
      /No mutant or finding matched "bar\.ts:10"\.$/,
    );
  });

  it('suggests up to 3 nearest mutation lines in the same file when line has no mutant', () => {
    assert.throws(
      () => resolveExplainTarget(report, 'node-toolbar.ts:21'),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Nearest entries:/);
        assert.match(err.message, /node-toolbar\.ts:23:7/);
        assert.match(err.message, /node-toolbar\.ts:15:5/);
        assert.match(err.message, /node-toolbar\.ts:30:3/);
        assert.doesNotMatch(err.message, /node-toolbar\.ts:60:3/);
        return true;
      },
    );
    // Exact file match with wrong line also suggests nearest entries in that file.
    assert.throws(
      () => resolveExplainTarget(report, 'packages/ui/src/node-toolbar.ts:24'),
      /Nearest entries:.*node-toolbar\.ts:23:7/,
    );
    // Findings-only report also supports suffix lookup.
    const findingsOnly = {
      mutants: [],
      diagnostics: [
        { kind: 'INPUT GAP', site: 's1', rule: 'equality-constant/v1', location: { file: 'packages/ui/src/node-toolbar.ts', line: 23, column: 7 } },
      ],
    };
    assert.equal(resolveExplainTarget(findingsOnly, 'node-toolbar.ts:23').kind, 'finding');

    // Mixed report (both mutants and findings) suggests nearest finding lines even in files with no mutants.
    const mixed = {
      mutants: [
        { id: 'm1', site: 'm1', status: 'survived', rule: 'equality-constant/v1', location: { file: 'src/other.ts', line: 10, column: 2 } },
      ],
      diagnostics: [
        { kind: 'UNTESTED CHANGE', site: 'u1', rule: 'change-undone', location: { file: 'packages/ui/src/only-finding.ts', line: 42, column: 1 } },
      ],
    };
    assert.throws(
      () => resolveExplainTarget(mixed, 'only-finding.ts:40'),
      /Nearest entries:.*only-finding\.ts:42:1/,
    );
  });

  it('prints a concise 1-line usage error to stderr when explain omits ID', () => {
    const res = spawnSync(process.execPath, [BIN, 'explain'], { encoding: 'utf8' });
    assert.equal(res.status, 1);
    assert.equal(res.stdout, '');
    const stderrLines = res.stderr.trim().split('\n');
    assert.equal(stderrLines.length, 1);
    assert.match(stderrLines[0], /^Usage: targeted-mutation explain <id\|file:line> \[--from <file>\]$/);
  });
});

describe('Proposal #4: timeout dominance hint and node isolatedReasons', () => {
  it('shows timeout reduction hint once in text and markdown when >=2 timeouts dominate >=50% of trial time', () => {
    const dominated = {
      runner: 'vitest',
      evaluation: 'evaluated',
      timings: { trialsMs: 125_000 },
      mutants: [
        { id: 't1', status: 'timeout', durationMs: 60_000, location: { file: 'src/a.ts', line: 1 } },
        { id: 't2', status: 'timeout', durationMs: 60_000, location: { file: 'src/a.ts', line: 2 } },
        { id: 'k1', status: 'killed', durationMs: 5_000, location: { file: 'src/a.ts', line: 3 } },
      ],
      diagnostics: [],
    };
    const text = renderText(dominated);
    const md = renderMarkdown(dominated);
    assert.equal((text.match(/--timeout/g) ?? []).length, 1);
    assert.match(text, /2 timed-out edits accounted for 96%.*--timeout <seconds>.*--concurrency <N>/);
    assert.equal((md.match(/--timeout/g) ?? []).length, 1);
    assert.match(md, /> \*\*Note:\*\* 2 timed-out edits accounted for 96%.*--timeout <seconds>/);

    const singleTimeout = { ...dominated, mutants: [dominated.mutants[0], dominated.mutants[2]] };
    assert.doesNotMatch(renderText(singleTimeout), /timed-out edit.*accounted for/);

    const minorityTimeout = {
      ...dominated,
      timings: { trialsMs: 300_000 },
      mutants: [
        { id: 't1', status: 'timeout', durationMs: 10_000, location: { file: 'src/a.ts', line: 1 } },
        { id: 't2', status: 'timeout', durationMs: 10_000, location: { file: 'src/a.ts', line: 2 } },
        { id: 'k1', status: 'killed', durationMs: 280_000, location: { file: 'src/a.ts', line: 3 } },
      ],
    };
    assert.doesNotMatch(renderText(minorityTimeout), /timed-out edit.*accounted for/);

    // Playwright/e2e omits --concurrency, and works without timings.trialsMs at exact 50% boundary.
    const pwHalf = {
      runner: 'playwright',
      evaluation: 'evaluated',
      mutants: [
        { id: 't1', status: 'timeout', durationMs: 500, location: { file: 'src/a.ts', line: 1 } },
        { id: 't2', status: 'timeout', durationMs: 500, location: { file: 'src/a.ts', line: 2 } },
        { id: 'k1', status: 'killed', durationMs: 1000, location: { file: 'src/a.ts', line: 3 } },
      ],
      diagnostics: [],
    };
    const pwText = renderText(pwHalf);
    assert.match(pwText, /2 timed-out edits accounted for 50% \(~1s\).*--timeout <seconds>/);
    assert.doesNotMatch(pwText, /--concurrency/);

    // Parallel run where sumDurationMs > trialsMs: 17% of sumDurationMs must NOT trigger even if > 50% of trialsMs.
    const parallelMinority = {
      runner: 'vitest',
      evaluation: 'evaluated',
      timings: { trialsMs: 15_000 },
      mutants: [
        { id: 't1', status: 'timeout', durationMs: 5_000, location: { file: 'src/a.ts', line: 1 } },
        { id: 't2', status: 'timeout', durationMs: 5_000, location: { file: 'src/a.ts', line: 2 } },
        { id: 'k1', status: 'killed', durationMs: 50_000, location: { file: 'src/a.ts', line: 3 } },
      ],
      diagnostics: [],
    };
    assert.doesNotMatch(renderText(parallelMinority), /timed-out edit.*accounted for/);

    // When timeout dominance does fire, the displayed percentage is always >= 50%.
    const parallelMajority = {
      runner: 'vitest',
      evaluation: 'evaluated',
      timings: { trialsMs: 15_000 },
      mutants: [
        { id: 't1', status: 'timeout', durationMs: 15_000, location: { file: 'src/a.ts', line: 1 } },
        { id: 't2', status: 'timeout', durationMs: 15_000, location: { file: 'src/a.ts', line: 2 } },
        { id: 'k1', status: 'killed', durationMs: 30_000, location: { file: 'src/a.ts', line: 3 } },
      ],
      diagnostics: [],
    };
    const majorityText = renderText(parallelMajority);
    const pctMatch = /accounted for (\d+)%/.exec(majorityText);
    assert.ok(pctMatch && Number(pctMatch[1]) >= 50, majorityText);

    // Vitest --audit omits --concurrency, while node --audit keeps it.
    const vitestAudit = { ...dominated, runner: 'vitest', audit: { reexecuted: 3 } };
    const vitestAuditText = renderText(vitestAudit);
    assert.match(vitestAuditText, /Consider a lower --timeout <seconds> to reduce total runtime\./);
    assert.doesNotMatch(vitestAuditText, /--concurrency/);
    const nodeAudit = { ...dominated, runner: 'node', audit: { reexecuted: 3 } };
    assert.match(renderText(nodeAudit), /--timeout <seconds> or higher --concurrency <N>/);
  });

  it('records and renders top isolatedReasons for node persistent session fallbacks', async () => {
    const session = createPersistentSession({
      baseline: {
        tests: [
          { id: JSON.stringify(['test/server.test.mjs', 'listens', 0]), project: '', file: 'test/server.test.mjs', name: 'listens', status: 'passed', failures: [], timeout: false, testFile: 'test/server.test.mjs' },
          { id: JSON.stringify(['test/child.test.mjs', 'spawns', 0]), project: '', file: 'test/child.test.mjs', name: 'spawns', status: 'passed', failures: [], timeout: false, testFile: 'test/child.test.mjs' },
        ],
      },
      observations: [
        { file: 'test/server.test.mjs', coverage: { static: {}, perTest: { t1: { s1: 1 } } } },
        { file: 'test/child.test.mjs', childSpawned: true, coverage: { static: {}, perTest: { t2: { s2: 1 } } } },
      ],
      openLane: () => {
        let calls = 0;
        return {
          async run(req) {
            calls++;
            const failed = calls >= 2;
            return {
              activations: 1,
              heapUsed: 1024,
              files: req.files.map(file => ({
                file,
                failed,
                durationMs: 5,
                problems: [],
                exitListeners: 0,
                sharesState: false,
                changesGlobals: false,
                hits: { s1: 1 },
                events: failed
                  ? [{ type: 'test:fail', file, name: 'listens', nesting: 0, error: { code: 'EADDRINUSE', message: 'listen EADDRINUSE :::3000' } } as any]
                  : [{ type: 'test:pass', file, name: 'listens', nesting: 0 } as any],
              })),
            };
          },
          recycle() {},
          async close() {},
        };
      },
      timeoutMs: 5000,
    });

    await session.trial({ files: ['test/server.test.mjs'], active: 's1' });
    await session.trial({ files: ['test/server.test.mjs'], active: 's1' });
    await session.trial({ files: ['test/child.test.mjs'], active: 's2' });
    const stats = session.stats();
    await session.close();

    assert.deepEqual(stats.isolatedReasons, [
      { file: 'test/server.test.mjs', reason: 'cannot-run-again', detail: 'port-in-use', count: 2 },
      { file: 'test/child.test.mjs', reason: 'own-process', detail: 'child-process', count: 1 },
    ]);

    const text = renderText({
      runner: 'node',
      evaluation: 'evaluated',
      mutants: [{ id: 'm1', status: 'killed', location: { file: 'src/a.ts', line: 1 } }],
      diagnostics: [],
      trials: {
        workers: 1,
        inWorker: 0,
        isolated: 3,
        fallbackReasons: { 'cannot-run-again': 2, 'own-process': 1 },
        isolatedReasons: stats.isolatedReasons,
      },
    });
    assert.match(text, /Isolated fallback \(3 edits\): 2 cannot-run-again, 1 own-process \(tests need their own process\)\./);
    assert.match(text, /test\/server\.test\.mjs: cannot-run-again \(port-in-use\) x2/);
    assert.match(text, /test\/child\.test\.mjs: own-process \(child-process\) x1/);

    // Newlines and tabs in isolatedReasons fields are flattened onto a single line.
    const multilineIsolated = renderText({
      runner: 'node',
      evaluation: 'evaluated',
      mutants: [{ id: 'm1', status: 'killed', location: { file: 'src/a.ts', line: 1 } }],
      diagnostics: [],
      trials: {
        workers: 1,
        inWorker: 0,
        isolated: 1,
        fallbackReasons: { 'cannot-run-again': 1 },
        isolatedReasons: [
          { file: 'test/a\nb\tc.test.mjs', reason: 'cannot\nrun', detail: 'port\r\nin\tuse', count: 1 },
        ],
      },
    });
    const reasonLines = multilineIsolated.split('\n').filter(line => line.includes('test/a b c.test.mjs'));
    assert.equal(reasonLines.length, 1);
    assert.match(reasonLines[0], /^\s+test\/a b c\.test\.mjs: cannot run \(port in use\) x1$/);
  });
});

describe('Proposal #5: baseline_error deduplication and --related warning threshold', () => {
  it('collapses 575 identical baseline fileErrors into 1 line with (+574 more similar errors)', () => {
    const fileErrors = Array.from({ length: 575 }, (_, i) => ({
      file: `test/file-${i}.test.ts`,
      message: "Error: Cannot find module '@acme/missing'\n  at Object.<anonymous> (index.js:1:1)",
    }));
    const text = renderText({
      runner: 'vitest',
      evaluation: 'baseline_error',
      baseline: {
        status: 'error',
        fileErrors,
        hints: ['Check tsconfig paths or workspace build.'],
      },
    });
    const errorLines = text.split('\n').filter(line => line.trimStart().startsWith('ERROR '));
    assert.equal(errorLines.length, 1);
    assert.match(errorLines[0], /ERROR test\/file-0\.test\.ts: Error: Cannot find module '@acme\/missing' \(\+574 more similar errors\)/);
    assert.match(text, /Hint: Check tsconfig paths or workspace build\./);

    // Singular (+1 more similar error) and baseline.errors deduplication.
    const twoErrors = renderText({
      runner: 'vitest',
      evaluation: 'baseline_error',
      baseline: {
        status: 'error',
        fileErrors: [
          { file: 'test/a.test.ts', message: 'Boom' },
          { file: 'test/b.test.ts', message: 'Boom' },
        ],
        errors: ['TopError', 'TopError', 'TopError'],
      },
    });
    assert.match(twoErrors, /ERROR test\/a\.test\.ts: Boom \(\+1 more similar error\)/);
    assert.match(twoErrors, /ERROR TopError \(\+2 more similar errors\)/);

    // Newlines and tabs in file names are flattened onto a single line in groupBaselineErrors.
    const groups = groupBaselineErrors([
      { file: 'test/dir\nname\tfile.test.ts', message: 'Boom' },
      { file: 'test/other\r\nfile.test.ts', message: 'Boom' },
    ]);
    assert.equal(groups[0].firstFile, 'test/dir name file.test.ts');
    assert.deepEqual(groups[0].sampleFiles, ['test/other file.test.ts']);
  });

  it('uses suite ratio, size, and elapsed time for --related narrowing warning', () => {
    assert.equal(shouldWarnWideRelatedSelection({ selectedCount: 36, totalCount: 200, durationMs: 1200 }), false);
    assert.equal(shouldWarnWideRelatedSelection({ selectedCount: 21, totalCount: 22, durationMs: 500 }), true);
    assert.equal(shouldWarnWideRelatedSelection({ selectedCount: 24, totalCount: 30, durationMs: 500 }), true);
    assert.equal(shouldWarnWideRelatedSelection({ selectedCount: 23, totalCount: 30, durationMs: 500 }), false);
    assert.equal(shouldWarnWideRelatedSelection({ selectedCount: 36, totalCount: 200, durationMs: 5000 }), true);
    assert.equal(shouldWarnWideRelatedSelection({ selectedCount: 36, totalCount: 200, durationMs: 4999 }), false);
    assert.equal(shouldWarnWideRelatedSelection({ selectedCount: 100, totalCount: 500, durationMs: 400 }), true);
    assert.equal(shouldWarnWideRelatedSelection({ selectedCount: 99, totalCount: 500, durationMs: 400 }), false);
    assert.equal(shouldWarnWideRelatedSelection({ selectedCount: 20, totalCount: 20, durationMs: 9000 }), false);
    assert.equal(shouldWarnWideRelatedSelection({ selectedCount: 36 }), false);
    assert.equal(shouldWarnWideRelatedSelection({ selectedCount: 36, totalCount: 0, durationMs: Number.NaN }), false);
    assert.equal(shouldWarnWideRelatedSelection({ selectedCount: 25, totalCount: 1 }), true);
    assert.equal(shouldWarnWideRelatedSelection({ selectedCount: 36, totalCount: Number.POSITIVE_INFINITY, durationMs: Number.POSITIVE_INFINITY }), false);
  });
});

describe('Proposal #6: full duplicate suppression preserves standard StrykerJS parity', () => {
  it('deduplicates while (true) ConditionalExpression/BooleanLiteral only in full', () => {
    const src = 'export function loop(stop: () => boolean) { while (true) { if (stop()) break; } }\n';
    const standard = collectMutations(src, 'a.ts', { targeted: false });
    const full = collectMutations(src, 'a.ts', { targeted: true });
    const trueAt = src.indexOf('true');
    const stdOnTrue = standard.filter(m => m.start === trueAt && m.replacement === 'false').map(m => m.name).sort();
    const fullOnTrue = full.filter(m => m.start === trueAt && m.replacement === 'false').map(m => m.name).sort();
    assert.deepEqual(stdOnTrue, ['BooleanLiteral', 'ConditionalExpression']);
    assert.deepEqual(fullOnTrue, ['ConditionalExpression']);

    const excludedCond = collectMutations(src, 'a.ts', { targeted: true, excludeRules: ['ConditionalExpression'] });
    assert.deepEqual(
      excludedCond.filter(m => m.start === trueAt && m.replacement === 'false').map(m => m.name),
      ['BooleanLiteral'],
    );
  });

  it('deduplicates x.length === 0 in full while preserving standard and impure property reads', () => {
    for (const expr of ['x.length === 0', 'a.items.length === 0', 'map.size === 0', '0 === buf.byteLength']) {
      const src = `export const f = (x: any, a: any, map: any, buf: any) => { if (${expr}) return 1; return 2; };\n`;
      const std = collectMutations(src, 'a.ts', { targeted: false });
      const full = collectMutations(src, 'a.ts', { targeted: true });
      assert.deepEqual(std.filter(m => m.name === 'ConditionalExpression').map(m => m.replacement), ['true', 'false'], expr);
      assert.deepEqual(full.filter(m => m.name === 'ConditionalExpression').map(m => m.replacement), [], expr);
      assert.deepEqual(
        full.filter(m => m.name === 'equality-constant/v1').map(m => m.targeted?.pureOperands),
        [true, true],
        expr,
      );
    }
    for (const impure of ['user.name === "x"', 'getList().length === 0', 'x?.length === 0']) {
      const src = `export const f = (user: any, getList: any, x: any) => { if (${impure}) return 1; return 2; };\n`;
      const full = collectMutations(src, 'a.ts', { targeted: true });
      assert.deepEqual(full.filter(m => m.name === 'ConditionalExpression').map(m => m.replacement), ['true', 'false'], impure);
    }
  });
});

describe('Proposal #7: --runner e2e option consistency', () => {
  it('warns once on --deterministic, clarifies --isolated-trials, and classifies conventional full survivors as other survivors', t => {
    const root = mkdtempSync(join(tmpdir(), 'tmt-e2e-dx-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const put = (file: string, data: string) => writeFileSync(join(root, file), data);
    mkdirSync(join(root, 'node_modules/e2e'), { recursive: true });
    put('package.json', JSON.stringify({ devDependencies: { e2e: '*' } }));
    put('e2e.config.ts', 'export default {};');
    put('smoke.e2e.ts', 'export {};');
    put('label.mjs', 'export const label = () => "hello";\n');
    put('node_modules/e2e/package.json', JSON.stringify({ name: 'e2e', version: '1.0.0', exports: './cli.mjs', bin: { e2e: 'cli.mjs' } }));
    put('node_modules/e2e/cli.mjs', `
      import { writeFileSync } from 'node:fs';
      import { pathToFileURL } from 'node:url';
      const args = process.argv.slice(2);
      const outDir = args[args.indexOf('--output') + 1];
      const { label } = await import(pathToFileURL(process.cwd() + '/label.mjs'));
      const status = typeof label() === 'string' ? 'passed' : 'failed';
      process.exitCode = Number(status === 'failed');
      writeFileSync(outDir + '/report.json', JSON.stringify({
        schemaVersion: 'report-1',
        run: { status, exitCode: process.exitCode, results: [{ id: 'a', file: 'smoke.e2e.ts', titlePath: ['smoke'], status }], errors: [], serialGroups: [] },
      }));
    `);

    const iso = spawnSync(process.execPath, [BIN, 'analyze', '.', 'label.mjs', '--runner', 'e2e', '--isolated-trials'], { cwd: root, encoding: 'utf8' });
    assert.equal(iso.status, 1);
    assert.match(iso.stderr, /--isolated-trials is unnecessary with --runner e2e.*isolated copy/);

    const det = spawnSync(process.execPath, [BIN, 'analyze', '.', 'label.mjs', '--runner', 'e2e', '--mutators', 'full', '--deterministic', '--test', 'smoke.e2e.ts', '--format', 'json'], { cwd: root, encoding: 'utf8' });
    assert.equal(det.status, 0, det.stderr + det.stdout);
    const warnings = det.stderr.match(/Warning: --deterministic is unsupported with --runner e2e/g) ?? [];
    assert.equal(warnings.length, 1);
    const report = JSON.parse(det.stdout);
    assert.equal(report.mutators, 'full');
    assert.equal(report.diagnostics.length, 0);
    const summary = summarizeReport(report);
    assert.equal(summary.gaps, 0);
    assert.ok(summary.otherSurvivors >= 1, JSON.stringify(report.mutants));

    // Checkpoint restore under --runner e2e --mutators full preserves conventional survivor classification.
    const ckpt = join(root, 'e2e.ckpt.jsonl');
    const first = spawnSync(process.execPath, [BIN, 'analyze', '.', 'label.mjs', '--runner', 'e2e', '--mutators', 'full', '--checkpoint', ckpt, '--test', 'smoke.e2e.ts', '--format', 'json'], { cwd: root, encoding: 'utf8' });
    assert.equal(first.status, 0, first.stderr + first.stdout);
    const resumed = spawnSync(process.execPath, [BIN, 'analyze', '.', 'label.mjs', '--runner', 'e2e', '--mutators', 'full', '--checkpoint', ckpt, '--test', 'smoke.e2e.ts', '--format', 'json'], { cwd: root, encoding: 'utf8' });
    assert.equal(resumed.status, 0, resumed.stderr + resumed.stdout);
    const resumedReport = JSON.parse(resumed.stdout);
    assert.equal(resumedReport.diagnostics.length, 0);
    assert.ok(summarizeReport(resumedReport).otherSurvivors >= 1);
  });
});

describe('Proposal #8: Playwright doctor prebuilt-exports warning and --project chromium recommendation', () => {
  it('warns about prebuilt dist exports in monorepo packages and recommends --project chromium for multi-browser configs', t => {
    const root = mkdtempSync(join(tmpdir(), 'tmt-pw-doc-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'packages/core/src'), { recursive: true });
    mkdirSync(join(root, 'e2e'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      name: 'monorepo-root',
      workspaces: ['packages/*'],
      devDependencies: { '@playwright/test': '1.65.1' },
    }));
    writeFileSync(join(root, 'packages/core/package.json'), JSON.stringify({
      name: '@acme/core',
      exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } },
    }));
    writeFileSync(join(root, 'packages/core/src/calc.ts'), 'export const ok = (n: number) => n >= 10;\n');
    writeFileSync(join(root, 'playwright.config.ts'), `
      export default {
        testDir: './e2e',
        webServer: { command: 'npm run dev', url: 'http://localhost:3000' },
        projects: [
          { name: 'setup', testMatch: /setup\\.ts/ },
          { name: 'chromium', dependencies: ['setup'] },
          { name: 'firefox', dependencies: ['setup'] },
          { name: 'webkit', dependencies: ['setup'] },
        ],
      };
    `);
    writeFileSync(join(root, 'e2e/calc.spec.ts'), "import { test } from '@playwright/test';\ntest('ok', () => {});\n");

    const report = diagnoseProject(root, ['packages/core/src/calc.ts'], { runner: 'playwright' });
    assert.ok(report.warnings.some(w => w.code === 'prebuilt-exports'), JSON.stringify(report.warnings));
    assert.match(report.recommended.command, /--project chromium/);

    const explicit = diagnoseProject(root, ['packages/core/src/calc.ts'], { runner: 'playwright', project: ['firefox'] });
    assert.match(explicit.recommended.command, /--project firefox/);
    assert.doesNotMatch(explicit.recommended.command, /--project chromium/);

    // Single browser project (+ setup dependency) should not add --project.
    writeFileSync(join(root, 'playwright.single.config.ts'), `
      export default {
        testDir: './e2e',
        webServer: { command: 'npm run dev', url: 'http://localhost:3000' },
        projects: [
          { name: 'setup' },
          { name: 'chromium', dependencies: ['setup'] },
        ],
      };
    `);
    assert.equal(playwrightChromiumProject(join(root, 'playwright.single.config.ts')), undefined);

    // defineConfig(configVar) resolves the identifier inside defineConfig.
    writeFileSync(join(root, 'playwright.var.config.ts'), `
      const baseConfig = {
        projects: [
          { name: 'chromium' },
          { name: 'firefox' },
        ],
      };
      export default defineConfig(baseConfig);
    `);
    assert.equal(playwrightChromiumProject(join(root, 'playwright.var.config.ts')), 'chromium');

    // Explicit --test suppresses automatic --project chromium.
    const withExplicitTest = diagnoseProject(root, ['packages/core/src/calc.ts'], { runner: 'playwright', test: ['e2e/calc.spec.ts'] });
    assert.doesNotMatch(withExplicitTest.recommended.command, /--project/);

    // next command does not auto-add --project chromium, but preserves explicit --project.
    spawnSync('git', ['init', '-q'], { cwd: root });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: root });
    spawnSync('git', ['add', '.'], { cwd: root });
    spawnSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init'], { cwd: root });
    const withGit = diagnoseProject(root, ['packages/core/src/calc.ts'], { runner: 'playwright' });
    assert.match(withGit.recommended.command, /--project chromium/);
    assert.ok(withGit.next);
    assert.doesNotMatch(withGit.next.command, /--project/);
    const withGitExplicit = diagnoseProject(root, ['packages/core/src/calc.ts'], { runner: 'playwright', project: ['firefox'] });
    assert.match(withGitExplicit.recommended.command, /--project firefox/);
    assert.ok(withGitExplicit.next);
    assert.match(withGitExplicit.next.command, /--project firefox/);

    // Vitest preserves explicit --project (Proposal #1); Node doctor never emits --project.
    const vitestDoc = diagnoseProject(root, ['packages/core/src/calc.ts'], { runner: 'vitest', project: ['main'] });
    assert.match(vitestDoc.recommended.command, /--project main/);
    if (vitestDoc.next) assert.match(vitestDoc.next.command, /--project main/);
    const nodeDoc = diagnoseProject(root, ['packages/core/src/calc.ts'], { runner: 'node', project: ['chromium'] });
    assert.doesNotMatch(nodeDoc.recommended.command, /--project/);
    if (nodeDoc.next) assert.doesNotMatch(nodeDoc.next.command, /--project/);
  });
});

describe('Property-Based Tests (seeded deterministic PRNG, 150 iterations)', () => {
  test('PBT: explain suffix matching and nearby-line lookup are deterministic and enforce / boundary', () => {
    const rng = makePrng(0x20261226);
    const dirs = ['src', 'packages/ui/src', 'packages/core/lib', 'apps/web/components'];
    const names = ['toolbar.ts', 'button.ts', 'store.ts', 'calc.ts'];
    for (let i = 0; i < 150; i++) {
      const dir = dirs[Math.floor(rng() * dirs.length)];
      const name = names[Math.floor(rng() * names.length)];
      const line1 = 2 + Math.floor(rng() * 40);
      const line2 = line1 + 5 + Math.floor(rng() * 20);
      const prefixedFile = `${dir}/prefix${name}`;
      const exactFile = `${dir}/${name}`;
      const report = {
        mutants: [
          { id: `p-${i}`, site: `p-${i}`, status: 'survived', rule: 'r', location: { file: prefixedFile, line: line1, column: 1 } },
          { id: `e1-${i}`, site: `e1-${i}`, status: 'survived', rule: 'r', location: { file: exactFile, line: line2, column: 1 } },
        ],
        diagnostics: [],
      };
      // Querying `${name}:${line1}` must NOT match `prefix${name}:${line1}`; instead it suggests nearest in exactFile.
      assert.throws(() => resolveExplainTarget(report, `${name}:${line1}`), (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /Nearest entries:/);
        assert.doesNotMatch(err.message, new RegExp(`prefix${name.replace('.', '\\.')}`));
        return true;
      });
      // Querying `${name}:${line2}` deterministically resolves to `e1-${i}`.
      const first = resolveExplainTarget(report, `${name}:${line2}`);
      const second = resolveExplainTarget(report, `${name}:${line2}`);
      assert.equal(first.primaryId, `e1-${i}`);
      assert.equal(second.primaryId, first.primaryId);
    }
  });

  test('PBT: groupBaselineErrors preserves total count, non-negative extraCount, and sanitizes control chars', () => {
    const rng = makePrng(0x517cc1b7);
    const causes = [
      'Cannot find module "x"',
      'SyntaxError: unexpected token',
      '\x1b[31mRed error\x1b[0m\u0007\u0000',
      'ReferenceError: foo is not defined',
    ];
    for (let i = 0; i < 150; i++) {
      const n = Math.floor(rng() * 40);
      const entries = Array.from({ length: n }, (_, idx) => ({
        file: `test/f${idx}\x1b[32m\u0001.test.ts`,
        message: causes[Math.floor(rng() * causes.length)],
      }));
      const groups = groupBaselineErrors(entries);
      let counted = 0;
      for (const g of groups) {
        assert.ok(g.extraCount >= 0);
        counted += 1 + g.extraCount;
        assert.doesNotMatch(g.message, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
        if (g.firstFile) assert.doesNotMatch(g.firstFile, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
      }
      assert.equal(counted, n);
    }
  });

  test('PBT: full deduplication on while (true) and x.length === 0 never alters standard StrykerJS output', () => {
    const rng = makePrng(0x9e3779b9);
    const props = ['length', 'size', 'byteLength'];
    const ops = ['===', '!==', '==', '!='];
    const literals = ['0', '1', '2', '""', 'false'];
    const vars = ['x', 'items', 'buf', 'a.b'];
    for (let i = 0; i < 150; i++) {
      const v = vars[Math.floor(rng() * vars.length)];
      const p = props[Math.floor(rng() * props.length)];
      const op = ops[Math.floor(rng() * ops.length)];
      const lit = literals[Math.floor(rng() * literals.length)];
      const lhsFirst = rng() < 0.5;
      const cmp = lhsFirst ? `${v}.${p} ${op} ${lit}` : `${lit} ${op} ${v}.${p}`;
      const src = `export function f(x: any, items: any, buf: any, a: any) {\n  while (true) { if (${cmp}) return 1; break; }\n  return 0;\n}\n`;

      const std = collectMutations(src, 'pbt.ts', { targeted: false });
      const full = collectMutations(src, 'pbt.ts', { targeted: true });

      // Standard profile MUST keep both ConditionalExpression and BooleanLiteral on while (true),
      // and ConditionalExpression on the equality comparison.
      const trueAt = src.indexOf('true');
      assert.deepEqual(
        std.filter(m => m.start === trueAt && m.replacement === 'false').map(m => m.name).sort(),
        ['BooleanLiteral', 'ConditionalExpression'],
      );
      const cmpAt = src.indexOf(cmp);
      assert.deepEqual(
        std.filter(m => m.name === 'ConditionalExpression' && m.start === cmpAt).map(m => m.replacement),
        ['true', 'false'],
      );

      // Full profile MUST deduplicate both sites.
      assert.equal(full.filter(m => m.start === trueAt && m.replacement === 'false').length, 1);
      assert.equal(full.filter(m => m.name === 'ConditionalExpression' && m.start === cmpAt).length, 0);
    }
  });
});
