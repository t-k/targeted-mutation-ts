import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';
import { mergeProjectConfig } from '../src/project-config.mjs';
import { narrowsToRelated, relatedSelection, wholeSuiteReason } from '../src/since-related.mjs';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));
const nodeModules = fileURLToPath(new URL('../node_modules', import.meta.url));
const table = (name: string) => readFileSync(new URL(`../verification/pict/${name}`, import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
const rows = table('since-related.tsv');

test('since-related: the table keeps every required combination', () => {
  for (const seed of table('since-related.seed.tsv')) assert.ok(rows.includes(seed), seed);
});

for (const row of rows) {
  test(`since-related: ${row.replaceAll('\t', ' ')}`, () => {
    const [runner, since, tests, related, mode, campaign] = row.split('\t');
    const cliValues = {
      ...(runner === 'Default' ? {} : { runner: runner.toLowerCase() }),
      ...(since === 'Given' ? { since: 'HEAD' } : {}),
      ...(tests === 'Given' ? { test: ['test/a.test.ts'] } : {}),
      ...(related === 'On' ? { related: true } : related === 'Off' ? { 'no-related': true } : {}),
      ...(mode === 'Session' ? {} : { [mode.toLowerCase()]: true }),
      ...(campaign === 'Checkpoint' ? { checkpoint: 'c.jsonl' } : campaign === 'UndoChanges' ? { 'undo-changes': true } : {}),
    };
    const config = { ...(tests === 'Configured' ? { tests: ['test/a.test.ts'] } : {}), ...(related === 'ConfiguredOff' ? { related: false } : {}) };
    const { values } = mergeProjectConfig(config, cliValues, []);
    const plain = (runner === 'Default' || runner === 'Vitest') && since === 'Given' && tests === 'None' && related === 'Unset' &&
      mode === 'Session' && campaign === 'Plain';
    assert.equal(narrowsToRelated(values), plain);
  });
}

test('--no-related sets aside a configured `related` and leaves the configured tests in force', () => {
  const { values } = mergeProjectConfig({ related: true, tests: ['test/a.test.ts'] }, { 'no-related': true }, []);
  assert.equal(values.related, undefined);
  assert.deepEqual(values.test, ['test/a.test.ts']);
  // The command line has the last word over a configured `related: false`, too.
  assert.equal(mergeProjectConfig({ related: false }, { related: true }, []).values['no-related'], undefined);
});

test('a selection as large as the suite is no selection, and its projects count only when all are named', () => {
  const specs = [{ project: 'web', file: 'a.test.ts' }, { project: 'node', file: 'a.test.ts' }];
  assert.equal(relatedSelection({ tests: ['a.test.ts'], specs, total: 2 }), null);
  assert.equal(relatedSelection({ tests: [], specs: [], total: 2 }), null);
  assert.deepEqual(relatedSelection({ tests: ['a.test.ts'], specs, total: 3 }), { test: ['a.test.ts'], testSpecs: specs, testProjects: ['web', 'node'] });
  assert.deepEqual(relatedSelection({ tests: ['a.test.ts'], specs: [{ project: '', file: 'a.test.ts' }] }),
    { test: ['a.test.ts'], testSpecs: [{ project: '', file: 'a.test.ts' }] });
});

test('the whole suite runs when the related tests leave something open', () => {
  const report = (status: string, more = {}) => ({ evaluation: 'evaluated', operatorExecution: 'session', mutants: [{ status: 'killed' }, { status, ...more }] });
  for (const status of ['killed', 'survived', 'timeout', 'ignored']) assert.equal(wholeSuiteReason(report(status)), null, status);
  for (const status of ['unreached', 'unevaluated']) assert.match(wholeSuiteReason(report(status))!, /do not reach 1 edit$/, status);
  assert.match(wholeSuiteReason(report('ignored', { statusReason: 'No test passes a sequence' }))!, /1 edit$/);
  assert.match(wholeSuiteReason(report('ignored', { statusReason: 'The searched value is a regular expression: with the g flag replace and replaceAll do the same, and without it replaceAll always throws' }))!, /1 edit$/);
  assert.match(wholeSuiteReason(report('ignored', { statusReason: 'Every tested object has no prototype or is asked for an index, so in and Object.hasOwn give the same' }))!, /1 edit$/);
  assert.equal(wholeSuiteReason(report('ignored', { statusReason: 'tmt:ignore' })), null);
  assert.equal(wholeSuiteReason(report('ignored', { statusReason: 'tmt:ignore: No test covers it' })), null);
  assert.equal(wholeSuiteReason(report('timeout', { statusReason: 'No test finished' })), null);
  assert.match(wholeSuiteReason({ evaluation: 'evaluated', mutants: [{ status: 'unreached' }, { status: 'unevaluated' }] })!, /do not reach 2 edits$/);
  assert.equal(wholeSuiteReason({ evaluation: 'evaluated' }), null);
  assert.match(wholeSuiteReason({ ...report('survived'), operatorExecution: 'source-rewrite' })!, /cannot tell/);
  assert.equal(wholeSuiteReason({ ...report('killed'), operatorExecution: 'source-rewrite' }), null);
  assert.match(wholeSuiteReason({ evaluation: 'baseline_error', baseline: { status: 'failed' } })!, /on their own/);
  assert.equal(wholeSuiteReason({ evaluation: 'baseline_error', baseline: { status: 'timeout' } }), null);
  assert.equal(wholeSuiteReason({ ...report('unreached'), interrupted: true }), null);
  assert.equal(wholeSuiteReason({ ...report('unevaluated'), evaluation: 'incomplete' }), null);
  assert.equal(wholeSuiteReason({ evaluation: 'no_sites' }), null);
});

interface Result { status: number | null; stderr: string; report: any }

// A repository whose working tree has `changed` on top of a commit of `files`.
async function analyze(files: Record<string, string>, changed: Record<string, string>, args: string[]): Promise<Result> {
  const root = mkdtempSync(join(tmpdir(), 'tmt-since-related-'));
  try {
    const write = (entries: Record<string, string>) => {
      for (const [name, content] of Object.entries(entries)) {
        mkdirSync(dirname(join(root, name)), { recursive: true });
        writeFileSync(join(root, name), content);
      }
    };
    write({ 'package.json': JSON.stringify({ name: 'since-related', type: 'module' }), '.gitignore': 'node_modules\n', ...files });
    symlinkSync(nodeModules, join(root, 'node_modules'), 'dir');
    const git = (...command: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...command], { cwd: root, stdio: 'ignore' });
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'fixture');
    write(changed);
    const child = spawn(process.execPath, [cli, 'analyze', root, '--since', 'HEAD', '--concurrency', '2', '--format', 'json', ...args], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000 });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const status = await new Promise<number | null>(resolve => child.once('close', resolve));
    return { status, stderr, report: stdout ? JSON.parse(stdout) : null };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const verdicts = (report: any) => report.mutants.map((mutant: any) => `${mutant.id} ${mutant.status}`).sort();
const subject = (threshold: number) => `export function isAdult(age: number) { return age >= ${threshold}; }\n`;
const checks = "expect([17, 18, 19].map(isAdult)).toEqual([false, true, true]);";
const files = {
  'src/subject.ts': subject(21),
  'src/other.ts': 'export const other = 1;\n',
  'test/subject.test.ts': `import { expect, it } from 'vitest';\nimport { isAdult } from '../src/subject.ts';\nit('knows adults', () => { ${checks} });\n`,
  'test/other.test.ts': "import { expect, it } from 'vitest';\nimport { other } from '../src/other.ts';\nit('is other', () => { expect(other).toBe(1); });\n",
};
const changed = { 'src/subject.ts': subject(18) };
// Reaches the source through a path that no static import shows.
const dynamic = `import { expect, it } from 'vitest';
const name = ['subject', 'ts'].join('.');
it('loads by name', async () => { const { isAdult } = await import(/* @vite-ignore */ new URL('../src/' + name, import.meta.url).href); ${checks} });
`;

describe('--since on Vitest', { concurrency: 3 }, () => {
  test('runs the related test files only, with the verdicts of the whole suite', async () => {
    const [narrowed, whole] = await Promise.all([analyze(files, changed, []), analyze(files, changed, ['--no-related'])]);
    assert.equal(narrowed.status, 0, narrowed.stderr);
    assert.deepEqual(narrowed.report.selection?.tests, ['test/subject.test.ts']);
    assert.deepEqual(narrowed.report.relatedTests, { files: 1, total: 2 });
    assert.match(narrowed.stderr, /--since runs the 1 of 2 test files related to the changed sources.*--no-related/);
    assert.equal(narrowed.report.baseline.tests, 1);
    assert.equal(whole.report.selection, undefined);
    assert.equal(whole.report.relatedTests, undefined);
    assert.equal(whole.report.baseline.tests, 2);
    assert.ok(narrowed.report.mutants.some((mutant: any) => mutant.status === 'killed'));
    assert.deepEqual(verdicts(narrowed.report), verdicts(whole.report));
  });

  test('runs every test file when the related ones do not reach an edit', async () => {
    // The related test loads the source without calling it; the one that checks it is not related by its imports.
    const loose = { ...files, 'test/dynamic.test.ts': dynamic,
      'test/subject.test.ts': "import { expect, it } from 'vitest';\nimport * as subject from '../src/subject.ts';\nit('loads', () => { expect(subject).toBeDefined(); });\n" };
    const [narrowed, whole] = await Promise.all([analyze(loose, changed, []), analyze(loose, changed, ['--no-related'])]);
    assert.equal(narrowed.status, 0, narrowed.stderr);
    assert.match(narrowed.stderr, /do not reach \d+ edits?; running all 3 test files/);
    assert.match(narrowed.report.relatedTests.wholeSuite, /do not reach/);
    assert.ok(narrowed.report.mutants.some((mutant: any) => mutant.status === 'killed'));
    assert.deepEqual(verdicts(narrowed.report), verdicts(whole.report));
    assert.equal(narrowed.report.selection, undefined);
  });

  test('runs every test file when none is related, and has nothing to narrow when all are', async () => {
    const { 'test/subject.test.ts': _, ...without } = files;
    const { 'test/other.test.ts': __, ...only } = files;
    const [none, all] = await Promise.all([analyze({ ...without, 'test/dynamic.test.ts': dynamic }, changed, []), analyze(only, changed, [])]);
    assert.equal(none.status, 0, none.stderr);
    assert.ok(none.report.mutants.some((mutant: any) => mutant.status === 'killed'), JSON.stringify(none.report.mutants));
    assert.equal(none.report.relatedTests, undefined);
    assert.equal(all.report.relatedTests, undefined);
    assert.equal(all.report.selection, undefined);
  });

  test('--related and --no-related exclude each other', async () => {
    const both = await analyze(files, changed, ['--related', '--no-related']);
    assert.equal(both.status, 1);
    assert.match(both.stderr, /--related cannot be combined with --no-related/);
  });
});
