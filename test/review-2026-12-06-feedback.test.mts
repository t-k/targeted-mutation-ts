import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import test from 'node:test';
import { carryPriorSurvivors, loadPriorSurvivorsFromReports } from '../src/baseline.mjs';
import { formatProgressSummary, renderMarkdown, renderText, usage } from '../src/cli-output.mjs';
import { summarizeByFunction } from '../src/function-summary.mjs';
import { mergeProjectConfig } from '../src/project-config.mjs';
import { copyEnvironment, createCopy, setWorkerEnv } from '../src/vitest.mjs';
import { expandWorkerEnv, parseWorkerEnv } from '../src/worker-env.mjs';

const cli = resolve('bin/tmt.mjs');

function temporaryProject(action) {
  const root = mkdtempSync(join(tmpdir(), 'tmt-feedback-test-'));
  try {
    return action(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function tmt(args, env = {}) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, ...env } });
}

// A suite that binds a fixed TCP port for a while, as integration tests with emulators do. It logs the
// variables it sees, one line per test-file run.
function portProject(root, port) {
  writeFileSync(join(root, 'subject.ts'), 'export const check = (n: number) => n > 0;\n');
  writeFileSync(join(root, 'subject.test.ts'), `import { createServer } from 'node:net';
import { appendFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { check } from './subject';
const server = createServer();
beforeAll(async () => {
  appendFileSync(${JSON.stringify(join(root, 'seen.log'))}, JSON.stringify({ index: process.env.TMT_WORKER_INDEX, tmp: process.env.TMT_WORKER_TMPDIR, tmpdir: process.env.TMPDIR, port: process.env.PORT, project: process.env.FIREBASE_PROJECT }) + '\\n');
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(Number(process.env.PORT ?? ${port}), '127.0.0.1', () => ok(undefined)); });
  await new Promise(ok => setTimeout(ok, 1200));
});
afterAll(() => new Promise(ok => server.close(() => ok(undefined))));
it('checks', () => expect(check(2)).toBe(true));
`);
}

const seen = root => readFileSync(join(root, 'seen.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));

// F1 ----------------------------------------------------------------------------------------------

const names = { Plain: 'PORT', Lowercase: 'firebase_project', Reserved: 'TMT_WORKER_INDEX', Invalid: '1-BAD', Missing: null };
const values = {
  Literal: ['localhost', () => 'localhost'],
  Worker: ['{worker}', index => String(index)],
  Scaled: ['{worker*10+19900}', index => String(index * 10 + 19900)],
  Offset: ['{worker+5}', index => String(index + 5)],
  Multiple: ['demo-{worker}-{worker*2}', index => `demo-${index}-${index * 2}`],
  Malformed: ['{worker*}', null],
  Empty: ['', () => ''],
  Tmpdir: ['{tmpdir}/emulator-{worker}', index => `/scratch/emulator-${index}`],
};
const workerEnvRows = readFileSync(new URL('../verification/pict/worker-env.tsv', import.meta.url), 'utf8').trim().split('\n').slice(1).map(line => line.split('\t'));

test('worker-env table has every required case', () => {
  const table = new Set(workerEnvRows.map(row => row.join('\t')));
  for (const seed of readFileSync(new URL('../verification/pict/worker-env.seed.tsv', import.meta.url), 'utf8').trim().split('\n').slice(1)) {
    assert.ok(table.has(seed), seed);
  }
});

for (const [nameKind, valueKind, indexText] of workerEnvRows) {
  test(`worker-env table: ${nameKind} name, ${valueKind} value, worker ${indexText}`, () => {
    const name = names[nameKind];
    const [template, expected] = values[valueKind];
    const entry = name === null ? 'PORT' : `${name}=${template}`;
    const rejected = name === null || nameKind === 'Reserved' || nameKind === 'Invalid' || expected === null;
    if (rejected) {
      assert.throws(() => parseWorkerEnv([entry]), /--worker-env/);
      return;
    }
    const parsed = parseWorkerEnv([entry]);
    assert.deepEqual(expandWorkerEnv(parsed, Number(indexText), '/scratch'), { [name]: expected(Number(indexText)) });
  });
}

test('worker-env: a later entry for the same name wins and a value may contain "="', () => {
  assert.deepEqual(expandWorkerEnv(parseWorkerEnv(['A=1', 'B=x=y', 'A={worker}']), 3), { A: '3', B: 'x=y' });
});

test('copy slots: concurrent copies get distinct worker indexes, a disposed slot is reused', () => temporaryProject(root => {
  writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
  setWorkerEnv(parseWorkerEnv(['PORT={worker*10+19900}', 'TMPDIR={tmpdir}']));
  const first = createCopy(root);
  const second = createCopy(root);
  try {
    const one = copyEnvironment(first.temp);
    const two = copyEnvironment(second.temp);
    assert.equal(one.TMT_WORKER_INDEX, '0');
    assert.equal(two.TMT_WORKER_INDEX, '1');
    assert.equal(one.PORT, '19900');
    assert.equal(two.PORT, '19910');
    assert.ok(one.TMT_WORKER_TMPDIR.startsWith(first.temp + sep), one.TMT_WORKER_TMPDIR);
    assert.ok(statSync(one.TMT_WORKER_TMPDIR).isDirectory());
    assert.equal(one.TMPDIR, one.TMT_WORKER_TMPDIR);
    assert.notEqual(one.TMT_WORKER_TMPDIR, two.TMT_WORKER_TMPDIR);
    assert.equal(one.TMP, undefined);
    first.dispose();
    assert.deepEqual(copyEnvironment(first.temp), {});
    const third = createCopy(root);
    try {
      assert.equal(copyEnvironment(third.temp).TMT_WORKER_INDEX, '0');
    } finally {
      third.dispose();
    }
  } finally {
    setWorkerEnv([]);
    first.dispose();
    second.dispose();
  }
}));

test('temp dir: TMT_TMPDIR chooses where copies are made', () => temporaryProject(root => {
  const project = join(root, 'project');
  const parent = join(root, 'copies');
  mkdirSync(project);
  mkdirSync(parent);
  writeFileSync(join(project, 'a.ts'), 'export const a = 1;\n');
  const previous = process.env.TMT_TMPDIR;
  process.env.TMT_TMPDIR = parent;
  try {
    const copy = createCopy(project);
    try {
      assert.ok(copy.temp.startsWith(realpathSync(parent) + sep), copy.temp);
    } finally {
      copy.dispose();
    }
  } finally {
    if (previous === undefined) delete process.env.TMT_TMPDIR;
    else process.env.TMT_TMPDIR = previous;
  }
}));

test('temp dir: --temp-dir must name an existing directory', () => temporaryProject(root => {
  writeFileSync(join(root, 'subject.ts'), 'export const check = (n: number) => n > 0;\n');
  const run = tmt(['analyze', root, 'subject.ts', '--temp-dir', join(root, 'missing'), '--format', 'json']);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /--temp-dir/);
  assert.equal(existsSync(join(root, 'missing')), false);
}));

test('worker-env: invalid --worker-env is a usage error', () => temporaryProject(root => {
  writeFileSync(join(root, 'subject.ts'), 'export const check = (n: number) => n > 0;\n');
  const run = tmt(['analyze', root, 'subject.ts', '--worker-env', 'TMT_X=1', '--format', 'json']);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /reserved/);
}));

