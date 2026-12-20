import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { renderJsonl, renderSarif } from '../src/sarif.mjs';
import { chooseFormat } from '../src/cli-output.mjs';

const sampleReport = {
  schemaVersion: 1,
  runner: 'vitest',
  mutators: 'targeted',
  evaluation: 'evaluated',
  extraction: [{ file: 'src/cart.ts', path: 'native' }],
  mutants: [
    { site: 's1', rule: 'comparison-boundary/v1', location: { file: 'src/cart.ts', line: 10, column: 5 }, status: 'survived', replacement: '>' },
  ],
  diagnostics: [
    {
      kind: 'INPUT GAP',
      location: { file: 'src\\cart.ts', line: 10, column: 5 },
      rule: 'comparison-boundary/v1',
      expression: 'age >= 18',
      mutations: [{ rule: 'comparison-boundary/v1', replacement: 'age > 18' }],
      missing: 'a test with age = 18',
      suggestedTest: 'expect(isAdult(18)).toBe(true)',
    },
    {
      kind: 'INPUT GAP',
      location: { file: 'src/cart.ts', line: 20, column: 5 },
      rule: 'nullish-fallback/v1',
      expression: 'count ?? 10',
      mutations: [{ rule: 'nullish-fallback/v1', replacement: 'count || 10' }],
      weakened: { since: 'abc1234567890', killedByOldTests: ['old test'] },
    },
  ],
};

