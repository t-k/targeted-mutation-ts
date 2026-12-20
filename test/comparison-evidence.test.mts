import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { completeAnalysis } from '../src/analysis.mjs';
import { carryPriorSurvivors, priorKilledKeysForMutant, loadPriorSurvivorsFromReports } from '../src/baseline.mjs';

const rows = readFileSync(new URL('../verification/pict/comparison-evidence.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
const location = { file: 'limit.mjs', line: 1, start: 24, end: 26 };
const boundary = { id: 'boundary', rule: 'comparison-boundary/v1', location, edit: [24, 26],
  operator: '>=', original: '>=', replacement: '>', status: 'killed', evidence: 'prior-report' };
const shift = { id: 'shift', rule: 'comparison-threshold/v1', location, edit: [27, 29],
  operator: '>=', original: '10', replacement: '9', status: 'survived', evidence: 'reexecuted' };

for (const row of rows) {
  const [place, evidence, rule, kind] = row.split('\t');
  test(`carry comparison evidence: ${row.replaceAll('\t', ' ')}`, t => {
    const root = mkdtempSync(join(tmpdir(), 'tmt-boundary-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const source = 'export const f = n => n >= 10;\n';
    writeFileSync(join(root, location.file), source);
    const digest = createHash('sha256').update(source).digest('hex');
    const save = (name, data, changed = false) => {
      const path = join(root, name);
      writeFileSync(path, JSON.stringify({ evaluation: 'evaluated',
        sourceDigests: { [location.file]: changed ? 'different' : digest }, ...data }));
      return path;
    };
    const candidate = rule === 'Threshold' ? shift : { ...shift, rule: 'comparison-margin/v1', replacement: '(limit - 1)' };
    const sibling = { ...shift, id: 'sibling', rule: 'comparison-tighten/v1', replacement: '12' };
    const prior = save('unit.json', { mutants: [candidate, sibling], diagnostics: [
      { kind: kind === 'Input' ? 'INPUT GAP' : 'ASSERTION GAP', location, mutations: [candidate, sibling] },
    ] });
    const observed = { mutants: [{ ...boundary, ...(evidence !== 'None' ? { integerBoundaryPinned: true } : {}) }],
      diagnostics: [], evaluation: evidence === 'Partial' ? 'incomplete' : 'evaluated' };
    const integration = save('integration.json', observed, evidence === 'Changed');
    const reports = place === 'Before' ? [integration, prior] : place === 'After' ? [prior, integration] : [prior];
    const current = place === 'Current' ? observed : { mutants: [boundary], diagnostics: [], evaluation: 'evaluated' };
    const merged = carryPriorSurvivors(current as any, loadPriorSurvivorsFromReports(reports, { root }));
    const wanted = kind === 'Input' && evidence === 'Both' ? ['sibling'] : ['shift', 'sibling'];
    assert.deepEqual(merged.mutants.filter(m => m.status === 'survived').map(m => m.id), wanted);
    assert.deepEqual(merged.diagnostics.flatMap(g => g.mutations.map(m => m.id)), wanted);
    assert.deepEqual(merged.mutants.filter(m => m.status === 'killed').map(m => m.id), ['boundary']);
  });
}

test('only both adjacent integer outcomes pin the boundary before a reused kill', async () => {
  const operators = { '>=': [0, -1], '<': [0, -1], '>': [0, 1], '<=': [0, 1] };
  for (const [operator, [equal, neighbor]] of Object.entries(operators)) {
    for (const rhs of [10, -3, Number.MAX_SAFE_INTEGER - 2, Number.MIN_SAFE_INTEGER + 2]) {
      for (const varying of [false, true]) {
        for (const deltas of [[equal], [neighbor], [equal, -neighbor], [neighbor, equal], [equal, neighbor, -neighbor]]) {
          for (const incomplete of [false, true]) {
            const rows = deltas.map((delta, i) => {
              const right = varying && i % 2 ? 0 : rhs;
              return { operator, operands: [right + delta, right],
                result: ({ '<': delta < 0, '<=': delta <= 0, '>': delta > 0, '>=': delta >= 0 })[operator] };
            });
            const trial = { ...boundary, site: { ...boundary, operator }, observation: { complete: true, rows } };
            const report = await completeAnalysis({ options: {}, report: { mutants: [], diagnostics: [] },
              observationsIncomplete: incomplete, skips: new Set(), trials: [trial] }, () => boundary);
            const pinned = deltas.includes(equal) && deltas.includes(neighbor) && !incomplete;
            assert.equal(report.mutants[0].integerBoundaryPinned, pinned ? true : undefined, JSON.stringify({ operator, rows, incomplete }));
          }
        }
      }
    }
  }
});

test('boundary evidence requires a completed comparison trial and usable observations', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-closure-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const unit = join(root, 'unit.json');
  const integration = join(root, 'integration.json');
  writeFileSync(unit, JSON.stringify({ mutants: [shift], diagnostics: [{ kind: 'INPUT GAP', location, mutations: [shift] }] }));
  const yes = { ...boundary, integerBoundaryPinned: true };
  const final = { evaluation: 'evaluated', mutants: [boundary], diagnostics: [] };
  for (const [mutant, capabilities, remaining] of [
    [yes, { thresholdSynthesis: true }, 0],
    [{ ...yes, status: 'survived', evidence: 'reexecuted' }, {}, 0],
    [yes, { thresholdSynthesis: false }, 1],
    [{ ...yes, rule: 'comparison-tighten/v1' }, {}, 1],
    [{ ...yes, status: 'unreached' }, {}, 1],
    [{ ...yes, status: 'ignored' }, {}, 1],
    [null, {}, 1],
  ]) {
    writeFileSync(integration, JSON.stringify({ evaluation: 'evaluated', mutants: [mutant], capabilities }));
    const merged = carryPriorSurvivors(final as any, loadPriorSurvivorsFromReports([unit, integration]));
    assert.equal(merged.diagnostics.length, remaining);
    assert.equal(merged.mutants.length, 1 + (remaining as number));
  }
  const rows = [{ operands: [9, 10] }, { operands: [10, 10] }];
  for (const [rule, complete] of [[boundary.rule, false], [shift.rule, true]]) {
    const trial = { ...boundary, rule, site: boundary, observation: { complete, rows } };
    const result = await completeAnalysis({ options: {}, report: { mutants: [], diagnostics: [] },
      skips: new Set(), trials: [trial] }, () => boundary);
    assert.equal(result.mutants[0].integerBoundaryPinned, undefined);
  }
});

for (const row of readFileSync(new URL('../verification/pict/merged-comparison.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1)) {
  test('merged comparison ' + row.replaceAll('\t', ' '), t => {
    const [first, target, killed, evidence, digest] = row.split('\t');
    const root = mkdtempSync(join(tmpdir(), 'tmt-merged-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, location.file), 'source');
    const hash = createHash('sha256').update('source').digest('hex');
    const input = target === 'Margin' ? { ...shift, rule: 'comparison-margin/v1' } : shift;
    const asserted = target === 'Boundary' ? { ...boundary, status: 'survived', evidence: 'reexecuted' } : input;
    const save = (file, m, kind, extra, sha) => {
      const path = join(root, file);
      writeFileSync(path, JSON.stringify({ evaluation: 'evaluated', sourceDigests: { [location.file]: sha },
        mutants: [m, ...extra], diagnostics: [{ kind, location, mutations: [m] }] }));
      return path;
    };
    const unit = save('unit', input, 'INPUT GAP', [], hash);
    const pinned = { ...boundary, integerBoundaryPinned: true };
    const integration = save('integration', asserted, 'ASSERTION GAP', evidence === 'Prior' ? [pinned] : [], digest === 'Current' ? hash : 'changed');
    const reports = first === 'Unit' ? [unit, integration] : [integration, unit];
    const current = { evaluation: 'evaluated', diagnostics: [], mutants: [evidence === 'Current' ? pinned :
      target === 'Boundary' && killed === 'No' ? { ...boundary, status: 'unreached' } : boundary] };
    const killedKeys = new Set(killed === 'Yes' ? priorKilledKeysForMutant(asserted as any) : []);
    const merged = carryPriorSurvivors(current as any, loadPriorSurvivorsFromReports([...reports, ...reports], { root }), { killedKeys });
    const expected = digest === 'Current' ? killed === 'No' ? ['ASSERTION GAP'] : []
      : evidence === 'Current' || (target !== 'Boundary' && killed === 'Yes') ? [] : ['INPUT GAP'];
    assert.deepEqual(merged.diagnostics.map(g => g.kind), expected);
    assert.equal(merged.mutants.filter(m => m.status === 'survived').length, expected.length);
    if (expected[0] === 'ASSERTION GAP') assert.equal(merged.diagnostics[0].priorSurvived.source, integration);
  });
}