test('config workerEnv: used without --worker-env, replaced by it', () => {
  const fromConfig = mergeProjectConfig({ workerEnv: { PORT: '{worker*10+19900}', PROJECT: 'demo-{worker}' } }, {}, []);
  assert.deepEqual(fromConfig.values['worker-env'], ['PORT={worker*10+19900}', 'PROJECT=demo-{worker}']);
  assert.ok(fromConfig.configSourcedKeys.has('worker-env'));
  const fromCli = mergeProjectConfig({ workerEnv: { PORT: '1' } }, { 'worker-env': ['PORT=2'] }, []);
  assert.deepEqual(fromCli.values['worker-env'], ['PORT=2']);
  assert.throws(() => mergeProjectConfig({ workerEnv: ['PORT=1'] }, {}, []), /workerEnv/);
});

test('serial concurrency e2e: --concurrency 1 never runs two suites at once (fixed port)', () => temporaryProject(root => {
  portProject(root, 47331);
  const run = tmt(['analyze', root, 'subject.ts', '--concurrency', '1', '--format', 'json', '--progress'], { TMT_VITEST_RECORDING: 'separate' });
  assert.equal(run.status, 2, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.evaluation, 'evaluated', run.stderr);
  assert.ok(report.mutants.length > 0);
  assert.ok(report.mutants.every(mutant => ['killed', 'survived'].includes(mutant.status)), run.stdout);
  assert.equal(run.stderr.match(/Baseline passed/g)?.length, 1, run.stderr);
  assert.match(run.stderr, /\[tmt\] Recorded comparisons \(1 tests, /);
  assert.match(run.stderr, /\[tmt\] Completed \(evaluated, \d+ edits \(\d+ survived\), \d+ gaps?\)\./);
}));

test('worker env e2e: every copy sees its own index, TMPDIR and templated variables', () => temporaryProject(root => {
  portProject(root, 47341);
  const run = tmt(['analyze', root, 'subject.ts', '--concurrency', '2', '--format', 'json',
    '--worker-env', 'PORT={worker+47350}', '--worker-env', 'FIREBASE_PROJECT=demo-{worker}', '--worker-env', 'TMPDIR={tmpdir}']);
  assert.equal(run.status, 2, run.stderr);
  assert.equal(JSON.parse(run.stdout).evaluation, 'evaluated', run.stderr);
  const lines = seen(root);
  assert.ok(lines.length >= 2, JSON.stringify(lines));
  for (const line of lines) {
    assert.match(line.index, /^\d+$/);
    assert.equal(line.port, String(47350 + Number(line.index)));
    assert.equal(line.project, `demo-${line.index}`);
    assert.match(line.tmp, /tmt-[^/\\]+[/\\]tmp$/);
    assert.equal(line.tmpdir, line.tmp);
  }
}));

// A suite whose test file holds a fixed port for a while and logs every run that finds it taken. With
// enough planned trials the session would open further Vitest instances ("lanes") beside the first one in
// the same copy; they share the copy's TMT_WORKER_INDEX and --worker-env values and number their workers
// from VITEST_POOL_ID=1 again, so the suite must get one instance at a time.
function busyPortProject(root) {
  const conditions = Array.from({ length: 8 }, (_, index) => `n > ${index + 1}`).join(' && ');
  writeFileSync(join(root, 'subject.ts'), `export const check = (n: number) => ${conditions};\n`);
  writeFileSync(join(root, 'subject.test.ts'), `import { createServer } from 'node:net';
import { appendFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { check } from './subject';
const server = createServer();
const log = ${JSON.stringify(join(root, 'seen.log'))};
beforeAll(async () => {
  try {
    await new Promise((ok, fail) => { server.once('error', fail); server.listen(Number(process.env.PORT), '127.0.0.1', () => ok(undefined)); });
  } catch (error) {
    appendFileSync(log, JSON.stringify({ clash: String(error.code), pool: process.env.VITEST_POOL_ID, index: process.env.TMT_WORKER_INDEX }) + '\\n');
    throw error;
  }
  appendFileSync(log, JSON.stringify({ pool: process.env.VITEST_POOL_ID, index: process.env.TMT_WORKER_INDEX }) + '\\n');
  await new Promise(ok => setTimeout(ok, 700));
});
afterAll(() => new Promise(ok => server.close(() => ok(undefined))));
it('checks', () => {
  expect(check(9)).toBe(true);
  expect(check(1)).toBe(false);
});
`);
}

test('worker env e2e: a copy never runs two Vitest instances at once when --worker-env is given', { timeout: 180_000 }, () => temporaryProject(root => {
  busyPortProject(root);
  const run = tmt(['analyze', root, 'subject.ts', '--concurrency', '4', '--format', 'json', '--worker-env', 'PORT={worker+48610}']);
  assert.equal(run.status, 2, run.stderr);
  assert.equal(JSON.parse(run.stdout).evaluation, 'evaluated', run.stderr);
  const lines = seen(root);
  assert.ok(lines.length >= 4, JSON.stringify(lines));
  assert.deepEqual(lines.filter(line => line.clash), [], JSON.stringify(lines));
}));

// F4 ----------------------------------------------------------------------------------------------

const unreachedReport = {
  runner: 'vitest', evaluation: 'evaluated', baseline: { status: 'passed', tests: 3 }, diagnostics: [],
  mutants: [1, 2].map(line => ({ id: `m${line}`, status: 'unreached', location: { file: 'src/outbox.ts', line, column: 1 }, rule: 'r', original: 'a', replacement: 'b' })),
};

test('output: the progress summary carries the status tally', () => {
  assert.equal(formatProgressSummary(unreachedReport), 'Completed (evaluated, 2 edits (2 unreached), 0 gaps).');
  assert.equal(formatProgressSummary({ evaluation: 'no_sites', mutants: [], diagnostics: [] }), 'Completed (no_sites, 0 edits, 0 gaps).');
});

test('output: a run where no test reached any edit says so', () => {
  const text = renderText(unreachedReport);
  assert.match(text, /^Note: no test reached any of the 2 selected edits/m);
  assert.doesNotMatch(renderText({ ...unreachedReport, mutants: [{ ...unreachedReport.mutants[0], status: 'killed' }, unreachedReport.mutants[1]] }), /no test reached/);
});

// F5 ----------------------------------------------------------------------------------------------

const summarySource = `export function outer(n: number) {
  const inner = (x: number) => x > 1;
  return [n].map(v => v > 2 && inner(v));
}
export class Lease {
  renew(at: number) { return at > 3; }
  expire = (at: number) => at > 4;
}
export const top = 5 > 6;
export default function (n: number) { return n > 7; }
`;

function summaryReport() {
  const at = (line, column) => ({ file: 'src/lease.ts', line, column });
  return {
    runner: 'vitest', evaluation: 'evaluated', baseline: { status: 'passed', tests: 1 },
    mutants: [
      { id: 'a', status: 'survived', location: at(2, 32) },
      { id: 'b', status: 'survived', location: at(3, 23) },
      { id: 'c', status: 'killed', location: at(3, 23) },
      { id: 'd', status: 'survived', location: at(6, 30) },
      { id: 'e', status: 'unreached', location: at(7, 28) },
      { id: 'f', status: 'survived', location: at(9, 20) },
      { id: 'g', status: 'killed', location: at(10, 46) },
      { id: 'h', status: 'survived', location: { file: 'src/missing.ts', line: 1, column: 1 } },
    ],
    diagnostics: [{ site: 'd', kind: 'input', location: at(6, 30) }, { site: 'b', kind: 'input', location: at(3, 23) }],
  };
}

test('function summary: groups survivors, gaps and unreached edits by file and enclosing function', () => temporaryProject(root => {
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/lease.ts'), summarySource);
  const rows = summarizeByFunction(summaryReport(), root);
  assert.deepEqual(rows, [
    { file: 'src/lease.ts', function: 'outer', line: 1, edits: 2, killed: 1, survived: 1, gaps: 1, timeout: 0, unreached: 0 },
    { file: 'src/lease.ts', function: 'Lease.renew', line: 6, edits: 1, killed: 0, survived: 1, gaps: 1, timeout: 0, unreached: 0 },
    { file: 'src/lease.ts', function: 'inner', line: 2, edits: 1, killed: 0, survived: 1, gaps: 0, timeout: 0, unreached: 0 },
    { file: 'src/lease.ts', function: '(top level)', line: 9, edits: 1, killed: 0, survived: 1, gaps: 0, timeout: 0, unreached: 0 },
    { file: 'src/missing.ts', function: '(unknown)', line: 1, edits: 1, killed: 0, survived: 1, gaps: 0, timeout: 0, unreached: 0 },
    { file: 'src/lease.ts', function: 'Lease.expire', line: 7, edits: 1, killed: 0, survived: 0, gaps: 0, timeout: 0, unreached: 1 },
  ]);
}));

test('function summary: counts timeouts even when no edits survive', () => temporaryProject(root => {
  for (const survived of [0, 10]) {
    const mutants = Array.from({ length: survived + 2 }, (_, i) => ({
      status: i < survived ? 'survived' : 'timeout', location: { file: 'missing.ts', line: 1, column: 1 },
    }));
    const functionSummary = summarizeByFunction({ mutants }, root);
    assert.equal(functionSummary.length, 1);
    assert.equal(functionSummary[0].timeout, 2);
    assert.equal(functionSummary[0].edits, survived + 2);
    const report = { ...summaryReport(), functionSummary };
    assert.match(renderText(report), /2 timeouts/);
    assert.match(renderMarkdown(report), /Unreached \| Timeouts \| Edits/);
  }
}));

test('function summary: rendered in text and markdown when present', () => {
  const report = { ...summaryReport(), functionSummary: [
    { file: 'src/lease.ts', function: 'outer', line: 1, edits: 2, killed: 1, survived: 1, gaps: 1, unreached: 0 },
  ] };
  assert.match(renderText(report), /^Functions \(survivors, gaps, unreached\):\n {2}src\/lease\.ts:1 outer {2}1 survived, 1 gap, 0 unreached \(2 edits\)$/m);
  assert.match(renderMarkdown(report), /\| Function \| Survived \| Gaps \| Unreached \| Edits \|\n\|---\|---:\|---:\|---:\|---:\|\n\| `src\/lease\.ts:1` `outer` \| 1 \| 1 \| 0 \| 2 \|/);
  assert.doesNotMatch(renderText(summaryReport()), /Functions \(/);
});

// Every naming rule, each probed at a marker comparison `M<n> > 0` inside the function it names.
const namesSource = `export class Lease {
  constructor(n: number) { this.n = M1 > 0; }
  #hidden(n: number) { return M2 > 0; }
  get size() { return M3 > 0; }
  set size(v: number) { M4 > 0; }
  'quoted-key'(n: number) { return M5 > 0; }
  [Symbol.iterator]() { return M6 > 0; }
}
const Anon = class { run(n: number) { return M7 > 0; } };
const Bound = class Named { go(n: number) { return M8 > 0; } };
const table = { 1: (n: number) => M9 > 0, 'b': function (n: number) { return M10 > 0; } };
const alias = function named(n: number) { return M11 > 0; };
const wrapped = ((n: number) => M12 > 0) as (n: number) => boolean;
const sat = ((n: number) => M13 > 0) satisfies (n: number) => boolean;
const [first] = [(n: number) => M14 > 0];
export default (n: number) => M15 > 0;
function edge(n: number) { return M16 > 0; }
`;

function marker(text, name) {
  const lines = text.split('\n');
  const line = lines.findIndex(row => new RegExp(`\\b${name} >`).test(row));
  return { file: 'src/names.ts', line: line + 1, column: lines[line].search(new RegExp(`\\b${name} >`)) + 1 };
}

test('function summary: names constructors, private, accessor, literal-key, class-expression, and wrapped functions', () => temporaryProject(root => {
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/names.ts'), namesSource);
  const expected = {
    M1: 'Lease.constructor', M2: 'Lease.#hidden', M3: 'Lease.size', M4: 'Lease.size', M5: 'Lease.quoted-key',
    M6: 'Lease.[Symbol.iterator]', M7: 'run', M8: 'Named.go', M9: '1', M10: 'b', M11: 'named', M12: 'wrapped',
    M13: 'sat', M14: '(top level)', M15: 'default', M16: 'edge',
  };
  for (const [name, fn] of Object.entries(expected)) {
    const [row] = summarizeByFunction({ mutants: [{ id: name, status: 'survived', location: marker(namesSource, name) }] }, root);
    assert.equal(row.function, fn, name);
  }
}));

test('function summary: positions at the edges of a function and lines without a column', () => temporaryProject(root => {
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/names.ts'), namesSource);
  const lines = namesSource.split('\n');
  const edgeLine = lines.findIndex(row => row.startsWith('function edge')) + 1;
  const row = lines[edgeLine - 1];
  const name = location => summarizeByFunction({ mutants: [{ id: 'x', status: 'survived', location }] }, root)[0].function;
  assert.equal(name({ file: 'src/names.ts', line: edgeLine, column: 1 }), 'edge');
  assert.equal(name({ file: 'src/names.ts', line: edgeLine, column: row.length }), 'edge');
  assert.equal(name({ file: 'src/names.ts', line: edgeLine, column: row.length + 1 }), '(top level)');
  // The line before `function edge` ends inside an arrow; one past the column is the next line's start.
  assert.equal(name({ file: 'src/names.ts', line: edgeLine - 1, column: lines[edgeLine - 2].length + 2 }), '(top level)');
  // Without a column, the first non-blank character of the line counts.
  assert.equal(name({ file: 'src/names.ts', line: 3 }), 'Lease.#hidden');
  assert.equal(name({ file: 'src/names.ts', line: 3, column: 0 }), 'Lease.#hidden');
  // A line past the end is clamped to the last line.
  assert.equal(name({ file: 'src/names.ts', line: 999, column: 1 }), '(top level)');
  // Without a line there is no position to look up.
  assert.equal(name({ file: 'src/names.ts' }), '(unknown)');
  assert.equal(name({ file: 'src/names.ts', line: 0, column: 1 }), '(unknown)');
}));

test('function summary: top-level rows take their earliest line, entries without a location are unknown', () => temporaryProject(root => {
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/names.ts'), namesSource);
  const rows = summarizeByFunction({
    mutants: [
      { id: 'a', status: 'survived', location: marker(namesSource, 'M14') },
      { id: 'b', status: 'survived', location: { file: 'src/names.ts', line: 9, column: 1 } },
      { id: 'c', status: 'survived', location: { file: 'src/names.ts', line: 1, column: 1 } },
      { id: 'd', status: 'killed' },
    ],
    diagnostics: [{ site: 'z', kind: 'input' }],
  }, root);
  assert.deepEqual(rows, [
    { file: 'src/names.ts', function: '(top level)', line: 1, edits: 3, killed: 0, survived: 3, gaps: 0, timeout: 0, unreached: 0 },
    { file: '(unknown)', function: '(unknown)', line: 0, edits: 1, killed: 1, survived: 0, gaps: 1, timeout: 0, unreached: 0 },
  ]);
  assert.deepEqual(summarizeByFunction({}, root), []);
}));

test('function summary e2e: --summary by-function adds functionSummary to JSON', () => temporaryProject(root => {
  writeFileSync(join(root, 'subject.ts'), 'export function positive(n: number) {\n  return n > 0;\n}\n');
  writeFileSync(join(root, 'subject.test.ts'), "import { expect, it } from 'vitest'; import { positive } from './subject'; it('p', () => expect(positive(5)).toBe(true));");
  const run = tmt(['analyze', root, 'subject.ts', '--summary', 'by-function', '--format', 'json']);
  assert.equal(run.status, 2, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.ok(report.functionSummary.length >= 1, run.stdout);
  assert.equal(report.functionSummary[0].function, 'positive');
  assert.equal(tmt(['analyze', root, 'subject.ts', '--summary', 'by-file']).status, 1);
}));

// Help --------------------------------------------------------------------------------------------

test('help: documents the per-copy environment, the copy location, multiple targets and gaps', () => {
  for (const text of ['--worker-env NAME=VALUE', '{worker}', '{tmpdir}', 'TMT_WORKER_INDEX', 'TMT_WORKER_TMPDIR', '--temp-dir DIR', 'TMT_TMPDIR', 'TMPDIR',
    '--summary by-function', '--concurrency 1', 'one run', 'test gap', 'one Vitest instance open at a time', 'VITEST_POOL_ID']) {
    assert.ok(usage.includes(text), text);
  }
});

// F2: a second-stage run keeps what the first stage found ------------------------------------------

const at = (line, start) => ({ file: 'src/mfa.ts', line, column: start + 1, start, end: start + 1 });
const edit = (id, line, start, status, extra = {}) => ({
  id, site: `site-${line}`, location: at(line, start), rule: 'comparison-boundary/v1', original: '>', replacement: '>=', edit: [start, start + 1], status, evidence: 'reexecuted', ...extra,
});
const gapAt = (line, start) => ({ kind: 'INPUT GAP', site: `site-${line}`, location: at(line, start), mutations: [{ rule: 'comparison-boundary/v1', edit: [start, start + 1], replacement: '>=', original: '>' }] });

function writeStageOne(root) {
  mkdirSync(join(root, 'src'), { recursive: true });
  const source = 'export const a = (n: number) => n > 1;\n';
  writeFileSync(join(root, 'src/mfa.ts'), source);
  const digest = createHash('sha256').update(source).digest('hex');
  const report = {
    runner: 'vitest', evaluation: 'evaluated', sourceDigests: { 'src/mfa.ts': digest },
    mutants: [
      edit('a', 1, 10, 'survived'),
      edit('a-threshold', 1, 10, 'survived', { rule: 'comparison-threshold/v1', original: '1', replacement: '2', edit: [12, 13] }),
      edit('b', 2, 20, 'survived'),
      edit('c', 3, 30, 'unreached'),
      edit('d', 4, 40, 'killed'),
    ],
    diagnostics: [gapAt(1, 10), gapAt(2, 20)],
  };
  const path = join(root, 'unit.json');
  writeFileSync(path, JSON.stringify(report));
  return path;
}

test('stage two: an edit the first stage reached but did not detect stays a gap when the second stage does not reach it', () => temporaryProject(root => {
  const path = writeStageOne(root);
  const prior = loadPriorSurvivorsFromReports([path], { root });
  const current = {
    runner: 'vitest', evaluation: 'evaluated',
    mutants: [
      edit('a', 1, 10, 'unreached', { sourceVerdict: 'survived' }),
      edit('b', 2, 20, 'killed'),
      edit('c', 3, 30, 'unreached'),
      edit('d', 4, 40, 'killed', { evidence: 'prior-report' }),
    ],
    diagnostics: [],
  };
  const merged = carryPriorSurvivors(current as any, prior);
  const byId = new Map<any, any>(merged.mutants.map(mutant => [mutant.id, mutant]));
  assert.equal(byId.get('a').status, 'survived');
  assert.equal(byId.get('a').evidence, 'prior-report');
  assert.deepEqual(byId.get('a').priorSurvived, { source: path });
  assert.equal(byId.get('a').sourceVerdict, undefined);
  // An edit only the first stage tried at that place is carried too.
  assert.equal(byId.get('a-threshold').status, 'survived');
  assert.equal(byId.get('a-threshold').evidence, 'prior-report');
  // Reached in this stage: this stage's verdict stands.
  assert.equal(byId.get('b').status, 'killed');
  assert.equal(byId.get('b').evidence, 'reexecuted');
  // Unreached in both stages, and prior kills, are unchanged.
  assert.equal(byId.get('c').status, 'unreached');
  assert.equal(byId.get('d').evidence, 'prior-report');
  assert.equal(merged.mutants.length, 5);
  assert.deepEqual(merged.diagnostics.map(gap => [gap.location.line, gap.priorSurvived?.source]), [[1, path]]);
  // The input is left as it was.
  assert.equal(current.mutants[0].status, 'unreached');
  assert.equal(current.diagnostics.length, 0);
}));

test('stage two: survivors are not carried from a report whose source has changed since', () => temporaryProject(root => {
  const path = writeStageOne(root);
  writeFileSync(join(root, 'src/mfa.ts'), 'export const a = (n: number) => n > 2;\n');
  const prior = loadPriorSurvivorsFromReports([path], { root });
  assert.equal(prior.size, 0);
  const current = { runner: 'vitest', evaluation: 'evaluated', mutants: [edit('a', 1, 10, 'unreached')], diagnostics: [] };
  assert.deepEqual(carryPriorSurvivors(current as any, prior), current);
}));

test('stage two e2e: the second report is the final verdict per edit across both Vitest configurations', () => temporaryProject(root => {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'two-stage', type: 'module' }));
  writeFileSync(join(root, 'subject.ts'), [
    'export const unitOnly = (n: number) => n > 10;',
    'export const both = (n: number) => n > 20;',
    'export const integrationOnly = (n: number) => n > 30;',
    '',
  ].join('\n'));
  mkdirSync(join(root, 'unit'));
  mkdirSync(join(root, 'integ'));
  writeFileSync(join(root, 'unit/u.test.ts'), "import { expect, it } from 'vitest';\nimport { unitOnly, both } from '../subject';\n" +
    "it('weak', () => { expect(typeof unitOnly(5)).toBe('boolean'); expect(typeof both(5)).toBe('boolean'); });\n");
  writeFileSync(join(root, 'integ/i.test.ts'), "import { expect, it } from 'vitest';\nimport { both, integrationOnly } from '../subject';\n" +
    "it('integration', () => { expect(both(21)).toBe(true); expect(both(20)).toBe(false); expect(integrationOnly(31)).toBe(true); expect(integrationOnly(30)).toBe(false); });\n");
  writeFileSync(join(root, 'vitest.config.ts'), "export default { test: { include: ['unit/**/*.test.ts'] } };\n");
  writeFileSync(join(root, 'vitest.integration.config.ts'), "export default { test: { include: ['integ/**/*.test.ts'] } };\n");
  const unitPath = join(root, 'unit.json');
  const first = tmt(['analyze', root, 'subject.ts', '--format', 'json', '--json-out', unitPath]);
  assert.equal(first.status, 2, first.stderr);
  const second = tmt(['analyze', root, 'subject.ts', '--config', 'vitest.integration.config.ts', '--skip-killed-from', unitPath, '--format', 'json', '--fail-on-gaps']);
  const report = JSON.parse(second.stdout);
  const line = n => report.mutants.filter(mutant => mutant.location.line === n);
  // Reached by the unit tests only, detected by neither: still a gap.
  assert.ok(line(1).length >= 1 && line(1).every(mutant => mutant.status === 'survived' && mutant.evidence === 'prior-report'), second.stdout);
  assert.ok(report.diagnostics.some(gap => gap.location.line === 1 && gap.priorSurvived), second.stdout);
  // Survived the unit tests, killed by the integration tests.
  assert.ok(line(2).some(mutant => mutant.status === 'killed' && mutant.evidence !== 'prior-report'), second.stdout);
  assert.ok(!report.diagnostics.some(gap => gap.location.line === 2), second.stdout);
  // Unreached by the unit tests, killed by the integration tests.
  assert.ok(line(3).every(mutant => mutant.status === 'killed'), second.stdout);
  assert.equal(second.status, 2, second.stderr);
}));

