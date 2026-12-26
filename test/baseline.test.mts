import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import {
  annotateFindingIds,
  applyBaseline,
  findingId,
  loadBaseline,
  parseBaseline,
  parseBaselineWithReasons,
  serializeBaseline,
  tmtIgnoreLines,
  writeBaseline,
} from '../src/baseline.mjs';
import { collectMutations } from '../src/builtin-mutations.mjs';
import { ignoredSwaps } from '../src/builtin-switches.mjs';

describe('tmt:ignore inline suppression', () => {
  it('suppresses same-line trailing comment only on that line', () => {
    const src = [
      'export const a = (x: number) => x >= 10; // tmt:ignore checked upstream',
      'export const b = (x: number) => x >= 20;',
    ].join('\n');
    const lines = tmtIgnoreLines(src);
    assert.equal(lines.get(0), 'checked upstream');
    assert.equal(lines.has(1), false);

    const mutations = collectMutations(src, 'a.ts', { targeted: true });
    const line0 = mutations.filter(m => m.start < src.indexOf('\n'));
    const line1 = mutations.filter(m => m.start > src.indexOf('\n'));
    assert.ok(line0.length > 0);
    assert.ok(line0.every(m => m.ignored === 'checked upstream'));
    assert.ok(line1.length > 0);
    assert.ok(line1.every(m => m.ignored === undefined));
  });

  it('suppresses next line when tmt:ignore is on a standalone comment line', () => {
    const src = [
      '// tmt:ignore legacy behavior',
      'export const a = (x: number) => x >= 10;',
      'export const b = (x: number) => x >= 20;',
    ].join('\n');
    const lines = tmtIgnoreLines(src);
    assert.equal(lines.has(0), false);
    assert.equal(lines.get(1), 'legacy behavior');
    assert.equal(lines.has(2), false);

    const swaps = ignoredSwaps(Buffer.from(src), 'a.ts');
    assert.equal(swaps.size, 1);
  });

  it('supports block comments and ignores tmt:ignore inside string literals', () => {
    const src = [
      'export const msg = "// tmt:ignore not a comment";',
      '/* tmt:ignore block reason */ export const a = (x: number) => x >= 10;',
    ].join('\n');
    const lines = tmtIgnoreLines(src);
    assert.equal(lines.has(0), false);
    assert.equal(lines.get(1), 'block reason');
  });

  it('defaults reason when omitted', () => {
    const lines = tmtIgnoreLines('export const a = (x: number) => x >= 10; // tmt:ignore');
    assert.equal(lines.get(0), 'Ignored using tmt:ignore');
  });

  it('uses the closing line of a multiline directive to locate the suppressed statement', () => {
    const source = [
      'const first = 0;',
      '/* tmt:ignore before statement',
      '*/',
      'const second = 1;',
      '/* tmt:ignore inline',
      '*/ const third = 2;',
      'const fourth = 3;',
      'const fifth = 4; /* tmt:ignore tail */',
    ].join('\r\n');
    assert.deepEqual(tmtIgnoreLines(source), new Map([[3, 'before statement'], [5, 'inline'], [7, 'tail']]));
  });
});

