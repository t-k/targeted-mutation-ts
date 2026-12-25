import { runInNewContext } from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { mkdtempSync, symlinkSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { completeAnalysis, prepareAnalysis, prepareAnalysisFromTrace } from '../src/analysis.mjs';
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
    assert.equal(runtimeComparisonKeys.length, layout === 'solo' ? 1 : 2);
    // Simulate a runner that missed the first switch to retain source fallback coverage.
    runtimeComparisonKeys.shift();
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

for (const [expected, n, below, exit] of [['survived', 6, true, 2], ['killed', 5, true, 0], ['killed', 5, false, 2]] as const) {
  test(`Node mixed as const comparison: ${expected}, below=${below}`, t => {
    const root = project(t);
    writeFileSync(join(root, 'package.json'), '{"type":"module"}');
    writeFileSync(join(root, 'a.ts'), 'export const f = (n: number) => ({ ok: n >= 5 } as const);\nexport const g = (n: number) => n < 3;');
    writeFileSync(join(root, 'a.test.mjs'), `import test from 'node:test';
import assert from 'node:assert/strict';
import { f, g } from './a.ts';
test('check', () => { assert.ok(f(${n}).ok); ${below ? 'assert.equal(f(4).ok, false);' : ''} assert.ok(g(2)); assert.equal(g(3), false); });`);
    const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));
    const run = spawnSync(process.execPath, [cli, 'analyze', '.', 'a.ts', '--runner', 'node', '--test', 'a.test.mjs', '--format', 'json', '--fail-on-gaps'], { cwd: root, encoding: 'utf8', timeout: 90_000 });
    assert.equal(run.status, exit, run.stderr + run.stdout);
    const report = JSON.parse(run.stdout);
    assert.equal(report.mutants.find(m => m.location.line === 1 && m.rule === 'comparison-boundary/v1').status, expected);
    assert.equal(report.mutants.find(m => m.location.line === 2).status, 'killed');
    if (n === 5) assert.equal(report.mutants.find(m => m.rule === 'comparison-threshold/v1' && m.location.line === 1)?.status, below ? undefined : 'survived');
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
  assert.equal(report.evaluation, 'evaluated');
  assert.equal(mutant.status, 'unevaluated');
  assert.equal(mutant.statusReason, 'Source file was not loaded by the baseline tests');
});

test('a source survivor without load evidence cannot pass an empty gate', async t => {
  const root = project(t);
  writeFileSync(join(root, 'a.ts'), 'export const f = (n: number) => n >= 5;');
  const prepared = prepareAnalysisFromTrace(root, ['a.ts'], { runner: 'playwright' }, {
    baseline: { status: 'passed', tests: [{ id: '1', status: 'passed' }] }, trace: [],
  });
  prepared.attempt = async () => ({ status: 'passed', tests: [{ id: '1', status: 'passed' }] });
  const report = await completeAnalysis(prepared);
  const [edit] = report.mutants;
  assert.deepEqual([edit.status, edit.sourceVerdict], ['unevaluated', 'survived']);
  assert.equal(report.evaluation, 'incomplete');
  assert.match(edit.statusReason, /survived.*source-rewrite.*unevaluated/i);
  const decision = evaluateAnalyzeGate({
    list: false, interruptedSignal: null, hasAnalysisError: false, requireExercised: false,
    ignoreLikelyEquivalent: false, mutantCount: 1, exercisedCount: 0, hasReachability: true,
    statusBreakdown: '', failOnGaps: true, gateGapCount: countGateGaps(report.diagnostics), evaluation: report.evaluation,
  });
  assert.deepEqual([decision.gate.gapCount, decision.exitCode], [0, 3]);
});

for (const wrapper of ['VALUE as const', 'VALUE as T', '<T>VALUE', '(VALUE as const) as T']) {
  test(`targeted switches in ${wrapper}`, () => {
    const value = '[a + b, a === b, a >= b, Math.max(a, b)]';
    const source = (expr: string) => `type T = readonly [number, boolean, boolean, number];
      function f(a: number, b: number) { return ${expr}; }`;
    const input = source(wrapper.replace('VALUE', value));
    const render = (code: string, full = false) => renderBuiltinSwitches(Buffer.from(code), 'a.ts', () => true, {
      targeted: true, shifts: true, recordComparisons: true, keep: full ? () => true : targetedOrBoundary,
    });
    const names = code => render(code).mutants.map(m => m.mutatorName);
    assert.deepEqual(names(input), names(source(value)));
    if (!wrapper.startsWith('<')) assert.ok(!renderBuiltinSwitches(Buffer.from(input), 'a.ts').mutants.some(m => m.original === 'a + b'));
    for (const full of [false, true]) {
      const { output, mutants } = render(input, full);
      assert.ok(mutants.some(m => m.parametric));
      const js = ts.transpile(output, { target: ts.ScriptTarget.ES2022 });
      const run = id => Array.from(runInNewContext(js + '\nf(5, 2);', { __stryker__: { activeMutant: id } }));
      assert.deepEqual(run(undefined), [7, false, true, 5]);
      for (const [rule, form, index, expected] of [['arithmetic-swap/v1', '-', 0, 3], ['equality-constant/v1', 'true', 1, true], ['extreme-swap/v1', 'min', 3, 2]] as const) {
        const edit = mutants.find(m => m.mutatorName === rule && m.targeted?.form === form);
        assert.ok(edit, rule);
        assert.equal(run(edit.id)[index], expected);
      }
    }
  });
}

