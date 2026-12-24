import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderSarif } from '../src/sarif.mjs';
import { renderMarkdown, renderText } from '../src/cli-output.mjs';
import { renderExplain, renderTodos } from '../src/explain.mjs';
import { evaluateContracts, prepareContracts } from '../src/witness-contracts.mjs';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));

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
    assert.equal((assertionGap.properties.tests as any[]).length, 1);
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

  it('Finding #4 & #5: --runner node supports --audit fallback and emits node:assert/strict suggestions + TODO metadata', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'tmt-node-v0113-'));
    try {
      mkdirSync(resolve(dir, 'src'), { recursive: true });
      mkdirSync(resolve(dir, 'test'), { recursive: true });
      writeFileSync(resolve(dir, 'package.json'), JSON.stringify({ name: 'node-v0113', type: 'module' }));
      writeFileSync(resolve(dir, 'src/party.mjs'), 'export function acceptsParty(size) { return size <= 6; }\n');
      writeFileSync(resolve(dir, 'test/party.test.mjs'), [
        'import { test } from "node:test";',
        'import assert from "node:assert/strict";',
        'import { acceptsParty } from "../src/party.mjs";',
        'test("small party", () => { assert.equal(acceptsParty(4), true); });',
        'test("large party", () => { assert.equal(acceptsParty(10), false); });',
      ].join('\n'));

      // Default instrumented node run suggests assert.equal (not expect().toBe()).
      const normalOut = execFileSync(process.execPath, [cli, 'analyze', dir, '--runner', 'node', '--no-fail-on-gaps', '--format', 'json'], { encoding: 'utf8' });
      const normalReport = JSON.parse(normalOut);
      const suggested = normalReport.diagnostics.map(d => d.suggestedTest).filter(Boolean);
      assert.ok(suggested.length >= 1, 'expected at least one suggestedTest');
      assert.ok(suggested.every(s => s.startsWith('assert.equal(')), `expected assert.equal syntax, got: ${suggested.join(', ')}`);
      assert.ok(suggested.every(s => !s.includes('expect(')));

      // --emit-todos for node includes assert.equal, findingId, and source test comment.
      const todos = renderTodos({
        runner: 'node',
        diagnostics: [{
          kind: 'INPUT GAP',
          location: { file: 'src/party.mjs', line: 1, column: 45 },
          rule: 'comparison-boundary/v1',
          comparison: { expression: 'size <= 6', left: 'size', right: '6', operator: '<=' },
          witness: { input: 6, call: 'acceptsParty(6)', original: true, mutant: false },
          suggestedTest: 'expect(acceptsParty(6)).toBe(true)',
          tests: [{ file: 'test/party.test.mjs', name: 'small party' }],
        }],
      });
      assert.match(todos, /import \{ describe, it \} from "node:test";/);
      assert.match(todos, /assert\.equal\(acceptsParty\(6\), true\)/);
      assert.match(todos, /\[tmt-[0-9a-f]{16}\]/);
      assert.match(todos, /\/\/ source test: test\/party\.test\.mjs > small party/);

      // --runner node --audit succeeds and falls back to uninstrumented source-rewrite.
      const auditOut = execFileSync(process.execPath, [cli, 'analyze', dir, '--runner', 'node', '--audit', '--no-fail-on-gaps', '--format', 'json'], { encoding: 'utf8' });
      const auditReport = JSON.parse(auditOut);
      assert.equal(auditReport.evaluation, 'evaluated');
      assert.equal(auditReport.operatorExecution, 'source-rewrite');
      assert.equal(auditReport.capabilities?.operandRecording, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Finding #10: explicit non-JS directory returns structured no_sites (exit 0) and fails only with --require-exercised', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'tmt-empty-dir-'));
    try {
      mkdirSync(resolve(dir, 'src'), { recursive: true });
      mkdirSync(resolve(dir, 'notes'), { recursive: true });
      writeFileSync(resolve(dir, 'package.json'), JSON.stringify({ name: 'empty-dir-app', type: 'module' }));
      writeFileSync(resolve(dir, 'src/index.mjs'), 'export const ok = x => x > 1;\n');
      writeFileSync(resolve(dir, 'notes/readme.md'), '# Notes only\n');

      const out = execFileSync(process.execPath, [cli, 'analyze', dir, 'notes', '--runner', 'node', '--format', 'json'], { encoding: 'utf8' });
      const report = JSON.parse(out);
      assert.equal(report.evaluation, 'no_sites');
      assert.equal(report.noSitesReason, 'no-source-files');
      assert.deepEqual(report.mutants, []);

      assert.throws(() => {
        execFileSync(process.execPath, [cli, 'analyze', dir, 'notes', '--runner', 'node', '--require-exercised'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Adoption improvements: groups overlapping UNTESTED CHANGE subhunks and shows reachedTests/priorKilled in text', () => {
    const report = {
      schemaVersion: 1,
      runner: 'playwright',
      evaluation: 'evaluated',
      baseline: { status: 'passed', tests: 2 },
      mutants: [],
      diagnostics: [
        {
          kind: 'UNTESTED CHANGE',
          rule: 'change-undone/v1',
          since: 'HEAD~1',
          location: { file: 'src/quote.ts', line: 4, column: 1, start: 80, end: 140 },
          mutations: [{ rule: 'change-undone/v1', edit: [80, 140], replacement: '' }],
        },
        {
          kind: 'UNTESTED CHANGE',
          rule: 'change-undone/v1',
          since: 'HEAD~1',
          subhunk: 'object-property',
          location: { file: 'src/quote.ts', line: 4, column: 33, start: 112, end: 130 },
          mutations: [{ rule: 'change-undone/v1', edit: [112, 130], replacement: '' }],
        },
        {
          kind: 'INPUT GAP',
          rule: 'comparison-boundary/v1',
          location: { file: 'src/locker.ts', line: 2, column: 10 },
          comparison: { expression: 'width > 45', left: 'width', right: '45', operator: '>' },
          witness: { input: 45, operands: [45, 45], original: false, mutant: true },
          reachedTests: [{ file: 'tests/locker.spec.ts', name: 'quotes a 50cm parcel' }],
          priorKilled: { status: 'killed', tests: [{ file: 'unit/locker.test.ts', name: '45cm fits small' }] },
        },
      ],
    };
    const text = renderText(report);
    assert.match(text, /src\/quote\.ts:4:1 \(2 gaps\):/);
    assert.match(text, /reached by: tests\/locker\.spec\.ts > quotes a 50cm parcel/);
    assert.match(text, /prior report: killed \(unit\/locker\.test\.ts > 45cm fits small\) \(disagreed with current runner\)/);
  });
});