describe('baseline v2 stable IDs and suppression', () => {
  const diagA = {
    kind: 'INPUT GAP',
    location: { file: 'src/cart.ts', line: 10, column: 5 },
    rule: 'nullish-fallback/v1',
    expression: 'count ?? 10',
  };
  const diagAMoved = {
    ...diagA,
    location: { file: 'src/cart.ts', line: 42, column: 9 },
  };
  const diagB = {
    kind: 'ASSERTION GAP',
    location: { file: 'src/cart.ts', line: 20, column: 3 },
    rule: 'arithmetic-swap/v1',
    expression: 'a * b',
  };

  it('produces identical stable IDs when lines move and disambiguates duplicates by occurrence', () => {
    assert.equal(findingId(diagA, 0), findingId(diagAMoved, 0));
    const dup = annotateFindingIds([diagA, diagAMoved]);
    assert.notEqual(dup[0].findingId, dup[1].findingId);
  });

  it('writes, loads, and applies a v2 baseline', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'tmt-baseline-'));
    try {
      const file = resolve(dir, 'baseline.json');
      const written = writeBaseline(file, [diagA]);
      assert.equal(written.version, 2);
      assert.equal(written.findings.length, 1);

      const ids = loadBaseline(file);
      assert.equal(ids.size, 1);

      const report = { diagnostics: [diagAMoved, diagB] };
      const filtered = applyBaseline(report, ids);
      assert.equal(filtered.diagnostics.length, 1);
      assert.equal(filtered.diagnostics[0].rule, 'arithmetic-swap/v1');
      assert.deepEqual(filtered.suppressed, { baseline: 1, ids: [written.findings[0].id] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects malformed or unsupported baseline versions', () => {
    assert.throws(() => parseBaseline('{invalid'), /Invalid baseline JSON/);
    assert.throws(() => parseBaseline(JSON.stringify({ version: 99, findings: [] })), /Unsupported baseline format/);
  });

  it('accepts legacy arrays and version 2 findings as IDs', () => {
    assert.deepEqual(parseBaseline('[]'), new Set());
    assert.deepEqual(parseBaseline('["first","first","second"]'), new Set(['first', 'second']));
    assert.deepEqual(parseBaseline('{"version":2,"findings":["first",{"id":"second"}]}'), new Set(['first', 'second']));
  });

  it('rejects invalid containers and IDs with the appropriate format error', () => {
    for (const value of [null, 2, {}, { version: 2, findings: {} }]) {
      assert.throws(() => parseBaseline(JSON.stringify(value)), /Unsupported baseline format/);
    }
    assert.throws(() => parseBaseline('["valid",9]'), /Invalid legacy baseline array/);
    for (const entry of [null, {}, { id: 0 }, { id: '' }, '']) {
      assert.throws(() => parseBaseline(JSON.stringify({ version: 2, findings: [entry] })), /Invalid baseline entry/);
    }
  });

  it('serializes canonical paths and code for explicit and mutation-only findings', () => {
    const windows = { ...diagA, location: { file: 'src\\lib\\cart.ts' }, expression: ' count\t??\n10 ' };
    const posix = { ...diagA, location: { file: 'src/lib/cart.ts' } };
    const original: any = { mutations: [{ original: 'a * b', rule: 'arithmetic-swap/v1', replacement: 'a + b' }] };
    const edits: any = { mutations: [{ rule: 'first', replacement: 'a' }, { replacement: 'b' }] };
    const findings = serializeBaseline([windows, original, edits, {} as any]).findings;
    assert.deepEqual(findings, [
      { id: findingId(posix), kind: diagA.kind, file: 'src/lib/cart.ts', rule: diagA.rule, code: 'count ?? 10', reason: '' },
      { id: findingId(original), kind: 'GAP', file: '', rule: 'arithmetic-swap/v1', code: 'a * b', replacement: 'a + b', reason: '' },
      { id: findingId(edits), kind: 'GAP', file: '', rule: 'first', code: 'first:a|:b', replacement: 'a', reason: '' },
      { id: findingId({} as any), kind: 'GAP', file: '', rule: undefined, code: '', reason: '' },
    ]);
  });

  it('keeps assigned IDs and numbers unassigned duplicates before applying a baseline', () => {
    const assigned = { ...diagA, findingId: 'x' };
    const emptyId = { ...diagA, findingId: '' };
    const report = { diagnostics: [assigned, emptyId, diagAMoved, diagA] };
    const ids = [assigned.findingId, findingId(diagA, 0), findingId(diagA, 1), findingId(diagA, 2)];
    for (const baseline of [undefined, new Set<string>()]) {
      const result = applyBaseline(report, baseline);
      assert.deepEqual(result, { diagnostics: report.diagnostics.map((finding, index) => ({ ...finding, findingId: ids[index] })) });
    }
    const filtered = applyBaseline(report, new Set([ids[0], ids[2]]));
    assert.deepEqual(filtered.diagnostics.map(diagnostic => diagnostic.findingId), [ids[1], ids[3]]);
    assert.deepEqual(filtered.suppressed, { baseline: 2, ids: [ids[0], ids[2]] });
  });

  it('covers every PICT row in verification/pict/baseline-suppression.tsv', () => {
    const rows = readFileSync(new URL('../verification/pict/baseline-suppression.tsv', import.meta.url), 'utf8')
      .trim().split('\n').slice(1).map(line => line.split('\t'));
    assert.ok(rows.length >= 20);
    for (const [inlineComment, baselineMode] of rows) {
      if (inlineComment === 'SameLine') {
        assert.ok(tmtIgnoreLines('const x = a >= 1; // tmt:ignore ok').has(0));
      } else if (inlineComment === 'PrevLine') {
        assert.ok(tmtIgnoreLines('// tmt:ignore ok\nconst x = a >= 1;').has(1));
      } else if (inlineComment === 'BlockSameLine') {
        assert.ok(tmtIgnoreLines('/* tmt:ignore ok */ const x = a >= 1;').has(0));
      }
      if (baselineMode === 'ApplyMatch' || baselineMode === 'ApplyMovedLine') {
        const ids = new Set([findingId(diagA, 0)]);
        const out = applyBaseline({ diagnostics: [baselineMode === 'ApplyMovedLine' ? diagAMoved : diagA] }, ids);
        assert.equal(out.diagnostics.length, 0);
        assert.equal(out.suppressed.baseline, 1);
      } else if (baselineMode === 'ApplyMismatch') {
        const ids = new Set(['tmt-0000000000000000']);
        const out = applyBaseline({ diagnostics: [diagA] }, ids);
        assert.equal(out.diagnostics.length, 1);
      }
    }
  });

  it('gives distinct IDs to different comparisons in the same file and blocks stale v2 baseline suppression', () => {
    const quoteGap = {
      kind: 'ASSERTION GAP',
      location: { file: 'src/quote.ts', line: 2, column: 25 },
      comparison: { expression: 'weightGrams >= 2000', left: 'weightGrams', right: '2000', operator: '>=' },
      mutations: [{ rule: 'comparison-boundary/v1', original: '>=', replacement: '>' }],
    };
    const refundGap = {
      kind: 'ASSERTION GAP',
      location: { file: 'src/quote.ts', line: 2, column: 22 },
      comparison: { expression: 'delayMinutes >= 30', left: 'delayMinutes', right: '30', operator: '>=' },
      mutations: [{ rule: 'comparison-boundary/v1', original: '>=', replacement: '>' }],
    };

    assert.notEqual(findingId(quoteGap, 0), findingId(refundGap, 0));

    // Fresh v2 baseline for weightGrams >= 2000 must suppress quoteGap (even moved) but not refundGap.
    const freshBaseline = parseBaselineWithReasons(JSON.stringify(serializeBaseline([quoteGap])));
    const movedQuote = { ...quoteGap, location: { file: 'src/quote.ts', line: 12, column: 25 } };
    const suppressedQuote = applyBaseline({ diagnostics: [movedQuote] }, freshBaseline);
    assert.equal(suppressedQuote.diagnostics.length, 0);
    assert.equal(suppressedQuote.suppressed.baseline, 1);

    const unsuppressedRefund = applyBaseline({ diagnostics: [refundGap] }, freshBaseline);
    assert.equal(unsuppressedRefund.diagnostics.length, 1);
    assert.equal(unsuppressedRefund.suppressed.baseline, 0);

    // Legacy v2 baseline (pre-0.11.3 ID computed without comparison expression) must NOT suppress a different comparison,
    // and must expose the mismatch so CI can surface it during migration.
    const legacyBaseline = parseBaselineWithReasons(JSON.stringify({
      version: 2,
      findings: [{
        id: 'tmt-8197955401add400',
        kind: 'ASSERTION GAP',
        file: 'src/quote.ts',
        line: 2,
        rule: 'comparison-boundary/v1',
        code: '>=',
        comparison: 'weightGrams >= 2000',
        replacement: '>',
        reason: 'legacy debt',
      }],
    }));
    const staleAttempt: any = applyBaseline({ diagnostics: [refundGap] }, legacyBaseline);
    assert.equal(staleAttempt.diagnostics.length, 1);
    assert.equal(staleAttempt.suppressed.baseline, 0);
    assert.equal(staleAttempt.suppressed.mismatched?.length, 1);
    assert.equal(staleAttempt.suppressed.mismatched[0].id, 'tmt-8197955401add400');
    assert.equal(staleAttempt.suppressed.mismatched[0].expectedComparison, 'weightGrams >= 2000');
    assert.equal(staleAttempt.suppressed.mismatched[0].actualComparison, 'delayMinutes >= 30');

    // Legacy v2 baseline MUST still suppress the same comparison when moved, and report migration.
    const migratedAttempt: any = applyBaseline({ diagnostics: [movedQuote] }, legacyBaseline);
    assert.equal(migratedAttempt.diagnostics.length, 0);
    assert.equal(migratedAttempt.suppressed.baseline, 1);
    assert.equal(migratedAttempt.suppressed.migrated?.length, 1);
    assert.equal(migratedAttempt.suppressed.migrated[0].from, 'tmt-8197955401add400');
    assert.equal(migratedAttempt.suppressed.migrated[0].to, findingId(movedQuote, 0));
    assert.equal(migratedAttempt.suppressed.reasons['tmt-8197955401add400'], 'legacy debt');

    // When both the newly inserted refundGap AND movedQuote survive, refundGap stays reported while movedQuote migrates cleanly.
    const bothSurvive: any = applyBaseline({ diagnostics: [refundGap, movedQuote] }, legacyBaseline);
    assert.equal(bothSurvive.diagnostics.length, 1);
    assert.equal(bothSurvive.diagnostics[0].comparison.expression, 'delayMinutes >= 30');
    assert.equal(bothSurvive.suppressed.baseline, 1);
    assert.equal(bothSurvive.suppressed.migrated?.length, 1);
    assert.equal(bothSurvive.suppressed.mismatched?.length, 1);

    // Current-format entry for occurrence 1 of identical comparison must NOT be consumed by occurrence 0.
    const dup1 = { ...quoteGap, location: { file: 'src/quote.ts', line: 5, column: 10 } };
    const dup2 = { ...quoteGap, location: { file: 'src/quote.ts', line: 20, column: 10 } };
    const occ1Only = parseBaselineWithReasons(JSON.stringify({
      version: 2,
      findings: [serializeBaseline([dup1, dup2]).findings[1]],
    }));
    const dupRes = applyBaseline({ diagnostics: [dup1, dup2] }, occ1Only);
    assert.equal(dupRes.diagnostics.length, 1);
    assert.equal(dupRes.diagnostics[0].location.line, 5);
    assert.equal(dupRes.suppressed.baseline, 1);
    assert.equal(dupRes.suppressed.migrated, undefined);

    // Whitespace inside string literals must NOT be collapsed in comparison identity.
    const lit1 = { ...quoteGap, comparison: { expression: 'tag >= "a b"', left: 'tag', right: '"a b"', operator: '>=' } };
    const lit2 = { ...quoteGap, comparison: { expression: 'tag >= "a  b"', left: 'tag', right: '"a  b"', operator: '>=' } };
    assert.notEqual(findingId(lit1, 0), findingId(lit2, 0));

    // Legacy entry with different code must NOT suppress a finding even with the same comparison expression.
    const diffCodeGap = { ...quoteGap, mutations: [{ rule: 'comparison-boundary/v1', original: '>', replacement: '>=' }] };
    const diffCodeRes = applyBaseline({ diagnostics: [diffCodeGap] }, legacyBaseline);
    assert.equal(diffCodeRes.diagnostics.length, 1);
    assert.equal(diffCodeRes.suppressed.baseline, 0);

    // Re-serializing after inserting refundGap before movedQuote must preserve movedQuote's legacy reason.
    const refreshed = serializeBaseline([refundGap, movedQuote], legacyBaseline.reasons, legacyBaseline.entries);
    assert.equal(refreshed.findings[0].reason, '');
    assert.equal(refreshed.findings[1].reason, 'legacy debt');
  });
});