test('stage two output: carried survivors are labeled in the tally and in the gap text', () => {
  const report = {
    runner: 'vitest', evaluation: 'evaluated', baseline: { status: 'passed', tests: 1 },
    mutants: [edit('a', 1, 10, 'survived', { evidence: 'prior-report', priorSurvived: { source: 'unit.json' } }), edit('b', 2, 20, 'killed')],
    diagnostics: [{ ...gapAt(1, 10), priorSurvived: { source: 'unit.json' } }],
  };
  assert.match(formatProgressSummary(report), /1 survived \(prior report\)/);
  assert.match(renderText(report), /prior report: survived in unit\.json; this run did not reach it/);
});

const priorSurvivorRows = readFileSync(new URL('../verification/pict/prior-survivors.tsv', import.meta.url), 'utf8').trim().split('\n').slice(1).map(line => line.split('\t'));

test('stage two table has every required case', () => {
  const table = new Set(priorSurvivorRows.map(row => row.join('\t')));
  for (const seed of readFileSync(new URL('../verification/pict/prior-survivors.seed.tsv', import.meta.url), 'utf8').trim().split('\n').slice(1)) {
    assert.ok(table.has(seed), seed);
  }
});

for (const [currentKind, priorKind, sourceKind, extraKind] of priorSurvivorRows) {
  test(`stage two table: ${currentKind} now, ${priorKind} before, ${sourceKind} source, ${extraKind}`, () => temporaryProject(root => {
    mkdirSync(join(root, 'src'));
    const source = 'export const a = (n: number) => n > 1;\n';
    writeFileSync(join(root, 'src/mfa.ts'), source);
    const priorStatus = { Survived: 'survived', Killed: 'killed', Unreached: 'unreached' }[priorKind];
    const priorMutants = priorStatus ? [edit('a', 1, 10, priorStatus)] : [];
    if (extraKind === 'PriorOnlyEdit') priorMutants.push(edit('a-threshold', 1, 10, 'survived', { replacement: '2', original: '1', edit: [12, 13] }));
    const path = join(root, 'unit.json');
    writeFileSync(path, JSON.stringify({
      runner: 'vitest', evaluation: 'evaluated', sourceDigests: { 'src/mfa.ts': createHash('sha256').update(source).digest('hex') },
      mutants: priorMutants, diagnostics: priorStatus === 'survived' ? [gapAt(1, 10)] : [],
    }));
    if (sourceKind === 'Changed') writeFileSync(join(root, 'src/mfa.ts'), source.replace('> 1', '> 3'));
    const currentStatus = { Unreached: 'unreached', Killed: 'killed', Survived: 'survived', PriorKilledSkip: 'killed' }[currentKind];
    const current = {
      runner: 'vitest', evaluation: 'evaluated',
      mutants: [edit('a', 1, 10, currentStatus, currentKind === 'PriorKilledSkip' ? { evidence: 'prior-report' } : {})],
      diagnostics: currentKind === 'Survived' ? [gapAt(1, 10)] : [],
    };
    const merged = carryPriorSurvivors(current as any, loadPriorSurvivorsFromReports([path], { root }));
    const carried = currentKind === 'Unreached' && priorKind === 'Survived' && sourceKind === 'Unchanged';
    if (!carried) {
      assert.deepEqual(merged, current);
      return;
    }
    assert.deepEqual(merged.mutants.map(mutant => [mutant.id, mutant.status, mutant.evidence, mutant.priorSurvived?.source]),
      [['a', 'survived', 'prior-report', path], ...(extraKind === 'PriorOnlyEdit' ? [['a-threshold', 'survived', 'prior-report', path]] : [])]);
    assert.equal(merged.diagnostics.length, 1);
    assert.equal(merged.diagnostics[0].priorSurvived.source, path);
  }));
}

