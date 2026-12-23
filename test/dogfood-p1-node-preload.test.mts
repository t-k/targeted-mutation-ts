import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { priorKilledKeysForMutant, writeBaseline } from '../src/baseline.mjs';
import { classifyNodeTestEvents } from '../src/node-test.mjs';
import { adaptiveTrialTimeoutSeconds, analyzeNodeInstrumentedAsync, describeInstrumentedFailure, withLoadProbe } from '../src/node-test-instrumented.mjs';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));

async function withProject(files: Record<string, string>, body: (root: string) => Promise<void>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-node-preload-')));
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

async function analyze(root: string, sources: string[], tests: string[], extra: string[] = []) {
  const startedAt = Date.now();
  const child = spawn(process.execPath, [cli, 'analyze', '.', ...sources, '--runner', 'node',
    ...tests.flatMap(file => ['--test', file]), '--format', 'json', ...extra], { cwd: root, timeout: 90_000 });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const status = await new Promise(done => child.once('close', done));
  assert.ok(stdout.trim().startsWith('{'), stderr + stdout);
  return { status, report: JSON.parse(stdout), stderr, detail: stderr + stdout, elapsedMs: Date.now() - startedAt };
}

const imports = "import assert from 'node:assert/strict';\nimport test from 'node:test';\n";
const limitSource = 'export const isLarge = n => n >= 100;\n';
const strictCheck = 'assert.equal(isLarge(100), true); assert.equal(isLarge(99), false);';
const strictTest = `${imports}import { isLarge } from '../src/limit.mjs';\ntest('limit', () => { ${strictCheck} });\n`;
// Passes in a plain run and fails under the instrumented baseline, so the analysis has to fall back.
const instrumentationSensitiveTest = `${imports}test('sees a clean environment', () => { assert.equal(process.env.TMT_NODE_OBS_DIR, undefined, 'observation variable leaked'); });\n`;
const entrySource = "import { isLarge } from './limit.mjs';\nconsole.log(isLarge(Number(process.argv[2])));\n";
const boundaryOf = report => report.mutants.find(mutant => mutant.rule === 'comparison-boundary/v1');

describe('Marked P1-1: util.promisify of child_process functions under the preload', { concurrency: 3 }, () => {
  const importStyles = [
    ['named imports', "import { exec, execFile } from 'node:child_process';"],
    ['the default import', "import childProcess from 'node:child_process';\nconst { exec, execFile } = childProcess;"],
  ];
  for (const [style, importLine] of importStyles) {
    it(`O-1: ${style} keep { stdout, stderr }, err.stdout and promise.child`, () => withProject({
      'src/limit.mjs': limitSource,
      'test/child.test.mjs': `${strictTest}${importLine}
import { promisify } from 'node:util';
const script = "console.log('out'); console.error('err'); process.exitCode = Number(process.argv[1] ?? 0)";
const command = code => \`"\${process.execPath}" -e "console.log('out'); console.error('err'); process.exitCode = \${code}"\`;
const calls = {
  execFile: code => promisify(execFile)(process.execPath, ['-e', script, String(code)]),
  exec: code => promisify(exec)(command(code)),
};
for (const [name, call] of Object.entries(calls)) {
  test(name, async () => {
    const running = call(0);
    assert.equal(typeof running.child.pid, 'number');
    assert.deepEqual(await running, { stdout: 'out\\n', stderr: 'err\\n' });
    await assert.rejects(call(3), error => error.code === 3 && error.stdout === 'out\\n' && error.stderr === 'err\\n');
  });
}
`,
    }, async root => {
      const { status, report, detail } = await analyze(root, ['src/limit.mjs'], ['test/child.test.mjs']);
      assert.equal(report.operatorExecution, 'instrumented-baseline', detail);
      assert.equal(report.capabilities.reachability, true, detail);
      assert.equal(boundaryOf(report)?.status, 'killed', detail);
      assert.equal(status, 0, detail);
    }));
  }

  for (const [name, call] of [
    ['execFile', "promisify(execFile)(process.execPath, [entry, n], { env: {} })"],
    ['exec', "promisify(exec)(`\"${process.execPath}\" \"${entry}\" ${n}`, { env: {} })"],
  ]) {
    it(`O-2: a clean-env child started through promisify(${name}) counts as untracked`, () => withProject({
      'src/limit.mjs': limitSource,
      'src/entry.mjs': entrySource,
      'test/child.test.mjs': `${imports}import { exec, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
const entry = fileURLToPath(new URL('../src/entry.mjs', import.meta.url));
const ask = async n => (await ${call}).stdout.trim();
test('limit in a child', async () => { assert.equal(await ask('100'), 'true'); assert.equal(await ask('99'), 'false'); });
`,
    }, async root => {
      const { report, detail } = await analyze(root, ['src/limit.mjs'], ['test/child.test.mjs']);
      assert.equal(report.operatorExecution, 'instrumented-baseline', detail);
      assert.equal(report.capabilities.reachability, false, detail);
      assert.equal(boundaryOf(report)?.status, 'killed', detail);
    }));
  }
});

describe('the reason of a fallback to source rewrites', { concurrency: 3 }, () => {
  it('O-3: names the test that failed only under instrumentation on stderr and in the report', () => withProject({
    'src/limit.mjs': limitSource,
    'test/limit.test.mjs': strictTest,
    'test/env.test.mjs': instrumentationSensitiveTest,
  }, async root => {
    const { status, report, stderr, detail } = await analyze(root, ['src/limit.mjs'], ['test/limit.test.mjs', 'test/env.test.mjs']);
    assert.equal(report.operatorExecution, 'source-rewrite', detail);
    assert.match(stderr, /^Warning: .*instrumented baseline.*test\/env\.test\.mjs > sees a clean environment.*observation variable leaked/m);
    assert.equal(report.instrumented.status, 'failed', detail);
    assert.match(report.instrumented.reason, /sees a clean environment/);
    assert.deepEqual(report.instrumented.failedTests, ['test/env.test.mjs > sees a clean environment']);
    assert.equal(report.capabilities.reachability, false, detail);
    assert.equal(boundaryOf(report)?.status, 'killed', detail);
    assert.equal(status, 0, detail);
  }));

  it('O-3: a suite that fails without instrumentation too is a plain baseline error', () => withProject({
    'src/limit.mjs': limitSource,
    'test/limit.test.mjs': `${strictTest}test('broken', () => { assert.fail('always'); });\n`,
  }, async root => {
    const { status, report, stderr, detail } = await analyze(root, ['src/limit.mjs'], ['test/limit.test.mjs']);
    assert.equal(report.evaluation, 'baseline_error', detail);
    assert.doesNotMatch(stderr, /instrumented baseline/);
    assert.equal(status, 1, detail);
  }));

  it('O-3: describes failed tests, files that do not load, timeouts and missing observations', () => {
    const failed = Array.from({ length: 5 }, (_, n) => ({ id: `${n}`, project: '', file: 'a.mjs', name: `t${n}`, status: 'failed', failures: ['boom:\n\n1 !== 2\n'], timeout: false }));
    const outcome = (values: object) => ({ status: 'error', tests: [], files: [], errors: [], moduleErrors: [], fileErrors: [], ...values });
    const many = describeInstrumentedFailure(outcome({ status: 'failed', tests: failed }));
    assert.match(many.reason, /a\.mjs > t0 \(boom: 1 !== 2\); a\.mjs > t1 \(boom: 1 !== 2\); a\.mjs > t2 \(boom: 1 !== 2\); \+2 more/);
    assert.equal(many.status, 'failed');
    assert.deepEqual(many.failedTests, failed.map(test => `a.mjs > ${test.name}`));
    assert.match(describeInstrumentedFailure(outcome({ fileErrors: [{ file: 'b.mjs', message: "Cannot find module 'x'" }] })).reason, /b\.mjs: Cannot find module 'x'/);
    const timeout = describeInstrumentedFailure(outcome({ status: 'timeout', statusReason: 'Node test runner timed out after 60s' }));
    assert.deepEqual([timeout.status, timeout.reason], ['timeout', 'Node test runner timed out after 60s']);
    const incomplete = describeInstrumentedFailure(outcome({ status: 'passed', files: ['a.mjs', 'b.mjs'], observations: [{ file: 'a.mjs' }] }));
    assert.equal(incomplete.status, 'incomplete');
    assert.match(incomplete.reason, /no observations.*b\.mjs/);
    assert.doesNotMatch(incomplete.reason, /a\.mjs/);
    assert.doesNotMatch(describeInstrumentedFailure(outcome({ statusReason: 'bad \u001b[31mred' })).reason, /\u001b/);
  });
});

describe('Marked P1-2: targets that no test loads, without instrumentation', { concurrency: 3 }, () => {
  const bundledTest = `${imports}import { isLarge } from '../lib/limit.mjs';\ntest('limit', () => { ${strictCheck} });\n`;

  it('O-4: a suite that only loads the built copy reports unreached edits and no gap', () => withProject({
    'src/limit.mjs': limitSource,
    'lib/limit.mjs': limitSource,
    'test/limit.test.mjs': bundledTest,
    'test/env.test.mjs': instrumentationSensitiveTest,
  }, async root => {
    const checkpoint = join(root, '.tmt-checkpoint.jsonl');
    const { status, report, stderr, detail } = await analyze(root, ['src/limit.mjs'], ['test/limit.test.mjs', 'test/env.test.mjs'],
      ['--fail-on-gaps', '--checkpoint', checkpoint]);
    assert.equal(report.operatorExecution, 'source-rewrite', detail);
    assert.ok(report.mutants.length > 0, detail);
    assert.ok(report.mutants.every(mutant => mutant.status === 'unreached' && mutant.site), detail);
    assert.deepEqual(report.diagnostics, [], detail);
    assert.deepEqual(report.unloadedFiles, ['src/limit.mjs'], detail);
    assert.match(stderr, /^Warning: .*src\/limit\.mjs/m);
    assert.equal(report.checkpoint.applied, 0, detail);
    assert.ok(!existsSync(checkpoint) || !readFileSync(checkpoint, 'utf8').includes('"unreached"'), 'an unloaded file must be checked again on resume');
    assert.equal(status, 0, detail);
  }));

  it('O-4: only the unloaded file of a mixed selection is set aside', () => withProject({
    'src/limit.mjs': limitSource,
    'src/other.mjs': 'export const isSmall = n => n <= 5;\n',
    'test/limit.test.mjs': `${imports}import { isLarge } from '../src/limit.mjs';\ntest('weak', () => { assert.equal(typeof isLarge(100), 'boolean'); });\n`,
    'test/env.test.mjs': instrumentationSensitiveTest,
  }, async root => {
    const { status, report, detail } = await analyze(root, ['src/limit.mjs', 'src/other.mjs'], ['test/limit.test.mjs', 'test/env.test.mjs'], ['--fail-on-gaps']);
    const statuses = file => [...new Set(report.mutants.filter(mutant => mutant.location.file === file).map(mutant => mutant.status))];
    assert.deepEqual(statuses('src/limit.mjs'), ['survived'], detail);
    assert.deepEqual(statuses('src/other.mjs'), ['unreached'], detail);
    assert.deepEqual(report.unloadedFiles, ['src/other.mjs'], detail);
    assert.ok(report.diagnostics.length > 0 && report.diagnostics.every(gap => gap.location.file === 'src/limit.mjs'), detail);
    assert.equal(status, 2, detail);
  }));

  const loadedElsewhere: Array<[string, string]> = [
    ['a child process with a clean environment', `import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const entry = fileURLToPath(new URL('../src/entry.mjs', import.meta.url));
test('child', () => { execFileSync(process.execPath, [entry, '100'], { env: {} }); });
`],
    ['a vm context without process', `import { readFileSync } from 'node:fs';
import vm from 'node:vm';
test('vm', () => { vm.runInNewContext(readFileSync(new URL('../src/limit.mjs', import.meta.url), 'utf8').replace('export const', 'var')); });
`],
  ];
  for (const [name, source] of loadedElsewhere) {
    it(`O-4: a target loaded only in ${name} is still evaluated`, () => withProject({
      'src/limit.mjs': limitSource,
      'src/entry.mjs': entrySource,
      'test/other.test.mjs': imports + source,
      'test/env.test.mjs': instrumentationSensitiveTest,
    }, async root => {
      const { report, detail } = await analyze(root, ['src/limit.mjs'], ['test/other.test.mjs', 'test/env.test.mjs']);
      assert.equal(report.operatorExecution, 'source-rewrite', detail);
      assert.equal(report.unloadedFiles, undefined, detail);
      assert.equal(boundaryOf(report)?.status, 'survived', detail);
    }));
  }

  it('O-4: the load probe keeps the shebang, the strict directive and the line numbers', () => {
    const probed = (source: string) => withLoadProbe(Buffer.from(source), 'PROBE;').toString();
    assert.equal(probed('let a;\n'), 'PROBE;let a;\n');
    assert.equal(probed('#!/usr/bin/env node\nlet a;\n'), '#!/usr/bin/env node\nPROBE;let a;\n');
    assert.equal(probed('/* c */\n// d\n"use strict";\nlet a;\n'), '"use strict";PROBE;/* c */\n// d\n"use strict";\nlet a;\n');
    assert.equal(probed('\ufefflet a;\n'), '\ufeffPROBE;let a;\n');
    assert.equal(probed('#!/usr/bin/env node'), '#!/usr/bin/env node');
  });
});

describe('Marked v0.15.0 P2: --audit and targets that no test loads', { concurrency: 3 }, () => {
  const bundledTest = `${imports}import { isLarge } from '../lib/limit.mjs';\ntest('limit', () => { ${strictCheck} });\n`;
  const weakTest = `${imports}import { isLarge } from '../src/limit.mjs';\ntest('weak', () => { assert.equal(typeof isLarge(100), 'boolean'); });\n`;
  const statusesOf = (report, file) => [...new Set(report.mutants.filter(mutant => mutant.location.file === file).map(mutant => mutant.status))];

  // Keeps what the run asks of a checkpoint and what it records there.
  function checkpointSpy(known: Record<string, unknown> | undefined = undefined) {
    const recorded: string[] = [];
    return { recorded, get: () => known, has: () => known !== undefined, record: (key: string) => { recorded.push(key); return true; } };
  }

  async function audit(root: string, sources: string[], tests: string[], extra: Record<string, unknown> = {}): Promise<any> {
    const report = await analyzeNodeInstrumentedAsync(root, sources, { audit: true, mutators: 'targeted', test: tests, ...extra });
    assert.ok(report, 'the audit path has to check which targets the tests load');
    return report;
  }

  it('O-1 (CLI): --runner node --audit reports unreached edits and empty baseline for an unloaded target', () => withProject({
    'src/limit.mjs': limitSource,
    'lib/limit.mjs': limitSource,
    'test/limit.test.mjs': bundledTest,
  }, async root => {
    const baselineFile = join(root, 'tmt-baseline.json');
    const { status, report, detail } = await analyze(root, ['src/limit.mjs'], ['test/limit.test.mjs'], ['--audit', '--fail-on-gaps', '--write-baseline', baselineFile]);
    assert.equal(status, 0, detail);
    assert.equal(report.evaluation, 'evaluated', detail);
    assert.equal(report.operatorExecution, 'source-rewrite', detail);
    assert.deepEqual(report.unloadedFiles, ['src/limit.mjs'], detail);
    assert.deepEqual(statusesOf(report, 'src/limit.mjs'), ['unreached'], detail);
    assert.equal(report.diagnostics.length, 0, detail);
    const written = JSON.parse(readFileSync(baselineFile, 'utf8'));
    assert.deepEqual(written.findings, [], detail);
  }));

  it('O-1: a suite that only loads the built copy reports unreached edits, no gap and an empty baseline', () => withProject({
    'src/limit.mjs': limitSource,
    'lib/limit.mjs': limitSource,
    'test/limit.test.mjs': bundledTest,
  }, async root => {
    const checkpointStore = checkpointSpy();
    const progress: string[] = [];
    const report = await audit(root, ['src/limit.mjs'], ['test/limit.test.mjs'], { checkpointStore, onProgress: (message: string) => progress.push(message) });
    const detail = JSON.stringify(report);
    assert.equal(report.evaluation, 'evaluated', detail);
    assert.equal(report.operatorExecution, 'source-rewrite', detail);
    assert.ok(report.mutants.length > 0, detail);
    assert.deepEqual(statusesOf(report, 'src/limit.mjs'), ['unreached'], detail);
    assert.ok(report.mutants.every(mutant => mutant.site && mutant.evidence === 'coverage'), detail);
    assert.deepEqual(report.unloadedFiles, ['src/limit.mjs'], detail);
    assert.deepEqual(report.diagnostics, [], detail);
    assert.equal(report.instrumented, undefined, 'no instrumented baseline was attempted');
    assert.deepEqual(checkpointStore.recorded, [], 'an unloaded file must be checked again on resume');
    assert.ok(progress.some(message => /Running 0 mutant\(s\)/.test(message)), progress.join('\n'));
    const baseline = join(root, 'baseline.json');
    writeBaseline(baseline, report.diagnostics);
    assert.deepEqual(JSON.parse(readFileSync(baseline, 'utf8')).findings, []);
  }));

  for (const [name, test, expected] of [['killed', strictTest, 'killed'], ['survived', weakTest, 'survived']]) {
    it(`O-2: an edit of a loaded target is ${name} by source rewriting`, () => withProject({
      'src/limit.mjs': limitSource,
      'test/limit.test.mjs': test,
    }, async root => {
      const report = await audit(root, ['src/limit.mjs'], ['test/limit.test.mjs']);
      const detail = JSON.stringify(report);
      assert.equal(report.operatorExecution, 'source-rewrite', detail);
      assert.equal(boundaryOf(report)?.status, expected, detail);
      assert.equal(report.unloadedFiles, undefined, detail);
      assert.equal(report.capabilities.reachability, false, detail);
      assert.equal(report.diagnostics.length > 0, expected === 'survived', detail);
    }));
  }

  it('O-2: a baseline that fails is a baseline error, not an unloaded target', () => withProject({
    'src/limit.mjs': limitSource,
    'test/limit.test.mjs': `${imports}test('broken', () => { assert.fail('always'); });\n`,
  }, async root => {
    const report = await audit(root, ['src/limit.mjs'], ['test/limit.test.mjs']);
    assert.equal(report.evaluation, 'baseline_error');
    assert.equal(report.unloadedFiles, undefined);
  }));

  it('O-3: only the unloaded file of a mixed selection is set aside, and the other one is run afresh', () => withProject({
    'src/limit.mjs': limitSource,
    'src/other.mjs': 'export const isSmall = n => n <= 5;\n',
    'test/limit.test.mjs': weakTest,
  }, async root => {
    // --audit reuses neither a checkpoint nor a prior report, also where a part of the selection is set aside.
    const checkpointStore = checkpointSpy({ status: 'killed' });
    const plain = await audit(root, ['src/limit.mjs'], ['test/limit.test.mjs']);
    const skipKilledMap = new Map(plain.mutants.flatMap(mutant => priorKilledKeysForMutant(mutant)).map(key => [key, {}]));
    assert.ok(skipKilledMap.size > 0);
    const report = await audit(root, ['src/limit.mjs', 'src/other.mjs'], ['test/limit.test.mjs'], { checkpointStore, skipKilledMap });
    const detail = JSON.stringify(report);
    assert.equal(report.operatorExecution, 'source-rewrite', detail);
    assert.deepEqual(statusesOf(report, 'src/limit.mjs'), ['survived'], detail);
    assert.deepEqual(statusesOf(report, 'src/other.mjs'), ['unreached'], detail);
    assert.deepEqual(report.unloadedFiles, ['src/other.mjs'], detail);
    assert.ok(report.diagnostics.length > 0 && report.diagnostics.every(gap => gap.location.file === 'src/limit.mjs'), detail);
    assert.ok(checkpointStore.recorded.length > 0 && checkpointStore.recorded.every(key => key.startsWith('src/limit.mjs:')), checkpointStore.recorded.join('\n'));
  }));
});

describe('the trial time limit of --runner node', { concurrency: 4 }, () => {
  // `steps > 0` -> `steps >= 0` never ends.
  const loop = {
    'src/loop.mjs': 'export function halvings(n) {\n  let count = 0;\n  let rest = n;\n  while (rest > 0) { rest = Math.trunc(rest / 2); count++; }\n  return count;\n}\n',
    'test/loop.test.mjs': `${imports}import { halvings } from '../src/loop.mjs';\ntest('halvings', () => { assert.equal(halvings(8), 4); });\n`,
  };

  it('O-5: follows the baseline within 5 s and 60 s unless --timeout is given', () => {
    assert.equal(adaptiveTrialTimeoutSeconds(undefined, 0), 5);
    assert.equal(adaptiveTrialTimeoutSeconds(undefined, 500), 5);
    assert.equal(adaptiveTrialTimeoutSeconds(undefined, 501), 6);
    assert.equal(adaptiveTrialTimeoutSeconds(undefined, 5_900), 59);
    assert.equal(adaptiveTrialTimeoutSeconds(undefined, 6_000), 60);
    assert.equal(adaptiveTrialTimeoutSeconds(undefined, 600_000), 60);
    assert.equal(adaptiveTrialTimeoutSeconds(2, 600_000), 2);
    assert.equal(adaptiveTrialTimeoutSeconds(120, 100), 120);
  });

  for (const [name, files, tests, execution] of [
    ['instrumented', loop, ['test/loop.test.mjs'], 'instrumented-baseline'],
    ['source-rewrite', { ...loop, 'test/env.test.mjs': instrumentationSensitiveTest }, ['test/loop.test.mjs', 'test/env.test.mjs'], 'source-rewrite'],
  ] as Array<[string, Record<string, string>, string[], string]>) {
    it(`O-5: an endless edit of a fast suite ends early (${name})`, () => withProject(files, async root => {
      const { report, detail, elapsedMs } = await analyze(root, ['src/loop.mjs'], tests);
      assert.equal(report.operatorExecution, execution, detail);
      assert.equal(boundaryOf(report)?.status, 'timeout', detail);
      assert.ok(elapsedMs < 55_000, `took ${elapsedMs}ms`);
    }));
  }

  // For the adaptive-limit check, sleep past the 60 s adaptive cap so slow CI baselines still hit the adaptive limit;
  // for the explicit --timeout check, sleep longer than a fast adaptive limit (5 s) but well within --timeout 30.
  const slowWhenEdited = (sleepMs: number) => ({
    'src/limit.mjs': limitSource,
    'test/limit.test.mjs': `${imports}import { isLarge } from '../src/limit.mjs';\ntest('limit', async () => { if (!isLarge(100)) await new Promise(done => setTimeout(done, ${sleepMs})); ${strictCheck} });\n`,
  });
  for (const [name, sleepMs, extra, expected] of [
    ['the adaptive limit applies without --timeout', 70_000, [], 'timeout'],
    ['an explicit --timeout above the adaptive limit is kept', 10_000, ['--timeout', '30'], 'killed'],
  ] as Array<[string, number, string[], string]>) {
    it(`O-5: ${name}`, () => withProject(slowWhenEdited(sleepMs), async root => {
      const { report, detail } = await analyze(root, ['src/limit.mjs'], ['test/limit.test.mjs'], extra);
      assert.equal(boundaryOf(report)?.status, expected, detail);
    }));
  }

  it('O-5: the plain path keeps the general limit for an --after-failed-trial command', { skip: process.platform === 'win32' }, () => withProject({
    'src/limit.mjs': limitSource,
    'test/limit.test.mjs': strictTest,
    'test/env.test.mjs': instrumentationSensitiveTest,
  }, async root => {
    const { report, detail } = await analyze(root, ['src/limit.mjs'], ['test/limit.test.mjs', 'test/env.test.mjs'], ['--after-failed-trial', 'sleep 6']);
    assert.equal(boundaryOf(report)?.status, 'killed', detail);
    assert.ok(report.trials.afterFailedTrialRuns > 0, detail);
    assert.equal(report.trials.afterFailedTrialFailures, undefined, detail);
  }));
});

describe('Marked P2-2: a module that is not found', () => {
  it('O-6: a baseline that imports a missing module names it', () => withProject({
    'src/limit.mjs': limitSource,
    'test/limit.test.mjs': `${imports}import { isLarge } from '../lib/missing.mjs';\ntest('limit', () => { ${strictCheck} });\n`,
  }, async root => {
    const { status, report, detail } = await analyze(root, ['src/limit.mjs'], ['test/limit.test.mjs']);
    assert.equal(report.evaluation, 'baseline_error', detail);
    assert.match(report.baseline.statusReason, /Cannot find module '.*lib\/missing\.mjs'/);
    assert.match(report.baseline.fileErrors[0].message, /Cannot find module '.*lib\/missing\.mjs'/);
    assert.doesNotMatch(JSON.stringify(report.baseline.fileErrors), /throw new/);
    assert.equal(status, 1, detail);
  }));

  const messageFor = (stderr: string) => classifyNodeTestEvents({
    events: [{ type: 'test:fail', file: 'a.test.mjs', name: 'a.test.mjs', nesting: 0, line: 1, column: 1, error: { message: 'test failed' } }],
    fileStderr: { 'a.test.mjs': stderr },
    summary: { success: false },
  }, 1).fileErrors[0].message;

  it('O-6: prefers the not-found heading over source excerpts and earlier errors', () => {
    const excerpt = 'node:internal/modules/esm/resolve:274\n    throw new ERR_MODULE_NOT_FOUND(\n          ^\n\n';
    assert.equal(messageFor(`${excerpt}Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/p/lib/a.js' imported from /p/a.test.mjs\n`),
      "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/p/lib/a.js' imported from /p/a.test.mjs");
    assert.match(messageFor(`${excerpt}Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'left' imported from /p/a.test.mjs\n`), /^Error .*Cannot find package 'left'/);
    assert.match(messageFor("Error: logged earlier\nError: Cannot find module './b.cjs'\nRequire stack:\n- /p/a.test.cjs\n"), /^Error: Cannot find module '\.\/b\.cjs'/);
    assert.equal(messageFor("optional: Cannot find module 'x'\nTypeError: real cause\n"), 'TypeError: real cause');
    assert.equal(messageFor('something odd\n'), 'something odd');
  });
});