it('keeps sibling IDs stable and migrates only matching old replacements', () => {
  let seed = 36;
  const original = ['(a, b)', '(a && (b, true))', 'false', 'true'].map(replacement => ({
    kind: 'INPUT GAP', expression: 'a && b', rule: 'ignored-operand/v1', location: { file: 'a.ts' }, mutations: [{ replacement }],
  }));
  const ids = annotateFindingIds(original).map(d => d.findingId);
  const legacy = serializeBaseline(original);
  legacy.findings.forEach((entry, i) => {
    entry.id = findingId({ ...original[i], mutations: [] }, i);
    entry.reason = String(i);
  });
  const old = parseBaselineWithReasons(JSON.stringify(legacy));
  for (let i = 0; i < 150; i++) {
    const remaining = original.flatMap((item, index) => {
      seed = Math.imul(seed, 1664525) + 1013904223 >>> 0;
      return seed % 3 === 0 ? [] : [{ ...item, index, kind: seed % 3 === 1 ? item.kind : 'ASSERTION GAP' }];
    });
    for (const [j, d] of annotateFindingIds(remaining).entries()) {
      if (d.kind === 'INPUT GAP') assert.equal(d.findingId, ids[remaining[j].index]);
    }
    const unchanged = remaining.filter(d => d.kind === 'INPUT GAP');
    assert.deepEqual(applyBaseline({ diagnostics: unchanged }, old).suppressed?.ids, unchanged.map(d => legacy.findings[d.index].id));
    assert.deepEqual(serializeBaseline(unchanged, old.reasons, old.entries).findings.map(e => e.reason), unchanged.map(d => String(d.index)));
  }
  const comparison = { ...original[0], comparison: { expression: 'a > b' } };
  const entry = serializeBaseline([comparison]).findings[0];
  entry.id = findingId({ ...comparison, mutations: [] });
  const prior = parseBaselineWithReasons(JSON.stringify({ version: 2, findings: [entry] }));
  assert.deepEqual(applyBaseline({ diagnostics: [comparison] }, prior).suppressed?.ids, [entry.id]);
  const empty = { ...original[0], mutations: [{ replacement: '' }], replacement: 'fallback' };
  assert.equal(serializeBaseline([empty]).findings[0].replacement, '');
  const current = serializeBaseline(original);
  delete current.findings[0].replacement;
  assert.deepEqual(applyBaseline({ diagnostics: original }, parseBaselineWithReasons(JSON.stringify(current))).diagnostics, []);
  const other = { ...original[0], mutations: [], replacement: 'different' };
  assert.equal(applyBaseline({ diagnostics: [other] }, old).diagnostics?.length, 1);
  assert.equal(serializeBaseline([other]).findings[0].replacement, 'different');
  assert.equal(findingId({ ...other, replacement: ' (a, b) ' }), ids[0]);
});

