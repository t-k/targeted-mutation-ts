import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const file = 'subject.ts';
const source = 'export const yes = (n: number) => n >= 18;';
const rows = readFileSync(new URL('../verification/pict/vitest-dogfood.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1);

function fixture(config, assets, callback) {
  const root = mkdtempSync(join(tmpdir(), 'tmt-vitest-scope-'));
  try {
    for (const dir of ['test', 'asset', '.worktrees']) mkdirSync(join(root, dir));
    writeFileSync(join(root, file), source);
    writeFileSync(join(root, 'asset', 'sample'), 'fixture asset');
    writeFileSync(join(root, '.worktrees', 'sample'), 'unrelated worktree');
    writeFileSync(join(root, 'vitest.config.mjs'), 'export default { test: { include: ["test/default-*.test.ts"] } };');
    writeFileSync(join(root, 'vitest.scope.config.mjs'), 'export default { test: { include: ["test/custom-*.test.ts"] } };');
    for (const setting of ['default', 'custom']) {
      for (let index = 1; index <= 3; index++) {
        const assertions = index === 2 ? 2 : 1;
        const testFile = join(root, 'test', `${setting}-${index}.test.ts`);
        const body = setting === config.toLowerCase()
          ? `expect(yes(18)).toBe(true); expect(existsSync('asset/sample')).toBe(${assets === 'Keep'}); expect(existsSync('.worktrees/sample')).toBe(false);`
          : `throw new Error('Wrong Vitest configuration');`;
        writeFileSync(testFile, `import {expect,it} from 'vitest'; import {existsSync} from 'node:fs'; import {yes} from '../subject';\n` +
          Array.from({ length: assertions }, (_, position) => `it('${index}-${position}', () => { ${body} });`).join('\n'));
      }
    }
    return callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function run(root, flags, sources = [file]) {
  return spawnSync(process.execPath, ['bin/tmt.mjs', 'analyze', root, ...sources, ...flags], { encoding: 'utf8', timeout: 25_000 });
}

for (const row of rows) {
  const [config, tests, assets] = row.split('\t');
  test(`PICT Vitest ${config}/${tests}/${assets}`, () => fixture(config, assets, root => {
    const prefix = config.toLowerCase();
    const flags = [
      ...(config === 'Custom' ? ['--config', 'vitest.scope.config.mjs'] : []),
      ...(tests === 'All' ? [] : ['--test', `test/${prefix}-1.test.ts`]),
      ...(tests === 'Two' ? ['--test', `test/${prefix}-2.test.ts`] : []),
      ...(assets === 'Exclude' ? ['--copy-exclude', 'asset'] : []),
    ];
    const result = run(root, flags);
    assert.equal(result.status, 2, result.stderr + result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.baseline.tests, { All: 4, One: 1, Two: 3 }[tests]);
    assert.equal(report.instrumented.status, 'passed');
    assert.equal(report.mutants[0].status, 'killed');
    assert.equal(readFileSync(join(root, file), 'utf8'), source);
    assert.equal(readFileSync(join(root, 'asset', 'sample'), 'utf8'), 'fixture asset');
  }));
}

test('reports a selected test excluded by the configured suite', () => fixture('Default', 'Keep', root => {
  const result = run(root, ['--test', 'test/default-1.test.ts', '--test', 'test/custom-1.test.ts']);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Vitest test selection mismatch/);
}));

test('rejects a copy exclusion outside the workspace', () => fixture('Default', 'Keep', root => {
  const result = run(root, ['--copy-exclude', '..']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Copy exclusion must be inside the project/);
}));

test('audits a generated witness in the selected test file only', () => fixture('Custom', 'Keep', root => {
  const selected = 'test/custom-1.test.ts';
  writeFileSync(join(root, selected), "import {expect,it} from 'vitest'; import {yes} from '../subject'; it('checks above the boundary', () => expect(yes(20)).toBe(true));");
  const result = run(root, ['--config', 'vitest.scope.config.mjs', '--test', selected, '--audit']);
  assert.equal(result.status, 2, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.baseline.tests, 1);
  assert.equal(report.mutants[0].status, 'survived');
  assert.equal(report.mutants[0].audit.status, 'agreed');
  assert.deepEqual(report.diagnostics[0].verification, { baselineWithWitness: 'passed', rewriteWithWitness: 'failed' });
}));

test('applies copy exclusions to auto-discovery and rejects explicit overlap', () => fixture('Default', 'Exclude', root => {
  writeFileSync(join(root, 'asset/sample.ts'), source);
  const result = run(root, ['--copy-exclude', 'asset'], []);
  assert.equal(result.status, 2, result.stderr + result.stdout);
  assert.deepEqual(JSON.parse(result.stdout).extraction.map(entry => entry.file), [file]);
  const explicit = run(root, ['--copy-exclude', 'asset'], ['asset/sample.ts']);
  assert.equal(explicit.status, 1);
  assert.match(explicit.stderr, /Source is excluded from trial copies: asset\/sample\.ts/);
}));

test('rejects exclusions under a symlink and exclusions of the dependency projection', () => fixture('Default', 'Keep', root => {
  symlinkSync('asset', join(root, 'linked'), 'dir');
  const throughLink = run(root, ['--copy-exclude', 'linked/sample']);
  assert.equal(throughLink.status, 1);
  assert.match(throughLink.stderr, /Copy exclusion must not traverse a symbolic link/);
  mkdirSync(join(root, 'node_modules'));
  const dependency = run(root, ['--copy-exclude', 'node_modules']);
  assert.equal(dependency.status, 1);
  assert.match(dependency.stderr, /Copy exclusion cannot target node_modules/);
}));

test('selects only the exact --test file even when another file shares its prefix, and vitestOutcome still flags unexpected modules', async () => {
  const { vitestOutcome } = await import('../src/vitest.mjs');
  fixture('Default', 'Keep', root => {
    writeFileSync(join(root, 'test/default-1.test.ts.extra.test.ts'), 'export {};');
    writeFileSync(join(root, 'vitest.config.mjs'), 'export default { test: { include: ["test/default-*.test.ts"], passWithNoTests: true } };');
    const result = run(root, ['--test', 'test/default-1.test.ts']);
    assert.equal(result.status, 2, result.stderr + result.stdout);
    const report = JSON.parse(result.stdout);
    assert.equal(report.baseline.tests, 1);

    // Verify vitestOutcome still reports a test selection mismatch if an unexpected module is ever collected.
    const fakeReport = join(root, 'fake-vitest.json');
    writeFileSync(fakeReport, JSON.stringify({
      reason: 'passed',
      modules: ['test/default-1.test.ts', 'test/default-1.test.ts.extra.test.ts'],
      tests: [{ file: 'test/default-1.test.ts', id: '1', name: '1-0', status: 'passed', failures: [] }],
      errors: [],
      fileErrors: [],
    }));
    const outcome = vitestOutcome(root, {
      report: fakeReport,
      testsToRun: [join(root, 'test/default-1.test.ts')],
      product: true,
      trial: false,
      timeout: 10_000,
      bail: false,
      vitestVersion: '4.1.0',
      localReporter: undefined,
      args: [],
      options: { cwd: root, env: {}, encoding: 'utf8', timeout: 15_000, maxBuffer: 1024 },
    } as Parameters<typeof vitestOutcome>[1], { status: 0, stdout: '', stderr: '' });
    assert.equal(outcome.status, 'error');
    assert.match(outcome.statusReason ?? '', /Vitest test selection mismatch.*unexpected: test\/default-1\.test\.ts\.extra\.test\.ts/);
    assert.match(outcome.output ?? '', /Vitest test selection mismatch.*unexpected: test\/default-1\.test\.ts\.extra\.test\.ts/);
  });
});

test('warns once and continues when --copy-exclude names a missing path', () => fixture('Default', 'Exclude', root => {
  const result = run(root, ['--copy-exclude', 'dist', '--copy-exclude', './dist', '--copy-exclude', 'asset', '--test', 'test/default-1.test.ts']);
  assert.equal(result.status, 2, result.stderr + result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.baseline.tests, 1);
  assert.equal(report.mutants[0].status, 'killed');
  const warnings = result.stderr.match(/Warning: Copy exclusion does not exist, skipping: .+/g) ?? [];
  assert.deepEqual(warnings, ['Warning: Copy exclusion does not exist, skipping: dist']);
}));

test('warns on missing config copyExclude in --list mode and rejects missing symlink traversal', () => fixture('Default', 'Keep', root => {
  writeFileSync(join(root, 'targeted-mutation.config.json'), JSON.stringify({ copyExclude: ['dist', 'test-results'] }));
  const listed = run(root, ['--list']);
  assert.equal(listed.status, 0, listed.stderr + listed.stdout);
  assert.ok(Array.isArray(JSON.parse(listed.stdout).mutants));
  const listWarnings = listed.stderr.match(/Warning: Copy exclusion does not exist, skipping: .+/g) ?? [];
  assert.deepEqual(listWarnings, [
    'Warning: Copy exclusion does not exist, skipping: dist',
    'Warning: Copy exclusion does not exist, skipping: test-results',
  ]);
  assert.deepEqual(JSON.parse(listed.stdout).selection.copyExclude, []);

  const controlChars = run(root, ['--list', '--copy-exclude', 'bad\nline\x1b[31m']);
  assert.equal(controlChars.status, 0, controlChars.stderr + controlChars.stdout);
  assert.deepEqual(
    controlChars.stderr.trim().split(/\r?\n/),
    ['Warning: Copy exclusion does not exist, skipping: "bad\\nline\\u001b[31m"'],
  );

  symlinkSync('asset', join(root, 'linked'), 'dir');
  const throughLink = run(root, ['--list', '--copy-exclude', 'linked/missing']);
  assert.equal(throughLink.status, 1);
  assert.match(throughLink.stderr, /Copy exclusion must not traverse a symbolic link/);
}));

test('custom Vitest includes stay out of --list and scoped baselines round trip', () => fixture('Custom', 'Exclude', root => {
  writeFileSync(join(root, 'vitest.scope.config.mjs'), 'export default { test: { include: ["**/check.ts"] } };');
  writeFileSync(join(root, 'check.ts'), "import { it, expect } from 'vitest'; import { yes, other } from './subject'; it('checks', () => { expect(yes(18)).toBe(true); expect(other(25)).toBe(true); });");
  writeFileSync(join(root, file), source + '\n' + source.replace('yes', 'other'));
  const flags = ['--config', 'vitest.scope.config.mjs', '--copy-exclude', 'asset'];
  const listed = run(root, [...flags, '--list'], []);
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout).extraction.map(entry => entry.file), [file]);
  const path = join(root, 'accepted.json');
  const written = run(root, [...flags, '--write-baseline', path], []);
  assert.equal(written.status, 2, written.stderr);
  const read = run(root, [...flags, '--baseline', path, '--fail-on-gaps'], []);
  assert.equal(read.status, 0, read.stderr);
  assert.deepEqual(JSON.parse(read.stdout).diagnostics, []);
  const changed = run(root, ['--config', flags[1], '--baseline', path, '--fail-on-gaps'], []);
  assert.equal(changed.status, 2, changed.stderr);
  assert.match(changed.stderr, /was not applied/);
}));

test('vitestIncludes handles function configs, spreads, __dirname, extends projects, and computed exclude safely', async () => {
  const { vitestIncludes } = await import('../src/scope.mjs');
  const root = mkdtempSync(join(tmpdir(), 'vitest-includes-shapes-'));
  try {
    const check = (name, configSource, testPath, sourcePath, expectTestMatch) => {
      const cfg = join(root, name);
      writeFileSync(cfg, configSource);
      const matchers = vitestIncludes(cfg, root);
      assert.equal(matchers.some(m => m(join(root, testPath))), expectTestMatch, `${name} test match`);
      assert.equal(matchers.some(m => m(join(root, sourcePath))), false, `${name} source excluded`);
    };
    check('fn.mjs', 'export default defineConfig(() => ({ test: { include: ["**/check.ts"] } }));', 'a/check.ts', 'src/app.ts', true);
    check('spread-exclude.mjs', 'export default { test: { include: ["**/*.ts"], exclude: [...configDefaults.exclude, "src/**"] } };', 'a/check.ts', 'src/app.ts', true);
    check('dirname.mjs', 'export default { root: __dirname, test: { include: ["**/check.ts"] } };', 'a/check.ts', 'src/app.ts', true);
    check('obj-spread.mjs', 'export default defineConfig({ ...base, test: { ...base.test, include: ["**/check.ts"] } });', 'a/check.ts', 'src/app.ts', true);
    check('extends.mjs', 'export default { test: { include: ["**/check.ts"], projects: [{ extends: true, test: { name: "a" } }] } };', 'a/check.ts', 'src/app.ts', true);
    check('computed-exclude.mjs', 'export default { test: { include: ["**/*.ts"], ["exclude"]: ["src/**"] } };', 'a/check.ts', 'src/app.ts', true);
    check('dynamic-computed.mjs', 'export default { test: { include: ["**/*.ts"], [unknownKey]: ["src/**"] } };', 'a/check.ts', 'src/app.ts', false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
