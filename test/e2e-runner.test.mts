import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { diagnoseProject } from '../src/doctor.mjs';
import { parseE2eReport, runE2eTrial } from '../src/e2e.mjs';

const row = { id: 'a', file: 'age.e2e.ts', titlePath: ['age'], status: 'passed' };
const encode = (run: object) => JSON.stringify({ schemaVersion: 'report-1', run: { errors: [], serialGroups: [], ...run } }, null, 2);

test('selected results and early termination', () => {
  for (const line of readFileSync(new URL('e2e.tsv', import.meta.url), 'utf8').trim().split('\n').slice(1)) {
    const [status, bail, selected] = line.trim().split('\t');
    const failed = ['failed', 'timed-out'].includes(status) && selected === 'yes';
    const report = { status: failed ? 'failed' : 'passed', exitCode: Number(failed), results: [row, { ...row, id: 'b', status, selected: selected === 'yes' }] };
    const result = parseE2eReport(undefined, 'log\n' + encode(report), bail === 'yes');
    assert.equal(result.status, status === 'interrupted' && selected === 'yes' ? 'error' : report.status);
    assert.deepEqual(result.tests.map(t => t.status), selected === 'yes' ? ['passed', failed ? 'failed' : status] : ['passed']);
    assert.equal(result.bailed, failed && bail === 'yes');
  }
});

test('run status, exit code and selected outcomes must agree', () => {
  const failure = { ...row, id: 'b', status: 'failed' };
  const parse = (status: string, exitCode: number, results: typeof row[]) =>
    parseE2eReport(encode({ status, exitCode, results }));
  const failed = parse('failed', 1, [failure]);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.bailed, false);
  assert.equal(parse('failed', 1, [row]).status, 'error');
  assert.equal(parse('failed', 2, [failure]).status, 'error');
  assert.equal(parse('error', 1, [failure]).status, 'error');
  assert.equal(parse('passed', 0, [row, failure]).status, 'error');
  assert.equal(parse('passed', 1, [row]).status, 'error');
  assert.equal(parse('interrupted', 0, [row]).status, 'error');
});

test('stdout fallback handles nested JSON, escaped quotes and noisy services', () => {
  const report = { status: 'passed', exitCode: 0, results: [{ ...row, titlePath: ['" } {'] }] };
  assert.equal(parseE2eReport(undefined, 'log {} ' + encode(report) + '\nshutdown').status, 'passed');
  assert.equal(parseE2eReport(encode({ ...report, results: [row, row] })).status, 'error');
  for (const status of ['skipped', 'interrupted', 'flaky']) {
    assert.equal(parseE2eReport(encode({ ...report, results: [{ ...row, status }] })).status, 'error');
  }
});

test('runner and cache errors cannot kill an edit', () => {
  for (const code of ['REPLAY_MISSING', 'REPLAY_STALE']) {
    const result = parseE2eReport(encode({ status: 'failed', exitCode: 1, results: [{ ...row, status: 'failed', attempts: [{ error: { code } }] }] }));
    assert.match(result.hints.join(), /--strict-cache.*npx e2e run/);
    assert.equal(result.status, 'error');
  }
  const error = parseE2eReport(encode({ status: 'error', exitCode: 2, errors: [{ code: 'APP_UNREACHABLE', message: 'server' }], results: [] }));
  assert.match(error.errors.join(), /APP_UNREACHABLE.*server/);
  assert.match(error.hints.join(), /app\.command\.log.*app\.command\.startupTimeout/);
  assert.equal(error.status, 'error');
  assert.equal(parseE2eReport('{', encode({ status: 'passed', exitCode: 0, results: [row] })).status, 'error');
});

test('schema, bail interruptions and serial replay errors', () => {
  assert.match(parseE2eReport('{"schemaVersion":"report-2"}').errors.join(), /schemaVersion.*report-2/);
  for (const status of ['failed', 'timed-out']) {
    const run = { status: 'failed', exitCode: 1, results: [{ ...row, status: 'interrupted' }, { ...row, id: 'b', status }] };
    assert.equal(parseE2eReport(encode(run)).status, 'error');
    const result = parseE2eReport(encode(run), '', true);
    assert.equal(result.status, 'failed');
    assert.deepEqual(result.tests.map(t => t.status), ['skipped', 'failed']);
    for (const code of ['REPLAY_STALE', 'REPLAY_MISSING']) {
      const serialGroups = [{ attempts: [{ members: [{ error: { code } }] }] }];
      const error = parseE2eReport(encode({ ...run, serialGroups }), '', true);
      assert.equal(error.status, 'error');
      assert.ok(error.errors.includes(code));
      assert.match(error.hints.join(), /--strict-cache/);
    }
  }
});

