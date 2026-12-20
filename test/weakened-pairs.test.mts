import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { detectWeakenedTests } from '../src/weakened-tests.mjs';

const modules = fileURLToPath(new URL('../node_modules', import.meta.url));

for (const [mode, selectedKiller, deleted] of [
  ['warm', false, false], ['isolated', false, false], ['warm', true, false], ['isolated', true, false],
  ['setup', true, false], ['warm', true, true],
]) {
  test(`weakened test pairs: ${mode}, selected killer ${selectedKiller}, deleted ${deleted}`, async t => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-weakened-pairs-')));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const root = join(dir, 'app');
    const log = join(dir, 'invocations.txt');
    mkdirSync(root);
    symlinkSync(modules, join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=Tester', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
    const put = (file, text) => writeFileSync(join(root, file), text);
    git('init', '-q');
    put('.gitignore', 'node_modules/\n');
    put('package.json', '{"type":"module"}');
    put('setup.mjs', 'export default function setup() {}\n');
    put('vitest.config.mjs', `export default { test: {
      ${mode === 'setup' ? "globalSetup: './setup.mjs'," : ''}
      projects: ['a','b'].map(name => ({ test: { name, env: { LANE: name }, include: ['*.test.mjs'] } })),
    } };\n`);
    const source = 'export const eligible = n => n >= 18;\n';
    put('limit.mjs', source);
    const suite = (name, revision, killer) => [
      "import { test, expect } from 'vitest';",
      "import { appendFileSync } from 'node:fs';",
      "import { eligible } from './limit.mjs';",
      "const lane = process.env.LANE;",
      `appendFileSync(${JSON.stringify(log)}, [${JSON.stringify(revision)}, lane, '${name}'].join('/') + '\\n');`,
      `test('${name}', () => expect(eligible(lane === '${killer}' ? 18 : 40)).toBe(true));`,
    ].join('\n');
    put('foo.test.mjs', suite('foo', 'old', selectedKiller ? 'a' : 'b'));
    put('bar.test.mjs', suite('bar', 'old', 'none'));
    git('add', '.');
    git('commit', '-qm', 'base');
    const since = git('rev-parse', 'HEAD').trim();
    if (deleted) rmSync(join(root, 'foo.test.mjs'));
    else put('foo.test.mjs', suite('foo', 'current', selectedKiller ? 'b' : 'none'));
    put('bar.test.mjs', suite('bar', 'current', 'none'));
    const start = source.indexOf('>=');
    const mutant = { status: 'survived', id: 'one', site: 'one', location: { file: 'limit.mjs' }, edit: [start, start + 2], replacement: '>' };
    const result = await detectWeakenedTests(root, { runner: 'vitest', evaluation: 'evaluated', mutants: [mutant as any] } as any, {
      test: ['foo.test.mjs', 'bar.test.mjs'], testProjects: ['a', 'b'],
      testSpecs: [{ project: 'a', file: 'foo.test.mjs' }, { project: 'b', file: 'bar.test.mjs' }],
      since, 'isolated-trials': mode === 'isolated',
    });
    const calls = readFileSync(log, 'utf8').trim().split(/\r?\n/);
    assert.ok(calls.every(call => /\/(a\/foo|b\/bar)$/.test(call)), JSON.stringify(calls));
    assert.ok(calls.filter(c => c === 'old/a/foo').length >= 2, JSON.stringify(calls));
    assert.ok(calls.filter(c => c === 'old/b/bar').length >= 2, JSON.stringify(calls));
    assert.equal(Boolean(result.mutants[0].weakened), selectedKiller, JSON.stringify(calls));
    if (selectedKiller) {
      assert.ok(calls.includes('current/b/bar'));
      assert.equal(calls.includes('current/a/foo'), !deleted);
    }
  });
}
