import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeUndoneChanges, planUndo } from '../src/change-undone.mjs';
import { analyzeOperators } from '../src/operator-analysis.mjs';
import { selectScope } from '../src/scope.mjs';
import { changedTestFiles, detectWeakenedTests } from '../src/weakened-tests.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function repository(action) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-review-undo-')));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { encoding: 'latin1', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    git('init', '-q');
    return action(root, git);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function asyncRepository(action) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-review-undo-')));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { encoding: 'latin1', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    git('init', '-q');
    return await action(root, git);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function patchOf(old, current) {
  return repository((root, git) => {
    writeFileSync(join(root, 'f.ts'), old);
    git('add', '.');
    git('commit', '-qm', 'old');
    writeFileSync(join(root, 'f.ts'), current);
    return git('diff', '--no-color', '--unified=0', 'HEAD', '--', 'f.ts');
  });
}

const apply = (current, trial) =>
  Buffer.concat([current.subarray(0, trial.edit[0]), trial.replacement, current.subarray(trial.edit[1])]).toString();

const tsvRows = name => readFileSync(new URL(`../verification/pict/${name}.tsv`, import.meta.url), 'utf8').trim().split('\n').slice(1)
  .map(line => line.split('\t'));

function requireSeeds(name, rows) {
  const seeds = readFileSync(new URL(`../verification/pict/${name}.seed.tsv`, import.meta.url), 'utf8').trim().split('\n').slice(1);
  const table = new Set(rows.map(row => row.join('\t')));
  for (const seed of seeds) assert.ok(table.has(seed), seed);
}

// A4: a pure addition only decomposes `&&`/`||` terms and object properties that lie wholly inside the added lines.
const pureAdditionRows = tsvRows('undo-pure-addition');
test('the undo-pure-addition PICT table has every required seed', () => requireSeeds('undo-pure-addition', pureAdditionRows));

const positions = { First: 0, Middle: 1, Last: 2 };

function pureAdditionCase(structure, placement, position, added) {
  const index = positions[position];
  const count = added === 'Two' ? 2 : 1;
  if (structure === 'ObjectProperty') {
    const names = ['a', 'b', 'c'];
    const property = (name, inner) => [`  ${name}: [`, '    1,', ...inner, '  ],'];
    const oldLines = ['export const config = {', ...names.flatMap(name => property(name, [])), '};'];
    let curLines;
    if (placement === 'InsideExisting') {
      const inner = ['    2,', '    3,'].slice(0, count);
      curLines = ['export const config = {', ...names.flatMap((name, i) => property(name, i === index ? inner : [])), '};'];
    } else {
      const fresh = ['  s: 1,', '  t: 2,'].slice(0, count);
      const at = 1 + (position === 'First' ? 0 : position === 'Middle' ? 3 : 9);
      curLines = [...oldLines.slice(0, at), ...fresh, ...oldLines.slice(at)];
    }
    return { old: oldLines.join('\n') + '\n', current: curLines.join('\n') + '\n', existing: ['a: [', 'b: [', 'c: ['], fresh: ['s: 1', 't: 2'].slice(0, count) };
  }
  const op = structure === 'LogicalAnd' ? '&&' : '||';
  // A trailing operator lets a first term be added alone; a leading one lets middle and last terms be added alone.
  const leading = position !== 'First';
  const names = ['p', 'q', 'r'];
  const term = (name, i, inner) => {
    const head = leading && i > 0 ? `  ${op} ${name}(` : `  ${name}(`;
    const tail = !leading && i < names.length - 1 ? `  ) ${op}` : '  )';
    return [head, '    x,', ...inner, tail];
  };
  const body = inner => names.flatMap((name, i) => term(name, i, inner(i)));
  const oldLines = ['export const ok = (x: number) => (', ...body(() => []), ');'];
  let curLines;
  if (placement === 'InsideExisting') {
    const inner = ['    x + 1,', '    x + 2,'].slice(0, count);
    curLines = ['export const ok = (x: number) => (', ...body(i => (i === index ? inner : [])), ');'];
  } else {
    const fresh = ['s', 't'].slice(0, count).map(name => (leading ? `  ${op} ${name}(x)` : `  ${name}(x) ${op}`));
    const at = 1 + (position === 'First' ? 0 : position === 'Middle' ? 3 : 9);
    curLines = [...oldLines.slice(0, at), ...fresh, ...oldLines.slice(at)];
  }
  return { old: oldLines.join('\n') + '\n', current: curLines.join('\n') + '\n', existing: ['p(', 'q(', 'r('], fresh: ['s(x)', 't(x)'].slice(0, count) };
}

for (const [structure, placement, position, added] of pureAdditionRows) {
  test(`PICT undo pure addition: ${structure} / ${placement} / ${position} / ${added}`, () => {
    const { old, current, existing, fresh } = pureAdditionCase(structure, placement, position, added);
    const patch = patchOf(Buffer.from(old), Buffer.from(current));
    assert.doesNotMatch(patch, /^@@ -\d+(?:,[1-9]\d*)? /m, 'the case must be a pure addition');
    const planned = planUndo('f.ts', Buffer.from(old), Buffer.from(current), patch);
    const subhunks = planned.filter(trial => trial.subhunk !== undefined);
    for (const trial of subhunks) {
      const undone = apply(Buffer.from(current), trial);
      // No trial takes away code that was there before the change.
      for (const marker of existing) assert.ok(undone.includes(marker), `${trial.subhunk} removed ${marker}:\n${undone}`);
    }
    if (placement === 'InsideExisting' || added === 'One') {
      assert.equal(subhunks.length, 0, JSON.stringify(subhunks.map(trial => apply(Buffer.from(current), trial))));
    } else {
      assert.equal(subhunks.length, 2);
      for (const trial of subhunks) {
        const undone = apply(Buffer.from(current), trial);
        assert.equal(fresh.filter(marker => undone.includes(marker)).length, 1, undone);
      }
    }
  });
}

// A5: deletion-only files stay in the related-test scope of `--undo-changes`.
const relatedRows = tsvRows('undo-related-scope');
test('the undo-related-scope PICT table has every required seed', () => requireSeeds('undo-related-scope', relatedRows));

for (const [diffKind, keep, fileArg] of relatedRows) {
  test(`PICT related scope: ${diffKind} / keepDeletionOnly=${keep} / ${fileArg}`, () => repository((root, git) => {
    const original = 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n';
    writeFileSync(join(root, 'f.ts'), original);
    git('add', '.');
    git('commit', '-qm', 'base');
    const changed = {
      DeletionOnly: 'export const a = 1;\nexport const c = 3;\n',
      AdditionOnly: original + 'export const d = 4;\n',
      Modified: original.replace('b = 2', 'b = 5'),
      Unchanged: original,
    }[diffKind];
    writeFileSync(join(root, 'f.ts'), changed);
    const scope = selectScope(root, fileArg === 'Named' ? ['f.ts'] : [], { since: 'HEAD', ...(keep === 'Yes' ? { keepDeletionOnly: true } : {}) });
    const expected = diffKind === 'AdditionOnly' || diffKind === 'Modified' || (diffKind === 'DeletionOnly' && keep === 'Yes');
    assert.deepEqual(scope.map(entry => entry.file), expected ? ['f.ts'] : []);
    // A deletion-only file names no current line as changed.
    if (diffKind === 'DeletionOnly' && expected) assert.equal([1, 2, 3].some(line => scope[0].selected(line)), false);
  }));
}

test('--related --undo-changes runs the tests of a file whose diff only deletes lines', () => repository((root, git) => {
  symlinkSync(join(repoRoot, 'node_modules'), join(root, 'node_modules'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n');
  writeFileSync(join(root, 'guard.ts'), 'export const check = (n: number) => {\n  if (n < 0) throw new Error("negative");\n  return n;\n};\n');
  writeFileSync(join(root, 'other.ts'), 'export const other = (n: number) => n + 1;\n');
  writeFileSync(join(root, 'guard.test.ts'), "import { expect, it } from 'vitest';\nimport { check } from './guard';\nit('rejects negatives', () => { expect(() => check(-1)).toThrow(); });\n");
  writeFileSync(join(root, 'other.test.ts'), "import { expect, it } from 'vitest';\nimport { other } from './other';\nit('adds one', () => { expect(other(1)).toBe(2); });\n");
  git('add', '.');
  git('commit', '-qm', 'base');
  // Removing the guard only deletes a line, and the test now asks for the new behavior. other.ts changes too.
  writeFileSync(join(root, 'guard.ts'), 'export const check = (n: number) => {\n  return n;\n};\n');
  writeFileSync(join(root, 'guard.test.ts'), "import { expect, it } from 'vitest';\nimport { check } from './guard';\nit('passes negatives through', () => { expect(check(-1)).toBe(-1); });\n");
  writeFileSync(join(root, 'other.ts'), 'export const other = (n: number) => n + 2;\n');
  writeFileSync(join(root, 'other.test.ts'), "import { expect, it } from 'vitest';\nimport { other } from './other';\nit('adds two', () => { expect(other(1)).toBe(3); });\n");
  const run = spawnSync(process.execPath, ['bin/tmt.mjs', 'analyze', root, '--since', 'HEAD', '--related', '--undo-changes', '--format', 'json'],
    { cwd: repoRoot, encoding: 'utf8', timeout: 240_000 });
  const report = JSON.parse(run.stdout || '{}');
  const undone = (report.mutants ?? []).filter(mutant => mutant.rule === 'change-undone/v1' && mutant.location.file === 'guard.ts');
  assert.equal(undone.length, 1, run.stderr + JSON.stringify(report.mutants));
  // guard.test.ts fails once the guard is back. Left out of the related selection, the trial would pass falsely.
  assert.equal(undone[0].status, 'killed', JSON.stringify(undone[0]));
  assert.ok(!report.diagnostics.some(entry => entry.kind === 'UNTESTED CHANGE' && entry.location.file === 'guard.ts'));
}));

// A6: a project in a subdirectory of its repository still reads the old versions of its changed tests.
test('changedTestFiles reads old test content from a project in a repository subdirectory', () => repository((root, git) => {
  const project = join(root, 'packages', 'x');
  mkdirSync(join(project, 'test'), { recursive: true });
  writeFileSync(join(project, 'test', 'a.test.ts'), 'old\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD').trim();
  writeFileSync(join(project, 'test', 'a.test.ts'), 'new\n');
  const changed = changedTestFiles(project, base);
  assert.deepEqual(changed.files.map(entry => [entry.file, entry.oldContent.toString()]), [[join('test', 'a.test.ts'), 'old\n']]);
}));

// C7: a file marked `-diff` still gets undo trials.
test('undo trials cover files marked -diff in .gitattributes', () => repository((root, git) => {
  writeFileSync(join(root, '.gitattributes'), '*.js -diff\n');
  writeFileSync(join(root, 'subject.js'), 'export const f = n => n + 1;\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  writeFileSync(join(root, 'subject.js'), 'export const f = n => n + 2;\n');
  const config = 'vitest.custom.config.ts';
  writeFileSync(join(root, config), "export default { test: { include: ['subject.js'] } }");
  const passing = { sourceTrials: () => () => ({ status: 'passed', tests: [] }) };
  assert.equal(analyzeUndoneChanges(root, [], { since: 'HEAD', config }, passing).evaluation, 'no_sites');
  const report = analyzeUndoneChanges(root, [], { since: 'HEAD', config, runner: 'node' }, passing);
  assert.deepEqual(report.mutants.map(mutant => [mutant.location.file, mutant.replacement]), [['subject.js', 'export const f = n => n + 1;\n']]);
}));

// C5: a kill that the current tests make as well comes from the selection, not from a weaker test.
test('a kill that the current tests also make under the same selection is not weakened', () => asyncRepository(async (root, git) => {
  symlinkSync(join(repoRoot, 'node_modules'), join(root, 'node_modules'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n');
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'test'));
  writeFileSync(join(root, 'src', 'eligibility.ts'), 'export const isAdult = (age: number) => age >= 18;\n');
  const killer = "import { expect, test } from 'vitest';\nimport { isAdult } from '../src/eligibility.ts';\ntest('boundary', () => { expect(isAdult(18)).toBe(true); expect(isAdult(17)).toBe(false); });\n";
  writeFileSync(join(root, 'test', 'boundary.test.ts'), killer);
  writeFileSync(join(root, 'test', 'smoke.test.ts'), "import { expect, test } from 'vitest';\nimport { isAdult } from '../src/eligibility.ts';\ntest('smoke', () => { expect(isAdult(40)).toBe(true); });\n");
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD').trim();
  // The boundary test only gains a comment: it is as strong as before.
  writeFileSync(join(root, 'test', 'boundary.test.ts'), '// reviewed\n' + killer);
  writeFileSync(join(root, 'src', 'eligibility.ts'), '// touched\nexport const isAdult = (age: number) => age >= 18;\n');
  // The survivors come from a run that selected only the smoke test, as a narrower selection would.
  const report = await analyzeOperators(root, ['src/eligibility.ts'], { mutators: 'targeted', test: ['test/smoke.test.ts'] });
  assert.equal(report.evaluation, 'evaluated');
  assert.ok(report.mutants.some(mutant => mutant.status === 'survived'));
  const result: any = await detectWeakenedTests(root, report as any, { since: base });
  assert.equal(result.weakened, undefined, JSON.stringify(result.weakened));
  assert.ok(!result.mutants.some(mutant => mutant.weakened));
}));

// Review round 1: the warm old-test baseline, each replay and the control run under the same Vitest projects.
test('weakenedTestProjects are the projects --related resolved', async () => {
  const { weakenedTestProjects } = await import('../src/weakened-tests.mjs');
  assert.deepEqual(weakenedTestProjects({ testProjects: ['a', 'a', ''], project: ['a', 'b'] }), ['a']);
  // --project does not select Vitest projects in the main analysis, so it does not here either.
  assert.deepEqual(weakenedTestProjects({ testProjects: [], project: ['a', 'b'] }), []);
  assert.deepEqual(weakenedTestProjects({}), []);
});

test('a weakened test is found when its spec belongs to two Vitest projects and one is selected', () => asyncRepository(async (root, git) => {
  symlinkSync(join(repoRoot, 'node_modules'), join(root, 'node_modules'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n');
  writeFileSync(join(root, 'vitest.config.ts'), "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { projects: [\n  { test: { name: 'unit', include: ['test/**/*.test.ts'] } },\n  { test: { name: 'slow', include: ['test/**/*.test.ts'] } },\n] } });\n");
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'test'));
  writeFileSync(join(root, 'src', 'eligibility.ts'), 'export const isAdult = (age: number) => age >= 18;\n');
  const header = "import { expect, test } from 'vitest';\nimport { isAdult } from '../src/eligibility.ts';\n";
  writeFileSync(join(root, 'test', 'boundary.test.ts'), header + "test('boundary', () => { expect(isAdult(18)).toBe(true); expect(isAdult(17)).toBe(false); });\n");
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD').trim();
  // The boundary assertions are gone: the old test killed the edits, the current one does not.
  writeFileSync(join(root, 'test', 'boundary.test.ts'), header + "test('boundary', () => { expect(isAdult(40)).toBe(true); });\n");
  writeFileSync(join(root, 'src', 'eligibility.ts'), '// touched\nexport const isAdult = (age: number) => age >= 18;\n');
  const selection = { mutators: 'targeted', test: ['test/boundary.test.ts'], testProjects: ['unit'] };
  const report = await analyzeOperators(root, ['src/eligibility.ts'], selection);
  assert.equal(report.evaluation, 'evaluated');
  assert.ok(report.mutants.some(mutant => mutant.status === 'survived'));
  const result: any = await detectWeakenedTests(root, report as any, { ...selection, since: base });
  assert.ok(result.weakened?.count >= 1, JSON.stringify(result.weakened));
  assert.ok(result.mutants.some(mutant => mutant.weakened));
}));

// Review round 2: the control run must not be handed a test file that no longer exists.
test('a test file deleted since the revision is reported as weakened, and the control run does not fail on it', () => asyncRepository(async (root, git) => {
  symlinkSync(join(repoRoot, 'node_modules'), join(root, 'node_modules'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n');
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'test'));
  writeFileSync(join(root, 'src', 'eligibility.ts'), 'export const isAdult = (age: number) => age >= 18;\n');
  const header = "import { expect, test } from 'vitest';\nimport { isAdult } from '../src/eligibility.ts';\n";
  writeFileSync(join(root, 'test', 'boundary.test.ts'), header + "test('boundary', () => { expect(isAdult(18)).toBe(true); expect(isAdult(17)).toBe(false); });\n");
  writeFileSync(join(root, 'test', 'smoke.test.ts'), header + "test('smoke', () => { expect(isAdult(40)).toBe(true); });\n");
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD').trim();
  rmSync(join(root, 'test', 'boundary.test.ts'));
  writeFileSync(join(root, 'src', 'eligibility.ts'), '// touched\nexport const isAdult = (age: number) => age >= 18;\n');
  const report = await analyzeOperators(root, ['src/eligibility.ts'], { mutators: 'targeted' });
  assert.equal(report.evaluation, 'evaluated');
  assert.ok(report.mutants.some(mutant => mutant.status === 'survived'));
  for (const isolated of [true, false]) {
    const result: any = await detectWeakenedTests(root, report as any, { since: base, 'isolated-trials': isolated });
    assert.ok(result.weakened?.count >= 1, `isolated=${isolated} ${JSON.stringify(result.weakened)}`);
  }
}));