test('doctor and source rewrite CLI', t => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-e2e-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (file: string, data: string) => writeFileSync(join(root, file), data);
  mkdirSync(join(root, 'node_modules/e2e'), { recursive: true });
  put('package.json', JSON.stringify({ devDependencies: { e2e: '*' } }));
  put('e2e.config.ts', 'export default {};');
  put(row.file, 'agent.assert("adult");');
  put('age.mjs', 'export const adult = age => age >= 18; export const senior = age => age >= 65;');
  put('node_modules/e2e/package.json', JSON.stringify({ name: 'e2e', version: '1.0.0', exports: './cli.mjs', bin: { e2e: 'cli.mjs' } }));
  put('node_modules/e2e/cli.mjs', `
    import assert from 'node:assert/strict';
    import { writeFileSync } from 'node:fs';
    import { dirname, resolve } from 'node:path';
    import { pathToFileURL } from 'node:url';
    const args = process.argv.slice(2);
    const value = key => args[args.indexOf(key) + 1];
    assert.equal(args[0], 'run');
    assert.equal(process.env.CI, '1');
    const project = args.includes('--config') ? dirname(value('--config')) : process.cwd();
    if (dirname(resolve(value('--output'))) !== project) process.exit(2);
    assert.equal(process.env.E2E_TELEMETRY_DISABLED, '1');
    assert.ok(args.includes('--strict-cache'));
    assert.equal(value('--retries'), '0');
    assert.equal(value('--reporter'), 'json');
    assert.deepEqual(args.flatMap((arg, i) => arg === '--target' ? [args[i + 1]] : []), ['desktop', 'mobile']);
    assert.ok(args[1].endsWith('age.e2e.ts'));
    if (args.includes('--config')) assert.ok(value('--config').endsWith('e2e.config.ts'));
    const { adult } = await import(pathToFileURL(process.cwd() + '/age.mjs'));
    const status = adult(18) ? 'passed' : 'failed';
    if (status === 'failed') assert.equal(value('--max-failures'), '1');
    process.exitCode = Number(status === 'failed');
    writeFileSync(value('--output') + '/report.json', JSON.stringify({ schemaVersion: 'report-1', run: { status, exitCode: process.exitCode, results: [{ ...${JSON.stringify(row)}, status }], errors: [], serialGroups: [] } }));
  `);
  put('.gitignore', '.e2e/cache/');
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
  assert.ok(diagnoseProject(root).warnings.some(w => w.code === 'e2e-cache'));
  mkdirSync(join(root, '.e2e/cache'), { recursive: true });
  const doctor = diagnoseProject(root);
  assert.equal(doctor.runner.name, 'e2e');
  assert.ok(doctor.warnings.some(w => w.code === 'e2e-agent'));
  assert.ok(doctor.warnings.some(w => /--copy-exclude-gitignore.*--copy-include .e2e\/cache/.test(w.suggestion ?? '')));
  assert.match(diagnoseProject(root, [], { test: [row.file, ...Array.from({ length: 20 }, (_, i) => i + '.e2e.ts')] }).recommended.command, /--test age.e2e.ts/);
  let selection = ['--test', row.file];
  let stderr = '';
  const run = (exit: number, ...args: string[]) => {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, '../bin/tmt.mjs'), 'analyze', '.', 'age.mjs', '--runner', 'e2e', '--project', 'desktop', '--project', 'mobile', ...selection, '--format', 'json', ...args], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, exit, result.stderr + result.stdout);
    stderr = result.stderr;
    const report = JSON.parse(result.stdout);
    assert.equal(report.operatorExecution, 'source-rewrite');
    return report;
  };
  for (const flag of ['--related', '--suggest-assertions', '--spec=unused.json']) {
    const rejected = spawnSync(process.execPath, [join(import.meta.dirname, '../bin/tmt.mjs'), 'analyze', '.', '--runner', 'e2e', flag], { cwd: root, encoding: 'utf8' });
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, flag.startsWith('--spec') ? /--spec/ : /Vitest/);
  }
  const report = run(2, '--progress');
  assert.ok(report.timings.baselineMs > 0 && report.timings.trialsMs > 0);
  assert.ok(report.timings.copyMs >= 0);
  for (const m of report.mutants) assert.ok(Number.isInteger(m.durationMs) && m.durationMs >= 0);
  assert.match(stderr, /Trials: 1\/\d+ completed \(age\.mjs:\d+ (killed|survived), \d+\.\ds\)/);
  assert.deepEqual(stderr.match(/Trials: \d+\/\d+/g), report.mutants.map((_: unknown, i: number) => `Trials: ${i + 1}/${report.mutants.length}`));
  assert.partialDeepStrictEqual(report.capabilities, { operandRecording: false, reachability: false });
  assert.equal(report.mutators, 'targeted');
  for (const status of ['killed', 'survived']) assert.ok(report.mutants.some((m: { status: string }) => m.status === status));
  const original = readFileSync(join(root, 'node_modules/e2e/cli.mjs'), 'utf8');
  const unreachable = encode({ results: [], errors: [{ category: 'infrastructure', code: 'APP_UNREACHABLE', message: 'startup expired' }] });
  const abort = `console.error('APP_UNREACHABLE: startup expired'); console.log(${JSON.stringify(unreachable)}); process.exit(2);`;
  put('node_modules/e2e/cli.mjs', abort);
  const broken = run(1);
  assert.equal(broken.evaluation, 'baseline_error');
  assert.equal(broken.baseline.status, 'error');
  assert.match(broken.baseline.hints.join(), /app\.command\.log.*app\.command\.startupTimeout/);
  assert.deepEqual(broken.baseline.errors, ['infrastructure: APP_UNREACHABLE: startup expired']);
  const passed = encode({ status: 'passed', exitCode: 0, results: [row, { ...row, id: 'skip', status: 'skipped' }] });
  put('node_modules/e2e/cli.mjs', `if (process.argv.includes('--max-failures')) { ${abort} } console.log(${JSON.stringify(passed)});`);
  const timed = run(0, '--progress');
  assert.equal(timed.evaluation, 'evaluated');
  assert.match(stderr, /Baseline passed \(1 test/);
  assert.ok(timed.mutants.length);
  for (const mutant of timed.mutants) {
    assert.equal(mutant.status, 'timeout');
    assert.equal(mutant.statusReason, 'infrastructure: APP_UNREACHABLE: startup expired');
  }
  put('node_modules/e2e/cli.mjs', original);
  put('missing.e2e.ts', '');
  assert.match(run(1, '--test', 'missing.e2e.ts').baseline.errors.join(), /--test.*missing.e2e.ts.*or all its tests were skipped/);
  mkdirSync(join(root, 'nested'));
  renameSync(join(root, 'node_modules'), join(root, 'nested/node_modules'));
  put('nested/e2e.config.ts', 'export default {};');
  put('nested/age.e2e.ts', '');
  selection = ['--config', 'nested/e2e.config.ts', '--test', 'nested/age.e2e.ts'];
  run(0, '--no-fail-on-gaps');
  run(2, '--write-baseline', 'known.json');
  run(0, '--baseline', 'known.json');
  assert.equal(run(2, '--mutators', 'full').mutators, 'full');
  put('nested/node_modules/e2e/cli.mjs', `
    console.log(JSON.stringify({ schemaVersion: 'report-1', run: { errors: [], serialGroups: [], status: 'failed', exitCode: 1, results: [{ ...${JSON.stringify(row)}, status: 'failed', attempts: [{ error: { code: 'REPLAY_STALE' } }] }] } }));
    process.exitCode = 1;
  `);
  assert.match(run(1).baseline.hints.join(), /--strict-cache/);

  selection = ['--config', 'nested/e2e.config.ts'];
  put('nested/node_modules/e2e/cli.mjs', `
    console.error('Could not find the Next.js package');
    for (let i = 0; i < 15; i++) console.error('line-' + i + String.fromCharCode(27));
    setInterval(() => {}, 1000);
  `);
  const timeout = run(1, '--baseline-timeout', '1').baseline;
  assert.equal(timeout.status, 'timeout');
  assert.match(stderr, /--baseline-timeout <seconds>/);
  assert.match(stderr, /timed out.*dev server/i);
  assert.match(stderr, /line-14/);
  assert.equal(timeout.output.split('\n').length, 15);
  assert.equal(timeout.hints.filter(h => /app\.command\.log.*app\.command\.startupTimeout/.test(h)).length, 1);
  assert.match(timeout.hints.join(), /next dev --webpack/);
  assert.doesNotMatch(timeout.hints.join(), /--test /);
  assert.match(timeout.errors.join(), /line-14/);
  assert.doesNotMatch(timeout.output + timeout.errors.join(), /\x1b|Could not find/);
  put('nested/node_modules/e2e/cli.mjs', `console.log(${JSON.stringify(encode({ status: 'passed', exitCode: 0, results: [] }))})`);
  assert.match(run(1, '--progress').baseline.errors.join(), /no tests.*dev server/i);
  assert.match(stderr, /no tests.*dev server/i);
  assert.doesNotMatch(stderr, /[{}]|"results"/);
  const failed = encode({ status: 'failed', exitCode: 1, results: [{ ...row, status: 'failed', attempts: [{ error: { message: 'expected adult' } }] }] });
  put('nested/node_modules/e2e/cli.mjs', `console.log(${JSON.stringify(failed)}); process.exitCode = 1`);
  assert.equal(run(1).baseline.failedTests[0].failures[0], 'expected adult');
  assert.match(stderr, /age.*expected adult/);
  assert.doesNotMatch(stderr, /[{}]|"results"/);
});