// Milestone review: integration tests do not import every module the unit tests cover.
test('stage two e2e: survivors in a file the second stage never loads are carried', () => temporaryProject(root => {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'two-stage-files', type: 'module' }));
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/unit-only.ts'), 'export const fee = (n: number) => n >= 10 ? 0 : 500;\n');
  writeFileSync(join(root, 'src/shared.ts'), 'export const large = (n: number) => n > 20;\n');
  mkdirSync(join(root, 'unit'));
  mkdirSync(join(root, 'integ'));
  writeFileSync(join(root, 'unit/u.test.ts'), "import { expect, it } from 'vitest';\nimport { fee } from '../src/unit-only';\nimport { large } from '../src/shared';\n" +
    "it('weak', () => { expect(typeof fee(50)).toBe('number'); expect(typeof large(5)).toBe('boolean'); });\n");
  writeFileSync(join(root, 'integ/i.test.ts'), "import { expect, it } from 'vitest';\nimport { large } from '../src/shared';\n" +
    "it('integration', () => { expect(large(21)).toBe(true); expect(large(20)).toBe(false); });\n");
  writeFileSync(join(root, 'vitest.config.ts'), "export default { test: { include: ['unit/**/*.test.ts'] } };\n");
  writeFileSync(join(root, 'vitest.integration.config.ts'), "export default { test: { include: ['integ/**/*.test.ts'] } };\n");
  const unitPath = join(root, 'unit.json');
  const first = tmt(['analyze', root, 'src', '--format', 'json', '--json-out', unitPath]);
  assert.equal(first.status, 2, first.stderr);
  const unit = JSON.parse(first.stdout);
  assert.ok(unit.mutants.some(mutant => mutant.location.file === 'src/unit-only.ts' && mutant.status === 'survived'), first.stdout);
  const second = tmt(['analyze', root, 'src', '--config', 'vitest.integration.config.ts', '--skip-killed-from', unitPath, '--format', 'json', '--fail-on-gaps']);
  const report = JSON.parse(second.stdout);
  const unitOnly = report.mutants.filter(mutant => mutant.location.file === 'src/unit-only.ts');
  assert.ok(unitOnly.length >= 1, second.stdout);
  assert.deepEqual(unitOnly.map(mutant => [mutant.status, mutant.evidence, mutant.statusReason]), unitOnly.map(() => ['survived', 'prior-report', undefined]), second.stdout);
  assert.ok(report.diagnostics.some(gap => gap.location.file === 'src/unit-only.ts' && gap.priorSurvived), second.stdout);
  assert.ok(report.mutants.filter(mutant => mutant.location.file === 'src/shared.ts').every(mutant => mutant.status === 'killed'), second.stdout);
  assert.equal(second.status, 2, second.stderr);
}));

