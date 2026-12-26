import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { applyBaseline, findingId, serializeBaseline } from '../src/baseline.mjs';

const rows = readFileSync(new URL('../verification/pict/legacy-comparison-migration.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
const gap = (expression, line = 1) => ({
  kind: 'INPUT GAP', rule: 'comparison-boundary/v1', location: { file: 'src/a.mjs', line },
  comparison: { expression }, mutations: [{ rule: 'comparison-boundary/v1', original: '>', replacement: '>=' }],
});
const legacyId = (item, ordinal) => findingId({ ...item, comparison: undefined, mutations: [{ original: item.mutations[0].original }] }, ordinal);
const baseline = (entries): any => ({
  entries, ids: new Set(entries.map(e => e.id)), reasons: new Map(entries.map(e => [e.id, e.reason])),
});

for (const row of rows) {
  const [ordinal, identity, metadata] = row.split('\t');
  test(`baseline comparison migration: ${ordinal} / ${identity} / ${metadata}`, () => {
    const diagnostic = gap('x > 0');
    const [entry] = serializeBaseline([diagnostic]).findings;
    const current = entry.id;
    entry.id = identity === 'Legacy' ? legacyId(diagnostic, +ordinal)
      : identity === 'Current' ? findingId(diagnostic, +ordinal) : 'tmt-unknown';
    entry.reason = 'deliberate';
    if (metadata === 'Expression') entry.comparison = 'y > 0';
    if (metadata === 'Replacement') entry.replacement = '<';
    const old = baseline([entry]);
    const matched = metadata === 'Same' && (identity === 'Legacy' || entry.id === current);
    const result = applyBaseline({ diagnostics: [diagnostic] }, old);
    assert.equal(result.suppressed.baseline, Number(matched));
    assert.equal(result.diagnostics.length, Number(!matched));
    assert.equal((result.suppressed as any).migrated?.length ?? 0, Number(matched && identity === 'Legacy'));
    const [written] = serializeBaseline([diagnostic], old.reasons, old.entries).findings;
    assert.equal(written.id, current);
    // A current reason is keyed directly by its ID. Historical migration additionally checks the stored metadata.
    assert.equal(written.reason, matched || entry.id === current ? 'deliberate' : '');
  });
}

test('old reasons are consumed once in baseline order even when comparisons move', () => {
  const input = [gap('x > 0'), gap('y > 0'), gap('x > 0')];
  const entries = serializeBaseline(input).findings.map((entry, index) => ({
    ...entry, id: legacyId(input[index], 100 + index), reason: String(index),
  }));
  const old = baseline(entries);
  const next = [gap('new > 0'), gap('x > 0'), gap('x > 0'), gap('x > 0'), gap('y > 0')];
  const written = serializeBaseline(next, old.reasons, entries).findings;
  assert.deepEqual(written.map(e => e.reason), ['', '0', '2', '', '1']);
  const result = applyBaseline({ diagnostics: next }, old);
  assert.deepEqual(result.diagnostics.map(d => d.comparison.expression), ['new > 0', 'x > 0']);
  assert.equal(result.suppressed.baseline, 3);
});

test('historical fallback does not scan every other entry per comparison', () => {
  const input = Array.from({ length: 300 }, (_, i) => gap('value' + i + ' > 0', i + 1));
  let reads = 0;
  const entries = serializeBaseline(input).findings.map((entry, i) => ({
    ...entry, id: legacyId(input[i], i), reason: String(i),
    get comparison() { reads++; return entry.comparison; },
  }));
  const old = baseline(entries);
  const reversed = input.toReversed();
  const written = serializeBaseline(reversed, old.reasons, entries).findings;
  assert.deepEqual(written.map(e => e.reason), entries.toReversed().map(e => e.reason));
  const result = applyBaseline({ diagnostics: reversed }, old);
  assert.equal(result.suppressed.baseline, input.length);
  assert.ok(reads < input.length * 50, `read comparison metadata ${reads} times`);
});

test('non-comparison lookups index distinct replacements in one file', () => {
  const input = Array.from({ length: 300 }, (_, i) => ({
    kind: 'INPUT GAP', rule: 'ignored-operand/v1', location: { file: 'a.ts' }, expression: 'a && b', replacement: String(i),
  }));
  let reads = 0;
  const entries = serializeBaseline(input).findings.map((entry, i) => ({
    ...entry, id: findingId({ ...input[i], replacement: undefined }, i), reason: String(i),
    get replacement() { reads++; return entry.replacement; },
  }));
  const old = baseline(entries);
  const reversed = input.toReversed();
  assert.equal(applyBaseline({ diagnostics: reversed }, old).suppressed.baseline, input.length);
  assert.deepEqual(serializeBaseline(reversed, old.reasons, entries).findings.map(e => e.reason), reversed.map(d => d.replacement));
  assert.ok(reads < input.length * 50, String(reads));
});