test('assertion types never contribute edits', () => {
  for (const code of ['(a + b) as { [c + d]: true }', '<{ [c + d]: true }>(a + b)']) {
    const { mutants } = renderBuiltinSwitches('const x = ' + code, 'a.ts', () => true, { targeted: true });
    assert.ok(mutants.length > 0);
    assert.ok(mutants.every(m => m.original === 'a + b'));
  }
});

test('const assertions remain valid TypeScript even when probing a whole spread literal', () => {
  const code = `export function f(a: number, b: number) {
    const tuple = [a + b, a === b, a >= b, Math.max(a, b)] as const;
    const copy = <const>[...tuple];
    return [copy, ([...tuple]) as const, <const>{ ...{a, b} }] as const;
  }`;
  const { output, mutants } = renderBuiltinSwitches(code, 'a.ts', () => true, { targeted: true, shifts: true, recordComparisons: true });
  assert.ok(mutants.some(m => m.targeted?.operator === 'copyArray'));
  const options = { target: ts.ScriptTarget.ESNext, types: [], skipLibCheck: true };
  const host = ts.createCompilerHost(options);
  const read = host.readFile;
  host.readFile = file => file === 'a.ts' ? output : read(file);
  const program = ts.createProgram(['a.ts'], options, host);
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map(d => d.messageText), []);
});

for (const input of [
  'g(x as any, a + b);',
  'throw new Error(x as any, a + 1);',
  '<T>(a + b)',
  '<T>g("x", a > b, true)',
  '<T>((a: any) => { g(a); return a ? 1 : 2; })',
  '<T>[1, 2]',
]) test(`full preserves standard mutations for ${input}`, () => {
  const standard = renderBuiltinSwitches(input, 'a.ts').mutants;
  const full = renderBuiltinSwitches(input, 'a.ts', () => true, { targeted: true, shifts: true }).mutants;
  assert.ok(standard.length);
  for (const m of standard) {
    assert.ok(full.some(f => f.mutatorName === m.mutatorName && f.replacement === m.replacement &&
      f.edit[0] === m.edit[0] && f.edit[1] === m.edit[1]), JSON.stringify(m));
  }
});

for (const failed of [true, false]) test(`Vitest survivor with ${failed ? 'failed recording' : 'unloaded file'}`, async t => {
  const root = project(t);
  symlinkSync(fileURLToPath(new URL('../../', import.meta.resolve('vitest'))), join(root, 'node_modules'), 'junction');
  writeFileSync(join(root, 'a.ts'), 'export const f = (n: number) => n >= 5;');
  writeFileSync(join(root, 'b.ts'), 'export const g = (n: number) => n < 3;');
  writeFileSync(join(root, 'a.test.ts'), `import './b';
    import { test, expect } from 'vitest';
    import { readFileSync } from 'node:fs';
    test('check', () => {
      if (${failed}) expect(readFileSync('a.ts', 'utf8')).not.toContain('__tmt');
    });`);
  const prepared = await prepareAnalysis(root, ['a.ts', 'b.ts'], { runner: 'vitest' });
  assert.equal(prepared.trace === null, failed, JSON.stringify(prepared.report));
  assert.ok(prepared.unloadedFiles instanceof Set);
  assert.equal(prepared.unloadedFiles.has('a.ts'), !failed);
  assert.ok(!prepared.unloadedFiles.has('b.ts'));
  const statusReason = failed ? 'Source file was not loaded by the baseline tests' : 'custom reason';
  const report = await completeAnalysis(prepared, (trial: { site: { location: { file: string } } }) => trial.site.location.file === 'a.ts' ? { status: 'survived', statusReason } : { status: 'killed' });
  const [edit] = report.mutants;
  assert.deepEqual([edit.status, edit.sourceVerdict, edit.statusReason], ['unevaluated', 'survived', statusReason]);
  assert.equal(report.evaluation, failed ? 'incomplete' : 'evaluated');
  const decision = evaluateAnalyzeGate({
    list: false, interruptedSignal: null, hasAnalysisError: false, requireExercised: false,
    ignoreLikelyEquivalent: false, mutantCount: 1, exercisedCount: 0, hasReachability: true,
    statusBreakdown: '', failOnGaps: true, gateGapCount: countGateGaps(report.diagnostics), evaluation: report.evaluation,
  });
  assert.equal(decision.exitCode, failed ? 3 : 0);
});
