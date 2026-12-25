import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alignNodeTrial } from '../src/node-test.mjs';
import { trialReason, verdict } from '../src/analysis.mjs';
import { analyzeOperators } from '../src/operator-analysis.mjs';
import { renderText } from '../src/cli-output.mjs';
import { validateAndExpandInputs } from '../src/project-config.mjs';

const a = { file: 'a.test.ts', id: 'a', name: 'big(10) is true', status: 'passed' };
const b = { ...a, id: 'b', name: 'fixed' };
const baseline = { tests: [a, b] };
for (const failed of [true, false]) for (const rename of [true, false]) {
  const status = failed ? 'failed' : 'passed';
  const first = { ...a, status, name: rename ? 'big(10) is false' : a.name };
  for (const [inventory, tests] of Object.entries({
    same: [first, b], missing: [first], moved: [first, { ...b, file: 'c.test.ts' }], duplicate: [first, first],
  })) {
    test(`verdict with ${inventory} inventory, ${status}, renamed=${rename}`, () => {
      const expected = inventory !== 'same' || (rename && !failed) ? 'unstable' : failed ? 'killed' : 'survived';
      assert.equal(verdict({ status, tests }, baseline), expected);
    });
  }
}

test('a known failure still counts when another title changes', () => {
  assert.equal(verdict({ status: 'failed', tests: [{ ...a, name: 'changed' }, { ...b, status: 'failed' }] }, baseline), 'killed');
  assert.equal(verdict({ status: 'failed', tests: [{ ...a, name: 'changed' }, b] }, baseline), 'unstable');
});

test('bail only tolerates a dynamic title if all tests ran', () => {
  const changed = { ...a, name: 'changed', status: 'failed' };
  const run = { status: 'failed', bailed: true };
  assert.equal(verdict({ ...run, tests: [changed, b] }, baseline), 'killed');
  assert.equal(verdict({ ...run, tests: [changed, { ...b, status: 'skipped' }] }, baseline), 'unstable');
  assert.equal(verdict({ ...run, tests: [changed] }, baseline), 'unstable');
  assert.equal(verdict({ ...run, tests: [{ ...changed, id: 'new' }, b] }, baseline), 'unstable');
});

test('audit needs a conclusive verdict when edits are unstable', async () => {
  const unexpected = async (): Promise<never> => { throw new Error('Unexpected analysis path'); };
  for (const extra of [undefined, 'unevaluated', 'prior', 'killed', 'survived', 'timeout']) {
    const mutants = ['unstable', ...(extra ? [extra] : [])].map((status, index) => ({
      id: String(index), location: { file: 'a.ts', line: 1, column: 1, start: 0, end: 1 },
      ...(status === 'prior' ? { status: 'killed', evidence: 'prior-report' } : { status }),
    }));
    const report = await analyzeOperators('.', [], { audit: true }, {
      analyze: async () => ({ evaluation: 'evaluated', mutants, diagnostics: [] }),
      prepareAnalysis: unexpected, completeAnalysis: unexpected, analyzeConventional: unexpected,
    });
    const incomplete = !extra || extra === 'unevaluated' || extra === 'prior';
    assert.equal(report.evaluation, incomplete ? 'incomplete' : 'evaluated', extra);
    assert.equal(/1 edit was unstable and no edit in this run reached a stable verdict/.test(renderText({ evaluation: report.evaluation, mutants })), incomplete);
  }
});

test('an error takes precedence over unstable verdicts', () => {
  const mutants = [{ status: 'unstable' }, { status: 'error' }];
  assert.doesNotMatch(renderText({ evaluation: 'incomplete', mutants }), /Test names may change/);
});

test('node titles are part of identity even for a failed trial with equal counts', () => {
  const original = { ...a, testFile: a.file };
  const trial = { ...original, name: 'changed', status: 'failed' };
  const { tests, baselineTests } = alignNodeTrial({ files: [a.file], tests: [trial] }, { tests: [original] });
  const run = { status: 'failed', tests };
  const status = verdict(run, { tests: baselineTests });
  assert.equal(status, 'unstable');
  assert.match(trialReason(status, run, { tests: baselineTests }), /missing.*big.*extra.*changed/);
});

test('file summaries distinguish unevaluated edits', () => {
  const mutants = ['unevaluated', 'timeout', 'killed'].map((status, i) => ({ status, location: { file: i === 2 ? 'b.ts' : 'a.ts' } }));
  assert.match(renderText({ evaluation: 'evaluated', mutants }), /a\.ts +2 edits .*1 timeout, 1 unevaluated\)/);
});