test('trial diagnostics preserve concrete errors and separate report JSON from service logs', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-trial-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binary = join(root, 'cli.mjs');
  for (const [json, expected] of [
    [encode({ results: [], errors: [{ code: 'APP_UNREACHABLE' }] }), /APP_UNREACHABLE/],
    ['{"schemaVersion":"report-2"}', /schemaVersion.*report-2/],
    ['{bad}', /Invalid e2e JSON/],
    [encode({ results: [{ ...row, status: 'interrupted' }] }), /Unstable/],
    [encode({ results: [{ ...row, status: 'flaky' }] }), /Unstable/],
    [encode({ results: [{ ...row, status: 'skipped' }] }), /No tests ran/],
  ] as const) {
    writeFileSync(binary, `console.log('startup'); console.error('warning'); console.log(${JSON.stringify(json)}); process.exitCode = 1`);
    const result = await runE2eTrial(root, root, binary, { timeout: 5000, bail: true }, false);
    assert.match(result.errors[0], expected);
    assert.equal(result.statusReason, result.errors[0]);
    assert.match(result.output, /startup/);
    assert.match(result.output, /warning/);
    assert.doesNotMatch(result.output + result.errors.join(), /"results"|"schemaVersion":/);
  }
});

test('timeout distinguishes startup logs from a stdout report', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-timeout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binary = join(root, 'cli.mjs');
  const started = encode({ status: 'failed', exitCode: 1, results: [{ ...row, status: 'timed-out' }] });
  writeFileSync(binary, `console.log(${JSON.stringify(started)}); process.exitCode = 124`);
  const baseline = await runE2eTrial(root, root, binary, { timeout: 5000, bail: false, isBaseline: true }, false);
  assert.equal(baseline.status, 'timeout');
  assert.doesNotMatch(baseline.hints.join(), /app\.command\.log/);
  for (const log of ['config { port: 3000 }', '{"level":"info"}', '{"schemaVersion":', encode({ results: [], errors: [{ code: 'APP_UNREACHABLE' }] })]) {
    writeFileSync(binary, `console.log(${JSON.stringify(log)}); process.exitCode = 124`);
    const result = await runE2eTrial(root, root, binary, { timeout: 5000, bail: true }, false);
    assert.equal(result.status, 'timeout');
    assert.match(result.errors[0], log.includes('APP_UNREACHABLE') ? /APP_UNREACHABLE/ : /timed out before any tests ran/);
    assert.doesNotMatch(result.errors.join(), /Invalid e2e JSON/);
  }
});

test('e2e errors retain one diagnostic across reporter prefixes', () => {
  for (const code of ['CONFIG_LOAD_FAILED', 'UNKNOWN_TARGET', 'APP_ALREADY_RUNNING']) {
    const message = 'cannot start';
    const report = parseE2eReport(encode({ results: [], errors: [{ category: 'configuration', code, message }, { code, message }, { message }] }));
    assert.deepEqual(report.errors, [`configuration: ${code}: ${message}`]);
  }
});
