import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { browserBaselineSummary, chooseFormat, renderMarkdown, renderText, usage } from '../src/cli-output.mjs';

const scenarios = readFileSync(new URL('../verification/pict/report-format.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1).map(row => row.split('\t'));

const location = { file: 'src/cart.ts', line: 4, column: 13, start: 119, end: 121 };
const survivor = { site: 'a', location, rule: 'comparison-boundary/v1', operator: '>=', edit: [119, 121],
  replacement: '>', status: 'survived', evidence: 'reexecuted' };
const killed = { ...survivor, location: { ...location, line: 9 }, replacement: '>', status: 'killed' };
const reports = {
  Gaps: { schemaVersion: 1, runner: 'vitest', extraction: [{ file: 'src/cart.ts', path: 'fast' }],
    mutants: [survivor, killed], evaluation: 'evaluated', baseline: { status: 'passed', tests: 5 },
    diagnostics: [{ kind: 'INPUT GAP', site: 'a', location,
      witness: { input: 5000, operands: [5000, 5000], original: true, mutant: false, expectation: 'original' },
      suggestedTest: 'expect(shippingFee(5000)).toBe(0)' }] },
  Clean: { schemaVersion: 1, runner: 'vitest', extraction: [], mutants: [killed], diagnostics: [],
    evaluation: 'evaluated', baseline: { status: 'passed', tests: 5 } },
  BaselineFailed: { schemaVersion: 1, runner: 'vitest', extraction: [], mutants: [], diagnostics: [],
    evaluation: 'baseline_error', baseline: { status: 'failed', output: '', errors: [],
      failedTests: [{ file: 'test/bad.test.ts', name: 'fails', failures: ['expected 1 to be 2\n    at stack'] }] } },
  NoSites: { schemaVersion: 1, runner: 'vitest', extraction: [], mutants: [], diagnostics: [], evaluation: 'no_sites' },
};

for (const [format, terminal, outcome] of scenarios) {
  test(`report format: ${format} ${terminal} ${outcome}`, () => {
    const requested = { Unset: undefined, Text: 'text', Json: 'json' }[format];
    const chosen = chooseFormat(requested, terminal === 'Tty');
    assert.equal(chosen, format === 'Json' || (format === 'Unset' && terminal === 'Pipe') ? 'json' : 'text');
    const text = renderText(reports[outcome]);
    if (outcome === 'Gaps') {
      assert.doesNotMatch(text, /^src\/cart\.ts:4:13 {2}survived/m);
      assert.match(text, /^INPUT GAP src\/cart\.ts:4:13 {2}\[tmt-[0-9a-f]{16}\]$/m);
      assert.match(text, /^ {2}operands \(5000, 5000\): original true, edited false$/m);
      assert.match(text, /^ {2}suggested test: expect\(shippingFee\(5000\)\)\.toBe\(0\)$/m);
      assert.match(text, /^vitest, 5 baseline tests: 2 edits \(1 survived, 1 killed\), 1 test gap$/m);
    } else if (outcome === 'Clean') {
      assert.match(text, /^vitest, 5 baseline tests: 1 edit \(1 killed\), 0 test gaps$/m);
      assert.doesNotMatch(text, /Test gaps:/);
    } else if (outcome === 'BaselineFailed') {
      assert.match(text, /baseline failed/);
      assert.match(text, /^ {2}FAILED test\/bad\.test\.ts > fails$/m);
      assert.match(text, /^ {4}expected 1 to be 2$/m);
      assert.doesNotMatch(text, /at stack|edits/);
    } else {
      assert.equal(text, 'No edit sites in the selected scope.');
    }
  });
}

test('an unknown format is rejected', () => {
  assert.throws(() => chooseFormat('yaml', true), /Expected --format text\|json/);
});

test('text output neutralizes control sequences from the analyzed project', () => {
  const text = renderText({ ...reports.BaselineFailed, baseline: { status: 'failed',
    failedTests: [{ file: 'a.test.ts', name: 'x\u001b[2Jy\u0000', failures: ['\u009b31m boom'] }] } });
  assert.doesNotMatch(text, /[\u0000\u001b\u009b]/);
  assert.match(text, /xy\?/);
});

test('baseline output strips ANSI styling and replaces standalone controls', () => {
  const text = renderText({ runner: 'e2e', evaluation: 'baseline_error',
    baseline: { status: 'error', output: '[WebServer] \x1b[31mError\x1b[39m: \x1b[2mfailed\x1b[0m controls: \x07\x85\x1b' } });
  assert.match(text, /\[WebServer\] Error: failed controls: \?\?\?/);
});

test('text output covers source rewrites, witnesses, parse failures and a silent baseline error', () => {
  const text = renderText({ runner: 'vitest', evaluation: 'incomplete', baseline: { status: 'passed', tests: [1, 2] },
    extraction: [{ file: 'src/bad.ts', path: 'diagnostic', reason: 'outside-l1', diagnostics: [{ message: 'Expression expected.' }] }],
    mutants: [
      { location, mutatorName: 'ArrowFunction', original: '(a) =>\n a', replacement: '() => undefined', status: 'killed' },
      { location, rule: 'comparison-threshold/v1', operator: '>=', replacement: '17', status: 'unreached' },
    ],
    diagnostics: [{ kind: 'INPUT GAP', rule: 'substitute-number/v1', location,
      witness: { arguments: [90, 100], original: true, mutant: false },
      seed: { file: 'test/q.test.ts', test: 'accepts' }, verification: { status: 'confirmed' } }, {}] }, { verbose: true });
  assert.match(text, /^SKIPPED src\/bad\.ts: outside-l1\n {2}Expression expected\.$/m);
  assert.match(text, /killed {2}ArrowFunction: \(a\) => -> \(\) => undefined$/m);
  assert.match(text, /unreached {2}comparison-threshold\/v1: replace with 17$/m);
  assert.match(text, /^INPUT GAP src\/cart\.ts:4:13 {2}substitute-number\/v1 {2}\[tmt-[0-9a-f]{16}\]$/m);
  assert.match(text, /^ {2}arguments \(90, 100\): original true, edited false$/m);
  assert.match(text, /^ {2}based on: test\/q\.test\.ts > accepts$/m);
  assert.match(text, /^ {2}verification: confirmed$/m);
  assert.match(text, /^GAP \(unknown location\) {2}\[tmt-[0-9a-f]{16}\]$/m);
  assert.match(text, /^vitest, 2 baseline tests: 2 edits \(1 killed, 1 unreached\), 2 test gaps, evaluation incomplete$/m);
  const silent = renderText({ evaluation: 'baseline_error', baseline: { status: 'error', output: 'line 1\nconfig broke\n' } });
  assert.match(silent, /baseline error/);
  assert.match(silent, /^ {2}config broke$/m);
  assert.match(renderText({ evaluation: 'baseline_error', baseline: { status: 'error', errors: ['Unhandled\nmore'] } }), /^ {2}ERROR Unhandled$/m);
});

test('help starts with usage and names every option the CLI parses', () => {
  assert.match(usage, /^Usage: targeted-mutation /);
  const cli = readFileSync(new URL('../bin/tmt.mjs', import.meta.url), 'utf8');
  const options = [...cli.matchAll(/^\s+'?([a-z-]+)'?: \{ type: '(?:string|boolean)'/gm)].map(match => match[1]);
  assert.ok(options.length >= 17, `parsed ${options.length} options`);
  for (const option of options) assert.ok(usage.includes(`--${option}`), `--${option} is undocumented`);
});

test('the text report has an exact layout', () => {
  assert.equal(renderText(reports.Gaps), [
    'Test gaps:',
    'INPUT GAP src/cart.ts:4:13  [tmt-7577eeeb9650642c]',
    '  operands (5000, 5000): original true, edited false',
    '  suggested test: expect(shippingFee(5000)).toBe(0)',
    '',
    'vitest, 5 baseline tests: 2 edits (1 survived, 1 killed), 1 test gap',
  ].join('\n'));
  assert.equal(renderText(reports.Gaps, { verbose: true }), [
    'src/cart.ts:4:13  survived  comparison-boundary/v1: >= -> >',
    'src/cart.ts:9:13  killed  comparison-boundary/v1: >= -> >',
    '',
    'Test gaps:',
    'INPUT GAP src/cart.ts:4:13  [tmt-7577eeeb9650642c]',
    '  operands (5000, 5000): original true, edited false',
    '  suggested test: expect(shippingFee(5000)).toBe(0)',
    '',
    'vitest, 5 baseline tests: 2 edits (1 survived, 1 killed), 1 test gap',
  ].join('\n'));
  assert.equal(renderText(reports.Clean), 'vitest, 5 baseline tests: 1 edit (1 killed), 0 test gaps');
  assert.equal(renderText(reports.Clean, { verbose: true }), [
    'src/cart.ts:9:13  killed  comparison-boundary/v1: >= -> >', '',
    'vitest, 5 baseline tests: 1 edit (1 killed), 0 test gaps',
  ].join('\n'));
  assert.equal(renderText(reports.BaselineFailed), [
    'The test suite did not pass before any edit (baseline failed). Fix it and run again.',
    '  FAILED test/bad.test.ts > fails',
    '    expected 1 to be 2',
  ].join('\n'));
});

test('sparse reports render without invented entries', () => {
  assert.equal(renderText({ runner: 'playwright', evaluation: 'evaluated' }), 'playwright: 0 edits (none), 0 test gaps');
  assert.equal(renderText({ runner: 'vitest', evaluation: 'evaluated', extraction: [{ file: 'a.ts', path: 'fast' }],
    mutants: [{ location, replacement: '>', status: 'killed' }, { location, operator: '>', replacement: '>x', status: 'killed' },
      { location, operator: '>', replacement: 'x>=', status: 'killed' }],
    diagnostics: [{ kind: 'INPUT GAP', location }] }, { verbose: true }), [
    'src/cart.ts:4:13  killed  edit: replace with >',
    'src/cart.ts:4:13  killed  edit: replace with >x',
    'src/cart.ts:4:13  killed  edit: replace with x>=',
    '', 'Test gaps:', 'INPUT GAP src/cart.ts:4:13  [tmt-7577eeeb9650642c]', '',
    'vitest: 3 edits (3 killed), 1 test gap',
  ].join('\n'));
  assert.equal(renderText({ evaluation: 'no_sites', extraction: [{ file: 'b.ts', path: 'diagnostic' }, { file: 'c.ts', path: 'diagnostic', reason: 'source-limit' }] }),
    'SKIPPED b.ts: not analyzed\nSKIPPED c.ts: source-limit\n\nNo edit sites in the selected scope.');
  assert.equal(renderText({ evaluation: 'baseline_error' }),
    'The test suite did not pass before any edit (baseline unknown). Fix it and run again.');
  assert.equal(renderText({ evaluation: 'baseline_error', baseline: { status: 'failed', failedTests: [{ file: 'a', name: 'b' }] } }),
    'The test suite did not pass before any edit (baseline failed). Fix it and run again.\n  FAILED a > b');
});

test('runner output is shown only when nothing more specific explains a baseline error', () => {
  const output = '\n' + Array.from({ length: 25 }, (_, index) => `line ${index + 1}`).join('\n') + '\n\n';
  const shown = renderText({ evaluation: 'baseline_error', baseline: { status: 'error', output } }).split('\n');
  assert.equal(shown.length, 21);
  assert.deepEqual([shown[1], shown.at(-1)], ['  line 6', '  line 25']);
  const header = 'The test suite did not pass before any edit (baseline error). Fix it and run again.';
  assert.equal(renderText({ evaluation: 'baseline_error', baseline: { status: 'error', output: '  \n' } }), header);
  assert.equal(renderText({ evaluation: 'baseline_error', baseline: { status: 'error', output, errors: ['\n  Unhandled rejection  \nstack'] } }),
    `${header}\n  ERROR Unhandled rejection\n    stack`);
  assert.equal(renderText({ evaluation: 'baseline_error', baseline: { status: 'error', output, errors: [' \n '],
    failedTests: [{ file: 'a', name: 'b', failures: [] }] } }), `${header}\n  FAILED a > b\n  ERROR `);
});

test('a Playwright witness gap shows its requirement, test file and verification', () => {
  const text = renderText({ runner: 'playwright', evaluation: 'evaluated', baseline: { status: 'passed', tests: [1] },
    mutants: [{ location, rule: 'logical-operand/v1', operator: '||', replacement: '!valid', status: 'survived' },
      { location, rule: 'logical-operator/v1', operator: '||', replacement: ' && ', status: 'killed' }],
    diagnostics: [{ kind: 'SURVIVED', location, requirement: 'Saving disables the button.', suggestedTestFile: 'variants/pending.ts',
      verification: { baselineWithWitness: 'passed', rewriteWithWitness: 'failed' } }] }, { verbose: true });
  assert.equal(text, [
    'src/cart.ts:4:13  survived  logical-operand/v1: replace with !valid',
    'src/cart.ts:4:13  killed  logical-operator/v1: || -> &&',
    '', 'Test gaps:', 'SURVIVED src/cart.ts:4:13  [tmt-c91e616fb41e7862]',
    '  requirement: Saving disables the button.',
    '  suggested test file: variants/pending.ts',
    '  verification: original passed, edited failed',
    '', 'playwright, 1 baseline test: 2 edits (1 survived, 1 killed), 1 test gap',
  ].join('\n'));
});

test('renderText shows compact reached-by hint only for survivors without a richer diagnostic and prebuilt-assets note when all Playwright edits are unreached', () => {
  const report = {
    schemaVersion: 1,
    runner: 'playwright',
    mutators: 'full',
    evaluation: 'evaluated',
    baseline: { status: 'passed', tests: 2 },
    mutants: [
      {
        id: 'm1',
        location: { file: 'src/Overview.tsx', line: 360, column: 10 },
        mutatorName: 'EqualityOperator',
        original: 'a === b',
        replacement: 'a !== b',
        status: 'survived',
        evidence: 'reexecuted',
        reachedTests: [
          { id: 't1', project: 'chromium', file: 'e2e/overview.spec.ts', name: 'renders overview' },
          { id: 't2', project: 'chromium', file: 'e2e/overview.spec.ts', name: 'filters list' },
          { id: 't3', project: 'chromium', file: 'e2e/overview.spec.ts', name: 'refreshes' },
        ],
      },
      {
        id: 'm2',
        location: { file: 'src/Overview.tsx', line: 362, column: 10 },
        mutatorName: 'nullish-fallback/v1',
        original: 'x ?? 0',
        replacement: 'x || 0',
        status: 'survived',
        evidence: 'reexecuted',
        reachedTests: [
          { id: 't1', project: 'chromium', file: 'e2e/overview.spec.ts', name: 'renders overview' },
        ],
      },
    ],
    diagnostics: [
      {
        kind: 'INPUT GAP',
        site: 'm2',
        location: { file: 'src/Overview.tsx', line: 362, column: 10 },
        rule: 'nullish-fallback/v1',
        expression: 'x ?? 0',
        missing: 'a test in which `x` is 0',
        mutations: [{ rule: 'nullish-fallback/v1', replacement: 'x || 0' }],
      },
    ],
  };
  const text = renderText(report);
  assert.match(text, /EqualityOperator: a === b -> a !== b {2}\(reached by: e2e\/overview\.spec\.ts > renders overview; e2e\/overview\.spec\.ts > filters list, \+1 more\)/);
  assert.doesNotMatch(text, /nullish-fallback\/v1:.*\(reached by:/);

  const allUnreachedText = renderText({
    schemaVersion: 1,
    runner: 'playwright',
    mutators: 'targeted',
    evaluation: 'evaluated',
    baseline: { status: 'passed', tests: 3 },
    mutants: [
      {
        site: 's1',
        location: { file: 'src/Overview.tsx', line: 10, column: 5 },
        rule: 'comparison-boundary/v1',
        operator: '>=',
        replacement: '>',
        status: 'unreached',
      },
    ],
    diagnostics: [],
  });
  assert.match(allUnreachedText, /external daemon or serves a prebuilt UI bundle/);

  const unconfirmedBundleText = renderText({
    schemaVersion: 1,
    runner: 'playwright',
    mutators: 'targeted',
    operatorExecution: 'source-rewrite',
    sessionFallbackReason: 'no-runtime-switch-observations',
    sourceApplication: 'unconfirmed',
    evaluation: 'incomplete',
    baseline: { status: 'passed', tests: 1 },
    mutants: [
      {
        site: 's1',
        location: { file: 'src/Overview.tsx', line: 358, column: 5 },
        rule: 'comparison-boundary/v1',
        operator: '>=',
        replacement: '>',
        status: 'unevaluated',
        sourceVerdict: 'survived',
        statusReason: 'No runtime switch observations were recorded and no source-rewrite edit changed test behavior; edits may not have reached the running app',
      },
    ],
    diagnostics: [],
  });
  assert.match(unconfirmedBundleText, /Warning: no runtime switch observations were recorded and source-rewrite edits may not have reached the app/);
  assert.match(unconfirmedBundleText, /external daemon or serves a prebuilt UI bundle/);
  assert.doesNotMatch(unconfirmedBundleText, /Test gaps:/);
});

test('error edits show one line of the reason or runner failure', () => {
  for (const detail of [{ statusReason: '\n  runner timed out\nstack', errors: ['secondary'] }, { errors: ['\n  runner timed out\nstack'] }, { errors: [], output: 'banner\nrunner timed out\n\n' }]) {
    const text = renderText({ ...reports.Clean, mutants: [{ ...killed, status: 'error', ...detail }] });
    assert.match(text, /  error  .*\(runner timed out\)/);
    assert.doesNotMatch(text, /stack|secondary|banner/);
  }
});

test('e2e timeout shows startup diagnostics and hints without suggesting a narrower suite', () => {
  const text = renderText({ runner: 'e2e', evaluation: 'baseline_error', baseline: {
    status: 'timeout', errors: ['No tests ran'], hints: ['next dev --webpack'], output: 'service unavailable',
  } });
  assert.match(text, /No tests ran/);
  assert.match(text, /service unavailable/);
  assert.match(text, /next dev --webpack/);
  assert.doesNotMatch(text, /--test /);
});

test('browser timeouts retain the baseline limit and runner reason', () => {
  for (const runner of ['playwright', 'e2e']) {
    const statusReason = runner === 'playwright' ? 'Playwright timed out after 5s' : 'e2e timed out during the test run.';
    const text = renderText({ runner, evaluation: 'baseline_error', baseline: { status: 'timeout', statusReason } });
    assert.ok(text.includes(statusReason));
    assert.match(text, /--baseline-timeout <seconds>/);
  }
});

test('browser summary skips trailing JSON delimiters', async () => {
  const { browserBaselineSummary } = await import('../src/cli-output.mjs');
  assert.equal(browserBaselineSummary({ errors: ['startup'], output: 'bad config\n  ]\n}' }), 'Baseline failed: startup bad config');
});

test('e2e baseline counts exclude skipped cases', () => {
  const report = { runner: 'e2e', evaluation: 'evaluated', baseline: { status: 'passed', tests: [{ status: 'passed' }, { status: 'skipped' }] } };
  for (const render of [renderText, renderMarkdown]) assert.match(render(report), /1 baseline test\b/);
});

test('browser baseline summary prints a classified error only once', () => {
  const output = 'UNKNOWN_TARGET: missing browser';
  const statusReason = 'configuration: ' + output;
  assert.equal(browserBaselineSummary({ status: 'error', statusReason, output }), 'Baseline failed: ' + statusReason);
});

test('browser baseline summary retains detail beyond the displayed reason', () => {
  const prefix = 'x'.repeat(500);
  const output = 'missing browser';
  assert.equal(browserBaselineSummary({ statusReason: prefix + output, output }), 'Baseline failed: ' + prefix + ' ' + output);
});

test('session fallback explains comparisons without a runtime switch', () => {
  const report = { ...reports.Clean, sessionFallbackReason: 'comparison-without-runtime-switch' };
  assert.match(renderText(report), /Session fallback: .*runtime switch.*\(comparison-without-runtime-switch\)/);
});

test('Playwright audit separates inconclusive edits from confirmed results', () => {
  const report = { ...reports.Clean, runner: 'playwright' };
  assert.match(renderText({ ...report, audit: { reexecuted: 1, inconclusive: 1 } }), /Audit: 1 edit reexecuted, 1 inconclusive\./);
  assert.match(renderText({ ...report, audit: { reexecuted: 2 } }), /Audit: 2 edits reexecuted\./);
});

test('summary counts distinct survivors only when the covering gap is visible', () => {
  const gap = { ...reports.Gaps.diagnostics[0], findingId: 'tmt-visible' };
  const other = { ...survivor, id: 'b', rule: 'BooleanLiteral' };
  for (const coveredBy of [{ site: 'a' }, { findingId: gap.findingId }]) {
    const extra = { ...other, coveredBy };
    const report = { ...reports.Gaps, mutators: 'full', mutants: [survivor, extra, extra], diagnostics: [gap, gap] };
    assert.match(renderText(report), /1 test gap \(\+1 covered by another gap\)/);
    assert.doesNotMatch(renderText({ ...report, diagnostics: [] }), /covered by another gap/);
    assert.doesNotMatch(renderText({ ...report, mutants: [survivor, other] }), /covered by another gap/);
  }
});

test('no-sites hints occupy one line in both formats', () => {
  for (const render of [renderText, renderMarkdown]) {
    const output = render({ ...reports.NoSites, scannedFiles: 1, noSitesHint: 'Nearest\nsite\u2028here' });
    assert.match(output, /Nearest site here/);
  }
});

test('function summaries count only omitted all-killed groups', async t => {
  const { summarizeByFunction } = await import('../src/function-summary.mjs');
  const root = mkdtempSync(join(tmpdir(), 'summary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'real.ts'), 'const x = 1;\nfunction a() { return x; }\nfunction b() { return x; }');
  const at = line => ({ ...killed, location: { file: 'real.ts', line, column: 16 } });
  for (const count of [0, 1, 2]) {
    const mutants = [killed, at(1), ...[at(2), at(3)].slice(0, count)];
    const functionSummary = summarizeByFunction({ mutants }, root);
    assert.equal(functionSummary.length, 0);
    if (count) assert.match(renderText({ ...reports.Clean, mutants, functionSummary }), /Files:[\s\S]*\n\n[12] functions? with all edits killed omitted/);
    for (const render of [renderText, renderMarkdown]) {
      const output = render({ ...reports.Clean, mutants, functionSummary });
      if (count) assert.ok(output.includes(`${count} function${count === 1 ? '' : 's'} with all edits killed omitted.`), output);
      else assert.doesNotMatch(output, /all edits killed omitted/);
    }
  }
});

test('assertion advice depends on whether the return value changed', () => {
  for (const status of ['same', 'changed']) {
    const gap = { kind: 'ASSERTION GAP', site: 'a', location, rule: survivor.rule, returnValue: { status } };
    const text = renderText({ runner: 'vitest', evaluation: 'evaluated', baseline: { tests: 1 }, mutants: [survivor], diagnostics: [gap] });
    assert.equal(text.includes('add a test input where this difference reaches the return value or a side effect'), status === 'same', text);
    assert.equal(text.includes('add an assertion on what this value decides'), status !== 'same', text);
  }
});

test('external evidence keeps assertion advice for identical returns', () => {
  for (const evidence of [{ strengthens: { kind: 'state' } }, { uiDiffs: [{}] }, { effects: { nowRuns: [{ location }] }, uiDiffs: [] }]) {
    const gap = { kind: 'ASSERTION GAP', site: 'a', location, rule: survivor.rule, returnValue: { status: 'same' }, ...evidence };
    const text = renderText({ runner: 'vitest', evaluation: 'evaluated', baseline: { tests: 1 }, mutants: [survivor], diagnostics: [gap] });
    assert.equal(text.includes('add an assertion on what this value decides'), !('effects' in evidence), text);
  }
});

test('changed scope hints show diff ranges alongside baseline failures', async () => {
  const { changedScopeHints } = await import('../src/cli-output.mjs');
  const hints = changedScopeHints([{ file: 'src/a.ts', changed: [[2, 2], [5, 8]] }, { file: 'new.ts' }, { file: 'removed.ts', changed: [] }]);
  for (const render of [renderText, renderMarkdown]) {
    const output = render({ evaluation: 'baseline_error', baseline: { status: 'failed', hints, failedTests: [{ file: 'a.test.ts', name: 'broken' }] } });
    assert.match(output, /broken/);
    assert.match(output, /src\/a.ts:2,5-8/);
    assert.match(output, /new.ts \(all lines\)/);
    assert.match(output, /removed.ts \(deletions only\)/);
  }
});

test('changed scope hints follow advice and bound files and ranges on one line', async () => {
  const { changedScopeHints } = await import('../src/cli-output.mjs');
  for (const [files, ranges, controls] of [
    [1, 1, false], [300, 9, true], [300, 8, false], [1, 9, false], [300, 1, true],
    [1, 8, true], [10, 8, true], [10, 1, false], [10, 9, true],
  ] as const) {
    const changed = Array.from({ length: ranges }, (_, i): [number, number] => [2*i+1, 2*i+1]);
    const scope = Array.from({ length: files }, (_, i) => ({ file: (controls ? 'src\\a\nb\tc\x1b[31m' : 'src/') + i + '.ts', changed }));
    const hints = changedScopeHints(scope, ['Fix tsconfig.json']);
    assert.equal(hints[0], 'Fix tsconfig.json');
    assert.equal(hints.length, 1 + Math.min(files, 10) + Number(files > 10));
    if (files > 10) assert.equal(hints.at(-1), '+290 more changed files');
    assert.ok(hints[1].includes(controls ? 'src/a b c0.ts:' : 'src/0.ts:'));
    assert.equal(hints[1].split(':').at(-1), (ranges === 1 ? '1' : '1,3,5,7,9,11,13,15') + (ranges > 8 ? ' (+1 more)' : ''));
  }
});

test('isolated fallback explains worker problems and suggests isolation only when no warm trial ran', () => {
  for (const [reason, explanation] of Object.entries({
    'late-error': 'uncaughtException/unhandledRejection after a test finished',
    'open-handles': 'active timers or handles left open',
    'writes-files': 'modified workspace files',
    'child-process': 'spawned a subprocess or worker',
    port: 'bound a network socket',
    'vm-context': 'created a separate VM context',
    'changes-globals': 'tests modify global state',
  })) {
    for (const inWorker of [0, 1]) {
      const text = renderText({ ...reports.Clean, trials: { isolated: 1, inWorker, fallbackReasons: { [reason]: 1 } } });
      assert.ok(text.includes(`Isolated fallback (1 edit): 1 ${reason} (${explanation}).`), text);
      assert.equal(text.includes('--isolated-trials'), inWorker === 0);
    }
  }
});

test('unknown fallback reasons cannot inject terminal controls', () => {
  let seed = 12345;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let i = 0; i < 100; i++) {
    const controls = Array.from({ length: 8 }, () => {
      const code = next() % 65;
      return String.fromCharCode(code < 32 ? code : code + 95);
    }).join('');
    const reason = `unknown${controls}\x1b[31mend`;
    const text = renderText({ ...reports.Clean, trials: { isolated: 1, inWorker: 0, fallbackReasons: { [reason]: 1 } } });
    assert.match(text, /Isolated fallback \(1 edit\): 1 unknown[^\p{Cc}]*end\./u);
    assert.doesNotMatch(text, /--isolated-trials/);
  }
});

test('isolated fallback keeps stop details, counts and legacy hints', () => {
  for (const reason of ['worker-stopped', 'cannot-run-again', 'control-differs', 'server-restart-limit']) {
    const trials = { inWorker: 0, isolated: 3, fallbackReasons: { [reason]: 1, other: 2 }, workerStopReasons: { closed: 1 } };
    const detail = reason === 'worker-stopped' ? ' (1 edit after closed)' : '';
    assert.ok(renderText({ ...reports.Clean, trials }).includes(`Isolated fallback (3 edits): 2 other, 1 ${reason}${detail}. Use --isolated-trials to skip warm attempts.`));
  }
});

test('isolated fallback requires both edits and reasons and orders ties by name', () => {
  for (const trials of [{ isolated: 0, fallbackReasons: { port: 1 } }, { isolated: 1 }]) {
    assert.doesNotMatch(renderText({ ...reports.Clean, trials }), /Isolated fallback/);
  }
  const trials = { isolated: 4, inWorker: 0, fallbackReasons: { zebra: 1, alpha: 1, middle: 2 } };
  assert.match(renderText({ ...reports.Clean, trials }), /Isolated fallback \(4 edits\): 2 middle, 1 alpha, 1 zebra\./);
});

test('worker stop details stay on one line and own-process needs no isolation hint', () => {
  const trials = { isolated: 1, inWorker: 0, fallbackReasons: { 'worker-stopped': 1 },
    workerStopReasons: { 'a\nb\tc\x1b[31md\u2028e\u2029f': 1 } };
  assert.ok(renderText({ ...reports.Clean, trials }).includes('1 edit after a b cd e f'));
  const own = renderText({ ...reports.Clean, trials: { isolated: 1, inWorker: 0, fallbackReasons: { 'own-process': 1 } } });
  assert.match(own, /own-process \(tests need their own process\)/);
  assert.doesNotMatch(own, /--isolated-trials/);
});
