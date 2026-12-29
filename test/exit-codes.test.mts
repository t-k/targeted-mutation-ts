import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));

type Outcome = { status: number; stdout: string; stderr: string };
const analyze = (root: string, ...args: string[]): Promise<Outcome> => new Promise(done => {
  execFile(process.execPath, [cli, 'analyze', root, '--runner', 'node', '--format', 'json', ...args], { timeout: 90_000 },
    (error, stdout, stderr) => done({ status: error ? Number(error.code ?? -1) : 0, stdout, stderr }));
});

const test = (body: string) => `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { large } from '../src/subject.mjs';\n${body}\n`;
const gapTest = test("test('far away', () => { assert.equal(large(20), true); assert.equal(large(1), false); });");
const cleanTest = test("test('both sides', () => { assert.equal(large(10), true); assert.equal(large(9), false); });");
const subject = 'export const large = n => n >= 10;\n';
// One edit makes the module throw while it loads, which is neither a kill nor a survivor. The other line leaves a gap.
const brokenSubject = `const limit = Number('100');\nif (!(limit >= 100)) throw new SyntaxError('load boom');\n${subject}`;

async function withProject(files: Record<string, string>, run: (root: string) => Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-exit-')));
  try {
    for (const dir of ['src', 'test']) mkdirSync(join(root, dir));
    writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
    for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content);
    await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const project = (source: string, suite: string, config?: object) => ({
  'src/subject.mjs': source, 'test/subject.test.mjs': suite,
  ...(config ? { 'targeted-mutation.config.json': JSON.stringify(config) } : {}),
});

describe('exit codes of analyze', { concurrency: 3 }, () => {
  const cases: Array<[string, object | undefined, string[], number]> = [
    ['gaps fail the run by default', undefined, [], 2],
    ['--fail-on-gaps names the default', undefined, ['--fail-on-gaps'], 2],
    ['--no-fail-on-gaps only reports them', undefined, ['--no-fail-on-gaps'], 0],
    ['"failOnGaps": false only reports them', { failOnGaps: false }, [], 0],
    ['--fail-on-gaps overrides "failOnGaps": false', { failOnGaps: false }, ['--fail-on-gaps'], 2],
    ['--no-fail-on-gaps overrides "failOnGaps": true', { failOnGaps: true }, ['--no-fail-on-gaps'], 0],
    ['the section of the runner overrides the top level', { failOnGaps: true, node: { failOnGaps: false } }, [], 0],
    ['the section of the runner overrides the top level the other way', { failOnGaps: false, node: { failOnGaps: true } }, [], 2],
    ['the section of another runner changes nothing', { vitest: { failOnGaps: false } }, [], 2],
    ['--fail-on-gaps overrides the section', { node: { failOnGaps: false } }, ['--fail-on-gaps'], 2],
    ['--list evaluates nothing', undefined, ['--list'], 0],
  ];
  for (const [name, config, args, expected] of cases) {
    it(name, () => withProject(project(subject, gapTest, config), async root => {
      const run = await analyze(root, ...args);
      assert.equal(run.status, expected, run.stderr);
      const report = JSON.parse(run.stdout);
      if (!args.includes('--list')) assert.ok(report.diagnostics.length > 0);
      assert.deepEqual(report.gate && [report.gate.failOnGaps, report.gate.exitCode, report.gate.reason],
        expected === 2 ? [true, 2, 'fail-on-gaps'] : args.includes('--list') ? undefined : [false, 0, 'fail-on-gaps-disabled']);
      if (!expected && !args.includes('--list')) {
        assert.equal(report.gate.passed, true);
        assert.equal(report.gate.gapCount, report.diagnostics.length);
      }
    }));
  }

  it('a run without gaps passes', () => withProject(project(subject, cleanTest), async root => {
    const run = await analyze(root);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout).gate.reason, 'passed');
  }));

  it('recording a baseline still reports its gaps with 2, and the run against it passes', () => withProject(project(subject, gapTest), async root => {
    const baseline = join(root, 'new', 'baseline.json');
    assert.equal((await analyze(root, '--write-baseline', baseline)).status, 2);
    assert.ok(existsSync(baseline));
    const run = await analyze(root, '--baseline', baseline);
    assert.equal(run.status, 0, run.stderr);
    // A gap that the baseline does not have fails the run again, and is the only one left.
    writeFileSync(join(root, 'src/subject.mjs'), `${subject}export const small = n => n <= 3;\n`);
    writeFileSync(join(root, 'test/subject.test.mjs'), gapTest.replace('{ large }', '{ large, small }').replace('assert.equal(large(20)', 'assert.equal(small(1), true); assert.equal(small(9), false); assert.equal(large(20)'));
    const grown = await analyze(root, '--baseline', baseline);
    assert.equal(grown.status, 2, grown.stderr);
    assert.ok(JSON.parse(grown.stdout).diagnostics.every((gap: { location: { line: number } }) => gap.location.line === 2), grown.stdout);
  }));

  it('an edit in a file that no test loads neither fails the run nor makes it incomplete', () => withProject({
    ...project(subject, cleanTest), 'src/unused.mjs': 'export const unused = n => n >= 5;\n',
  }, async root => {
    const run = await analyze(root, 'src/unused.mjs');
    const report = JSON.parse(run.stdout);
    assert.ok(report.mutants.length > 0 && report.mutants.every((mutant: { status: string }) => ['unreached', 'unevaluated'].includes(mutant.status)), run.stdout);
    assert.deepEqual([report.evaluation, run.status], ['evaluated', 0], run.stderr);
  }));

  it('a report that cannot be written is an error, also with gaps left or an incomplete run', async () => {
    for (const source of [subject, brokenSubject]) {
      await withProject(project(source, gapTest), async root => {
        const run = await analyze(root, '--json-out', root);
        assert.equal(run.status, 1, run.stderr);
        assert.match(run.stderr, /EISDIR/);
      });
    }
  });

  it('rejects unwritable destinations before starting analysis', () => withProject(project(subject, gapTest), async root => {
    const checkpoint = join(root, 'run.jsonl');
    for (const flag of ['--json-out', '--sarif-out', '--write-baseline']) {
      const run = await analyze(root, '--progress', '--checkpoint', checkpoint, flag, root);
      assert.equal(run.status, 1, run.stderr);
      assert.match(run.stderr, /EISDIR/);
      assert.doesNotMatch(run.stderr, /Running baseline/);
      assert.equal(existsSync(checkpoint), false, flag);
    }
  }));

  // The JSON report names the exit code, so it must not be left behind by a run that ends with another one.
  it('no report and no baseline is written when one of the outputs cannot be', () => withProject(project(subject, gapTest), async root => {
    const [json, sarif, baseline] = ['report.json', 'report.sarif', 'baseline.json'].map(name => join(root, name));
    mkdirSync(join(root, 'taken'));
    writeFileSync(join(root, 'file'), '');
    const outputs = { '--json-out': json, '--sarif-out': sarif, '--write-baseline': baseline };
    for (const [flag, path] of [['--sarif-out', 'taken'], ['--json-out', 'taken'], ['--write-baseline', 'taken'], ['--sarif-out', 'file/report.sarif'], ['--emit-todos', 'file/todos.mjs']]) {
      const run = await analyze(root, ...Object.entries({ ...outputs, [flag]: join(root, path) }).flat());
      assert.equal(run.status, 1, run.stderr);
      assert.equal(run.stdout, '', `${flag} ${path}`);
      assert.match(run.stderr, /EISDIR|ENOTDIR|EEXIST/);
      assert.deepEqual([json, sarif, baseline].filter(output => existsSync(output)), [], `${flag} ${path}`);
    }
    const nested = join(root, 'reports', 'baseline.json');
    const conflict = await analyze(root, '--json-out', join(root, 'reports'), '--write-baseline', nested);
    assert.equal(conflict.status, 1, conflict.stderr);
    assert.equal(existsSync(nested), false);
    // What an earlier run has written stays, too.
    writeFileSync(json, 'earlier');
    assert.equal((await analyze(root, '--json-out', json, '--sarif-out', join(root, 'taken'))).status, 1);
    assert.equal(readFileSync(json, 'utf8'), 'earlier');
  }));

  it('the JSON report is the last file, for an error that only writing brings up', { skip: process.platform === 'win32' }, () => withProject(project(subject, gapTest), async root => {
    symlinkSync(join(root, 'missing/report.sarif'), join(root, 'report.sarif'));
    const run = await analyze(root, '--json-out', join(root, 'report.json'), '--sarif-out', join(root, 'report.sarif'));
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /ENOENT/);
    assert.equal(existsSync(join(root, 'report.json')), false);
  }));

  it('all outputs of one run are written, over existing files and into new directories', () => withProject(project(subject, gapTest), async root => {
    const [json, sarif, baseline, todos] = ['new/report.json', 'report.sarif', 'new/baseline.json', 'new/todos/gaps.test.mjs'].map(name => join(root, name));
    writeFileSync(sarif, 'x'.repeat(100_000));
    const run = await analyze(root, '--json-out', json, '--sarif-out', sarif, '--write-baseline', baseline, '--emit-todos', todos);
    assert.equal(run.status, 2, run.stderr);
    assert.equal(readFileSync(json, 'utf8'), run.stdout);
    assert.equal(JSON.parse(readFileSync(sarif, 'utf8')).runs[0].results.length, JSON.parse(run.stdout).diagnostics.length);
    assert.ok(JSON.parse(readFileSync(baseline, 'utf8')).findings.length > 0);
    assert.ok(readFileSync(todos, 'utf8').length > 0);
  }));

  it('a baseline that is both applied and written keeps the findings it suppresses', () => withProject(project(subject, gapTest), async root => {
    const baseline = join(root, 'baseline.json');
    assert.equal((await analyze(root, '--write-baseline', baseline)).status, 2);
    const recorded = readFileSync(baseline, 'utf8');
    const run = await analyze(root, '--baseline', baseline, '--write-baseline', baseline);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readFileSync(baseline, 'utf8'), recorded);
  }));

  it('an exit code set by the configuration does not outlive the run', async () => {
    for (const [suite, args, expected] of [[cleanTest, [], 0], [gapTest, ['--no-fail-on-gaps', '--require-exercised'], 0], [gapTest, [], 2]] as const) {
      await withProject({ ...project(subject, suite), 'targeted-mutation.config.mjs': 'process.exitCode = 200;\nexport default {};\n' }, async root => {
        const run = await analyze(root, ...args);
        assert.deepEqual([run.status, JSON.parse(run.stdout).gate.exitCode], [expected, expected], run.stderr);
      });
    }
  });

  it('--ignore-likely-equivalent alone gives a reason too', () => withProject(project(subject, gapTest), async root => {
    const run = await analyze(root, '--no-fail-on-gaps', '--ignore-likely-equivalent');
    const { gate } = JSON.parse(run.stdout);
    assert.deepEqual([run.status, gate.exitCode, gate.reason], [0, 0, 'passed'], run.stderr);
  }));

  it('rejects --fail-on-gaps together with --no-fail-on-gaps', () => withProject(project(subject, gapTest), async root => {
    const run = await analyze(root, '--fail-on-gaps', '--no-fail-on-gaps');
    assert.equal(run.status, 1);
    assert.match(run.stderr, /--fail-on-gaps cannot be combined with --no-fail-on-gaps/);
  }));

  for (const args of [[], ['--no-fail-on-gaps'], ['--isolated-trials']]) {
    it(`an incomplete run exits with 3, also with gaps left (${args.join(' ') || 'default'})`, () => withProject(project(brokenSubject, gapTest), async root => {
      const baseline = join(root, 'baseline.json');
      const run = await analyze(root, '--write-baseline', baseline, ...args);
      const report = JSON.parse(run.stdout);
      assert.equal(report.evaluation, 'incomplete', run.stdout);
      assert.ok(report.diagnostics.length > 0, run.stdout);
      assert.equal(run.status, 3, run.stderr);
      assert.equal(existsSync(baseline), false, 'an incomplete run must not record a baseline');
    }));
  }

  it('an incomplete run leaves an existing baseline as it is', () => withProject(project(brokenSubject, gapTest), async root => {
    const baseline = join(root, 'baseline.json');
    writeFileSync(baseline, '{"schemaVersion":1,"entries":[]}');
    const run = await analyze(root, '--write-baseline', baseline, '--replace-baseline');
    assert.equal(run.status, 3, run.stderr);
    assert.equal(readFileSync(baseline, 'utf8'), '{"schemaVersion":1,"entries":[]}');
  }));

  it('--require-exercised takes precedence over an incomplete run', () => withProject(project(brokenSubject, gapTest), async root => {
    const run = await analyze(root, 'src/subject.mjs', '--lines', 'src/subject.mjs:2-2', '--exclude-rule', 'guard-outcome', '--require-exercised');
    const report = JSON.parse(run.stdout);
    assert.deepEqual([report.evaluation, report.gate.reason, report.gate.exitCode, run.status], ['incomplete', 'require-exercised:none-exercised', 1, 1], run.stdout);
  }));

  it('an error takes precedence over an incomplete run', () => withProject({
    ...project(brokenSubject, gapTest), 'src/broken.mjs': 'export const = ;\n',
  }, async root => {
    const run = await analyze(root, 'src');
    const report = JSON.parse(run.stdout);
    assert.equal(report.evaluation, 'incomplete', run.stdout);
    assert.ok(report.extraction.some((file: { path: string }) => file.path === 'diagnostic'), run.stdout);
    assert.equal(run.status, 1, run.stderr);
    assert.deepEqual([report.gate.exitCode, report.gate.reason], [1, 'analysis_error']);
  }));

  it('a failing baseline is an error', () => withProject(project(subject, test("test('wrong', () => assert.equal(large(1), true));")), async root => {
    const run = await analyze(root);
    const report = JSON.parse(run.stdout);
    assert.deepEqual([report.evaluation, report.gate.exitCode, report.gate.reason], ['baseline_error', 1, 'baseline_error']);
    assert.equal(run.status, 1, run.stderr);
  }));

  // The CLI gets the signals while it waits for the module that renders SARIF, after everything was evaluated.
  const signalled = (root: string, signals: string[], ...args: string[]): Promise<{ code: number | null; signal: string | null; stderr: string }> => {
    const wait = `const alive = setInterval(() => {}, 1_000);
    for (const signal of ${JSON.stringify(signals)}) {
      const received = new Promise(done => process.once(signal, done));
      process.kill(process.pid, signal);
      await received;
    }
    ${signals.length > 1 ? 'await new Promise(done => setTimeout(done, 5_000));' : ''}
    clearInterval(alive);`;
    const hooks = `export async function load(url, context, next) {
      const loaded = await next(url, context);
      return url.endsWith('/src/sarif.mjs') ? { ...loaded, source: ${JSON.stringify(wait)} + loaded.source } : loaded;
    }`;
    const preload = `import { register } from 'node:module'; register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(hooks)}`)});`;
    return new Promise(done => {
      const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, cli, 'analyze', root, '--runner', 'node',
        '--format', 'text', '--sarif-out', join(root, 'report.sarif'), ...args], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 90_000, killSignal: 'SIGKILL' });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      child.once('close', (code, signal) => done({ code, signal, stderr }));
    });
  };
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]] as const) {
    it(`${signal} while the output is prepared is in the report too`, { skip: process.platform === 'win32' }, () => withProject(project(subject, gapTest), async root => {
      const output = join(root, 'report.json');
      const run = await signalled(root, [signal], '--json-out', output);
      assert.deepEqual([run.code, run.signal], [code, null], run.stderr);
      const report = JSON.parse(readFileSync(output, 'utf8'));
      assert.deepEqual([report.gate.exitCode, report.gate.reason, report.interrupted, report.evaluation], [code, `interrupted:${signal}`, true, 'incomplete']);
      const { invocations, properties } = JSON.parse(readFileSync(join(root, 'report.sarif'), 'utf8')).runs[0];
      assert.deepEqual([invocations[0].executionSuccessful, properties.analysis.evaluation], [false, 'incomplete']);
    }));

    it(`${signal} while the output is prepared leaves the baseline alone`, { skip: process.platform === 'win32' }, () => withProject(project(subject, gapTest), async root => {
      const baseline = join(root, 'baseline.json');
      const existing = '{"schemaVersion":1,"entries":[]}';
      for (const args of [[], ['--replace-baseline']]) {
        rmSync(baseline, { force: true });
        assert.equal((await signalled(root, [signal], '--write-baseline', baseline, ...args)).code, code);
        assert.equal(existsSync(baseline), false);
        writeFileSync(baseline, existing);
        assert.equal((await signalled(root, [signal], '--write-baseline', baseline, ...args)).code, code);
        assert.equal(readFileSync(baseline, 'utf8'), existing);
      }
    }));
  }

  for (const [signals, code] of [[['SIGINT', 'SIGTERM'], 130], [['SIGTERM', 'SIGINT'], 143]] as const) {
    it(`the first signal decides: ${signals.join(', ')}`, { skip: process.platform === 'win32' }, () => withProject(project(subject, gapTest), async root => {
      const run = await signalled(root, [...signals]);
      assert.deepEqual([run.code, run.signal], [code, null], run.stderr);
      assert.equal(existsSync(join(root, 'report.sarif')), false, 'the second signal ends the run at once');
    }));
  }

  it('the first signal decides also where the second one has to remove a project copy', { skip: process.platform === 'win32' }, () => withProject(project(subject, gapTest), async root => {
    // The handler stands for the CLI's: it says that SIGINT came first.
    const script = `import { setGracefulSignalHandler, withCopy } from ${JSON.stringify(new URL('../src/vitest.mjs', import.meta.url).href)};
      setGracefulSignalHandler(() => 130);
      withCopy(${JSON.stringify(root)}, async (_root, temp) => { process.stdout.write(temp); await new Promise(done => setTimeout(done, 30_000)); });`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    const closed = new Promise<number | null>(done => child.once('close', done));
    const copy = await new Promise<string>(done => child.stdout.setEncoding('utf8').once('data', done));
    child.kill('SIGTERM');
    assert.equal(await closed, 130);
    assert.equal(existsSync(copy), false);
  }));

  it('a signal takes precedence over an error that follows it', { skip: process.platform === 'win32' }, () => withProject(project(subject,
    test("import { writeFileSync } from 'node:fs';\ntest('slow', async () => { writeFileSync(process.env.TMT_READY, ''); await new Promise(done => setTimeout(done, 30_000)); assert.equal(large(20), true); });"),
  ), async root => {
    // The report cannot be written to a directory, so the interrupted run ends with an error.
    const output = join(root, 'report.json');
    const ready = join(root, 'ready');
    const child = spawn(process.execPath, [cli, 'analyze', root, '--runner', 'node', '--json-out', output],
      { env: { ...process.env, TMT_READY: ready }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const closed = new Promise<number | null>(done => child.once('close', done));
    try {
      const deadline = Date.now() + 30_000;
      while (!existsSync(ready) && child.exitCode === null && Date.now() < deadline) await pause(20);
      assert.ok(existsSync(ready), stderr);
      // The destination can become unwritable after preflight.
      mkdirSync(output);
      child.kill('SIGTERM');
      assert.equal(await closed, 143, stderr);
      assert.match(stderr, /EISDIR/);
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    }
  }));

  it('a dangling symlink for --sarif-out fails before writing or mutating the baseline', { skip: process.platform === 'win32' }, () => withProject(project(subject, gapTest), async root => {
    const brokenSarif = join(root, 'broken.sarif');
    symlinkSync(join(root, 'missing-dir', 'report.sarif'), brokenSarif);
    const baseline = join(root, 'baseline.json');
    const existing = '{"schemaVersion":1,"entries":[]}';
    const jsonOut = join(root, 'report.json');

    const runNew = await analyze(root, '--sarif-out', brokenSarif, '--json-out', jsonOut, '--write-baseline', baseline);
    assert.equal(runNew.status, 1, runNew.stderr);
    assert.equal(existsSync(baseline), false);
    assert.equal(existsSync(jsonOut), false);

    writeFileSync(baseline, existing);
    const runExisting = await analyze(root, '--sarif-out', brokenSarif, '--json-out', jsonOut, '--write-baseline', baseline, '--replace-baseline');
    assert.equal(runExisting.status, 1, runExisting.stderr);
    assert.equal(readFileSync(baseline, 'utf8'), existing);
    assert.equal(existsSync(jsonOut), false);
  }));
});