describe('replacement-aware baseline migration', () => {
  const at = (line: number, replacement = '(a, b)') => ({
    kind: 'INPUT GAP', expression: 'a && b', rule: 'ignored-operand/v1', location: { file: 'a.ts', line }, replacement,
  });
  const old = { ...at(10), replacement: undefined };
  const parse = findings => parseBaselineWithReasons(JSON.stringify({ version: 2, findings }));
  it('accepts historical metadata and bare IDs at the old ordinal', () => {
    const id = findingId(old, 1);
    const entry = { ...serializeBaseline([old]).findings[0], id, reason: 'keep' };
    const diagnostics = [at(10, 'false'), at(20)];
    for (const baseline of [parse([entry]), parse([id]), parseBaselineWithReasons(JSON.stringify([id])), new Set([id])]) {
      assert.deepEqual(applyBaseline({ diagnostics }, baseline).diagnostics.map(d => d.location.line), [10]);
    }
    assert.deepEqual(serializeBaseline(diagnostics, parse([entry]).reasons, [entry]).findings.map(e => e.reason), ['', 'keep']);
    assert.equal(applyBaseline({ diagnostics }, parse([{ ...entry, code: 'other' }])).diagnostics.length, 2);
  });
  it('reserves the second historical occurrence for the second duplicate', () => {
    const entry = { ...serializeBaseline([at(20)]).findings[0], id: findingId(old, 1), reason: 'second' };
    const diagnostics = [at(10), at(20)];
    assert.deepEqual(applyBaseline({ diagnostics }, parse([entry])).diagnostics.map(d => d.location.line), [10]);
    assert.deepEqual(serializeBaseline(diagnostics, parse([entry]).reasons, [entry]).findings.map(e => e.reason), ['', 'second']);
  });
  it('counts recorded places separately by replacement', () => {
    const baseline = parse(serializeBaseline([at(10), at(20, '(a && (b, true))')]).findings);
    const result = applyBaseline({ diagnostics: [at(20)] }, baseline, { partialScope: true, readSource: () => 'a && b; a && b;' });
    assert.equal(result.diagnostics.length, 1);
  });
  it('preserves an ambiguous source ID while recording a different replacement', t => {
    const root = mkdtempSync(resolve(tmpdir(), 'partial-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = resolve(root, 'baseline.json');
    const sibling = at(20, 'false');
    for (const prior of [old, at(10)]) {
      const data = serializeBaseline([prior]);
      writeFileSync(path, JSON.stringify(data));
      const result = writeBaseline(path, [at(20), sibling], { ambiguousScope: true, readSource: () => 'a && b; a && b;' });
      assert.deepEqual(result.unrecorded, [{ id: findingId(at(20)), file: 'a.ts', line: 20, baselineLine: 10 }]);
      assert.deepEqual(result.findings.map(e => e.id), [findingId(prior), findingId(sibling)]);
    }
    const all = [at(10), at(20)];
    const baseline = parse(serializeBaseline(all).findings);
    const options = { partialScope: true, readSource: () => 'a && b; a && b;' };
    assert.equal(applyBaseline({ diagnostics: [at(20)] }, baseline, options).diagnostics.length, 0);
  });
  it('limits historical kind migration to uncertain nullish inputs and counts preceding assertions', () => {
    const prior = { ...old, kind: 'ASSERTION GAP', rule: 'nullish-fallback/v1' };
    const next = { ...at(20), rule: prior.rule, uncertain: true };
    const id = findingId(prior, 1);
    const diagnostics = [{ ...prior, replacement: 'false' }, next];
    assert.deepEqual(applyBaseline({ diagnostics }, new Set([id])).suppressed.ids, [id]);
    assert.equal(serializeBaseline(diagnostics, new Map([[id, 'saved']])).findings[1].reason, 'saved');
    for (const item of [{ ...next, uncertain: false }, { ...next, kind: 'OTHER' }, { ...next, rule: at(10).rule }]) {
      const ids = new Set([findingId({ ...prior, rule: item.rule })]);
      assert.equal(applyBaseline({ diagnostics: [item] }, ids).diagnostics.length, 1);
    }
  });
  it('normalizes only unquoted replacement whitespace', () => {
    const baseline = parse(serializeBaseline([at(10, 'f(  "a b")')]).findings);
    assert.equal(applyBaseline({ diagnostics: [at(10, 'f( "a b")')] }, baseline).diagnostics.length, 0);
    assert.equal(applyBaseline({ diagnostics: [at(10, 'f( "a  b")')] }, baseline).diagnostics.length, 1);
  });
  it('removes migrated IDs on partial writes even without reasons and after nullish kind moves', t => {
    const root = mkdtempSync(resolve(tmpdir(), 'migration-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = resolve(root, 'baseline.json');
    for (const reason of ['', 'keep', 'nullish']) {
      const prior = reason === 'nullish' ? { ...at(10), rule: 'nullish-fallback/v1', kind: 'ASSERTION GAP' } : at(10);
      const next = { ...prior, kind: 'INPUT GAP', uncertain: true, location: at(30).location };
      const data = serializeBaseline([prior]);
      data.findings[0].id = findingId({ ...prior, replacement: undefined });
      data.findings[0].reason = reason;
      writeFileSync(path, JSON.stringify(data));
      const written = writeBaseline(path, [next], { partialInFile: true });
      assert.deepEqual(written.findings.map(e => [e.id, e.reason]), [[findingId(next), reason]]);
    }
  });
});
