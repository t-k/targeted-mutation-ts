import { renderText } from '../src/cli-output.mjs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { applyBaseline, parseBaselineWithReasons, serializeBaseline, writeBaseline } from '../src/baseline.mjs';
import { evaluateAnalyzeGate } from '../src/cli-gate.mjs';

const edit = {
  kind: 'SURVIVED',
  location: { file: 'a.ts', line: 1, column: 3 },
  rule: 'comparison-boundary/v1',
  expression: '>=',
  comparison: { expression: 'x >= 1' },
  mutations: [{ replacement: '>' }],
};

function recorded(...diagnostics: typeof edit[]) {
  return parseBaselineWithReasons(JSON.stringify(serializeBaseline(diagnostics)));
}

for (const kind of ['INPUT GAP', 'ASSERTION GAP']) {
  const gap = { ...edit, kind };
  for (const [from, to] of [[gap, edit], [edit, gap]]) {
    for (const scope of ['full', 'unique', 'repeated']) {
      test(`baseline from ${from.kind} to ${to.kind} in ${scope} scope`, () => {
        const baseline = recorded(from);
        const result = applyBaseline({ diagnostics: [to] }, baseline, {
          partialScope: scope !== 'full',
          readSource: () => scope === 'unique' ? 'x >= 1' : 'x >= 1\nx >= 1',
        });
        const ambiguous = scope === 'repeated';
        assert.deepEqual(result.suppressed?.ids, ambiguous ? [] : [...baseline.ids]);
        assert.equal(evaluateAnalyzeGate({
          list: false, interruptedSignal: null, hasAnalysisError: false, failOnGaps: true,
          requireExercised: false, ignoreLikelyEquivalent: false, gateGapCount: result.diagnostics!.length,
          mutantCount: 1, exercisedCount: 1, hasReachability: true, statusBreakdown: '',
        }).exitCode, ambiguous ? 2 : 0);
      });
    }
  }
}

test('cross-kind suppression requires the same edit and occurrence', () => {
  const gap = { ...edit, kind: 'INPUT GAP' };
  const baseline = recorded(gap);
  for (const change of [
    { rule: 'other' }, { expression: '<=' }, { location: { file: 'b.ts' } },
    { comparison: { expression: 'y >= 1' } }, { mutations: [{ replacement: '<' }] },
    { kind: 'UNTESTED CHANGE' },
  ]) {
    assert.equal(applyBaseline({ diagnostics: [{ ...edit, ...change }] }, baseline).diagnostics?.length, 1);
  }
  const second = { ...edit, location: { ...edit.location, line: 2 } };
  const both = recorded(edit, second);
  both.ids.delete(both.entries[0].id);
  both.entries.shift();
  const result = applyBaseline({ diagnostics: [gap, { ...second, kind: gap.kind }] }, both);
  assert.deepEqual(result.diagnostics?.map(d => d.location?.line), [1]);
  const mixed = [gap, { ...gap, kind: 'ASSERTION GAP' }];
  assert.equal(applyBaseline({ diagnostics: mixed }, recorded(edit)).diagnostics?.length, 1);
  assert.equal(applyBaseline({ diagnostics: [edit] }, recorded({ ...gap, kind: 'UNTESTED CHANGE' })).diagnostics?.length, 1);
});

const at = (line: number, kind: string) => ({ ...edit, kind, location: { ...edit.location, line } });
const input = at(1, 'INPUT GAP');
const assertion = at(1, 'ASSERTION GAP');

test('reserve direct matches and pair mixed classifications by site', () => {
  const known = at(5, 'INPUT GAP');
  const remaining = (baseline, ...diagnostics) => applyBaseline({ diagnostics }, baseline).diagnostics.map(d => d.location.line);
  assert.deepEqual(remaining(recorded(known), edit, known), [1]);
  assert.deepEqual(remaining(recorded(input), assertion, at(2, 'SURVIVED')), [2]);
  assert.deepEqual(remaining(recorded(input), at(2, 'SURVIVED'), assertion), [2]);
  assert.deepEqual(remaining(recorded(edit, at(2, 'SURVIVED')), input, at(2, 'ASSERTION GAP')), []);
  assert.deepEqual(remaining(recorded(edit, at(2, 'SURVIVED')), at(6, 'INPUT GAP'), at(7, 'ASSERTION GAP')), []);
  assert.deepEqual(remaining(recorded(input, edit), input, at(2, 'SURVIVED')), [2]);
  assert.deepEqual(remaining(recorded(input, edit), at(2, 'SURVIVED'), input), [2]);
  const withoutPositions = recorded(edit, at(2, 'SURVIVED'));
  for (const entry of withoutPositions.entries) delete entry.column;
  assert.deepEqual(remaining(withoutPositions, input, at(2, 'ASSERTION GAP')), []);
});