describe('SARIF 2.1.0 and JSONL output', () => {
  it('accepts text, json, jsonl, and sarif in chooseFormat', () => {
    assert.equal(chooseFormat('sarif', true), 'sarif');
    assert.equal(chooseFormat('jsonl', false), 'jsonl');
    assert.throws(() => chooseFormat('xml', false), /Expected --format/);
  });

  it('renders valid SARIF 2.1.0 with POSIX URIs, partialFingerprints, and weakened-test rule', () => {
    const sarif = renderSarif(sampleReport, { version: '0.1.1' });
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs.length, 1);
    const run = sarif.runs[0];
    assert.equal(run.tool.driver.name, 'targeted-mutation');
    assert.equal(run.tool.driver.version, '0.1.1');
    assert.equal(run.invocations[0].executionSuccessful, true);
    assert.equal(run.results.length, 2);

    assert.equal(run.results[0].ruleId, 'input-gap');
    assert.equal(run.results[0].level, 'warning');
    assert.equal(run.results[0].locations[0].physicalLocation.artifactLocation.uri, 'src/cart.ts');
    assert.match(run.results[0].partialFingerprints.tmtFindingId, /^tmt-[0-9a-f]{16}$/);

    assert.equal(run.results[1].ruleId, 'weakened-test');
    assert.equal(run.results[1].level, 'error');
    assert.match(run.results[1].message.text, /Weakened test/);
  });

  it('marks executionSuccessful=false on baseline_error or incomplete evaluation', () => {
    const sarif = renderSarif({ ...sampleReport, evaluation: 'baseline_error', diagnostics: [] });
    assert.equal(sarif.runs[0].invocations[0].executionSuccessful, false);
  });

  it('renders valid NDJSON lines for JSONL format', () => {
    const text = renderJsonl(sampleReport);
    const lines = text.split('\n').map(line => JSON.parse(line));
    assert.equal(lines[0].event, 'summary');
    assert.equal(lines[1].event, 'mutant');
    assert.equal(lines[2].event, 'diagnostic');
    assert.equal(lines[3].event, 'diagnostic');
    assert.equal(lines.at(-1).event, 'complete');
    assert.equal(lines.at(-1).mutants, 1);
    assert.equal(lines.at(-1).diagnostics, 2);
  });

  it('assigns survived-mutation to unclassified SURVIVED and honors ruleId priority including Playwright witnesses', () => {
    const report = {
      ...sampleReport,
      runner: 'node',
      diagnostics: [
        {
          kind: 'SURVIVED',
          location: { file: 'src/transfer.js', line: 2, column: 30 },
          rule: 'comparison-boundary/v1',
        },
        {
          kind: 'SURVIVED',
          location: { file: 'src/pw.ts', line: 5, column: 1 },
          rule: 'comparison-boundary/v1',
          verification: { baselineWithWitness: 'passed', rewriteWithWitness: 'failed' },
        },
        {
          kind: 'SURVIVED',
          location: { file: 'src/vitest-w.ts', line: 6, column: 1 },
          rule: 'comparison-boundary/v1',
          verification: { status: 'confirmed' },
        },
        {
          kind: 'SURVIVED',
          location: { file: 'src/weak.ts', line: 7, column: 1 },
          rule: 'comparison-boundary/v1',
          verification: { status: 'confirmed' },
          weakened: { since: 'deadbeef1234', killedByOldTests: ['t1'] },
        },
      ],
    };
    const sarif = renderSarif(report, { version: '0.11.1' });
    const ruleIds = sarif.runs[0].tool.driver.rules.map(r => r.id);
    assert.ok(ruleIds.includes('survived-mutation'));

    const results = sarif.runs[0].results;
    assert.equal(results[0].ruleId, 'survived-mutation');
    assert.equal(results[0].properties.kind, 'SURVIVED');
    assert.equal(results[1].ruleId, 'witness-gap');
    assert.equal(results[2].ruleId, 'witness-gap');
    assert.equal(results[3].ruleId, 'weakened-test');
    assert.equal(results[3].level, 'error');
  });

  it('percent-encodes URI path segments and rejects unsafe out-of-root/absolute paths', () => {
    const projectRoot = '/tmp/tmt-sarif-project';
    const baseUrl = pathToFileURL(projectRoot + '/');
    const report = {
      ...sampleReport,
      diagnostics: [
        { kind: 'SURVIVED', location: { file: 'src/transfer #1.js', line: 2, column: 1 }, rule: 'comparison-boundary/v1' },
        { kind: 'SURVIVED', location: { file: 'src/a%20b?c=1.ts', line: 3, column: 1 }, rule: 'comparison-boundary/v1' },
        { kind: 'SURVIVED', location: { file: 'src/料金 表.ts', line: 4, column: 1 }, rule: 'comparison-boundary/v1' },
        { kind: 'SURVIVED', location: { file: '../outside.js', line: 1, column: 1 }, rule: 'comparison-boundary/v1' },
        { kind: 'SURVIVED', location: { file: 'C:\\abs\\file.js', line: 1, column: 1 }, rule: 'comparison-boundary/v1' },
        { kind: 'SURVIVED', location: { file: '//server/share/file.js', line: 1, column: 1 }, rule: 'comparison-boundary/v1' },
        { kind: 'SURVIVED', location: { file: '/etc/passwd', line: 1, column: 1 }, rule: 'comparison-boundary/v1' },
      ],
    };
    const sarif = renderSarif(report);
    const results = sarif.runs[0].results;

    const uri0 = results[0].locations[0].physicalLocation.artifactLocation.uri;
    assert.equal(uri0, 'src/transfer%20%231.js');
    assert.equal(fileURLToPath(new URL(uri0, baseUrl)), resolve(projectRoot, 'src/transfer #1.js'));

    const uri1 = results[1].locations[0].physicalLocation.artifactLocation.uri;
    assert.equal(uri1, 'src/a%2520b%3Fc%3D1.ts');
    assert.equal(fileURLToPath(new URL(uri1, baseUrl)), resolve(projectRoot, 'src/a%20b?c=1.ts'));

    const uri2 = results[2].locations[0].physicalLocation.artifactLocation.uri;
    assert.equal(fileURLToPath(new URL(uri2, baseUrl)), resolve(projectRoot, 'src/料金 表.ts'));

    // Out-of-root, drive-letter, UNC, and absolute paths must not silently become relative URIs.
    assert.equal(results[3].locations, undefined);
    assert.equal(results[4].locations, undefined);
    assert.equal(results[5].locations, undefined);
    assert.equal(results[6].locations, undefined);
  });
});
