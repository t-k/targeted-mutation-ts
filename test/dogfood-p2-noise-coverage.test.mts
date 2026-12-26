import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { strengthenAssertions } from '../src/assertion-strength.mjs';
import { collectMutations } from '../src/builtin-mutations.mjs';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));
const modulesDir = resolve(dirname(createRequire(import.meta.url).resolve('vitest/package.json')), '..');

async function project(files: Record<string, string>, action: (root: string) => unknown): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-p2-noise-')));
  try {
    symlinkSync(modulesDir, join(root, 'node_modules'), 'dir');
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    await action(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const analyze = (root: string, ...args: string[]) => {
  const run = spawnSync(process.execPath, [cli, 'analyze', root, ...args, '--format', 'json'], { encoding: 'utf8' });
  assert.ok(run.stdout, run.stderr);
  return { ...run, report: JSON.parse(run.stdout) };
};

// --- O-1: a project whose coverage thresholds fail ----------------------------------------------------------

// Fails the run the way Vitest's own providers do when a threshold is not met: every test passes, the exit code is 1.
const thresholdProvider = `
export default {
  takeCoverage() {},
  getProvider() {
    let context;
    return {
      name: 'custom',
      initialize(vitest) { context = vitest; },
      resolveOptions() { return context.config.coverage; },
      clean() {},
      onAfterSuiteRun() {},
      generateCoverage() { return {}; },
      reportCoverage() { if (context.config.coverage.thresholds.lines > 0) process.exitCode = 1; },
    };
  },
};
`;
const coverageProject = {
  'coverage-provider.mjs': thresholdProvider,
  'vitest.config.mjs': "export default { test: { coverage: { enabled: true, provider: 'custom', customProviderModule: './coverage-provider.mjs', thresholds: { lines: 100 } } } };\n",
  'subject.ts': 'export const adult = (age: number) => age >= 18;\n',
  'subject.test.ts': "import { expect, it } from 'vitest';\nimport { adult } from './subject';\nit('knows an adult', () => { expect([adult(17), adult(18)]).toEqual([false, true]); });\n",
};

test('O-1: the coverage fixture passes its tests and still fails plain `vitest run` on the threshold', () => project(coverageProject, root => {
  const run = spawnSync(process.execPath, [join(modulesDir, 'vitest/vitest.mjs'), 'run'], { cwd: root, encoding: 'utf8' });
  assert.equal(run.status, 1, run.stderr + run.stdout);
  assert.match(run.stdout, /1 passed/);
}));

for (const [label, args] of [
  ['--test', ['--test', 'subject.test.ts']],
  ['--isolated-trials', ['--isolated-trials']],
] as const) {
  test(`O-1: ${label} evaluates a project whose coverage threshold fails`, () => project(coverageProject, root => {
    const { report, stderr } = analyze(root, 'subject.ts', ...args);
    assert.equal(report.evaluation, 'evaluated', JSON.stringify(report.baseline) + stderr);
    assert.equal(report.baseline.tests, 1);
    assert.deepEqual([...new Set(report.mutants.map((mutant: { status: string }) => mutant.status))], ['killed']);
  }));
}

// --- O-2 and O-3: edits that say nothing about the tests ----------------------------------------------------

const names = (source: string, file = 'a.ts') => collectMutations(source, file, { targeted: true }).map(({ name }: { name: string }) => name);
const count = (source: string, rule: string, file?: string) => names(source, file).filter((name: string) => name === rule).length;

test('O-2: nullish-fallback/v1 leaves out `||` after a left side that is always a boolean', () => {
  const fallback = (expression: string, before = '') =>
    count(`${before}export const f = (a: any, b: any, c: any) => ${expression};`, 'nullish-fallback/v1');
  for (const left of ['!a', '!!a', '(!a)', 'a === b', 'a !== b', 'a == b', 'a != b', 'a < b', 'a <= b', 'a > b', 'a >= b',
    '"k" in a', 'a instanceof b', 'typeof a === "string"', 'delete a.k', 'Boolean(a)',
    '!a && !b', '(a < b || !b)', '(a ? !b : a < b)']) {
    const source = `(${left}) || c`;
    assert.equal(fallback(source), 0, source);
    // The edit that drops the right side stays, so an untested right side is still found.
    assert.ok(names(`export const f = (a: any, b: any, c: any) => ${source};`).includes('ignored-operand/v1'), source);
  }
  assert.equal(fallback('!a || b'), 0);
  assert.equal(fallback('a === b || c'), 0);
});

test('O-2: nullish-fallback/v1 stays where the left side can be something other than a boolean', () => {
  const fallback = (expression: string, before = '') =>
    count(`${before}export const f = (a: any, b: any, c: any) => ${expression};`, 'nullish-fallback/v1');
  for (const source of ['a || b', 'a.k || b', 'a() || b', '(a && !b) || c', '(!a && b) || c', '(a ? !b : b) || c',
    '-a || b', '~a || b', 'a + b || c', '(a, b) || c', '(a = b) || c', 'false || a', 'Boolean?.(a) || c', 'void a || b']) {
    assert.equal(fallback(source), 1, source);
  }
  // One for `??` and one for `||`.
  assert.equal(fallback('(a ?? !b) || c'), 2);
  // `Boolean` of the file's own may return anything.
  assert.equal(fallback('Boolean(a) || b', 'const Boolean = (x: any) => x;\n'), 1);
  // `??` after a boolean is dead code, and turning it into `||` changes the result for `false`.
  assert.equal(fallback('(a === b) ?? c'), 1);
});

test('O-3: replace-multiplicity/v1 leaves out a constant regular expression with the g flag', () => {
  for (const source of [
    "const RE = /x/g; export const f = (s: string) => s.replace(RE, '');",
    "const RE = /[- ]/gu; export const f = (s: string) => s.replace((RE), '');",
    "export const RE: RegExp = (/x/ig); export const f = (s: string) => s.replace(RE, '');",
    "const RE = /x/g as RegExp; export const f = (s: string) => s.replace(RE, '');",
    "const RE = new RegExp('x', 'g'); export const f = (s: string) => s.replace(RE, '');",
    "const RE = RegExp(`x`, `gi`); export const f = (s: string) => s.replace(RE, '');",
    "export const f = (s: string, p: string) => s.replace(new RegExp(p, 'g'), '');",
    "export function f(s: string) { const RE = /x/g; return s.replace(RE, ''); }",
    "export function f(s: string) { return s.replace(RE, ''); }\nconst RE = /x/g;",
    // `replaceAll` is the same call the other way round.
    "const RE = /x/g; export const f = (s: string) => s.replaceAll(RE, '');",
    // The nearest binding decides.
    "const RE = 'x'; export function f(s: string) { const RE = /x/g; return s.replace(RE, ''); }",
    "const RE = /x/g; export const o = { RE(s: string) { return s.replace(RE, ''); } };",
    "const RE = /x/g; export function f(s: string) { switch (s) { case 'a': return s.replace(RE, ''); } }",
    "function g(RE: string) { return RE; } const RE = /x/g; export const f = (s: string) => s.replace(RE, '');",
  ]) assert.equal(count(source, 'replace-multiplicity/v1'), 0, source);
});

test('O-3: replace-multiplicity/v1 stays where the g flag is not certain', () => {
  for (const source of [
    "export const f = (s: string) => s.replace('x', '');",
    "const RE = 'x'; export const f = (s: string) => s.replace(RE, '');",
    // Without `g` the edit throws, which any test that reaches the call shows.
    "const RE = /x/; export const f = (s: string) => s.replace(RE, '');",
    "const RE = /g/i; export const f = (s: string) => s.replace(RE, '');",
    "const RE = new RegExp('g'); export const f = (s: string) => s.replace(RE, '');",
    "const RE = new RegExp('x', 'i'); export const f = (s: string) => s.replace(RE, '');",
    "const flags = 'g'; const RE = new RegExp('x', flags); export const f = (s: string) => s.replace(RE, '');",
    "const args = ['x']; const RE = new RegExp(...args, 'g'); export const f = (s: string) => s.replace(RE, '');",
    "class RegExp { constructor(a: any, b: any) {} } const RE: any = new RegExp('x', 'g'); export const f = (s: string) => s.replace(RE, '');",
    "let RE: any = /x/g; export const f = (s: string) => s.replace(RE, '');",
    "var RE: any = /x/g; export const f = (s: string) => s.replace(RE, '');",
    "const { RE } = { RE: /x/g }; export const f = (s: string) => s.replace(RE, '');",
    "import { RE } from './re'; export const f = (s: string) => s.replace(RE, '');",
    "const o = { RE: /x/g }; export const f = (s: string) => s.replace(o.RE, '');",
    // Shadowed between the constant and the call.
    "const RE = /x/g; export const f = (s: string, RE: string) => s.replace(RE, '');",
    "const RE = /x/g; export function f(s: string, { RE }: any) { return s.replace(RE, ''); }",
    "const RE = /x/g; export function f(s: string) { let RE = 'x'; return s.replace(RE, ''); }",
    "const RE = /x/g; export function f(s: string) { const RE = 'x'; return s.replace(RE, ''); }",
    "const RE = /x/g; export function f(s: string) { if (s) { var RE = 'x'; } return s.replace(RE!, ''); }",
    "const RE = /x/g; export function f(s: string) { return s.replace(RE as any, ''); function RE() {} }",
    "const RE = /x/g; export function f(s: string) { try { g(); } catch (RE: any) { return s.replace(RE, ''); } }",
    "const RE = /x/g; export function f(s: string) { for (const RE of ['x']) s = s.replace(RE, ''); return s; }",
    "const RE = /x/g; export function f(s: string) { switch (s) { case 'a': const RE = 'x'; return s.replace(RE, ''); } }",
    "const RE = /x/g; export const f = function RE(s: string): any { return s.replace(RE as any, ''); };",
    "const RE = /x/g; export const f = class RE { static g(s: string) { return s.replace(RE as any, ''); } };",
    "const RE = /x/g; namespace N { namespace RE { export const a = 1; } export const f = (s: string) => s.replace(RE as any, ''); }",
  ]) assert.equal(count(source, 'replace-multiplicity/v1'), 1, source);
  assert.equal(count("const RE = /x/g; function f(o, s) { with (o) { return s.replace(RE, ''); } }", 'replace-multiplicity/v1', 'a.cjs'), 1);
});

// --- O-4: what `--suggest-assertions` looked at -------------------------------------------------------------

const subject = 'export const fee = (cents: number, rate: number) => cents * rate;\n';
const suite = (body: string) => `import { expect, it } from 'vitest';\nimport { fee } from './subject';\nit('charges', () => {${body}});\n`;
const at = subject.indexOf('cents * rate');
const gap = (more: Record<string, unknown> = {}) => ({
  kind: 'ASSERTION GAP', rule: 'arithmetic-swap/v1', location: { file: 'subject.ts', line: 1, column: 53 },
  tests: [{ file: 'subject.test.ts', name: 'charges' }], mutations: [{ edit: [at, at + 12], replacement: '(cents + rate)' }], ...more,
});
// Answers each recording with the values given for the program as it is and for the edited one.
const answers = (original: (string | null)[], edited: (string | null)[], again = original) => {
  let plain = 0;
  const calls: boolean[] = [];
  const lines = (values: (string | null)[]) => ({ collected: values.map(value => JSON.stringify(value) + '\n').join('') });
  return { calls, sourceTrials: () => async (request: any) => {
    calls.push(Boolean(request.trial));
    return lines(request.trial ? edited : plain++ ? again : original);
  } };
};
const strengthen = async (body: string, diagnostics: unknown[], run: unknown, options: Record<string, unknown> = {}) => {
  let result: any;
  await project({ 'subject.ts': subject, 'subject.test.ts': suite(body) }, async root => {
    result = await strengthenAssertions(root, { diagnostics } as any, { concurrency: 1, ...options }, run as any);
  });
  return result;
};
const weak = ' expect(fee(200, 3)).toBeGreaterThan(0); ';

test('O-4: a report without a suggestion says how many findings were checked and why', async () => {
  for (const [reason, body, finding, run] of [
    ['no-reaching-test', weak, gap({ kind: 'INPUT GAP', tests: [] }), answers([], [])],
    ['no-comparable-expression', ' [1].forEach(n => { fee(n, 1); }); ', gap(), answers([], [])],
    ['value-not-recorded', weak, gap(), answers([null], [null])],
    ['value-not-recorded', weak, gap(), answers([], [])],
    ['same-value', weak, gap(), answers(['600'], ['600'])],
    ['edited-value-not-comparable', weak, gap(), answers(['600'], [])],
    ['edited-value-not-comparable', weak, gap(), answers(['600'], [null])],
    ['unstable-value', weak, gap(), answers(['600'], ['203'], ['601'])],
    ['unstable-value', weak, gap(), answers(['"2026-12-06T09:15:00Z"'], ['203'])],
  ] as const) {
    const { assertionSuggestions: checked, diagnostics } = await strengthen(body, [finding], run);
    assert.equal(diagnostics[0].suggestedTest, undefined, reason);
    assert.equal(checked.checked, 1, reason);
    assert.equal(checked.suggested, 0, reason);
    assert.deepEqual(checked.unsuggested.map((entry: any) => [entry.reason, entry.count]), [[reason, 1]]);
    assert.ok(checked.summary.startsWith('No assertion suggested for 1 finding: '), checked.summary);
    assert.ok(checked.summary.includes(checked.unsuggested[0].message), checked.summary);
  }
});

test('O-4: a report without findings, and one whose finding has a test already, are explained too', async () => {
  const none = await strengthen(weak, [], answers([], []));
  assert.deepEqual(none.assertionSuggestions, { checked: 0, suggested: 0, unsuggested: [], summary: 'No assertion suggested: the report has no findings.' });
  const run = answers([], []);
  const given = await strengthen(weak, [gap({ suggestedTest: 'expect(fee(1, 1)).toBe(1)' })], run);
  assert.deepEqual(given.assertionSuggestions.unsuggested.map((entry: any) => [entry.reason, entry.count]), [['already-suggested', 1]]);
  assert.equal(given.diagnostics[0].suggestedTest, 'expect(fee(1, 1)).toBe(1)');
  assert.deepEqual(run.calls, []);
});

test('O-4: a suggestion is made as before and the counts add up', async () => {
  const findings = [gap(), gap({ tests: [] }), gap({ tests: [] })];
  const { diagnostics, assertionSuggestions: checked } = await strengthen(weak, findings, answers(['600'], ['203']));
  assert.equal(diagnostics[0].suggestedTest, 'expect(fee(200, 3)).toBe(600)');
  assert.deepEqual(diagnostics[0].strengthens, {
    file: 'subject.test.ts', test: 'charges', line: 3, column: 30, call: 'fee(200, 3)', original: '600', edited: '203',
  });
  assert.equal(checked.checked, 3);
  assert.equal(checked.suggested, 1);
  assert.deepEqual(checked.unsuggested.map((entry: any) => [entry.reason, entry.count]), [['no-reaching-test', 2]]);
  assert.match(checked.summary, /^Suggested an assertion for 1 of 3 findings\. No suggestion for 2: /);
});

for (const concurrency of [1, 8]) {
  test(`O-4: findings left out by the limit on edit runs are counted as such (concurrency ${concurrency})`, async () => {
    const run = answers(['600'], ['600']);
    const { assertionSuggestions: checked } = await strengthen(weak, Array.from({ length: 30 }, () => gap()), run, { concurrency });
    assert.equal(run.calls.filter(Boolean).length, 24);
    assert.equal(checked.checked, 30);
    assert.deepEqual(checked.unsuggested.map((entry: any) => [entry.reason, entry.count]), [['same-value', 24], ['run-limit', 6]]);
  });
}

test('O-4: progress names the work, each checked finding and the result', async () => {
  const messages: string[] = [];
  const { assertionSuggestions: checked } = await strengthen(weak, [gap(), gap(), gap({ tests: [] })], answers(['600'], ['600']),
    { onProgress: (message: string) => messages.push(message) });
  assert.deepEqual(messages, [
    'Assertion suggestions: checking 2 of 3 finding(s)...',
    'Assertion suggestions: 1/2 checked (0 suggested)',
    'Assertion suggestions: 2/2 checked (0 suggested)',
    checked.summary,
  ]);
  const idle: string[] = [];
  const nothing = await strengthen(weak, [gap({ tests: [] })], answers([], []), { onProgress: (message: string) => idle.push(message) });
  assert.deepEqual(idle, [nothing.assertionSuggestions.summary]);
});

test('O-4: the CLI reports the reason in JSON and, with --progress, on stderr', () => project({
  // A call with an object cannot be written from what the analysis recorded either.
  'subject.ts': 'export const fee = (cents: number, { rate }: { rate: number }) => cents * rate;\n',
  'subject.test.ts': suite(' [200].forEach(n => { expect(fee(n, { rate: 3 })).toBeGreaterThan(0); }); '),
}, root => {
  const { report, stderr } = analyze(root, 'subject.ts', '--suggest-assertions', '--progress');
  const checked = report.assertionSuggestions;
  assert.equal(report.evaluation, 'evaluated', stderr);
  assert.ok(checked.checked > 0);
  assert.equal(checked.suggested, 0);
  assert.equal(checked.unsuggested.reduce((sum: number, entry: any) => sum + entry.count, 0), checked.checked);
  assert.ok(checked.unsuggested.some((entry: any) => entry.reason === 'no-comparable-expression'));
  assert.ok(stderr.includes(`[tmt] ${checked.summary}\n`), stderr);
  const text = spawnSync(process.execPath, [cli, 'analyze', root, 'subject.ts', '--suggest-assertions', '--format', 'text'], { encoding: 'utf8' });
  assert.ok(text.stdout.includes(checked.summary), text.stderr + text.stdout);
}));

test('O-4: a call the test writes with a variable is suggested as it was recorded', () => project({
  'subject.ts': subject, 'subject.test.ts': suite(' [200].forEach(n => { expect(fee(n, 3)).toBeGreaterThan(0); }); '),
}, root => {
  const { report, stderr } = analyze(root, 'subject.ts', '--suggest-assertions');
  assert.ok(report.diagnostics.some((entry: any) => entry.suggestedTest === 'expect(fee(200, 3)).toBe(600)' && entry.strengthens.kind === 'return'), stderr);
}));

test('O-4: the warm session reports progress and a suggestion', () => project({ 'subject.ts': subject, 'subject.test.ts': suite(weak) }, root => {
  const { report, stderr } = analyze(root, 'subject.ts', '--suggest-assertions', '--progress');
  assert.ok(report.diagnostics.some((entry: any) => entry.suggestedTest === 'expect(fee(200, 3)).toBe(600)'), stderr);
  assert.ok(report.assertionSuggestions.suggested > 0);
  assert.match(stderr, /Assertion suggestions: 1\/\d+ checked/);
}));
