import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { detectPrebuiltServeCommand, diagnoseProject } from '../src/doctor.mjs';
import { annotatePlaywrightSourceRewriteFallback } from '../src/operator-analysis.mjs';
import { vitestOutcome } from '../src/vitest.mjs';

function project(t: TestContext, files: Record<string, string>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-carbon-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries({ 'package.json': '{"type":"module"}', ...files })) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');
  return root;
}

function analyze(root: string, runner: string, code: number, args: string[], env = process.env) {
  const run = spawnSync(process.execPath, [resolve('bin/tmt.mjs'), 'analyze', '.', 'a.ts', '--runner', runner, '--format', 'json', ...args],
    { cwd: root, encoding: 'utf8', timeout: 120_000, env });
  assert.equal(run.status, code, run.stderr + run.stdout.slice(0, 1600));
  return JSON.parse(run.stdout);
}

const checkpoint = ['--test', 'a.test.mjs', '--checkpoint', 'ckpt.jsonl', '--fail-on-gaps'];
test('Node checkpoint restores both kinds of diagnostic after instrumentation fails', t => {
  const root = project(t, {
    'a.ts': 'export const check = n => n >= 10; export const fee = (a,b) => a*b;',
    'a.test.mjs': `import test from 'node:test'; import { check, fee } from './a.ts';
      test('weak', () => {
        if (process.env.FORCE_PLAIN && process.env.TMT_NODE_OBS_DIR) throw Error('plain only');
        check(12); fee(2,3);
      });`,
  });
  const first = analyze(root, 'node', 2, checkpoint);
  const resumed = analyze(root, 'node', 2, checkpoint, { ...process.env, FORCE_PLAIN: '1' });
  assert.equal(first.operatorExecution, 'instrumented-baseline');
  assert.equal(resumed.operatorExecution, 'source-rewrite');
  assert.equal(resumed.instrumented.status, 'failed');
  assert.ok(resumed.checkpoint.applied >= 2);
  for (const report of [first, resumed]) {
    const rules = report.diagnostics.flatMap(gap => gap.mutations.map(m => m.rule));
    assert.ok(rules.includes('comparison-boundary/v1'), JSON.stringify(rules));
    assert.ok(rules.includes('arithmetic-swap/v1'), JSON.stringify(rules));
  }
});

test('Node does not checkpoint an unloaded comparison inside an as expression', t => {
  const root = project(t, {
    'a.ts': 'export const check = (n: number) => (n >= 10 && n <= 57) as boolean;',
    'a.test.mjs': "import test from 'node:test'; test('empty', () => {});",
  });
  const report = analyze(root, 'node', 3, [...checkpoint, '--exclude-rule', 'EqualityOperator']);
  assert.equal(report.evaluation, 'incomplete');
  assert.ok(report.mutants.some(m => m.status === 'unevaluated'));
  const file = join(root, 'ckpt.jsonl');
  if (existsSync(file)) assert.doesNotMatch(readFileSync(file, 'utf8'), /"status":"(?:survived|unevaluated)"/);
});

const suite = `import { it, expect } from 'vitest'; import { fee } from '../a';
it('charges', () => { expect(fee(200, 3)).toBeGreaterThan(0); });`;
const files = {
  'a.ts': 'export const fee = (cents: number, rate: number) => cents * rate;',
  'formatDistance/test.ts': suite,
  'intlFormatDistance/test.ts': "throw Error('must not run')",
  'vitest.config.ts': "export default { test: { include: ['**/test.ts'] } }",
};
for (const isolated of [false, true]) test(`related assertion replay limits projects and files (isolated=${isolated})`, t => {
  const root = project(t, {
    ...files, 'other/test.ts': suite,
    'vitest.config.ts': `export default { test: { projects: [
      { test: { name: 'unit', include: ['**/test.ts'] } },
      { test: { name: 'browser', include: ['browser/**'], browser: { enabled: true, instances: [{ browser: 'chromium' }] } } }
    ] } }`,
  });
  const report = analyze(root, 'vitest', 2, ['--related', '--suggest-assertions', ...(isolated ? ['--isolated-trials'] : [])]);
  assert.ok(report.diagnostics.some(gap => gap.suggestedTest === 'expect(fee(200, 3)).toBe(600)'), JSON.stringify(report.diagnostics));
});

for (const session of ['assertion', 'weakened']) test(`${session} session without related specs excludes substring siblings`, async t => {
  const root = project(t, {
    ...files,
    'intlFormatDistance/test.ts': "import { writeFileSync } from 'node:fs'; writeFileSync('unexpected', ''); throw Error('must not run');",
  });
  const args = session === 'weakened' ? [root, '', '[]'] : [root, ''];
  const worker = fork(resolve(`src/${session}-session.mjs`), args, { cwd: root, timeout: 30000 });
  const exit = once(worker, 'exit');
  try {
    const [ready] = await once(worker, 'message');
    assert.equal(ready.ready, true, ready.reason);
    const testFile = 'formatDistance/test.ts';
    worker.send(session === 'weakened' ? { id: 1, testFiles: [testFile] } : {
      id: 1, testFile, collect: 'result.txt',
      rewriteContent: suite + "\nimport { writeFileSync } from 'node:fs'; writeFileSync('result.txt', 'ran');",
    });
    const [response] = await once(worker, 'message');
    if (session === 'weakened') assert.equal(response.result?.status, 'passed', JSON.stringify(response));
    else assert.equal(response.collected, 'ran', JSON.stringify(response));
    assert.equal(existsSync(join(root, 'unexpected')), false);
  } finally {
    if (worker.connected) worker.disconnect();
    await exit;
  }
});

