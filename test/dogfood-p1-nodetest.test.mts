import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verdict } from '../src/analysis.mjs';
import { alignNodeTrial, classifyNodeTestEvents, runNodeTestAsync } from '../src/node-test.mjs';
import { indexReachingTestFiles } from '../src/node-test-instrumented.mjs';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));
const limitSource = 'export const isLarge = n => n >= 100;\n';

async function withProject(files: Record<string, string>, body: (root: string) => Promise<void>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-p1-node-')));
  try {
    for (const [name, content] of Object.entries({ 'package.json': '{ "type": "module" }', ...files })) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    await body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function analyze(root: string, tests: string[], extra: string[] = []) {
  const child = spawn(process.execPath, [cli, 'analyze', '.', 'src/limit.mjs', '--runner', 'node',
    ...tests.flatMap(file => ['--test', file]), '--format', 'json', ...extra], { cwd: root, timeout: 60_000 });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const status = await new Promise(done => child.once('close', done));
  assert.ok(stdout.trim().startsWith('{'), stderr + stdout);
  return { status, report: JSON.parse(stdout), detail: stderr + stdout };
}

const boundaryOf = report => report.mutants.find(mutant => mutant.rule === 'comparison-boundary/v1' && mutant.replacement === '>');

// A line at the top of a test file that records, per runner process and copy, that the file was started.
const logStart = (log: string, file: string) =>
  `import { appendFileSync as logTo } from 'node:fs';\nlogTo(${JSON.stringify(log)}, JSON.stringify([process.cwd(), process.ppid, ${JSON.stringify(file)}]) + '\\n');\n`;

// The files each run started, in order: the baseline first, then one entry per trial.
function startedFiles(log: string): { baseline: string[]; trials: string[][] } {
  const runs: Array<{ key: string; files: string[] }> = [];
  for (const line of readFileSync(log, 'utf8').trim().split('\n')) {
    const [copy, ppid, file] = JSON.parse(line);
    const key = `${copy}\0${ppid}`;
    const existing = runs.find(entry => entry.key === key);
    if (existing) existing.files.push(file);
    else runs.push({ key, files: [file] });
  }
  const [baseline, ...trials] = runs.map(entry => entry.files);
  return { baseline, trials };
}

async function withLog(files: (log: string) => Record<string, string>, body: (root: string, log: string) => Promise<void>) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-p1-log-')));
  const log = join(directory, 'started.log');
  try {
    await withProject(files(log), root => body(root, log));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const header = "import assert from 'node:assert/strict';\nimport test, { after, before, describe, it } from 'node:test';\nimport { isLarge } from '../src/limit.mjs';\n";
const check = 'assert.equal(isLarge(100), true); assert.equal(isLarge(99), false);';
const strictTest = (name: string) => `${header}test('${name}', () => { ${check} });\n`;
const weakTest = (name: string) => `${header}test('${name}', () => { assert.equal(typeof isLarge(100), 'boolean'); });\n`;
const unrelatedTest = "import test from 'node:test';\ntest('unrelated', () => {});\n";

const httpCallbackTest = `${header}import { createServer, get } from 'node:http';
import { once } from 'node:events';
test('the handler sees the limit', async t => {
  const server = createServer((request, response) => { ${check} response.end('ok'); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await new Promise(done => get({ host: '127.0.0.1', port: server.address().port }, response => { response.resume(); response.on('end', done); }).on('error', done));
});
test('unrelated', () => {});
`;

describe('P1-1: failures outside an assertion in the test body', { concurrency: 3 }, () => {
  const shapes: Array<[string, string, string]> = [
    ['O-1', 'an uncaughtException in an HTTP callback', httpCallbackTest],
    ['O-2', 'an unhandledRejection', `${header}test('floating promise', async () => { Promise.resolve().then(() => { ${check} }); await new Promise(done => setTimeout(done, 30)); });\n`],
    ['O-2', 'a before hook of a suite', `${header}describe('suite', () => { before(() => { ${check} }); it('a', () => {}); describe('inner', () => { it('b', () => {}); }); });\n`],
    ['O-2', 'an after hook of a suite', `${header}describe('suite', () => { after(() => { ${check} }); it('a', () => {}); });\n`],
    ['O-2', 'an after hook of the file', `${header}after(() => { ${check} });\ntest('a', () => {});\n`],
    ['O-2', 'an uncaughtException in a test that has subtests', `${header}test('parent', async t => { await t.test('child', () => {}); setTimeout(() => { ${check} }, 0); await new Promise(done => setTimeout(done, 30)); });\n`],
  ];
  for (const [duty, name, source] of shapes) {
    it(`${duty}: a trial failed by ${name} is killed and the evaluation completes`, () =>
      withProject({ 'src/limit.mjs': limitSource, 'test/a.test.mjs': source }, async root => {
        const { status, report, detail } = await analyze(root, ['test/a.test.mjs']);
        assert.equal(report.operatorExecution, 'instrumented-baseline', detail);
        assert.equal(boundaryOf(report)?.status, 'killed', detail);
        assert.equal(report.evaluation, 'evaluated', detail);
        assert.equal(status, 0, detail);
      }));
  }

  it('O-1: the source-rewrite path (--audit) counts the same failure as a kill', () =>
    withProject({ 'src/limit.mjs': limitSource, 'test/a.test.mjs': httpCallbackTest }, async root => {
      const { status, report, detail } = await analyze(root, ['test/a.test.mjs'], ['--audit']);
      assert.equal(boundaryOf(report)?.status, 'killed', detail);
      assert.equal(report.evaluation, 'evaluated', detail);
      assert.equal(status, 0, detail);
    }));

  it('a port that is taken only during the trials is an error, not a kill', () =>
    withLog(log => ({
      'src/limit.mjs': limitSource,
      // The first run, the baseline, leaves the mark outside the copy; every later run finds the port taken.
      'test/a.test.mjs': `${header}import { existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
const mark = ${JSON.stringify(log)};
const taken = existsSync(mark);
writeFileSync(mark, '');
test('serves', async t => {
  assert.equal(typeof isLarge(100), 'boolean');
  if (!taken) return;
  const first = createServer().listen(0, '127.0.0.1');
  t.after(() => first.close());
  await once(first, 'listening');
  createServer().listen(first.address().port, '127.0.0.1');
  await new Promise(done => setTimeout(done, 100));
});
`,
    }), async root => {
      const { report, detail } = await analyze(root, ['test/a.test.mjs']);
      assert.equal(boundaryOf(report)?.status, 'error', detail);
      assert.match(boundaryOf(report)?.statusReason, /EADDRINUSE/);
      assert.equal(report.evaluation, 'incomplete', detail);
    }));

  it('O-3: a baseline with an uncaughtException stays a baseline error', () =>
    withProject({
      'src/limit.mjs': limitSource,
      'test/a.test.mjs': `${header}test('broken', async () => { setTimeout(() => { throw new Error('baseline boom'); }, 0); await new Promise(done => setTimeout(done, 30)); });\n`,
    }, async root => {
      const { status, report, detail } = await analyze(root, ['test/a.test.mjs']);
      assert.equal(report.evaluation, 'baseline_error', detail);
      assert.equal(report.baseline.status, 'error', detail);
      assert.match(JSON.stringify(report.baseline), /baseline boom/);
      assert.equal(status, 1, detail);
    }));

  it('O-4: a trial whose module throws while loading is killed', () =>
    withProject({
      'src/limit.mjs': "const limit = Number('100');\nif (!(limit >= 100)) throw new TypeError('load boom');\nexport const isLarge = n => n > 99;\n",
      'test/a.test.mjs': strictTest('at the limit'),
    }, async root => {
      const { status, report, detail } = await analyze(root, ['test/a.test.mjs']);
      const mutant = report.mutants.find(entry => entry.rule === 'comparison-boundary/v1' && entry.location.line === 2);
      assert.equal(mutant?.status, 'killed', detail);
      assert.notEqual(report.evaluation, 'incomplete', detail);
      assert.notEqual(status, 3, detail);
    }));

  it('matches file-only results across copies and detects a failing exit', () =>
    withProject({
      'src/limit.mjs': limitSource + 'export const other = n => n < 10;\n',
      'test/a.test.mjs': "import { isLarge, other } from '../src/limit.mjs'; other(10); console.error('warning'); if (!isLarge(100)) process.exitCode = 1;",
    }, async root => {
      const { report, detail } = await analyze(root, ['test/a.test.mjs'], ['--isolated-trials']);
      assert.equal(boundaryOf(report)?.status, 'killed', detail);
      assert.ok(report.mutants.some(m => m.status === 'survived'), detail);
      assert.notEqual(report.evaluation, 'incomplete', detail);
    }));
});

// Which processes a trial of its own starts. Shared processes start none (node-persistent-session.test.mts).
describe('P1-5: test files a trial runs', { concurrency: 3 }, () => {
  it('O-5: a test file that does not reach the edit is not started by a trial', () =>
    withLog(log => ({
      'src/limit.mjs': limitSource,
      'test/a-unrelated.test.mjs': logStart(log, 'unrelated') + unrelatedTest,
      'test/b-reaching.test.mjs': logStart(log, 'reaching') + strictTest('at the limit'),
    }), async (root, log) => {
      const { status, report, detail } = await analyze(root, ['test/a-unrelated.test.mjs', 'test/b-reaching.test.mjs'], ['--isolated-trials']);
      assert.equal(status, 0, detail);
      assert.equal(boundaryOf(report)?.status, 'killed', detail);
      const { baseline, trials } = startedFiles(log);
      assert.deepEqual(baseline, ['unrelated', 'reaching']);
      assert.ok(trials.length >= 1);
      for (const started of trials) assert.deepEqual(started, ['reaching']);
    }));

  it('O-6: the fastest reaching file runs first and its failure ends the trial', () =>
    withLog(log => ({
      'src/limit.mjs': limitSource,
      'test/a-slow.test.mjs': logStart(log, 'slow') + `${header}test('slow', async () => { await new Promise(done => setTimeout(done, 700)); ${check} });\n`,
      'test/z-fast.test.mjs': logStart(log, 'fast') + strictTest('fast'),
    }), async (root, log) => {
      const { status, report, detail } = await analyze(root, ['test/a-slow.test.mjs', 'test/z-fast.test.mjs'], ['--isolated-trials']);
      assert.equal(status, 0, detail);
      assert.equal(report.evaluation, 'evaluated', detail);
      const boundary = boundaryOf(report);
      assert.equal(boundary?.status, 'killed', detail);
      assert.deepEqual(boundary.tests.map(test => test.name), ['fast']);
      const { baseline, trials } = startedFiles(log);
      assert.deepEqual(baseline, ['slow', 'fast']);
      assert.ok(trials.length >= 1);
      for (const started of trials) assert.deepEqual(started, ['fast']);
    }));

  it('O-7: with an untracked child process every selected test file runs in full', () =>
    withLog(log => ({
      'src/limit.mjs': limitSource,
      'src/cli.mjs': "import { isLarge } from './limit.mjs';\nconsole.log(isLarge(Number(process.argv[2])));\n",
      'test/a-direct.test.mjs': logStart(log, 'direct') + strictTest('direct'),
      'test/b-child.test.mjs': logStart(log, 'child') + `import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
test('child', () => { assert.equal(execFileSync(process.execPath, ['src/cli.mjs', '100'], { env: {}, encoding: 'utf8' }).trim(), 'true'); });
`,
      'test/c-unrelated.test.mjs': logStart(log, 'unrelated') + unrelatedTest,
    }), async (root, log) => {
      const { report, detail } = await analyze(root, ['test/a-direct.test.mjs', 'test/b-child.test.mjs', 'test/c-unrelated.test.mjs']);
      assert.equal(report.capabilities.reachability, false, detail);
      assert.equal(boundaryOf(report)?.status, 'killed', detail);
      const { trials } = startedFiles(log);
      assert.ok(trials.length >= 1);
      for (const started of trials) assert.deepEqual(started, ['direct', 'child', 'unrelated']);
    }));

  it('O-8: a survivor ran every reaching file and no other', () =>
    withLog(log => ({
      'src/limit.mjs': limitSource,
      'test/a.test.mjs': logStart(log, 'a') + weakTest('weak a'),
      'test/b.test.mjs': logStart(log, 'b') + weakTest('weak b'),
      'test/c-unrelated.test.mjs': logStart(log, 'unrelated') + unrelatedTest,
    }), async (root, log) => {
      const { report, detail } = await analyze(root, ['test/a.test.mjs', 'test/b.test.mjs', 'test/c-unrelated.test.mjs'], ['--isolated-trials']);
      const boundary = boundaryOf(report);
      assert.equal(boundary?.status, 'survived', detail);
      assert.deepEqual(boundary.reachedTests.map(test => test.name).sort(), ['weak a', 'weak b']);
      const { trials } = startedFiles(log);
      assert.ok(trials.length >= 1);
      for (const started of trials) assert.deepEqual([...started].sort(), ['a', 'b']);
    }));

  it('O-8: a file that started a child process runs although the child left no record', { skip: process.platform === 'win32' }, () =>
    withLog(log => ({
      'src/limit.mjs': limitSource,
      'src/server.mjs': "import { isLarge } from './limit.mjs';\nconsole.log(isLarge(100));\nsetInterval(() => {}, 1000);\n",
      'test/a-weak.test.mjs': logStart(log, 'weak') + weakTest('weak'),
      'test/b-killed-child.test.mjs': logStart(log, 'carrier') + `import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
test('carrier', async () => {
  const child = spawn(process.execPath, ['src/server.mjs'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const [chunk] = await once(child.stdout, 'data');
  child.kill('SIGKILL');
  await once(child, 'exit');
  assert.equal(String(chunk).trim(), 'true');
});
`,
      'test/c-unrelated.test.mjs': logStart(log, 'unrelated') + unrelatedTest,
    }), async (root, log) => {
      const { report, detail } = await analyze(root, ['test/a-weak.test.mjs', 'test/b-killed-child.test.mjs', 'test/c-unrelated.test.mjs']);
      assert.equal(boundaryOf(report)?.status, 'killed', detail);
      assert.ok(startedFiles(log).trials.every(started => !started.includes('unrelated')));
    }));

  it('O-6/O-8: equally named tests that a helper registers in several files keep their identity', () => {
    const helper = "import assert from 'node:assert/strict';\nimport { it } from 'node:test';\nexport const same = body => it('same name', body);\n";
    const user = (body: string) => `import assert from 'node:assert/strict';\nimport { isLarge } from '../src/limit.mjs';\nimport { same } from './helper.mjs';\nsame(() => { ${body} });\n`;
    return withProject({
      'src/limit.mjs': limitSource,
      'test/helper.mjs': helper,
      'test/a-unrelated.test.mjs': "import { same } from './helper.mjs';\nsame(() => {});\n",
      'test/b.test.mjs': user(check),
    }, async root => {
      const { status, report, detail } = await analyze(root, ['test/a-unrelated.test.mjs', 'test/b.test.mjs']);
      assert.equal(status, 0, detail);
      const boundary = boundaryOf(report);
      assert.equal(boundary?.status, 'killed', detail);
      // The second occurrence of the name in the baseline is the one that `b.test.mjs` registered.
      assert.deepEqual(boundary.tests.map(test => JSON.parse(test.id)[2]), [1]);
    });
  });

  // `b` needs a file that `a` writes. Neither tells the boundary apart, but the trial runs `b` alone.
  const dependentFiles = (log: string, reader: string) => ({
    'src/limit.mjs': limitSource,
    'test/a-writes.test.mjs': `${logStart(log, 'writes')}import { writeFileSync } from 'node:fs';\nimport test from 'node:test';\ntest('writes', () => writeFileSync('state.txt', 'ready'));\n`,
    'test/b-reads.test.mjs': logStart(log, 'reads') + reader,
  });
  const dependentTests = ['test/a-writes.test.mjs', 'test/b-reads.test.mjs'];
  const inTest = `${header}import { readFileSync } from 'node:fs';\ntest('reads', () => { assert.equal(readFileSync('state.txt', 'utf8'), 'ready'); assert.equal(typeof isLarge(100), 'boolean'); });\n`;
  const whileLoading = `${header}import { readFileSync } from 'node:fs';\nconst state = readFileSync('state.txt', 'utf8');\ntest('reads', () => { assert.equal(state, 'ready'); assert.equal(typeof isLarge(100), 'boolean'); });\n`;
  for (const [name, reader] of [['in a test', inTest], ['while it loads', whileLoading]]) {
    it(`a file that needs the state of an earlier one ${name} does not kill an edit when it runs alone`, () =>
      withLog(log => dependentFiles(log, reader), async (root, log) => {
        const { status, report, detail } = await analyze(root, dependentTests, ['--isolated-trials', '--concurrency', '1']);
        assert.equal(boundaryOf(report)?.status, 'survived', detail);
        assert.equal(report.evaluation, 'evaluated', detail);
        assert.equal(status, 2, detail);
        const { trials } = startedFiles(log);
        // One trial and one control alone; from then on every trial runs both files.
        assert.deepEqual(trials.slice(0, 3), [['reads'], ['reads'], ['writes', 'reads']]);
        assert.ok(trials.slice(3).every(started => started.join() === 'writes,reads'), JSON.stringify(trials));
      }));
  }

  it('an edit that such a file does tell apart is killed by the full run', () =>
    withLog(log => dependentFiles(log, inTest.replace("assert.equal(typeof isLarge(100), 'boolean');", check)), async root => {
      const { status, report, detail } = await analyze(root, dependentTests);
      assert.equal(boundaryOf(report)?.status, 'killed', detail);
      assert.deepEqual(boundaryOf(report).tests.map(test => test.name), ['reads']);
      assert.equal(status, 0, detail);
    }));

  it('the control of a file list runs once, and not at all where the baseline was that control', () => {
    const source = 'export const isLarge = n => n >= 100;\nexport const isSmall = n => n < 10;\n';
    const strict = "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { isLarge, isSmall } from '../src/limit.mjs';\n" +
      "test('both', () => { assert.deepEqual([99, 100, 101].map(isLarge), [false, true, true]); assert.deepEqual([9, 10, 11].map(isSmall), [true, false, false]); });\n";
    return withLog(log => ({
      'src/limit.mjs': source,
      'test/a-unrelated.test.mjs': logStart(log, 'unrelated') + unrelatedTest,
      'test/b-strict.test.mjs': logStart(log, 'strict') + strict,
    }), async (root, log) => {
      const tests = ['test/a-unrelated.test.mjs', 'test/b-strict.test.mjs'];
      const settled = report => report.mutants.filter(mutant => mutant.status === 'killed').length;
      const second = await analyze(root, tests, ['--isolated-trials']);
      assert.ok(settled(second.report) >= 2, second.detail);
      assert.equal(startedFiles(log).trials.length, second.report.mutants.filter(mutant => mutant.evidence === 'reexecuted').length + 1, second.detail);
      rmSync(log);
      // The strict file runs first in the baseline too.
      const first = await analyze(root, [...tests].reverse(), ['--isolated-trials']);
      assert.equal(settled(first.report), settled(second.report), first.detail);
      assert.equal(startedFiles(log).trials.length, first.report.mutants.filter(mutant => mutant.evidence === 'reexecuted').length, first.detail);
    });
  });

  it('--after-failed-trial resets the state a killed trial left before the control runs', { skip: process.platform === 'win32' }, () =>
    withLog(log => ({
      'src/limit.mjs': limitSource,
      'test/a-unrelated.test.mjs': logStart(log, 'unrelated') + unrelatedTest,
      // A failed trial leaves the lock behind, and no run passes while it exists.
      'test/b-locks.test.mjs': `${logStart(log, 'locks')}${header}import { rmSync, writeFileSync } from 'node:fs';
const lock = ${JSON.stringify(log + '.lock')};
test('locks', () => { writeFileSync(lock, '', { flag: 'wx' }); ${check} rmSync(lock); });
`,
    }), async (root, log) => {
      const { status, report, detail } = await analyze(root, ['test/a-unrelated.test.mjs', 'test/b-locks.test.mjs'],
        ['--concurrency', '1', '--after-failed-trial', `rm -f ${JSON.stringify(log + '.lock')}`]);
      assert.equal(boundaryOf(report)?.status, 'killed', detail);
      assert.equal(status, 0, detail);
      // No trial needed the other file: the control passed.
      assert.ok(startedFiles(log).trials.every(started => started.join() === 'locks'), detail);
    }));

  it('O-6: the runner stops after the first failing file, and never calls a cut run passed', () =>
    withProject({
      'test/a.test.mjs': "import test from 'node:test';\ntest('a', () => { throw new Error('a fails'); });\n",
      'test/b.test.mjs': "import { writeFileSync } from 'node:fs';\nimport test from 'node:test';\nwriteFileSync('b-started', '');\ntest('b', () => {});\n",
    }, async root => {
      const testFiles = ['test/a.test.mjs', 'test/b.test.mjs'];
      const cut = await runNodeTestAsync(root, root, { testFiles, timeout: 20_000, trial: true, bail: true });
      assert.equal(cut.status, 'failed', JSON.stringify(cut));
      assert.deepEqual(cut.files, ['test/a.test.mjs']);
      assert.equal(existsSync(join(root, 'b-started')), false);
      const whole = await runNodeTestAsync(root, root, { testFiles: [...testFiles].reverse(), timeout: 20_000, trial: true, bail: true });
      assert.equal(whole.status, 'failed');
      assert.deepEqual(whole.files, testFiles);
      assert.deepEqual(whole.tests.map(test => [basename(test.testFile!), test.name]), [['b.test.mjs', 'b'], ['a.test.mjs', 'a']]);
    }));
});

describe('classification of trials and cut runs', () => {
  const file = 'test/a.test.mjs';
  const summary = (name: string, success: boolean) => ({ type: 'test:file-summary', file: name, success });
  const passing = (name: string, title = 'a') => [
    { type: 'test:start', file: name, name: title, nesting: 0, line: 3, column: 1 },
    { type: 'test:pass', file: name, name: title, nesting: 0, line: 3, column: 1, testType: 'test' },
  ];
  const failing = (failureType: string, extra = {}) => [
    { type: 'test:start', file, name: 'a', nesting: 0, line: 3, column: 1 },
    { type: 'test:fail', file, name: 'a', nesting: 0, line: 3, column: 1, testType: 'test', error: { message: 'boom', failureType }, ...extra },
  ];

  it('distinguishes a trial TypeError from a baseline failure and missing dependencies', () => {
    const events = [{ type: 'test:fail', file, name: file, line: 1, column: 1,
      error: { message: 'test failed', failureType: 'testCodeFailure', code: 'ERR_TEST_FAILURE', exitCode: 1 } }];
    const run = (message: string, trial: boolean) => classifyNodeTestEvents({
      events, fileStderr: { [file]: message }, summary: { success: false },
    }, 1, [file], { trial });
    assert.equal(run('TypeError: undefined is not iterable', true).status, 'failed');
    assert.equal(run('TypeError: undefined is not iterable', false).status, 'error');
    assert.equal(run('Error: Cannot find module xyz', true).status, 'error');
    assert.equal(run('Error: unknown', true).status, 'failed');
    for (const reason of [
      'EADDRINUSE', 'ERR_UNKNOWN_BUILTIN_MODULE', 'connect ECONNREFUSED', 'socket hang up', 'SyntaxError', 'ENOMEM', 'EACCES', 'EMFILE',
      'ERR_MODULE_NOT_FOUND', 'Cannot find package', 'EISDIR', 'ENOTDIR', 'EBUSY', 'ERR_DLOPEN_FAILED',
      'TSError: Unable to compile TypeScript', 'TransformError: bad syntax',
      'Error: Transform failed with 1 error:', 'Error: Transform failed with 2 errors:',
      'Error: Build failed with 1 error:', 'Error: Build failed with 2 errors:',
    ]) {
      assert.equal(run('TypeError: expected log\n' + reason, true).status, 'error', reason);
    }
    assert.equal(run('Error: listen EADDRINUSE', true).status, 'error');
  });

  it('keeps file-only successes in mixed suites', () => {
    const other = 'test/b.js';
    const events = [...passing(file), summary(file, true), { type: 'test:pass', file: other, name: '/copy/' + other, line: 1, column: 1 }];
    const run = classifyNodeTestEvents({ events, summary: { success: true } }, 0, [file, other]);
    assert.equal(run.status, 'passed');
    assert.equal(run.tests[1].name, other);
  });

  for (const failureType of ['uncaughtException', 'unhandledRejection', 'hookFailed']) {
    it(`${failureType} is an error in a baseline and a failure in a trial`, () => {
      const report = { events: [...failing(failureType), summary(file, false)], summary: { success: false } };
      const baseline = classifyNodeTestEvents(report, 1, [file]);
      assert.equal(baseline.status, 'error');
      assert.deepEqual(baseline.errors, ['boom']);
      const trial = classifyNodeTestEvents(report, 1, [file], { trial: true });
      assert.equal(trial.status, 'failed');
      assert.deepEqual(trial.errors, []);
      assert.equal(trial.statusReason, undefined);
    });

    it(`${failureType} in a todo test does not fail a trial`, () => {
      const events = [...passing(file, 'b'), ...failing(failureType, { todo: true }), summary(file, true)];
      assert.equal(classifyNodeTestEvents({ events, summary: { success: true } }, 0, [file], { trial: true }).status, 'passed');
    });

    it(`${failureType} without a final summary, or beside a load failure, stays an error in a trial`, () => {
      const events = failing(failureType);
      assert.equal(classifyNodeTestEvents({ events, summary: null }, 1, [file], { trial: true }).status, 'error');
      const load = { type: 'test:fail', file, name: file, nesting: 0, line: 1, column: 1, testType: 'test', error: { message: 'test failed', failureType: 'testCodeFailure' } };
      const both = classifyNodeTestEvents({ events: [...events, load], summary: { success: false } }, 1, [file], { trial: true });
      assert.equal(both.status, 'error');
      assert.equal(both.moduleErrors.length, 1);
    });
  }

  for (const failureType of ['uncaughtException', 'unhandledRejection', 'hookFailed', 'testCodeFailure']) {
    it(`${failureType} from a lack of resources is an error in a trial too`, () => {
      const withCode = (code: string, extra = {}) => failing(failureType, { error: { message: `listen ${code}`, failureType, code }, ...extra });
      const settle = (events: object[], success: boolean) =>
        classifyNodeTestEvents({ events: [...events, summary(file, success)], summary: { success } }, success ? 0 : 1, [file], { trial: true });
      for (const code of ['EADDRINUSE', 'EMFILE', 'ENFILE', 'ENOSPC', 'ENOMEM', 'EAGAIN']) {
        const trial = settle(withCode(code), false);
        assert.equal(trial.status, 'error', code);
        assert.deepEqual(trial.errors, [`listen ${code}`]);
        assert.deepEqual(trial.fileErrors, [{ file, message: `listen ${code}` }]);
      }
      // Beside a failed assertion the run still says nothing about the edit.
      const assertion = failing('testCodeFailure').map(event => ({ ...event, name: 'b' }));
      assert.equal(settle([...assertion, ...withCode('EADDRINUSE')], false).status, 'error');
      // Codes that the edited program can cause stay kills, and a todo test fails nothing.
      for (const code of ['ERR_ASSERTION', 'ENOENT', 'ECONNREFUSED']) assert.equal(settle(withCode(code), false).status, 'failed', code);
      assert.equal(settle([...passing(file, 'b'), ...withCode('EADDRINUSE', { todo: true })], true).status, 'passed');
    });
  }

  it('a file-level hook that finds its port in use is an error in a trial', () => {
    const events = [...passing(file), summary(file, true),
      { type: 'test:fail', file, name: `/copy/${file}`, nesting: 0, line: 1, column: 1, error: { message: 'port in use', failureType: 'hookFailed', code: 'EADDRINUSE' } }];
    const trial = classifyNodeTestEvents({ events, summary: { success: false } }, 1, [file], { trial: true });
    assert.equal(trial.status, 'error');
    assert.deepEqual(trial.errors, ['port in use']);
    assert.deepEqual(trial.tests.map(test => test.name), ['a']);
  });

  it('a file-level hook on the first column is a hook failure, not a load failure', () => {
    const events = [...passing(file), summary(file, true),
      { type: 'test:fail', file, name: `/copy/${file}`, nesting: 0, line: 1, column: 1, error: { message: 'after boom', failureType: 'hookFailed' } }];
    const trial = classifyNodeTestEvents({ events, summary: { success: false } }, 1, [file], { trial: true });
    assert.equal(trial.status, 'failed');
    assert.equal(trial.statusReason, 'after boom');
    assert.deepEqual(trial.tests.map(test => test.name), ['a']);
    assert.equal(classifyNodeTestEvents({ events, summary: { success: false } }, 1, [file]).status, 'error');
  });

  it('files left out are accepted only when a failure stopped the run', () => {
    const other = 'test/b.test.mjs';
    const failed = { events: [...failing('testCodeFailure'), summary(file, false)], summary: { success: false }, notRun: [other] };
    assert.equal(classifyNodeTestEvents(failed, 1, [file, other], { trial: true }).status, 'failed');
    assert.equal(classifyNodeTestEvents({ ...failed, notRun: [] }, 1, [file, other], { trial: true }).status, 'error');
    const passed = { events: [...passing(file), summary(file, true)], summary: { success: true }, notRun: [other] };
    assert.equal(classifyNodeTestEvents(passed, 0, [file, other], { trial: true }).status, 'error');
  });

  it('a trial is compared with the baseline of the files it ran', () => {
    const [a, b] = ['test/a.test.mjs', 'test/b.test.mjs'];
    const baseline = classifyNodeTestEvents({
      events: [...passing(a, 'one'), ...passing(a, 'two'), summary(a, true), ...passing(b, 'three'), summary(b, true)], summary: { success: true },
    }, 0, [a, b]);
    const settle = (events: object[]) => {
      const run = classifyNodeTestEvents({ events, summary: { success: true } }, 0, [], { trial: true });
      const aligned = alignNodeTrial(run, baseline);
      return verdict({ ...run, tests: aligned.tests }, { tests: aligned.baselineTests });
    };
    assert.equal(settle([...passing(a, 'one'), ...passing(a, 'two'), summary(a, true)]), 'survived');
    assert.equal(settle([...passing(b, 'three'), summary(b, true), ...passing(a, 'one'), ...passing(a, 'two'), summary(a, true)]), 'survived');
    assert.equal(settle([...passing(a, 'one'), summary(a, true)]), 'unstable');
    assert.equal(settle([...passing(a, 'one'), ...passing(a, 'renamed'), summary(a, true)]), 'unstable');
    assert.equal(settle([...passing(a, 'one'), ...passing(a, 'two'), ...passing(a, 'two'), summary(a, true)]), 'unstable');
  });
});

describe('files that reach an edit', () => {
  const [a, b, c] = ['test/a.test.mjs', 'test/b.test.mjs', 'test/c.test.mjs'];
  const hits = (id: string) => ({ static: {}, perTest: { some: { [id]: 1 } } });
  const baseline = { files: [a, b, c], tests: [a, b, c].map(testFile => ({ testFile })), fileDurations: { [a]: 30, [b]: 10, [c]: 20 } };

  it('orders them by baseline duration, with static hits counted', () => {
    const filesOf = indexReachingTestFiles([
      { file: a, coverage: hits('1') }, { file: b, coverage: { static: { 1: 2, 2: 0 }, perTest: {} } }, { file: c, coverage: hits('3') },
    ], baseline);
    assert.deepEqual(filesOf('1'), [b, a]);
    assert.deepEqual(filesOf('3'), [c]);
    assert.equal(filesOf('2'), undefined);
    assert.equal(filesOf('unknown'), undefined);
  });

  it('adds every file that started a child process or Worker', () => {
    const filesOf = indexReachingTestFiles([
      { file: a, coverage: hits('1') }, { file: b, childSpawned: true }, { file: c }, { file: 'src/cli.mjs', isChildProcess: true, coverage: hits('2') },
    ], baseline);
    assert.deepEqual(filesOf('1'), [b, a]);
    assert.deepEqual(filesOf('2'), [b]);
  });

  it('selects nothing where the evidence is incomplete', () => {
    const records = [{ file: a, coverage: hits('1') }, { file: b }, { file: c }];
    assert.equal(indexReachingTestFiles([...records, { file: 'src/cli.mjs', isChildProcess: true, coverage: hits('1') }], baseline)('1'), undefined);
    assert.equal(indexReachingTestFiles([...records, { isChildProcess: true, untrackedChildSpawned: true }], baseline)('1'), undefined);
    assert.equal(indexReachingTestFiles([...records, { file: 'test/other.mjs', coverage: hits('1') }], baseline)('1'), undefined);
    assert.equal(indexReachingTestFiles(records, { ...baseline, tests: [{}] })('1'), undefined);
  });
});
