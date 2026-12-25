import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

// The same project analyzed in shared processes, in processes of their own (--isolated-trials) and with plain source
// rewrites (--audit). Every edit has to get the same verdict.

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));
const [head, ...lines] = readFileSync(new URL('../verification/pict/node-persistent.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).map(line => line.split('\t'));
const rows = lines.map(line => Object.fromEntries(line.map((value, index) => [head[index], value])));
const roots: string[] = [];
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'tmt-equivalence-'));
  roots.push(root);
  for (const [path, text] of Object.entries({ 'package.json': '{"type":"module"}\n', ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

function analyze(root: string, ...args: string[]): Promise<{ report; stderr: string }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [cli, 'analyze', root, 'src', '--runner', 'node', '--test', 'test/*', '--no-type-check', '--format', 'json', '--progress', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('close', () => {
      try { done({ report: JSON.parse(stdout), stderr }); } catch { fail(new Error(stderr || stdout)); }
    });
  });
}

const keyOf = mutant => `${mutant.location.file}:${mutant.edit}:${mutant.rule ?? mutant.mutatorName}:${mutant.replacement}`;
const verdicts = report => Object.fromEntries(report.mutants.map(mutant => [keyOf(mutant), mutant.status]).sort());
const failing = report => Object.fromEntries(report.mutants.filter(mutant => mutant.status === 'killed').map(mutant => [keyOf(mutant), (mutant.tests ?? []).map(test => test.name).sort()]).sort());

// Compares the runs, with `--audit` for the edits it knows: thresholds come from recorded operands.
async function compare(root: string, ...args: string[]) {
  // Run sequentially so the three comparison runs do not starve each other's per-trial timeouts on small CI runners.
  const shared = await analyze(root, ...args);
  const isolated = await analyze(root, '--isolated-trials', ...args);
  const audit = await analyze(root, '--audit', ...args);
  assert.equal(shared.report.instrumented?.status, 'passed', shared.stderr);
  for (const { report, stderr } of [shared, isolated, audit]) {
    const executed = report.mutants.filter(m => ['killed', 'survived', 'timeout'].includes(m.status));
    for (const m of executed) assert.ok(Number.isInteger(m.durationMs) && m.durationMs >= 0, JSON.stringify(m));
    for (const m of report.mutants.filter(m => m.status === 'unreached')) assert.equal(m.durationMs, undefined);
    if (executed.length) assert.match(stderr, /completed.*src\/[^\n]+:\d+ (killed|survived|timeout) \d+ms/);
  }
  assert.deepEqual(verdicts(shared.report), verdicts(isolated.report));
  assert.deepEqual(failing(shared.report), failing(isolated.report));
  assert.deepEqual(shared.report.diagnostics, isolated.report.diagnostics);
  // Without a recording, an edit that no test reaches reads as a survivor.
  const known = Object.fromEntries(Object.entries(verdicts(shared.report)).map(([key, status]) => [key, status === 'unreached' ? 'survived' : status]));
  const rewritten = Object.entries(verdicts(audit.report)).filter(([key]) => key in known);
  assert.ok(rewritten.length > 0);
  assert.deepEqual(rewritten, rewritten.map(([key]) => [key, known[key]]));
  assert.equal(isolated.report.trials.inWorker, 0);
  assert.deepEqual(Object.keys(isolated.report.trials.fallbackReasons), ['isolated-trials']);
  return shared.report;
}

// One source file and its test file for a row of the table.
function filesOf({ Modules, Tests, State, Hazard, Edit }, index: number): Record<string, string> {
  const name = `case${index}`;
  const isCommonSource = Modules === 'Cjs' || Modules === 'EsmImportsCjs';
  const isTypeScript = Modules === 'TypeScript';
  const type = isTypeScript ? ': number' : '';
  const sourcePath = `src/${name}${isCommonSource ? '.cjs' : isTypeScript ? '.ts' : '.js'}`;
  const body = [
    ...(State === 'Module' ? ['let calls = 0;'] : []),
    Edit === 'LoadTime'
      ? `const at = (n${type}) => n >= 10;\nconst table${isTypeScript ? ': Record<number, boolean>' : ''} = { 9: at(9), 10: at(10), 11: at(11) };\nconst check = (n${type}) => table[n];`
      : `const check = (n${type}) => ${State === 'Module' ? '(calls++, n >= 10)' : 'n >= 10'};`,
    ...(State === 'Module' ? ['const count = () => calls;'] : ['const count = () => 0;']),
  ].join('\n');
  const source = `${body}\n${isCommonSource ? 'module.exports = { check, count };' : 'export { check, count };'}\n`;

  // Half of the cases miss the boundary, so that some edits survive.
  const input = index % 2 ? 10 : 11;
  const effect = {
    None: '', Module: "assert.equal(count(), count());", Global: `globalThis.${name} ??= check(${input}); assert.equal(globalThis.${name}, true);`,
    Package: `store.keep(${JSON.stringify(name)}, check(${input})); assert.equal(store.read(${JSON.stringify(name)}), true);`,
    Environment: `assert.equal(process.env.${name.toUpperCase()}, undefined); process.env.${name.toUpperCase()} = String(check(${input}));`,
  }[State as string]!;
  const hazard = {
    None: '', ExitListener: `process.on('exit', () => { if (!check(${input})) process.exitCode = 1; });`,
    // Evaluated inside the test: what a timer evaluates is recorded for whichever test happens to run then.
    LateError: `const ok = check(${input}); setTimeout(() => { if (!ok) throw new Error('late'); }, 15);`,
    Port: "const server = net.createServer(); await new Promise(done => server.listen(0, done)); await new Promise(done => server.close(done));",
    ProcessExit: `if (!check(${input})) process.exit(1);`,
    ChildProcess: "spawnSync(process.execPath, ['-v']);",
  }[Hazard as string]!;
  // A late error or an exit listener is the only thing that notices the edit there.
  const quiet = Hazard === 'LateError' || Hazard === 'ExitListener';
  const assertions = `${effect} ${hazard} ${quiet ? '' : `assert.equal(check(${input}), true);`} assert.equal(check(9), false);`;
  const pause = 'await new Promise(done => setTimeout(done, 5));';
  const tests = {
    Sync: `test('works', async () => { ${assertions} });`,
    Async: `test('works', async () => { ${pause} ${assertions} });`,
    Unawaited: `test('waits', async () => { ${pause} });\ntest('works', async () => { ${pause} ${assertions} });`,
    Suite: `describe('group', () => { it('works', async () => { ${assertions} }); describe('inner', () => { it('waits', async () => { ${pause} }); }); });`,
    Hooks: `let ready = 0;\nbefore(() => { ready++; });\nbeforeEach(() => { ready++; });\nafterEach(() => { ready--; });\ntest('works', async () => { assert.equal(ready, 2); ${assertions} });\ntest('works again', () => { assert.equal(ready, 2); });`,
  }[Tests as string]!;
  const imports: Array<[string, string]> = [
    ['{ test, describe, it, before, beforeEach, afterEach }', 'node:test'], ['assert', 'node:assert/strict'], ['net', 'node:net'], ['{ spawnSync }', 'node:child_process'],
    ...(State === 'Package' ? [['store', 'store']] as Array<[string, string]> : []),
    ['{ check, count }', `../${sourcePath}`],
  ];
  const isCommonTest = Modules === 'Cjs';
  const header = imports.map(([names, from]) => (isCommonTest ? `const ${names} = require('${from}');` : `import ${names} from '${from}';`)).join('\n');
  return { [sourcePath]: source, [`test/${name}.test${isCommonTest ? '.cjs' : isTypeScript ? '.ts' : '.js'}`]: `${header}\n${tests}\n` };
}

// A package that keeps the first value it is given, and hides an edit from every later run in the same process.
const store = {
  'node_modules/store/package.json': '{"name":"store","version":"1.0.0","main":"index.js"}',
  'node_modules/store/index.js': 'const kept = {};\nexports.keep = (name, value) => { if (!(name in kept)) kept[name] = value; };\nexports.read = name => kept[name];\n',
};

// Rows that go into one project. `--audit` runs every test file for each edit, so small projects are much faster.
function chunksOf(selected: typeof rows, size: number): Array<typeof rows> {
  return Array.from({ length: Math.ceil(selected.length / size) }, (_, index) => selected.slice(index * size, (index + 1) * size));
}

describe('verdicts in shared processes', { concurrency: 3 }, () => {
  const seen = { statuses: new Set<string>(), inWorker: 0, isolated: 0, reasons: new Set<string>() };
  // A test file that starts a child process takes part in every trial of its project, so these rows have their own.
  const own = rows.filter(row => row.Hazard === 'ChildProcess');
  const chunks = [...chunksOf(rows.filter(row => row.Hazard !== 'ChildProcess'), 7), [...own, rows[0]]];
  for (const [index, chunk] of chunks.entries()) {
    it(`are those of processes of their own for the combinations of the table, part ${index + 1}`, { timeout: 120_000 }, async () => {
      const report = await compare(project(Object.assign({ ...store }, ...chunk.map(row => filesOf(row as unknown as Parameters<typeof filesOf>[0], rows.indexOf(row))))));
      for (const { status } of report.mutants) seen.statuses.add(status);
      for (const reason of Object.keys(report.trials.fallbackReasons ?? {})) seen.reasons.add(reason);
      seen.inWorker += report.trials.inWorker;
      seen.isolated += report.trials.isolated;
    });
  }

  after(() => {
    // The table is only worth something if it takes every way through the session.
    const summary = JSON.stringify({ ...seen, statuses: [...seen.statuses], reasons: [...seen.reasons] });
    for (const status of ['killed', 'survived']) assert.ok(seen.statuses.has(status), summary);
    for (const reason of ['cannot-run-again', 'own-process', 'changes-globals']) assert.ok(seen.reasons.has(reason), summary);
    assert.ok(seen.inWorker >= 20, summary);
  });

  it('are the same for endless loops, load errors, changed state and edits that end the process', { timeout: 120_000 }, async () => {
    const report = await compare(project({
      'src/loop.js': 'export function sum(n) {\n  let total = 0;\n  for (let i = 0; i < n; i++) total += i;\n  return total;\n}\n',
      'test/loop.test.js': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { sum } from '../src/loop.js';\ntest('adds', () => assert.equal(sum(4), 6));\n",
      'src/load.js': "export const size = 3;\nif (size > 4) throw new Error('too large');\nif (!(size >= 3)) throw new Error('too small');\n",
      'test/load.test.js': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { size } from '../src/load.js';\ntest('has a size', () => assert.equal(size, 3));\n",
      'src/ends.js': 'export function guard(n) {\n  if (n > 5) process.exit(3);\n  return n + 1;\n}\n',
      'test/ends.test.js': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { guard } from '../src/ends.js';\ntest('guards', () => assert.equal(guard(5), 6));\n",
      // The edit changes a global for good, which no test notices.
      'src/dirt.js': 'export function mark(n) {\n  if (n >= 10) return true;\n  globalThis.tmtDirt = true;\n  return true;\n}\nexport const isClean = () => globalThis.tmtDirt === undefined;\n',
      'test/dirt.test.js': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { isClean, mark } from '../src/dirt.js';\ntest('starts clean', () => { assert.equal(isClean(), true); assert.equal(mark(10), true); });\n",
    }), '--mutators', 'full', '--timeout', '15');
    const statusesOf = file => new Set(report.mutants.filter(mutant => mutant.location.file === file).map(mutant => mutant.status));
    assert.ok(statusesOf('src/loop.js').has('timeout'), [...statusesOf('src/loop.js')].join());
    assert.ok(statusesOf('src/dirt.js').has('survived'));
    const { fallbackReasons } = report.trials;
    for (const reason of ['changes-globals', 'load-error']) assert.ok(fallbackReasons[reason] > 0, JSON.stringify(report.trials));
    assert.ok(fallbackReasons['hit-limit'] || fallbackReasons.timeout, JSON.stringify(report.trials));
  });
});

describe('files that leave a changed global or built-in object behind', () => {
  const head = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { isLarge } from '../src/large.js';\n";
  for (const [name, change, isUnchanged] of [
    ['a global', 'globalThis.tmtLeft = 1', 'globalThis.tmtLeft === undefined'],
    ['a prototype', 'Array.prototype.tmtLeft = 1', '[].tmtLeft === undefined'],
  ]) {
    it(`do not hide an edit from the files after them: ${name}`, async () => {
      const report = await compare(project({
        'src/large.js': 'export const isLarge = n => n >= 10;\n',
        'test/a-leaves.test.js': `${head}test('leaves it', () => { isLarge(10); ${change}; });\n`,
        // Slower, so that it runs second.
        'test/b-looks.test.js': `${head}test('looks', async () => { await new Promise(done => setTimeout(done, 100)); const large = isLarge(10); if (${isUnchanged}) assert.equal(large, true); });\n`,
      }));
      assert.ok(report.mutants.some(mutant => mutant.status === 'killed'));
      assert.ok(report.trials.inWorker > 0, JSON.stringify(report.trials));
    });
  }
});

describe('sources with regular expressions', () => {
  it('are tried in shared processes, although their probe uses a context of its own', async () => {
    const report = await compare(project({
      'src/code.js': 'export const isCode = text => /^[a-z]+$/.test(text);\n',
      'test/code.test.js': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { isCode } from '../src/code.js';\ntest('code', () => { assert.equal(isCode('abc'), true); assert.equal(isCode('1'), false); });\n",
    }));
    assert.ok(report.mutants.length > 0);
    assert.equal(report.trials.isolated, 0, JSON.stringify(report.trials));
  });
});

describe('options that keep every trial in processes of its own', { concurrency: 2 }, () => {
  const files = {
    'src/limit.js': 'export const isAdult = age => age >= 18;\n',
    'test/limit.test.js': "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { isAdult } from '../src/limit.js';\ntest('adult', () => { assert.equal(isAdult(18), true); assert.equal(isAdult(17), false); });\n",
  };
  for (const [reason, args] of Object.entries({
    'after-failed-trial': ['--after-failed-trial', `${JSON.stringify(process.execPath)} -v`],
    'worker-env': ['--worker-env', 'DB=test_{worker}'],
    'isolated-trials': ['--isolated-trials'],
  })) {
    it(reason, async () => {
      const { report, stderr } = await analyze(project(files), ...args);
      assert.equal(report.trials?.inWorker, 0, stderr);
      assert.deepEqual(Object.keys(report.trials.fallbackReasons), [reason]);
    });
  }
});
