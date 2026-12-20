import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadKilledMutantsFromReports, matchPriorKilled } from '../src/baseline.mjs';
import { checkpointKeyForTrial, checkpointRestoredSymbol, computeCampaignContextDetails, openCheckpoint } from '../src/checkpoint.mjs';
import { analyzeOperators, annotatePlaywrightSourceRewriteFallback, shiftTrials } from '../src/operator-analysis.mjs';
import { completeAnalysis } from '../src/analysis.mjs';
import { listCandidates } from '../src/shard.mjs';
import { renderMarkdown, renderText } from '../src/cli-output.mjs';

function makeTempProject(files) {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-w1-'));
  for (const [rel, content] of Object.entries<any>(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return dir;
}

describe('Wave 1-1: --skip-killed-from, fallback confirmation, and checkpoint isolation', () => {
  it('matches EqualityOperator (full expression original) against comparison-boundary/v1 (operator-only original)', () => {
    const dir = makeTempProject({
      'src/catalog.ts': 'export const ok = (a: number, b: number) => a < b;\n',
    });
    try {
      const digest = createHash('sha256').update(Buffer.from('export const ok = (a: number, b: number) => a < b;\n')).digest('hex');
      const priorPath = join(dir, 'unit.json');
      writeFileSync(priorPath, JSON.stringify({
        sourceDigests: { 'src/catalog.ts': digest },
        mutants: [{
          id: 'm1',
          location: { file: 'src/catalog.ts', line: 1, column: 47, start: 46, end: 47 },
          rule: 'comparison-boundary/v1',
          operator: '<',
          original: '<',
          edit: [46, 47],
          replacement: '<=',
          status: 'killed',
          tests: [{ id: 't1', file: 'test/catalog.test.ts', name: 'checks lt' }],
        }],
      }), 'utf8');
      const map = loadKilledMutantsFromReports([priorPath], { root: dir });
      assert.ok(map.size > 0);
      // Session-side EqualityOperator carries full expression as `original` and `operatorSwap: [46, '<=']`.
      const sessionMutant: any = {
        location: { file: 'src/catalog.ts', line: 1, column: 45, start: 44, end: 49 },
        mutatorName: 'EqualityOperator',
        original: 'a < b',
        edit: [44, 49],
        replacement: 'a <= b',
        operatorSwap: [46, '<='],
      };
      assert.ok(matchPriorKilled(map, sessionMutant), 'session EqualityOperator must match focused boundary prior kill');

      // Focused-side trial object without `original` (only `operator`) must also match.
      const focusedTrialCandidate: any = {
        location: { file: 'src/catalog.ts', line: 1, column: 47, start: 46, end: 47 },
        rule: 'comparison-boundary/v1',
        operator: '<',
        edit: [46, 47],
        replacement: '<=',
      };
      assert.ok(matchPriorKilled(map, focusedTrialCandidate), 'focused boundary trial must match prior kill');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires both prior and current source digests to match when root is provided', () => {
    const dir = makeTempProject({
      'src/a.js': 'export const f = x => x >= 10;\n',
    });
    try {
      const content = Buffer.from('export const f = x => x >= 10;\n');
      const digest = createHash('sha256').update(content).digest('hex');
      const mutant = {
        location: { file: 'src/a.js', line: 1, column: 25, start: 24, end: 26 },
        rule: 'comparison-boundary/v1',
        original: '>=',
        edit: [24, 26],
        replacement: '>',
        status: 'killed',
      };

      // 1. Missing prior digest -> rejected
      const missingPriorPath = join(dir, 'missing-prior.json');
      writeFileSync(missingPriorPath, JSON.stringify({ mutants: [mutant] }), 'utf8');
      assert.equal(loadKilledMutantsFromReports([missingPriorPath], { root: dir }).size, 0);

      // 2. Missing current file -> rejected
      const missingCurPath = join(dir, 'missing-cur.json');
      writeFileSync(missingCurPath, JSON.stringify({
        sourceDigests: { 'src/deleted.js': digest },
        mutants: [{ ...mutant, location: { ...mutant.location, file: 'src/deleted.js' } }],
      }), 'utf8');
      assert.equal(loadKilledMutantsFromReports([missingCurPath], { root: dir }).size, 0);

      // 3. Digest mismatch -> rejected
      const mismatchPath = join(dir, 'mismatch.json');
      writeFileSync(mismatchPath, JSON.stringify({
        sourceDigests: { 'src/a.js': '0'.repeat(64) },
        mutants: [mutant],
      }), 'utf8');
      assert.equal(loadKilledMutantsFromReports([mismatchPath], { root: dir }).size, 0);

      // 4. Both present and matching -> accepted
      const matchPath = join(dir, 'match.json');
      writeFileSync(matchPath, JSON.stringify({
        sourceDigests: { 'src/a.js': digest },
        mutants: [mutant],
      }), 'utf8');
      assert.ok(loadKilledMutantsFromReports([matchPath], { root: dir }).size > 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('filters prior-killed and checkpointed threshold shifts out of shiftTrials except under audit modes', () => {
    const dir = makeTempProject({ 'src/refund.js': 'export const ok = h => h >= 24;\n' });
    try {
      const srcBuf = Buffer.from('export const ok = h => h >= 24;\n');
      const digest = createHash('sha256').update(srcBuf).digest('hex');
      const priorPath = join(dir, 'prior.json');
      writeFileSync(priorPath, JSON.stringify({
        sourceDigests: { 'src/refund.js': digest },
        mutants: [{
          location: { file: 'src/refund.js', line: 1, column: 26, start: 25, end: 27 },
          rule: 'comparison-threshold/v1',
          original: '24',
          edit: [28, 30],
          replacement: '23',
          status: 'killed',
        }],
      }), 'utf8');
      const skipKilledMap = loadKilledMutantsFromReports([priorPath], { root: dir });
      const trial = {
        site: { location: { file: 'src/refund.js', line: 1, column: 26, start: 25, end: 27 }, rule: 'comparison-boundary/v1', operator: '>=', edit: [25, 27] },
        rule: 'comparison-threshold/v1',
        edit: [28, 30],
        replacement: '23',
        adjustment: -1,
      };
      const subjects = [{ file: 'src/refund.js', input: srcBuf }];

      // Normal run: prior-killed threshold is filtered out before submitting to session.
      const filtered = shiftTrials({ trials: [trial as any], subjects, options: { skipKilledMap } });
      assert.equal(filtered.length, 0);

      // With --audit-ignores on an ignored trial: must NOT be filtered out by prior/checkpoint.
      const auditedIgnore = shiftTrials({
        trials: [{ ...trial, ignored: 'reason' } as any],
        subjects,
        options: { skipKilledMap, 'audit-ignores': true },
      });
      assert.equal(auditedIgnore.length, 1);

      // With --audit: must NOT be filtered out by prior/checkpoint.
      const auditedReplay = shiftTrials({
        trials: [trial as any],
        subjects,
        options: { skipKilledMap, audit: true },
      });
      assert.equal(auditedReplay.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not let prior-report or checkpoint-restored kills confirm other unconfirmed survivors in the same file', () => {
    const baseMutantA: any = {
      id: 'a',
      site: 'a',
      location: { file: 'src/catalog.ts', line: 19, column: 10 },
      status: 'killed',
      evidence: 'prior-report',
    };
    const baseMutantB: any = {
      id: 'b',
      site: 'b',
      location: { file: 'src/catalog.ts', line: 50, column: 10 },
      status: 'survived',
      evidence: 'reexecuted',
    };

    // Case 1: A is prior-report kill, B is unconfirmed survivor -> A stays killed, B becomes unevaluated, incomplete.
    const r1 = annotatePlaywrightSourceRewriteFallback({
      evaluation: 'evaluated',
      mutants: [baseMutantA, baseMutantB],
      diagnostics: [{ site: 'b', kind: 'SURVIVED' }],
    }, 'no-runtime-switch-observations');
    assert.equal(r1.evaluation, 'incomplete');
    assert.equal(r1.mutants[0].status, 'killed');
    assert.equal(r1.mutants[0].evidence, 'prior-report');
    assert.equal(r1.mutants[1].status, 'unevaluated');
    assert.equal(r1.diagnostics.length, 0);

    // Case 2: A is restored from checkpoint (with original evidence: 'reexecuted'), B is unconfirmed survivor -> B still unevaluated!
    const ckptMutantA: any = {
      id: 'a',
      site: 'a',
      location: { file: 'src/catalog.ts', line: 19, column: 10 },
      status: 'killed',
      evidence: 'reexecuted',
      [checkpointRestoredSymbol]: true,
    };
    const r2 = annotatePlaywrightSourceRewriteFallback({
      evaluation: 'evaluated',
      mutants: [ckptMutantA, baseMutantB],
      diagnostics: [{ site: 'b', kind: 'SURVIVED' }],
    }, 'no-runtime-switch-observations');
    assert.equal(r2.evaluation, 'incomplete');
    assert.equal(r2.mutants[0].status, 'killed');
    assert.equal(r2.mutants[1].status, 'unevaluated');

    // Case 3: Only unimported src/catalog.ts:19 (prior-report kill) selected -> stays evaluated, exit 0 eligible!
    const r3 = annotatePlaywrightSourceRewriteFallback({
      evaluation: 'evaluated',
      mutants: [baseMutantA],
      diagnostics: [],
    }, 'no-runtime-switch-observations');
    assert.equal(r3.evaluation, 'evaluated');
    assert.equal(r3.mutants[0].status, 'killed');
    assert.equal(r3.mutants[0].evidence, 'prior-report');
  });

  it('includes Playwright --project in checkpoint campaign context so different projects do not reuse cached outcomes', () => {
    const targets = [{ file: 'src/app.ts', input: Buffer.from('export const x = 1;\n') }];
    const c1 = computeCampaignContextDetails(targets, { runner: 'playwright', project: ['chromium'] });
    const c2 = computeCampaignContextDetails(targets, { runner: 'playwright', project: ['firefox'] });
    assert.notEqual(c1.optionsHash, c2.optionsHash);
    assert.notEqual(c1.context, c2.context);
  });

  it('prefers prior-report kill over --deterministic predicted survival in completeAnalysis', async () => {
    const dir = makeTempProject({ 'src/a.js': 'export const f = x => x >= 10;\n' });
    try {
      const srcBuf = Buffer.from('export const f = x => x >= 10;\n');
      const digest = createHash('sha256').update(srcBuf).digest('hex');
      const priorPath = join(dir, 'prior.json');
      writeFileSync(priorPath, JSON.stringify({
        sourceDigests: { 'src/a.js': digest },
        mutants: [{
          location: { file: 'src/a.js', line: 1, column: 25, start: 24, end: 26 },
          rule: 'comparison-boundary/v1',
          original: '>=',
          edit: [24, 26],
          replacement: '>',
          status: 'killed',
        }],
      }), 'utf8');
      const skipKilledMap = loadKilledMutantsFromReports([priorPath], { root: dir });
      const trial = {
        site: { id: 's1', location: { file: 'src/a.js', line: 1, column: 25, start: 24, end: 26 }, rule: 'comparison-boundary/v1', operator: '>=', edit: [24, 26], replacement: '>' },
        rule: 'comparison-boundary/v1',
        edit: [24, 26],
        replacement: '>',
        observation: { rows: [], observed: new Map(), complete: true, loaded: true, tests: new Map() },
      };
      const out = await completeAnalysis({
        root: dir,
        report: { mutants: [], diagnostics: [], instrumented: { status: 'passed', stable: true } },
        options: { deterministic: true, skipKilledMap },
        attempt: () => { throw new Error('must not execute'); },
        baseline: { status: 'passed', tests: [] },
        traced: null,
        trace: [],
        trials: [trial as any],
        skips: new Set([0]), // predicted by --deterministic
        subjects: [{ file: 'src/a.js', input: srcBuf }],
      });
      assert.equal(out.mutants[0].status, 'killed');
      assert.equal(out.mutants[0].evidence, 'prior-report');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reproduces unimported catalog.ts:19 with prior Vitest report: preview and run both skip 1 with 0 trials and evaluated status', async () => {
    const srcContent = [
      ...Array.from({ length: 18 }, (_, i) => `// line ${i + 1}`),
      'export const hasSpace = (count: number, max: number) => count < max;',
      '',
    ].join('\n');
    const dir = makeTempProject({ 'src/catalog.ts': srcContent });
    try {
      const digest = createHash('sha256').update(Buffer.from(srcContent)).digest('hex');
      const listedBefore = listCandidates(dir, ['src/catalog.ts'], { runner: 'playwright', lines: ['src/catalog.ts:19'] });
      assert.equal(listedBefore.mutants.length, 1);
      const targetMutant = listedBefore.mutants[0];
      const priorPath = join(dir, 'wide-unit.json');
      writeFileSync(priorPath, JSON.stringify({
        sourceDigests: { 'src/catalog.ts': digest },
        mutants: [{ ...targetMutant, status: 'killed', tests: [{ id: 'u1', file: 'test/catalog.test.ts', name: 'checks space' }] }],
      }), 'utf8');
      const skipKilledMap = loadKilledMutantsFromReports([priorPath], { root: dir });

      // Preview (--list) reports 1 priorKilled skipped, 0 remaining.
      const listed = listCandidates(dir, ['src/catalog.ts'], { runner: 'playwright', lines: ['src/catalog.ts:19'], skipKilledMap });
      assert.equal(listed.mutants.length, 1);
      assert.equal(listed.mutants[0].priorKilled, true);

      // Execution falling back from unimported browser session (`no-runtime-switch-observations`)
      // executes 0 trials and completes with evaluation: 'evaluated' and evidence: 'prior-report'.
      const report = await analyzeOperators(dir, ['src/catalog.ts'], {
        runner: 'playwright',
        lines: ['src/catalog.ts:19'],
        skipKilledMap,
      }, {
        analyzePlaywrightSession: async () => ({
          schemaVersion: 1,
          runner: 'playwright',
          mutators: 'targeted',
          extraction: [],
          mutants: [],
          diagnostics: [],
          evaluation: 'unsupported_session',
          unsupportedReason: 'no-runtime-switch-observations',
        }),
        analyze: (await import('../src/analysis.mjs')).analyze,
        analyzeNodeAsync: (await import('../src/analysis.mjs')).analyzeNodeAsync,
        prepareAnalysis: (await import('../src/analysis.mjs')).prepareAnalysis,
        prepareAnalysisFromTrace: (await import('../src/analysis.mjs')).prepareAnalysisFromTrace,
        completeAnalysis,
        analyzeConventional: (await import('../src/conventional.mjs')).analyzeConventional as any,
      });
      assert.equal(report.evaluation, 'evaluated');
      assert.equal(report.mutants.length, 1);
      assert.equal(report.mutants[0].status, 'killed');
      assert.equal(report.mutants[0].evidence, 'prior-report');
      assert.equal(report.baseline?.status, 'skipped');
      assert.equal(report.diagnostics.length, 0);
      // Gate semantics: normal run exits 0; --require-exercised counts only non-prior-report exercised (0 -> exit 1).
      const exercisedInThisRun = report.mutants.filter(m => ['killed', 'survived'].includes(m.status) && m.evidence !== 'prior-report').length;
      assert.equal(exercisedInThisRun, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('surfaces explicit capability note when --runner node runs without operand recording', () => {
    const report = {
      schemaVersion: 1,
      runner: 'node',
      mutators: 'targeted',
      evaluation: 'evaluated',
      baseline: { status: 'passed', tests: 2 },
      capabilities: { operandRecording: false, thresholdSynthesis: false, reachability: false },
      mutants: [{ id: 'm1', location: { file: 'src/refund.js', line: 2, column: 16 }, rule: 'comparison-boundary/v1', status: 'killed', replacement: '>' }],
      diagnostics: [],
    };
    const text = renderText(report);
    const md = renderMarkdown(report);
    assert.match(text, /--runner node ran without operand recording/);
    assert.match(md, /--runner node` ran without operand recording/);
  });
});
