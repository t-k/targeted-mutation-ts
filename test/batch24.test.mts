import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { completeAnalysis, prepareAnalysisFromTrace } from '../src/analysis.mjs';
import { renderBuiltinSwitches, targetedOrBoundary } from '../src/builtin-switches.mjs';
import { rewrite } from '../src/probe.mjs';
import { evaluateAnalyzeGate } from '../src/cli-gate.mjs';
import { countGateGaps } from '../src/cli-output.mjs';
import { renderExplain } from '../src/explain.mjs';
import { summarizeByFunction } from '../src/function-summary.mjs';
import { selectScope } from '../src/scope.mjs';

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'tmt-b24-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

for (const cast of ['const', 'T']) for (const layout of ['solo', 'mixed', 'multi']) for (const expected of ['survived', 'killed']) {
  test(`Playwright rewrite under as ${cast}, ${layout}: ${expected}`, async t => {
    const root = project(t);
    const source = `type T = { ok: boolean }; export const f = (n: number) => ({ ok: n >= 5 } as ${cast});\n`;
    const other = 'export const g = (n: number) => n < 3;';
    const sibling = layout === 'multi' ? 'b.ts' : 'a.ts';
    writeFileSync(join(root, 'a.ts'), source + (layout === 'mixed' ? other : ''));
    if (layout === 'multi') writeFileSync(join(root, sibling), other);
    const run = status => ({ status, tests: [{ id: '1', name: 'check', file: 'a.spec.ts', status }] });
    const files = layout === 'multi' ? ['a.ts', sibling] : ['a.ts'];
    const runtimeComparisonKeys = files.flatMap(file => {
      const rendered = renderBuiltinSwitches(readFileSync(join(root, file)), file, () => true, {
        targeted: true, shifts: true, recordComparisons: true, keep: targetedOrBoundary,
      });
      return rendered.mutants.flatMap(({ parametric }) => parametric ? [`${parametric.file}:${parametric.at}`] : []);
    });
    assert.equal(runtimeComparisonKeys.length, layout === 'solo' ? 0 : 1);
    const prepared = prepareAnalysisFromTrace(root, files, { runner: 'playwright' }, {
      baseline: run('passed'),
      trace: layout === 'solo' ? [] : [{ loadedFiles: [sibling] }],
      runtimeComparisonKeys,
    });
    let edits = 0;
    prepared.attempt = async ({ trial }) => {
      if (!trial) return run('passed');
      edits++;
      assert.equal(trial.edit[0], source.indexOf('>='));
      const edited = rewrite(Buffer.from(source), trial.edit, trial.replacement);
      const module = await import('data:text/javascript,' + encodeURIComponent(ts.transpile(edited.toString(), { module: ts.ModuleKind.ESNext })));
      return run(module.f(expected === 'killed' ? 5 : 6).ok ? 'passed' : 'failed');
    };
    const report = await completeAnalysis(prepared, (trial: { site: { operator: string } }) => trial.site.operator === '<' ? { status: 'survived' } : undefined);
    assert.equal(edits, 1);
    assert.equal(report.mutants.find(m => m.location.line === 1 && m.location.file === 'a.ts').status, expected);
    if (layout !== 'solo') assert.equal(report.mutants.find(m => m.location.file === sibling && m.location.line === (layout === 'mixed' ? 2 : 1)).status, 'unreached');
    const decision = evaluateAnalyzeGate({
      list: false, interruptedSignal: null, hasAnalysisError: false, requireExercised: false,
      ignoreLikelyEquivalent: false, mutantCount: report.mutants.length, exercisedCount: 1,
      hasReachability: true, statusBreakdown: '', runner: report.runner,
      failOnGaps: true, gateGapCount: countGateGaps(report.diagnostics), evaluation: report.evaluation,
    });
    assert.equal(decision.gate.gapCount, expected === 'survived' ? 1 : 0);
    assert.equal(decision.exitCode, expected === 'survived' ? 2 : 0);
  });
}