test('a shared transform header does not hide distinct causes', () => {
  const header = 'Transform failed with 1 error:';
  const errors = ['Tsconfig not found', 'Missing import'].map(reason => header + '\n' + reason);
  const text = renderText({ evaluation: 'baseline_error', baseline: { status: 'error', fileErrors: [{ file: 'a.ts', message: errors[0] }], errors } });
  assert.equal(text.match(/Tsconfig not found/g)?.length, 1);
  assert.match(text, /Missing import/);
});

test('baseline messages normalize CRLF and show at most 20 content lines', () => {
  const message = Array.from({ length: 3000 }, (_, i) => 'cause ' + i).join('\r\n');
  const text = renderText({ evaluation: 'baseline_error', baseline: { status: 'error', errors: [message] } });
  assert.match(text, /cause 0\n/);
  assert.match(text, /cause 19\n    .*2980 lines omitted/);
  assert.doesNotMatch(text, /cause 20/);
});

test('directory hints select existing tests or stay generic', t => {
  const root = mkdtempSync(join(tmpdir(), 'test-hint-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['test.mts', 'spec.ts', 'test.js', '[id]', 'empty']) {
    mkdirSync(join(root, dir));
    if (dir !== 'empty') writeFileSync(join(root, dir, dir === '[id]' ? 'a.test.ts' : 'a.' + dir), '');
    assert.throws(() => validateAndExpandInputs(root, [], { test: [dir + '/'] }), (error: Error) => {
      assert.match(error.message, /--test .*directory/);
      if (dir === '[id]' || dir === 'empty') assert.doesNotMatch(error.message, /try /);
      else assert.ok(error.message.includes(dir + '/**/*.' + dir), error.message);
      return true;
    });
  }
});

test('type checking fallback and exclusion help give actionable examples', async () => {
  const { usage } = await import('../src/cli-output.mjs');
  assert.ok(usage.includes("--test 'test/**/*.test.ts' --test '!test/slow/**'"));
  const { classifyVitestSessionSupport } = await import('../src/vitest.mjs');
  assert.match(classifyVitestSessionSupport('4.0.0', [{ typecheck: { enabled: true } }]).reason ?? '', /warm session.*--config.*enabled: false.*--test.*source-rewrite/);
});

test('interrupted trials retain elapsed time unless a final duration was reported', async () => {
  const { sessionTrialsMs } = await import('../src/conventional.mjs');
  assert.equal(sessionTrialsMs([{ trialsStartedAt: 100 }, { error: 'timeout' }], 825), 725);
  assert.equal(sessionTrialsMs([{ trialsStartedAt: 100 }, { trialsMs: 30, trials: {} }], 825), 30);
  assert.equal(sessionTrialsMs([{ baselinePassedAt: 50 }, { error: 'teardown overran' }], 825), undefined);
  assert.equal(sessionTrialsMs([], 825), undefined);
});

test('unstable trials show bounded, single-line inventory differences', async () => {
  const { assessTrial } = await import('../src/standard-plan.mjs');
  const tests = [{ ...b, id: 'outside', status: 'skipped' }, { ...b, id: 'later', status: 'todo' }, { ...a, name: 'new\n\x1btitle' }, { ...b, id: 'extra', name: 'added' }];
  const expected = [a, b, { ...b, id: 'third', name: 'third' }];
  const result = assessTrial({ snapshot: { tests, errors: [], reason: 'passed' }, records: [{ hits: 1 }] } as any,
    new Map(expected.map(t => [t.id, t])) as any, 100);
  assert.equal(result.status, 'unstable');
  assert.doesNotMatch(result.statusReason, /[\n\x1b]/);
  assert.doesNotMatch(result.statusReason, /extra "fixed"/);
  assert.match(result.statusReason, /renamed.*big.*new.*title.*missing.*fixed.*extra.*added.*1 more/i);
  const text = renderText({ evaluation: 'incomplete', mutants: [{ ...result }] });
  assert.match(text, /renamed.*new.*title/i);
  assert.doesNotMatch(text, /Test names may change/);
});

test('unstable inventory excludes tests omitted after bail or a module load failure', () => {
  const reference = { tests: [a, { ...b, testFile: b.file }] };
  for (const flags of [{ bailed: true }, { failedLoadFiles: [b.file] }]) {
    const run = { status: 'failed', tests: [{ ...a, status: 'failed' }, { ...b, id: 'new', name: 'added' }], ...flags };
    assert.equal(trialReason(verdict(run, reference), run, reference), 'Test inventory: extra "added"');
  }
});

test('unstable inventory shows status changes and truncates by Unicode code point', () => {
  const name = 'x'.repeat(70) + '😀yz';
  const reference = { tests: [{ ...a, name }] };
  const run = { status: 'passed', tests: [{ ...a, name, status: 'skipped' }] };
  assert.equal(trialReason(verdict(run, reference), run, reference),
    `Test inventory: status changed "${'x'.repeat(70)}😀…" (passed → skipped)`);
});
