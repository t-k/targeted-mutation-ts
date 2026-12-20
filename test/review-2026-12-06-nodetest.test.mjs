import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));

const table = name => {
  const [header, ...rows] = readFileSync(new URL(`../verification/pict/${name}.tsv`, import.meta.url), 'utf8').trim().split(/\r?\n/);
  const names = header.split('\t');
  return rows.map(row => Object.fromEntries(row.split('\t').map((value, index) => [names[index], value])));
};

function project(files) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-review-nodetest-')));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

function analyze(root, testFile) {
  const run = spawnSync(process.execPath, [cli, 'analyze', '.', 'src/limit.mjs', '--runner', 'node', '--test', testFile, '--format', 'json'],
    { cwd: root, encoding: 'utf8', timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  return JSON.parse(run.stdout);
}

const envOption = { inherited: '', copied: 'env: { ...process.env }, ', empty: 'env: {}, ' };

// A test that answers through a node child process: a CLI that prints JSON and ends (`natural`), or a server the
// test stops with SIGTERM (`stopped`).
function childFixture(ending, env) {
  const files = { 'src/limit.mjs': 'export const isLarge = n => n >= 100;\n' };
  if (ending === 'natural') {
    files['src/cli.mjs'] = "import { isLarge } from './limit.mjs';\nconsole.log(JSON.stringify({ large: isLarge(Number(process.argv[2])) }));\n";
    files['test/carrier.test.mjs'] = [
      "import assert from 'node:assert/strict';",
      "import { execFileSync } from 'node:child_process';",
      "import test from 'node:test';",
      `const ask = n => JSON.parse(execFileSync(process.execPath, ['src/cli.mjs', String(n)], { ${envOption[env]}encoding: 'utf8' })).large;`,
      "test('the CLI answers at the limit', () => {",
      '  assert.equal(ask(100), true);',
      '  assert.equal(ask(99), false);',
      '});',
      '',
    ].join('\n');
  } else {
    files['src/server.mjs'] = [
      "import { createServer } from 'node:http';",
      "import { isLarge } from './limit.mjs';",
      "const server = createServer((request, response) => response.end(String(isLarge(Number(request.url.slice(1))))));",
      "server.listen(0, '127.0.0.1', () => console.log(server.address().port));",
      '',
    ].join('\n');
    files['test/carrier.test.mjs'] = [
      "import assert from 'node:assert/strict';",
      "import { spawn } from 'node:child_process';",
      "import { once } from 'node:events';",
      "import test from 'node:test';",
      "test('the server answers at the limit', async () => {",
      `  const child = spawn(process.execPath, ['src/server.mjs'], { ${envOption[env]}stdio: ['ignore', 'pipe', 'inherit'] });`,
      '  try {',
      "    const [chunk] = await once(child.stdout, 'data');",
      '    const port = Number(String(chunk).trim());',
      "    assert.equal(await (await fetch(`http://127.0.0.1:${port}/100`)).text(), 'true');",
      "    assert.equal(await (await fetch(`http://127.0.0.1:${port}/99`)).text(), 'false');",
      '  } finally {',
      "    child.kill('SIGTERM');",
      "    await once(child, 'exit');",
      '  }',
      '});',
      '',
    ].join('\n');
  }
  return files;
}

// A test that answers through a Worker: one that posts its answer and ends (`natural`), or one that the test
// `terminate()`s after reading its answers (`stopped`).
function workerFixture(ending, env) {
  const files = { 'src/limit.mjs': 'export const isLarge = n => n >= 100;\n' };
  if (ending === 'natural') {
    files['src/wk.mjs'] = "import { parentPort, workerData } from 'node:worker_threads';\nimport { isLarge } from './limit.mjs';\nparentPort.postMessage(isLarge(workerData));\n";
    files['test/carrier.test.mjs'] = [
      "import assert from 'node:assert/strict';",
      "import { once } from 'node:events';",
      "import test from 'node:test';",
      "import { Worker } from 'node:worker_threads';",
      'async function ask(n) {',
      `  const worker = new Worker(new URL('../src/wk.mjs', import.meta.url), { ${envOption[env]}workerData: n });`,
      "  const exited = once(worker, 'exit');",
      "  const [answer] = await once(worker, 'message');",
      '  await exited;',
      '  return answer;',
      '}',
      "test('the worker answers at the limit', async () => {",
      '  assert.equal(await ask(100), true);',
      '  assert.equal(await ask(99), false);',
      '});',
      '',
    ].join('\n');
  } else {
    files['src/wk.mjs'] = "import { parentPort } from 'node:worker_threads';\nimport { isLarge } from './limit.mjs';\nparentPort.on('message', n => parentPort.postMessage(isLarge(n)));\n";
    files['test/carrier.test.mjs'] = [
      "import assert from 'node:assert/strict';",
      "import { once } from 'node:events';",
      "import test from 'node:test';",
      "import { Worker } from 'node:worker_threads';",
      "test('the worker answers at the limit', async () => {",
      `  const worker = new Worker(new URL('../src/wk.mjs', import.meta.url), { ${envOption[env]} });`,
      '  try {',
      "    worker.postMessage(100); assert.equal((await once(worker, 'message'))[0], true);",
      "    worker.postMessage(99); assert.equal((await once(worker, 'message'))[0], false);",
      '  } finally {',
      '    await worker.terminate();',
      '  }',
      '});',
      '',
    ].join('\n');
  }
  return files;
}

// --- A2 / A10: processes and threads that a node:test file starts -------------------------------------------

for (const { Carrier, Ending, Env } of table('node-test-carriers')) {
  const posixOnly = Carrier === 'child' && Ending === 'stopped' && process.platform === 'win32';
  test(`node runner: a ${Carrier} (${Ending}, ${Env} env) keeps the instrumented baseline and its coverage`, { skip: posixOnly }, () => {
    const fixture = Carrier === 'child' ? childFixture(Ending, Env) : workerFixture(Ending, Env);
    const root = project({ 'package.json': '{ "type": "module" }', ...fixture });
    try {
      const report = analyze(root, 'test/carrier.test.mjs');
      // A fallback to the uninstrumented path would lose reachability and run another baseline.
      assert.equal(report.operatorExecution, 'instrumented-baseline', JSON.stringify(report));
      // Where a carrier may have run unrecorded (no preload in its env, or a Worker stopped before its last write),
      // a survivor proves nothing about reach.
      // Whether a Worker stopped by terminate() had written its last record is a matter of timing.
      if (!(Carrier === 'worker' && Ending === 'stopped')) assert.equal(report.capabilities?.reachability, Env !== 'empty');
      else assert.equal(typeof report.capabilities?.reachability, 'boolean');
      assert.ok(report.mutants.length > 0);
      assert.deepEqual(report.mutants.filter(mutant => mutant.status !== 'killed').map(mutant => [mutant.replacement, mutant.status]), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('node runner: the test-file marker is consumed before the test runs and never reaches its children', () => {
  const root = project({
    'package.json': '{ "type": "module" }',
    'src/limit.mjs': 'export const isLarge = n => n >= 100;\n',
    'test/marker.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import { execFileSync } from 'node:child_process';",
      "import test from 'node:test';",
      "import { isLarge } from '../src/limit.mjs';",
      "test('marker', () => {",
      '  assert.equal(process.env.TMT_NODE_TEST_FILE, undefined);',
      "  assert.equal(execFileSync(process.execPath, ['-p', 'process.env.TMT_NODE_TEST_FILE'], { encoding: 'utf8' }).trim(), 'undefined');",
      '  assert.equal(isLarge(100), true);',
      '  assert.equal(isLarge(99), false);',
      '});',
      '',
    ].join('\n'),
  });
  try {
    const report = analyze(root, 'test/marker.test.mjs');
    assert.equal(report.operatorExecution, 'instrumented-baseline');
    assert.equal(report.baseline.status, 'passed');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- C6: --suggest-assertions and values that change from run to run -----------------------------------------

const feeSubject = 'export const fee = (cents: number, rate: number) => cents * rate;\n';
const feeSuite = "import { expect, it } from 'vitest';\nimport { fee } from './subject';\nit('charges', () => { expect(fee(200, 3)).toBeGreaterThan(0); });\n";
const feeGap = () => ({ kind: 'ASSERTION GAP', location: { file: 'subject.ts', line: 1, column: 1 }, tests: [{ file: 'subject.test.ts', name: 'charges' }],
  mutations: [{ edit: [52, 64], replacement: '(cents + rate)', source: { edit: [52, 64], replacement: ' (cents + rate) ' } }] });

// Each recording is the formatted value the call gives; `original` lists the values of successive runs as they are.
async function suggest(recordings) {
  const { strengthenAssertions } = await import('../src/assertion-strength.mjs');
  const root = project({ 'subject.ts': feeSubject, 'subject.test.ts': feeSuite });
  try {
    const runs = [];
    let asItIs = 0;
    const run = { sourceTrials: () => settings => {
      runs.push(settings.trial ? 'edit' : 'as it is');
      const value = settings.trial ? recordings.edited : recordings.original[Math.min(asItIs++, recordings.original.length - 1)];
      return { status: 'passed', collected: `${JSON.stringify(value)}\n` };
    } };
    const report = { diagnostics: [feeGap()] };
    await strengthenAssertions(root, report, {}, run);
    return { suggestedTest: report.diagnostics[0].suggestedTest, runs };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('suggest-assertions: a value that differs between two runs as they are is not pinned', async () => {
  // Math.random()-like: each run as it is gives another value.
  const random = await suggest({ original: ['0.123', '0.456'], edited: '0.789' });
  assert.equal(random.suggestedTest, undefined);
  assert.deepEqual(random.runs, ['as it is', 'edit', 'as it is']);
  // A stable value is suggested; the second run as it is is made only because a suggestion is about to be made.
  const stable = await suggest({ original: ['600'], edited: '203' });
  assert.equal(stable.suggestedTest, 'expect(fee(200, 3)).toBe(600)');
  assert.deepEqual(stable.runs, ['as it is', 'edit', 'as it is']);
  const same = await suggest({ original: ['600'], edited: '600' });
  assert.equal(same.suggestedTest, undefined);
  assert.deepEqual(same.runs, ['as it is', 'edit']);
});

test('suggest-assertions: a UUID, a timestamp or a current epoch time is not pinned even when two runs agree', async () => {
  const now = Date.now();
  const volatile = [
    '"3f2b9c1e-8a4d-4f6b-9c2e-1d7a5b3c9e0f"',
    '{ id: "3F2B9C1E-8A4D-4F6B-9C2E-1D7A5B3C9E0F", total: 600 }',
    '"2026-12-06T09:15:30.123Z"',
    '"2026-12-06 09:15:30"',
    '{ at: "2026-12-06T09:15:30+09:00" }',
    String(now),
    `[${now - 1000}, 600]`,
  ];
  for (const value of volatile) {
    const result = await suggest({ original: [value], edited: '203' });
    assert.equal(result.suggestedTest, undefined, value);
  }
  // Values that only look alike are still suggested: a date without a time, a long number, a short id, an old epoch.
  for (const value of ['"2026-12-06"', '1234567890123456', '42', '"3f2b9c1e"', String(now - 50 * 365 * 24 * 3600 * 1000)]) {
    const result = await suggest({ original: [value], edited: '203' });
    assert.ok(result.suggestedTest?.includes(value), `${value}: ${result.suggestedTest}`);
  }
});

// The end state a test leaves (Pass 2) goes through the same checks as a call's value.
const storeSubject = 'export function createStore() {\n  const state = { count: 0, dirty: false };\n  return { state, bump() { state.count += 1; state.dirty = state.count >= 1; } };\n}\n';
const storeSuite = "import { expect, it } from 'vitest';\nimport { createStore } from './store';\nit('bumps', () => {\n  const store = createStore();\n  store.bump();\n  expect(store.state.count).toBeGreaterThan(0);\n});\n";
const storeGap = () => ({ kind: 'ASSERTION GAP', location: { file: 'store.ts', line: 3, column: 1 }, tests: [{ file: 'store.test.ts', name: 'bumps' }],
  mutations: [{ edit: [135, 151], replacement: 'state.count > 1', source: { edit: [135, 151], replacement: 'state.count > 1' } }] });

// Each recording is the end state `dirty` has; `original` lists those of successive runs as they are. A call's value
// is never recorded, so only the end state can give a suggestion.
async function suggestFromEndState(recordings) {
  const { strengthenAssertions } = await import('../src/assertion-strength.mjs');
  const root = project({ 'store.ts': storeSubject, 'store.test.ts': storeSuite });
  try {
    const runs = [];
    let asItIs = 0;
    const run = { sourceTrials: () => settings => {
      const content = settings.witness?.rewrite?.content ?? '';
      if (!content.includes('__tmtEndState_')) return { status: 'passed', collected: '' };
      runs.push(settings.trial ? 'edit' : 'as it is');
      const value = settings.trial ? recordings.edited : recordings.original[Math.min(asItIs++, recordings.original.length - 1)];
      return { status: 'passed', collected: `${JSON.stringify({ dirty: { k: 'val', v: value } })}\n` };
    } };
    const report = { diagnostics: [storeGap()] };
    await strengthenAssertions(root, report, {}, run);
    return { suggestedTest: report.diagnostics[0].suggestedTest, kind: report.diagnostics[0].strengthens?.kind, runs };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('suggest-assertions: an end state that differs between runs, or holds an id or a time, is not pinned', async () => {
  const stable = await suggestFromEndState({ original: ['true'], edited: 'false' });
  assert.equal(stable.suggestedTest, 'expect(dirty).toBe(true)');
  assert.equal(stable.kind, 'state');
  assert.deepEqual(stable.runs, ['as it is', 'edit', 'as it is']);
  const changing = await suggestFromEndState({ original: ['"a1"', '"a2"'], edited: '"b"' });
  assert.equal(changing.suggestedTest, undefined);
  assert.deepEqual(changing.runs, ['as it is', 'edit', 'as it is']);
  for (const value of ['"3f2b9c1e-8a4d-4f6b-9c2e-1d7a5b3c9e0f"', '"2026-12-06T09:15:30.123Z"', String(Date.now())]) {
    const volatile = await suggestFromEndState({ original: [value], edited: '"b"' });
    assert.equal(volatile.suggestedTest, undefined, value);
    assert.deepEqual(volatile.runs, ['as it is', 'edit'], value);
  }
});

// --- A10 follow-up: what writing before every message a Worker sends may cost -----------------------------------

// A fake clock: each full write takes `cost` units, and the test moves time between messages.
function flusherHarness(cost, { markFails = false } = {}) {
  const log = [];
  let clock = 0;
  let deferred = null;
  return {
    log,
    tick: units => { clock += units; },
    runDeferred: () => { const fn = deferred; deferred = null; fn?.(); },
    options: {
      now: () => clock,
      write: () => { clock += cost; log.push('write'); },
      markPending: () => { log.push('mark'); return !markFails; },
      clearPending: () => { log.push('clear'); },
      defer: fn => { assert.equal(deferred, null, 'one deferred write at a time'); deferred = fn; log.push('defer'); },
    },
  };
}

test('node preload: a Worker writes before each message while that is cheap', async () => {
  const { createObservationFlusher } = await import('../src/node-observation-flush.mjs');
  const h = flusherHarness(1);
  const flusher = createObservationFlusher(h.options);
  for (let i = 0; i < 5; i++) { h.tick(100); flusher.beforeSend(); }
  assert.deepEqual(h.log, ['write', 'write', 'write', 'write', 'write']);
});

test('node preload: a Worker that sends faster than it can write marks its record and writes once after the burst', async () => {
  const { createObservationFlusher } = await import('../src/node-observation-flush.mjs');
  const h = flusherHarness(10);
  const flusher = createObservationFlusher(h.options);
  flusher.beforeSend();
  for (let i = 0; i < 1000; i++) { h.tick(1); flusher.beforeSend(); }
  const writes = h.log.filter(entry => entry === 'write').length;
  // At most one full write per ten units of the cost of a write, and the marker is written before the first
  // message that leaves without one.
  assert.ok(writes <= 1 + 1000 / (10 * 10) + 1, `${writes} writes`);
  assert.equal(h.log[1], 'mark');
  assert.ok(h.log.filter(entry => entry === 'mark').length <= writes);
  // Once the burst is over, the pending write runs and the marker goes.
  h.runDeferred();
  assert.deepEqual(h.log.slice(-2), ['write', 'clear']);
  // A forced write (exit, signal) always writes.
  const before = h.log.length;
  flusher.flush();
  assert.deepEqual(h.log.slice(before), ['write']);
});

test('node preload: a Worker that cannot write the marker writes the record before the message instead', async () => {
  const { createObservationFlusher } = await import('../src/node-observation-flush.mjs');
  const h = flusherHarness(10, { markFails: true });
  const flusher = createObservationFlusher(h.options);
  flusher.beforeSend();
  h.tick(1);
  flusher.beforeSend();
  assert.deepEqual(h.log, ['write', 'mark', 'write']);
});

test('node runner: a pending marker left by a terminated Worker reads as untracked coverage', async () => {
  const { readNodeObservations } = await import('../src/node-test.mjs');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-review-nodetest-obs-')));
  try {
    writeFileSync(join(dir, '1-main-a.json'), JSON.stringify({ file: 'test/a.test.mjs', isChildProcess: false, coverage: { static: {}, perTest: {} } }));
    writeFileSync(join(dir, '1-w1-b.json'), JSON.stringify({ file: 'src/wk.mjs', isChildProcess: true, isWorker: true, coverage: { static: { 1: 1 }, perTest: {} } }));
    assert.equal(readNodeObservations(dir).some(rec => rec.untrackedChildSpawned), false);
    writeFileSync(join(dir, '1-w1-b.json.pending'), '');
    const records = readNodeObservations(dir);
    assert.equal(records.filter(rec => rec.untrackedChildSpawned === true && rec.isChildProcess === true).length, 1);
    assert.equal(records.filter(rec => !rec.isChildProcess).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('node runner: a Worker that streams many messages and is then terminated keeps the instrumented baseline', () => {
  const root = project({
    'package.json': '{ "type": "module" }',
    'src/limit.mjs': 'export const isLarge = n => n >= 100;\n',
    'src/wk.mjs': "import { parentPort } from 'node:worker_threads';\nimport { isLarge } from './limit.mjs';\nparentPort.on('message', n => { for (let i = 0; i < 2000; i++) parentPort.postMessage(isLarge(n)); });\n",
    'test/carrier.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { Worker } from 'node:worker_threads';",
      "test('the worker streams its answers', async () => {",
      "  const worker = new Worker(new URL('../src/wk.mjs', import.meta.url));",
      '  const answers = [];',
      "  const done = new Promise(resolve => worker.on('message', value => { answers.push(value); if (answers.length === 4000) resolve(); }));",
      '  try {',
      '    worker.postMessage(100);',
      '    worker.postMessage(99);',
      '    await done;',
      '    assert.equal(answers[0], true);',
      '    assert.equal(answers[3999], false);',
      '  } finally {',
      '    await worker.terminate();',
      '  }',
      '});',
      '',
    ].join('\n'),
  });
  try {
    const report = analyze(root, 'test/carrier.test.mjs');
    assert.equal(report.operatorExecution, 'instrumented-baseline', JSON.stringify(report));
    assert.ok(report.mutants.length > 0);
    assert.deepEqual(report.mutants.filter(mutant => mutant.status !== 'killed').map(mutant => [mutant.replacement, mutant.status]), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Review round 2: Node does not run the `--import` preload in a Worker started from a string of code, so what such a
// Worker reaches is not recorded and no edit may be ruled out by coverage.
test('node runner: an edit reached only by an inline (eval) Worker is tried, not reported unreached', () => {
  const root = project({
    'src/limit.mjs': 'export const isLarge = n => n >= 100;\n',
    'test/carrier.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import { once } from 'node:events';",
      "import test from 'node:test';",
      "import { pathToFileURL } from 'node:url';",
      "import { Worker } from 'node:worker_threads';",
      "const limit = pathToFileURL(new URL('../src/limit.mjs', import.meta.url).pathname).href;",
      'const code = `const { parentPort, workerData } = require("node:worker_threads");',
      'import(${JSON.stringify(limit)}).then(m => parentPort.postMessage(m.isLarge(workerData)));`;',
      'async function ask(n) {',
      '  const worker = new Worker(code, { eval: true, workerData: n });',
      "  const exited = once(worker, 'exit');",
      "  const [answer] = await once(worker, 'message');",
      '  await exited;',
      '  return answer;',
      '}',
      "test('the inline worker answers at the limit', async () => {",
      '  assert.equal(await ask(100), true);',
      '  assert.equal(await ask(99), false);',
      '});',
      '',
    ].join('\n'),
  });
  try {
    const report = analyze(root, 'test/carrier.test.mjs');
    assert.equal(report.evaluation, 'evaluated');
    assert.ok(report.mutants.length >= 1);
    assert.deepEqual(report.mutants.filter(mutant => mutant.status === 'unreached'), []);
    assert.ok(report.mutants.some(mutant => mutant.status === 'killed'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Milestone review: where part of the suite ran unrecorded, a comparison without recorded operands may still have
// run, so an edit that survives its trial is a survivor, not `unreached`.
test('node runner: a survivor reached only through a Worker with a clean env stays survived', () => {
  const root = project({
    'src/limit.mjs': 'export const isLarge = n => n >= 100;\n',
    'src/wk.mjs': "import { parentPort, workerData } from 'node:worker_threads';\nimport { isLarge } from './limit.mjs';\nparentPort.postMessage(isLarge(workerData));\n",
    'test/carrier.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import { once } from 'node:events';",
      "import test from 'node:test';",
      "import { Worker } from 'node:worker_threads';",
      "import { isLarge } from '../src/limit.mjs';",
      "test('the worker answers far from the limit', async () => {",
      "  assert.equal(typeof isLarge, 'function');",
      "  const worker = new Worker(new URL('../src/wk.mjs', import.meta.url), { env: {}, workerData: 200 });",
      "  const exited = once(worker, 'exit');",
      "  const [answer] = await once(worker, 'message');",
      '  await exited;',
      '  assert.equal(answer, true);',
      '});',
      '',
    ].join('\n'),
  });
  try {
    const report = analyze(root, 'test/carrier.test.mjs');
    assert.equal(report.evaluation, 'evaluated');
    const boundary = report.mutants.filter(mutant => mutant.rule === 'comparison-boundary/v1');
    assert.ok(boundary.length >= 1);
    assert.deepEqual(boundary.map(mutant => mutant.status), boundary.map(() => 'survived'), JSON.stringify(report.mutants.map(m => [m.rule, m.status])));
    assert.deepEqual(report.mutants.filter(mutant => mutant.status === 'unreached'), []);
    // The survivor is a gap for --fail-on-gaps even though no operand was recorded for it.
    for (const mutant of boundary) {
      assert.ok(report.diagnostics.some(gap => gap.location.file === mutant.location.file && gap.location.line === mutant.location.line), JSON.stringify(report.diagnostics));
    }
    const gated = spawnSync(process.execPath, [cli, 'analyze', '.', 'src/limit.mjs', '--runner', 'node', '--test', 'test/carrier.test.mjs', '--fail-on-gaps'],
      { cwd: root, encoding: 'utf8', timeout: 120_000 });
    assert.equal(gated.status, 2, gated.stderr + gated.stdout);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('node runner: a run with an unrecorded Worker does not claim reachability for --require-exercised', () => {
  const files = env => ({
    'src/limit.mjs': 'export const isLarge = n => n >= 100;\n',
    'src/wk.mjs': "import { parentPort, workerData } from 'node:worker_threads';\nimport { isLarge } from './limit.mjs';\nparentPort.postMessage(isLarge(workerData));\n",
    'test/carrier.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import { once } from 'node:events';",
      "import test from 'node:test';",
      "import { Worker } from 'node:worker_threads';",
      "test('the worker answers far from the limit', async () => {",
      `  const worker = new Worker(new URL('../src/wk.mjs', import.meta.url), { ${env}workerData: 200 });`,
      "  const exited = once(worker, 'exit');",
      "  const [answer] = await once(worker, 'message');",
      '  await exited;',
      '  assert.equal(answer, true);',
      '});',
      '',
    ].join('\n'),
  });
  for (const [env, reachability] of [['env: {}, ', false], ['', true]]) {
    const root = project(files(env));
    try {
      assert.equal(analyze(root, 'test/carrier.test.mjs').capabilities.reachability, reachability, env);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

// Milestone review: the hook resets what the failed trial used, so it gets the trial's `--worker-env` values and not
// a variable of the same name in tmt's own environment.
test('node runner: --after-failed-trial sees the --worker-env values of the trial it follows', { skip: process.platform === 'win32' }, () => {
  const root = project({
    'package.json': '{ "type": "module" }',
    'src/limit.mjs': 'export const isLarge = n => n >= 100;\n',
    'test/limit.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { isLarge } from '../src/limit.mjs';",
      "test('at the limit', () => {",
      "  assert.equal(process.env.DATABASE_URL, 'db-0');",
      '  assert.equal(isLarge(100), true);',
      '  assert.equal(isLarge(99), false);',
      '});',
      '',
    ].join('\n'),
  });
  const seen = join(root, 'hook-seen.txt');
  try {
    // The copy's own TMPDIR is gone when the hook runs: the hook has tmt's TMPDIR, or none where tmt has none.
    for (const extra of [[], ['--audit']]) {
      rmSync(seen, { force: true });
      const run = spawnSync(process.execPath, [cli, 'analyze', '.', 'src/limit.mjs', '--runner', 'node', '--test', 'test/limit.test.mjs',
        '--format', 'json', '--worker-env', 'DATABASE_URL=db-{worker}', '--worker-env', 'TMPDIR={tmpdir}', '--copy-exclude', 'hook-seen.txt', ...extra,
        '--after-failed-trial', `test -d "\${TMPDIR:-/tmp}" && echo "$DATABASE_URL $TMT_WORKER_INDEX" >> ${JSON.stringify(seen)}`],
      { cwd: root, encoding: 'utf8', timeout: 120_000, env: { ...process.env, DATABASE_URL: 'the-developers-own-database' } });
      assert.equal(run.status, 0, run.stderr + run.stdout);
      const report = JSON.parse(run.stdout);
      assert.ok(report.mutants.some(mutant => mutant.status === 'killed'), run.stdout);
      const lines = readFileSync(seen, 'utf8').trim().split('\n');
      assert.ok(lines.length >= 1);
      assert.deepEqual([...new Set(lines)], ['db-0 0'], extra.join(' '));
      assert.ok(!run.stdout.includes('copyEnv'));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const { Carrier, Main, Rule, Profile } of table('node-partial-evidence')) {
  test(`node partial evidence: ${Carrier} ${Main} ${Rule} ${Profile}`, t => {
    const expr = { Constant: 'n >= 100', Margin: 'n >= limit', Arithmetic: 'n + limit' }[Rule];
    const workerInput = Rule === 'Arithmetic' ? '4, 1' : '100, 100';
    const mainInputs = Rule === 'Arithmetic'
      ? [Main === 'Diff' ? '4, 1' : '4, 0']
      : [Main === 'Diff' ? '100, 100' : '200, 100', '80, 90'];
    const root = project({
      'src/limit.mjs': `export const decide = (n, limit) => ${expr};\n`,
      'src/wk.mjs': [
        "import { parentPort } from 'node:worker_threads';",
        "import { decide } from './limit.mjs';",
        `parentPort.postMessage(decide(${workerInput}));`,
      ].join('\n'),
      'test/carrier.test.mjs': [
        "import test from 'node:test';",
        "import { once } from 'node:events';",
        "import { Worker } from 'node:worker_threads';",
        "import { decide } from '../src/limit.mjs';",
        "test('the API completes', async () => {",
        ...mainInputs.map(args => `  decide(${args});`),
        `  const worker = new Worker(new URL('../src/wk.mjs', import.meta.url), ${Carrier === 'Missing' ? '{ env: {} }' : '{}'});`,
        "  await once(worker, 'exit');",
        '});',
      ].join('\n'),
    });
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const run = spawnSync(process.execPath, [cli, 'analyze', '.', 'src/limit.mjs', '--runner', 'node',
      '--test', 'test/carrier.test.mjs', '--mutators', Profile.toLowerCase(), '--format', 'json', '--fail-on-gaps'],
    { cwd: root, encoding: 'utf8', timeout: 120_000 });
    assert.equal(run.status, 2, run.stderr + run.stdout);
    const report = JSON.parse(run.stdout);
    assert.equal(report.evaluation, 'evaluated');
    const relevant = item => Rule === 'Arithmetic'
      ? item.rule === 'arithmetic-swap/v1' && (item.replacement ?? item.mutations?.[0]?.replacement)?.includes('-')
      : item.rule === 'comparison-boundary/v1';
    assert.ok(report.mutants.some(m => relevant(m) && m.status === 'survived'), JSON.stringify(report.mutants));
    const missing = Carrier === 'Missing';
    const expected = missing && Main === 'Same' ? 'SURVIVED' : 'ASSERTION GAP';
    assert.ok(report.diagnostics.some(g => relevant(g) && g.kind === expected), JSON.stringify(report.diagnostics));
    if (!missing && Main === 'Same') {
      const gap = report.diagnostics.find(relevant);
      assert.deepEqual(gap.tests, []);
      assert.equal(gap.outsideTests, true);
    }
    assert.equal(report.capabilities.reachability, !missing);
    assert.equal(report.capabilities.thresholdSynthesis, !missing);
    if (missing) {
      assert.ok(!report.mutants.some(m => m.status === 'unreached' || /comparison-(threshold|margin|tighten)/.test(m.rule)));
      assert.ok(!report.diagnostics.some(g => g.kind === 'INPUT GAP' || g.witness));
    }
  });
}

for (const { Before, Hits, Publish, Finish } of table('worker-dirty-snapshot')) {
  test(`Worker dirty snapshot: ${Before} ${Hits} ${Publish} ${Finish}`, async () => {
    const { createObservationFlusher } = await import('../src/node-observation-flush.mjs');
    const h = flusherHarness(1);
    let success = true;
    const flusher = createObservationFlusher({ ...h.options, write() { h.options.write(); return success; } });
    if (Before === 'Saved') flusher.flush();
    h.log.length = 0;
    for (let i = 0; i < (Hits === 'Many' ? 1000 : 1); i++) flusher.markDirty();
    assert.deepEqual(h.log, ['mark']);
    success = Publish === 'Success';
    h.tick(100);
    if (Finish === 'Message') flusher.beforeSend();
    else flusher.flush();
    if (!success) {
      flusher.markDirty();
      assert.deepEqual(h.log, ['mark', 'write']);
      success = true;
      flusher.flush();
    }
    assert.equal(h.log.at(-1), 'clear');
    flusher.markDirty();
    assert.equal(h.log.at(-1), 'mark');
  });
}

for (const mode of ['silent', 'after-ready', 'after-answer', 'natural']) {
  test(`Worker shared memory handoff: ${mode}`, t => {
    const root = project({
      'src/limit.mjs': 'export const isLarge = n => n >= 100;\n',
      'src/wk.mjs': [
        "import { parentPort, workerData } from 'node:worker_threads';",
        "import { isLarge } from './limit.mjs';",
        ...(mode === 'after-ready' ? ["parentPort.postMessage('ready');"] : []),
        'const cells = new Int32Array(workerData);',
        'Atomics.store(cells, 1, Number(isLarge(100)));',
        'Atomics.store(cells, 0, 1);',
        'Atomics.notify(cells, 0);',
        ...(mode === 'after-answer' ? ["parentPort.postMessage('answer');"] : []),
        ...(mode !== 'natural' ? ['Atomics.wait(cells, 0, 1, 30000);'] : []),
      ].join('\n'),
      'test/carrier.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import { once } from 'node:events';",
        "import test from 'node:test';",
        "import { Worker } from 'node:worker_threads';",
        "test('read the result from shared memory', async () => {",
        '  const cells = new Int32Array(new SharedArrayBuffer(8));',
        "  const worker = new Worker(new URL('../src/wk.mjs', import.meta.url), { workerData: cells.buffer });",
        '  try {',
        ...(mode === 'natural' ? ["    await once(worker, 'exit');"] : []),
        ...(mode.startsWith('after-') ? ["    await once(worker, 'message');"] : []),
        "    assert.notEqual(Atomics.wait(cells, 0, 0, 15000), 'timed-out');",
        '    assert.equal(Atomics.load(cells, 1), 1);',
        '  } finally { await worker.terminate(); }',
        '});',
      ].join('\n'),
    });
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const report = analyze(root, 'test/carrier.test.mjs');
    assert.equal(report.operatorExecution, 'instrumented-baseline');
    assert.ok(report.mutants.some(m => m.rule === 'comparison-boundary/v1' && m.status === 'killed'), JSON.stringify(report.mutants));
    assert.equal(report.capabilities.reachability, mode === 'natural' || mode === 'after-answer');
    assert.equal(report.unloadedFiles, undefined);
  });
}