test('middleware methods include their enclosing factory', t => {
  const root = project(t);
  writeFileSync(join(root, 'a.ts'), "export const hide = () => ({ name: 'hide',\n  fn() { return true; } });");
  const rows = summarizeByFunction({ mutants: [{ status: 'survived', location: { file: 'a.ts', line: 2 } }] }, root);
  assert.equal(rows[0].function, 'hide.fn');
});

test('explain labels low confidence tests as evaluating', () => {
  for (const confidence of ['low', 'high']) {
    const location = { file: 'a.ts', line: 1 };
    const out = renderExplain({ mutants: [{ id: 'm1', status: 'survived', location }],
      diagnostics: [{ site: 'm1', location, confidence, tests: ['check'] }] }, 'm1');
    assert.match(out, confidence === 'low' ? /Evaluating tests:/ : /Differing tests:/);
  }
});

test('comma-separated ranges suggest repeated flags while real filenames still work', t => {
  const root = project(t);
  for (const entry of ['a.ts:1,2', 'a.ts:1-2,3-4']) {
    assert.throws(() => selectScope(root, [], { lines: [entry] }), /repeat --lines/i);
  }
  const lines = ['a.ts:17,b.ts:45-46'];
  assert.throws(() => selectScope(root, [], { lines }), /repeat --lines/i);
  writeFileSync(join(root, 'a.ts:17,b.ts'), '\n'.repeat(46));
  assert.equal(selectScope(root, [], { lines })[0].file, 'a.ts:17,b.ts');
});

for (const [expected, n, exit] of [['survived', 6, 2], ['killed', 5, 0]] as const) {
  test(`Node mixed as const comparison: ${expected}`, t => {
    const root = project(t);
    writeFileSync(join(root, 'package.json'), '{"type":"module"}');
    writeFileSync(join(root, 'a.ts'), 'export const f = (n: number) => ({ ok: n >= 5 } as const);\nexport const g = (n: number) => n < 3;');
    writeFileSync(join(root, 'a.test.mjs'), `import test from 'node:test';
import assert from 'node:assert/strict';
import { f, g } from './a.ts';
test('check', () => { assert.ok(f(${n}).ok); assert.ok(g(2)); assert.equal(g(3), false); });`);
    const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));
    const run = spawnSync(process.execPath, [cli, 'analyze', '.', 'a.ts', '--runner', 'node', '--test', 'a.test.mjs', '--format', 'json', '--fail-on-gaps'], { cwd: root, encoding: 'utf8', timeout: 90_000 });
    assert.equal(run.status, exit, run.stderr + run.stdout);
    const report = JSON.parse(run.stdout);
    assert.equal(report.mutants.find(m => m.location.line === 1).status, expected);
    assert.equal(report.mutants.find(m => m.location.line === 2).status, 'killed');
  });
}

for (const sibling of ['n < 3', 'n + 3']) test(`unloaded file with ${sibling} keeps its uninstrumented comparison unevaluated`, async t => {
  const root = project(t);
  const source = `export const f = (n: number) => ({ ok: n >= 5 } as const);\nexport const g = (n: number) => ${sibling};`;
  writeFileSync(join(root, 'a.ts'), source);
  const prepared = prepareAnalysisFromTrace(root, ['a.ts'], { runner: 'playwright' }, {
    baseline: { status: 'passed', tests: [{ id: '1', status: 'passed' }] },
    trace: [],
    runtimeComparisonKeys: source.includes('<') ? [`a.ts:${source.indexOf('<')}`] : [],
    runtimeSwitchFiles: ['a.ts'],
  });
  const report = await completeAnalysis(prepared, () => ({ status: 'survived' }));
  const mutant = report.mutants.find(m => m.location.line === 1);
  assert.equal(mutant.status, 'unevaluated');
  assert.equal(mutant.statusReason, 'Source file was not loaded by the baseline tests');
});