test('partial audit writes replace the previous classification and retain its reason', t => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-write-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'baseline.json');
  const old = serializeBaseline([input, at(2, 'ASSERTION GAP')]);
  old.findings[0].reason = 'accepted';
  writeFileSync(path, JSON.stringify(old));
  for (const item of [edit, input]) {
    const { findings } = writeBaseline(path, [item], { partialInFile: true });
    assert.deepEqual(findings.map(f => [f.line, f.kind, f.reason]), [[2, 'ASSERTION GAP', ''], [1, item.kind, 'accepted']]);
  }
  const moved = writeBaseline(path, [at(5, 'SURVIVED')]);
  assert.equal(moved.findings[0].reason, 'accepted');
});

const other = { ...edit, comparison: { expression: 'y >= 1' } };

test('partial audit writes keep unrelated comparisons at the same position and isolate reasons', t => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-write-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'baseline.json');
  const old = serializeBaseline([input]);
  old.findings[0].reason = 'accepted';
  writeFileSync(path, JSON.stringify(old));
  const updated = writeBaseline(path, [other], { partialInFile: true });
  assert.deepEqual(updated.findings.map(f => [f.id, f.reason]), [
    [old.findings[0].id, 'accepted'], [recorded(other).entries[0].id, ''],
  ]);
  const baseline = parseBaselineWithReasons(JSON.stringify(updated));
  assert.deepEqual(applyBaseline({ diagnostics: [other, at(2, 'INPUT GAP')] }, baseline).diagnostics, []);
});

test('unrelated comparisons at the same position retain independent direct and moved matches', () => {
  for (const baseline of [recorded(input, other), recorded(other, input)]) {
    for (const kind of ['INPUT GAP', 'ASSERTION GAP']) {
      const result = applyBaseline({ diagnostics: [other, at(2, kind)] }, baseline);
      assert.deepEqual(result.suppressed?.ids, [recorded(other).entries[0].id, recorded(input).entries[0].id]);
      assert.deepEqual(result.diagnostics, []);
    }
  }
});

for (const runner of ['node', 'vitest']) {
  test(`${runner} comparison diagnostics match audit survivors in both directions`, t => {
    const dir = mkdtempSync(join(tmpdir(), 'audit-comparison-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(dir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    writeFileSync(join(dir, 'limit.mjs'), 'export const eligible = n => n >= 10;\n');
    function analyze(value: number | null, ...flags: string[]) {
      writeFileSync(join(dir, 'limit.test.mjs'), [
        runner === 'node' ? "import test from 'node:test';" : "import { test } from 'vitest';",
        "import { eligible } from './limit.mjs';",
        `test('exercise', () => { eligible(${value}); });`,
      ].join('\n'));
      const result = spawnSync(process.execPath, [
        fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url)), 'analyze', 'limit.mjs',
        '--runner', runner, '--test', 'limit.test.mjs', '--format', 'json', ...flags,
      ], { cwd: dir, encoding: 'utf8', timeout: 120_000 });
      assert.ok(result.status === 0 || result.status === 2, result.stderr + result.stdout);
      if (flags.includes('--audit')) {
        const report = JSON.parse(result.stdout);
        assert.match(result.stderr, /Audit.*source-rewrite.*time/);
        assert.equal(report.audit.reexecuted, report.mutants.length);
        assert.match(renderText(report), /Audit: .*reexecuted/);
      }
      return JSON.parse(result.stdout).diagnostics.find(d => d.mutations[0].rule === edit.rule);
    }
    const survivor = analyze(null, '--audit', '--progress');
    assert.equal(survivor?.kind, 'SURVIVED');
    assert.equal(survivor.comparison, undefined);
    for (const [value, kind] of [[5, 'INPUT GAP'], [10, 'ASSERTION GAP']] as const) {
      const gap = analyze(value);
      assert.equal(gap?.kind, kind);
      assert.ok(gap.comparison);
      for (const [from, to] of [[gap, survivor], [survivor, gap]]) {
        assert.deepEqual(applyBaseline({ diagnostics: [to] }, recorded(from)).diagnostics, []);
      }
    }
  });
}