test('--summary by-function orders ties by code unit, not by the locale', () => temporaryProject(root => {
  for (const file of ['B.ts', 'a.ts', 'Z.ts']) writeFileSync(join(root, file), 'export const f = (n: number) => n > 0;\n');
  const survivor = file => ({ id: file, status: 'survived', location: { file, line: 1, column: 35 } });
  const rows = summarizeByFunction({ mutants: ['a.ts', 'Z.ts', 'B.ts'].map(survivor), diagnostics: [] }, root);
  // A locale order would give a, B, Z.
  assert.deepEqual(rows.map(row => row.file), ['B.ts', 'Z.ts', 'a.ts']);
}));

// 0.11.8: the hook also follows Vitest source-rewrite runs that did not pass.
function hookProject(root) {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'hook-vitest', type: 'module' }));
  writeFileSync(join(root, 'subject.ts'), 'export const large = (n: number) => n > 20;\n');
  writeFileSync(join(root, 'subject.test.ts'), "import { expect, it } from 'vitest';\nimport { large } from './subject';\n" +
    "it('at the limit', () => { expect(process.env.DATABASE_URL).toBe('db-0'); expect(large(21)).toBe(true); expect(large(20)).toBe(false); });\n");
  const seen = join(root, 'hook-seen.txt');
  const hook = `echo "$TMT_FAILED_TRIAL_REASON $DATABASE_URL" >> ${JSON.stringify(seen)}`;
  return { seen, hook };
}