test('Playwright cannot confirm a single audited ignore from a frozen app', async t => {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  server.close();
  await once(server, 'close');
  assert.ok(address && typeof address !== 'string');
  const root = project(t, {
    'a.ts': 'export const check = n => n >= 10; // tmt:ignore intentional',
    'playwright.config.ts': `const baseURL = 'http://127.0.0.1:' + process.env.PORT;
      export default { use: { baseURL }, projects: [{ name: 'chromium' }], webServer: { command: 'node server.mjs', url: baseURL } };`,
    'server.mjs': "import http from 'node:http'; http.createServer((_, res) => res.end('frozen')).listen(Number(process.env.PORT), '127.0.0.1');",
    'a.spec.ts': "import { test } from '@playwright/test'; test('frozen', () => {});",
  });
  const report = analyze(root, 'playwright', 3, ['--audit-ignores'], { ...process.env, PORT: String(address.port) });
  assert.equal(report.sessionFallbackReason, 'no-runtime-switch-observations');
  assert.equal(report.mutants.length, 1);
  assert.equal(report.mutants[0].status, 'ignored');
  assert.equal(report.mutants[0].auditStatus, 'unevaluated');
  assert.equal(report.mutants[0].sourceVerdict, 'survived');
  assert.equal(report.evaluation, 'incomplete');
  assert.equal(report.sourceApplication, 'unconfirmed');
});

test('an audited kill confirms other edits only in the same source file', () => {
  const location = { file: 'a.ts', line: 1, column: 1, start: 0, end: 1 };
  const report = annotatePlaywrightSourceRewriteFallback({ evaluation: 'evaluated', mutants: [
    { id: 'a', location, status: 'ignored', auditStatus: 'killed' },
    { id: 'b', location, status: 'survived' },
    { id: 'c', location: { ...location, file: 'b.ts' }, status: 'survived' },
    { id: 'd', location: { ...location, file: 'c.ts' }, status: 'ignored' },
  ] }, 'no-runtime-switch-observations');
  assert.deepEqual(report.mutants.map(m => m.auditStatus ?? m.status), ['killed', 'survived', 'unevaluated', 'ignored']);
});

test('doctor matches browser instances independently of their parent', t => {
  const root = project(t, { 'a.js': 'export const a = 1;' });
  function warns(name: string, instance = "{ browser: 'chromium' }") {
    writeFileSync(join(root, 'vitest.config.ts'), `export default { test: { projects: [
      { test: { name: 'main' } }, { test: { name: 'browser', browser: { enabled: true, instances: [${instance}] } } }
    ] } }`);
    return diagnoseProject(root, ['a.js'], { runner: 'vitest', project: [name] }).warnings.some(w => w.code === 'vitest-browser');
  }
  assert.equal(warns('main'), false);
  for (const name of ['browser', 'chromium', 'browser (chrom*)']) assert.equal(warns(name), true);
  for (const instance of ["{ name: 'main', browser: 'chromium' }", '{ name: dynamic }', 'dynamic']) assert.equal(warns('main', instance), true);
});

for (const runner of ['vitest', 'playwright']) test(`${runner} skips baseline for an empty shard`, t => {
  const root = project(t, {
    'a.ts': 'export const check = n => n >= 10;',
    'a.spec.ts': "throw Error('must not run')",
    'playwright.config.ts': 'export default {}',
  });
  assert.equal(analyze(root, runner, 0, ['--shard', '99/100']).evaluation, 'no_sites');
});

test('interrupted trials require bail or error evidence to attribute failures', t => {
  const root = project(t, {});
  const report = join(root, 'vitest.json');
  for (const [bail, errors, selected] of [[0,0,0], [0,0,1], [1,0,0], [1,1,1], [0,1,0]]) {
    writeFileSync(report, JSON.stringify({ reason: 'interrupted', tests: [{ status: 'failed', file: 'a.ts' }], modules: ['a.ts'], errors: errors ? ['exception'] : [] }));
    const result = vitestOutcome(root, { report, testsToRun: selected ? [join(root, 'a.ts')] : [], product: true, trial: true, bail: Boolean(bail), vitestVersion: '4.0.0' } as Parameters<typeof vitestOutcome>[1], { status: 1, stderr: '', stdout: '' });
    assert.equal(result.status, bail || errors ? 'failed' : 'error');
  }
});

test('doctor follows constant commands and prestart hooks', () => {
  assert.equal(detectPrebuiltServeCommand("const cmd = 'next start'; export default { webServer: { command: cmd } }"), 'next start');
  assert.equal(detectPrebuiltServeCommand("const cmd = 'next start'; cmd = 'next dev'; export default { webServer: { command: cmd } }"), undefined);
  assert.equal(detectPrebuiltServeCommand("let cmd = 'next start'; export default { webServer: { command: cmd } }"), undefined);
  assert.equal(detectPrebuiltServeCommand("export default { webServer: { command: 'npm run start' } }", { prestart: 'next build', start: 'next start' }), undefined);
});
