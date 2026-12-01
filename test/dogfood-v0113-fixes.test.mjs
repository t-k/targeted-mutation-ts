import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderSarif } from '../src/sarif.mjs';
import { renderMarkdown, renderText } from '../src/cli-output.mjs';
import { renderExplain } from '../src/explain.mjs';
import { evaluateContracts, prepareContracts } from '../src/witness-contracts.mjs';

describe('v0.11.3 dogfood fixes: SARIF, witness columns, and witness tmt:ignore', () => {
  it('Finding #3: SARIF comparison INPUT GAP and ASSERTION GAP preserve concrete diagnostics and properties', () => {
    const report = {
      schemaVersion: 1,
      runner: 'vitest',
      evaluation: 'evaluated',
      baseline: { status: 'passed', tests: 5 },
      mutants: [],
      diagnostics: [
        {
          kind: 'INPUT GAP',
          site: 's1',
          location: { file: 'src/quote.ts', line: 2, column: 25 },
          comparison: { expression: 'weightGrams >= 2000', left: 'weightGrams', right: '2000', operator: '>=' },
          witness: { input: 1999, operands: [1999, 2000], original: false, mutant: true },
          exampleCall: 'quote(1999, false)',
          mutations: [{ rule: 'comparison-threshold/v1', edit: [60, 64], replacement: '1999', original: '2000' }],
        },
        {
          kind: 'ASSERTION GAP',
          site: 's2',
          location: { file: 'src/quote.ts', line: 2, column: 22 },
          comparison: { expression: 'weightGrams >= 2000', left: 'weightGrams', right: '2000', operator: '>=' },
          example: { operands: [2000, 2000], original: true, mutant: false },
          tests: [{ file: 'test/quote.test.ts', name: 'prints an insured parcel label' }],
          mutations: [{ rule: 'comparison-boundary/v1', edit: [57, 59], replacement: '>', original: '>=' }],
        },
      ],
    };
    const sarif = renderSarif(report, { version: '0.11.3' });
    const [inputGap, assertionGap] = sarif.runs[0].results;

    assert.equal(inputGap.ruleId, 'input-gap');
    assert.match(inputGap.message.text, /weightGrams >= 2000/);
    assert.match(inputGap.message.text, /weightGrams = 1999/);
    assert.match(inputGap.message.text, /Example call: quote\(1999, false\)/);
    assert.equal(inputGap.properties.rule, 'comparison-threshold/v1');
    assert.equal(inputGap.properties.findingId, inputGap.partialFingerprints.tmtFindingId);
    assert.equal(inputGap.properties.exampleCall, 'quote(1999, false)');
    assert.deepEqual(inputGap.properties.witness, { input: 1999, operands: [1999, 2000], original: false, mutant: true });

    assert.equal(assertionGap.ruleId, 'assertion-gap');
    assert.match(assertionGap.message.text, /weightGrams >= 2000/);
    assert.match(assertionGap.message.text, /\[2000, 2000\]/);
    assert.match(assertionGap.message.text, /prints an insured parcel label/);
    assert.equal(assertionGap.properties.rule, 'comparison-boundary/v1');
    assert.equal(assertionGap.properties.tests.length, 1);
  });

  it('Finding #6: witness contracts compute 1-based column and renderers avoid :undefined or fabricated startColumn', async () => {
    const source = [
      'export function quote(w: number) {',
      '  const base = 100;',
      '  const fee = w >= 2000 ? 900 : 500;',
      '  return base + fee;',
      '}',
    ].join('\n');
    const snapshots = new Map([
      ['src/quote.ts', source],
      ['test/quote.test.ts', 'test("t", () => {});'],
    ]);
    const selection = new Map([['src/quote.ts', () => true]]);
    const plans = prepareContracts({
      witnessPlans: [{
        name: 'fee-literal',
        requirement: 'heavy parcel fee is 900',
        testFile: 'test/quote.test.ts',
        seedTest: 't',
        observe: 'quote(2000)',
        expected: 1000,
        alternate: 850,
        edits: [{ file: 'src/quote.ts', line: 3, original: '900', replacement: '750' }],
      }],
    }, selection, snapshots);

    assert.equal(plans.length, 1);
    assert.equal(plans[0].edits[0].column, 27);

    const report = { mutants: [], diagnostics: [] };
    const baseline = { status: 'passed', tests: [{ file: 'test/quote.test.ts', name: 't', id: '1', project: '', status: 'passed' }] };
    await evaluateContracts(
      plans,
      async () => ({ status: 'passed', tests: baseline.tests }),
      baseline,
      snapshots,
      async () => true,
      report,
      1,
    );
    assert.equal(report.mutants.length, 1);
    assert.equal(report.mutants[0].location.column, 27);
    assert.equal(report.diagnostics.length, 1);
    assert.equal(report.diagnostics[0].location.column, 27);

    const text = renderText({ schemaVersion: 1, runner: 'vitest', evaluation: 'evaluated', baseline: { status: 'passed', tests: 1 }, ...report });
    assert.ok(!text.includes(':undefined'), `unexpected :undefined in text:\n${text}`);
    assert.match(text, /src\/quote\.ts:3:27/);

    // Line-only diagnostic without column must not print :undefined or fabricate SARIF startColumn: 1.
    const lineOnlyReport = {
      schemaVersion: 1,
      runner: 'vitest',
      evaluation: 'evaluated',
      baseline: { status: 'passed', tests: 1 },
      mutants: [],
      diagnostics: [{ kind: 'STATE ASSERTION GAP', rule: 'contract-source/v1', location: { file: 'src/quote.ts', line: 3 } }],
    };
    const lineOnlyText = renderText(lineOnlyReport);
    const lineOnlyMd = renderMarkdown(lineOnlyReport);
    assert.ok(!lineOnlyText.includes(':undefined'));
    assert.ok(!lineOnlyMd.includes(':undefined'));
    assert.match(lineOnlyText, /src\/quote\.ts:3\b/);
    const sarif = renderSarif(lineOnlyReport);
    assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.region.startLine, 3);
    assert.equal('startColumn' in sarif.runs[0].results[0].locations[0].physicalLocation.region, false);
  });

  it('Finding #7: witness contracts honor tmt:ignore[contract-source] and explain avoids invalid change-undone selector', async () => {
    const source = [
      'export function quote(w: number) {',
      '  const base = 100;',
      '  // tmt:ignore[contract-source] covered by billing integration',
      '  const fee = w >= 2000 ? 900 : 500;',
      '  return base + fee;',
      '}',
    ].join('\n');
    const snapshots = new Map([
      ['src/quote.ts', source],
      ['test/quote.test.ts', 'test("t", () => {});'],
    ]);
    const selection = new Map([['src/quote.ts', () => true]]);
    const plans = prepareContracts({
      witnessPlans: [{
        name: 'fee-literal',
        requirement: 'heavy parcel fee is 900',
        testFile: 'test/quote.test.ts',
        seedTest: 't',
        observe: 'quote(2000)',
        expected: 1000,
        alternate: 850,
        edits: [{ file: 'src/quote.ts', line: 4, original: '900', replacement: '750' }],
      }],
    }, selection, snapshots);

    let attempts = 0;
    const report = { mutants: [], diagnostics: [] };
    const baseline = { status: 'passed', tests: [{ file: 'test/quote.test.ts', name: 't', id: '1', project: '', status: 'passed' }] };
    await evaluateContracts(
      plans,
      async () => { attempts++; return { status: 'passed', tests: baseline.tests }; },
      baseline,
      snapshots,
      async () => true,
      report,
      1,
    );
    assert.equal(attempts, 0);
    assert.equal(report.mutants.length, 1);
    assert.equal(report.mutants[0].status, 'ignored');
    assert.equal(report.mutants[0].statusReason, 'covered by billing integration');
    assert.equal(report.diagnostics.length, 0);

    const explained = renderExplain({
      diagnostics: [{
        kind: 'UNTESTED CHANGE',
        rule: 'change-undone/v1',
        since: 'HEAD~1',
        location: { file: 'src/quote.ts', line: 4, column: 1 },
      }],
      mutants: [],
    }, 'src/quote.ts:4');
    assert.match(explained, /--baseline/);
    assert.ok(!explained.includes('// tmt:ignore[change-undone'));
  });
});