test('Vitest --audit runs --after-failed-trial after each source-rewrite run that did not pass', { skip: process.platform === 'win32' }, () => temporaryProject(root => {
  const { seen, hook } = hookProject(root);
  const run = tmt(['analyze', root, 'subject.ts', '--audit', '--format', 'json', '--worker-env', 'DATABASE_URL=db-{worker}',
    '--copy-exclude', 'hook-seen.txt', '--after-failed-trial', hook], { DATABASE_URL: 'the-developers-own-database' });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  const report = JSON.parse(run.stdout);
  const killed = report.mutants.filter(mutant => mutant.status === 'killed');
  assert.ok(killed.length >= 1, run.stdout);
  const lines = readFileSync(seen, 'utf8').trim().split('\n');
  // One per source run that failed, and one per failed audit probe of the same edit.
  assert.ok(lines.length >= killed.length, lines.join('|'));
  assert.deepEqual([...new Set(lines)], ['killed db-0']);
}));

test('Vitest --audit runs --after-failed-trial for a surviving edit only after its witness run fails', { skip: process.platform === 'win32' }, () => temporaryProject(root => {
  const { seen, hook } = hookProject(root);
  writeFileSync(join(root, 'subject.test.ts'), "import { expect, it } from 'vitest';\nimport { large } from './subject';\n" +
    "it('weak', () => { expect(typeof large(50)).toBe('boolean'); });\n");
  const run = tmt(['analyze', root, 'subject.ts', '--audit', '--format', 'json', '--copy-exclude', 'hook-seen.txt', '--after-failed-trial', hook]);
  assert.equal(run.status, 2, run.stderr + run.stdout);
  const report = JSON.parse(run.stdout);
  assert.ok(report.mutants.every(mutant => mutant.status === 'survived'), run.stdout);
  // No trial failed. A generated witness that fails with the edit in place is a run that did not pass.
  const failedWitnesses = report.diagnostics.filter(gap => gap.verification?.rewriteWithWitness === 'failed').length;
  const lines = existsSync(seen) ? readFileSync(seen, 'utf8').trim().split('\n') : [];
  assert.equal(lines.length, failedWitnesses, run.stdout);
  assert.ok(failedWitnesses >= 1);
}));

test('--witnesses: an attempt with an edit in place that fails is followed by --after-failed-trial; a passing one is not', { skip: process.platform === 'win32' }, async () => {
  const { runAttempt } = await import('../src/witness-analysis.mjs');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-feedback-test-')));
  try {
    const { seen, hook } = hookProject(root);
    writeFileSync(join(root, 'subject.test.ts'), "import { expect, it } from 'vitest';\nimport { large } from './subject';\n" +
      "it('at the limit', () => { expect(large(21)).toBe(true); expect(large(20)).toBe(false); });\n");
    const source = readFileSync(join(root, 'subject.ts'), 'utf8');
    const snapshots = new Map([['subject.ts', source]]);
    const options = { 'after-failed-trial': hook, 'copy-exclude': ['hook-seen.txt'], timeout: 60 };
    const at = source.indexOf('> 20');
    // The unedited suite passes: no hook, even though the run is in a copy.
    assert.equal((await runAttempt(root, options, snapshots)).status, 'passed');
    assert.equal(existsSync(seen), false);
    // An edit the suite does not notice: the run passes.
    const far = source.indexOf('20');
    assert.equal((await runAttempt(root, options, snapshots, [{ file: 'subject.ts', start: far, end: far + 2, original: '20', replacement: '20.5' }])).status, 'passed');
    assert.equal(existsSync(seen), false);
    const failed = await runAttempt(root, options, snapshots, [{ file: 'subject.ts', start: at, end: at + 1, original: '>', replacement: '>=' }]);
    assert.equal(failed.status, 'failed', JSON.stringify(failed).slice(0, 1500));
    assert.equal('copyEnv' in failed, false);
    assert.deepEqual(readFileSync(seen, 'utf8').trim().split('\n').map(line => line.split(' ')[0]), ['killed']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// 0.11.8: a teardown that outlasts five seconds still finishes before the next Vitest instance opens.
test('a slow globalSetup teardown releases its fixed port before the next Vitest instance of the copy starts', async () => {
  const { createServer } = await import('node:net');
  const port = await new Promise(resolvePort => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => { const { port: free } = probe.address() as any; probe.close(() => resolvePort(free)); });
  });
  temporaryProject(root => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'slow-teardown', type: 'module' }));
    writeFileSync(join(root, 'subject.ts'), 'export const check = (n: number) => n > 0;\n');
    writeFileSync(join(root, 'subject.test.ts'), "import { expect, it } from 'vitest';\nimport { check } from './subject';\n" +
      "it('checks', () => { expect(check(1)).toBe(true); expect(check(0)).toBe(false); });\n");
    const refused = join(root, 'refused.log');
    writeFileSync(join(root, 'setup.ts'), `import { createServer } from 'node:net';
import { appendFileSync } from 'node:fs';
export default async function setup() {
  const server = createServer();
  await new Promise((ok, fail) => { server.once('error', error => { appendFileSync(${JSON.stringify(refused)}, error.code + '\\n'); fail(error); }); server.listen(Number(process.env.PORT), '127.0.0.1', () => ok(undefined)); });
  return async () => {
    await new Promise(ok => setTimeout(ok, 9000));
    await new Promise(ok => server.close(() => ok(undefined)));
  };
}
`);
    writeFileSync(join(root, 'vitest.config.ts'), "export default { test: { globalSetup: ['./setup.ts'] } };\n");
    // Each copy has a port of its own. In the session's copy the baseline runs in a lane of its own, which closes
    // before the trial lane opens on the same port.
    const run = tmt(['analyze', root, 'subject.ts', '--format', 'json', '--baseline-workers', '1', '--concurrency', '2',
      '--worker-env', `PORT={worker+${port}}`, '--copy-exclude', 'refused.log']);
    // Without the wait the session's second instance is refused the port and the run falls back to slower trials.
    assert.equal(existsSync(refused) ? readFileSync(refused, 'utf8') : '', '');
    assert.equal(run.status, 0, run.stderr + run.stdout);
    const report = JSON.parse(run.stdout);
    assert.equal(report.evaluation, 'evaluated', run.stdout.slice(0, 2000));
    assert.ok(report.mutants.length >= 1 && report.mutants.every(mutant => mutant.status === 'killed'), run.stdout.slice(0, 2000));
    // A teardown that outlasts --timeout: the run does not go on in another mode as if nothing had happened.
    rmSync(refused, { force: true });
    const overrun = tmt(['analyze', root, 'subject.ts', '--format', 'json', '--baseline-workers', '1', '--concurrency', '2', '--timeout', '6', '--baseline-timeout', '60',
      '--worker-env', `PORT={worker+${port}}`, '--copy-exclude', 'refused.log']);
    const cut = JSON.parse(overrun.stdout);
    assert.equal(cut.evaluation, 'incomplete', overrun.stdout.slice(0, 2000));
    assert.match(overrun.stdout + overrun.stderr, /did not finish closing within 6 s/);
    assert.ok(cut.mutants.every(mutant => mutant.status !== 'killed' && mutant.status !== 'survived'), overrun.stdout.slice(0, 2000));
    assert.equal(existsSync(refused) ? readFileSync(refused, 'utf8') : '', '');
  });
});
