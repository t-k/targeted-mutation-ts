import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { openSync, closeSync, ftruncateSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { describe, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { diagnoseProject, estimateEdits, renderDoctor, shellArgument, type DoctorReport } from '../src/doctor.mjs';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));
const nodeModules = fileURLToPath(new URL('../node_modules', import.meta.url));

const source = 'export function isAdult(age: number) { return age >= 18; }\n';
const vitestTest = "import { expect, it } from 'vitest';\nimport { isAdult } from '../src/age.ts';\nit('knows adults', () => { expect([17, 18].map(isAdult)).toEqual([false, true]); });\n";
const vitestManifest = { name: 'subject', type: 'module', scripts: { test: 'vitest run' }, devDependencies: { vitest: '*' } };
const vitestProject = { 'src/age.ts': source, 'test/age.test.ts': vitestTest };

function makeProject(t: TestContext, files: Record<string, string>, manifest: Record<string, unknown> = vitestManifest, { modules = true } = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'tmt-doctor-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries({ 'package.json': JSON.stringify(manifest), ...files })) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  if (modules) symlinkSync(nodeModules, join(root, 'node_modules'), 'dir');
  return root;
}

const codes = (report: DoctorReport) => report.warnings.map(({ code }) => code);

test('doctor names the runner that `npm test` uses before one that is only configured or installed', t => {
  const cases: Array<[files: Record<string, string>, manifest: Record<string, unknown>, name: string, others: string[]]> = [
    [{}, vitestManifest, 'vitest', []],
    [{ 'vitest.config.ts': 'export default {};' }, {}, 'vitest', []],
    [{}, { scripts: { test: 'node --test' } }, 'node', []],
    [{}, { scripts: { test: 'node --test' }, devDependencies: { vitest: '*' } }, 'node', ['vitest']],
    [{ 'playwright.config.ts': 'export default {};' }, { devDependencies: { '@playwright/test': '*' } }, 'playwright', []],
    [{ 'playwright.config.ts': 'export default {};' }, vitestManifest, 'vitest', ['playwright']],
    [{ 'playwright.config.ts': 'export default {};' }, { scripts: { test: 'playwright test' }, devDependencies: { vitest: '*' } }, 'playwright', ['vitest']],
    // A Vite configuration alone belongs to a build.
    [{ 'vite.config.ts': 'export default {};' }, { devDependencies: { vite: '*' } }, 'unknown', []],
    [{}, {}, 'unknown', []],
  ];
  for (const [files, manifest, name, others] of cases) {
    const { runner } = diagnoseProject(makeProject(t, files, manifest));
    assert.deepEqual([runner.name, runner.others], [name, others], JSON.stringify({ files, manifest }));
  }
  const asked = diagnoseProject(makeProject(t, {}, vitestManifest), [], { runner: 'node' }).runner;
  assert.deepEqual([asked.name, asked.others], ['node', ['vitest']]);
});

test('doctor counts what a trial copy holds and what there is to try', t => {
  const root = makeProject(t, { ...vitestProject, 'src/plain.ts': 'export const name = 1;\n', 'dist/age.test.js': 'x', '.worktrees/old/src/age.ts': source });
  const report = diagnoseProject(root);
  assert.equal(report.size.sourceFiles, 2);
  // The test in the build output is a copy of another one.
  assert.equal(report.size.testFiles, 1);
  // package.json, two sources, the test and the output; neither node_modules nor other worktrees.
  assert.equal(report.size.copy.files, 5);
  assert.ok(report.size.copy.bytes > source.length);
  assert.equal(report.scope.estimated, false);
  assert.deepEqual(report.scope.largest.map(({ file }) => file), ['src/age.ts']);
  assert.equal(report.scope.edits, report.scope.largest[0].edits);
  assert.ok(report.scope.edits > 0);
  // Naming a file or leaving one out changes the scope, not the size of the project.
  assert.equal(diagnoseProject(root, ['src/plain.ts']).scope.edits, 0);
  assert.equal(diagnoseProject(root, [], { exclude: ['src/age.ts'] }).scope.edits, 0);
});

test('an estimate that runs out of time scales the scanned files up by size', t => {
  const files = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`src/f${String(index).padStart(2, '0')}.ts`, source]));
  const root = makeProject(t, files);
  const exact = estimateEdits(root, Object.keys(files), 60_000);
  const sampled = estimateEdits(root, Object.keys(files), 0);
  assert.deepEqual([exact.estimated, exact.scannedFiles], [false, 60]);
  assert.deepEqual([sampled.estimated, sampled.scannedFiles], [true, 20]);
  assert.equal(sampled.edits, exact.edits);
  assert.deepEqual(estimateEdits(root, [], 0), { edits: 0, estimated: false, scannedFiles: 0, unparsedFiles: [], perFile: [] });
});

test('doctor warns of what makes a first run fail or mislead', t => {
  const report = (files: Record<string, string>, manifest: Record<string, unknown> = vitestManifest, more = {}) =>
    diagnoseProject(makeProject(t, { ...vitestProject, ...files }, manifest, more));
  const config = (text: string) => ({ 'vitest.config.ts': `export default { test: { ${text} } };` });
  assert.deepEqual(codes(report({})), ['no-git']);
  assert.ok(codes(report(config('isolate: false'))).includes('vitest-no-isolate'));
  assert.ok(codes(report({}, { ...vitestManifest, scripts: { test: 'vitest run --no-isolate' } })).includes('vitest-no-isolate'));
  assert.ok(!codes(report(config('/* isolate: false */ isolate: true, // isolate: false\n'))).includes('vitest-no-isolate'));
  assert.ok(codes(report(config('browser: { enabled: true }'))).includes('vitest-browser'));
  assert.ok(codes(report(config("globalSetup: './setup.ts'"))).includes('vitest-shared-resources'));
  assert.ok(codes(report({}, vitestManifest, { modules: false })).includes('runner-not-installed'));
  assert.ok(codes(report({ 'src/broken.ts': 'export const = ;' })).includes('unparsed-files'));
  assert.ok(codes(diagnoseProject(makeProject(t, { 'src/age.ts': source }))).includes('no-tests'));
  const workspace = diagnoseProject(makeProject(t, { 'packages/a/src/age.ts': source }, { workspaces: ['packages/*'] }));
  assert.match(workspace.warnings.find(({ code }) => code === 'runner-unknown')!.suggestion!, /workspace root/);
  const many = Object.fromEntries(Array.from({ length: 101 }, (_, index) => [`test/t${index}.test.ts`, "import { it } from 'vitest';\nit('runs', () => {});\n"]));
  assert.match(report(many).warnings.find(({ code }) => code === 'large-suite')!.suggestion!, /--related/);
});

test('doctor finds tests that load built output', t => {
  const loads = (specifier: string, manifest = {}, files = {}) => codes(diagnoseProject(makeProject(t, { 'src/age.ts': source, ...files,
    'test/age.test.ts': `import { it } from 'vitest';\nimport { isAdult } from '${specifier}';\nit('runs', () => { isAdult(1); });\n` }, { ...vitestManifest, ...manifest }))).includes('tests-load-build');
  assert.equal(loads('../src/age.ts'), false);
  assert.equal(loads('../dist/age.js'), true);
  // `lib` holds sources in many projects, and counts only where Git ignores it.
  assert.equal(loads('../lib/age.js'), false);
  assert.equal(loads('subject', { main: './dist/index.js' }), true);
  assert.equal(loads('subject/age', { exports: { './age': './dist/age.js' } }), true);
  assert.equal(loads('subject', { main: './src/index.ts' }), false);
  assert.equal(loads('subject', { main: './dist/index.js' }, { 'vitest.config.ts': "export default { resolve: { alias: { subject: './src/age.ts' } } };" }), false);
  assert.equal(loads('subjective', { main: './dist/index.js' }), false);
});

test('the recommended command names one tested file when the project is large, and quotes what a shell would split', t => {
  const tests = Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`test/t${index}.test.ts`, "import { it } from 'vitest';\nit('runs', () => {});\n"]));
  const large = diagnoseProject(makeProject(t, { ...vitestProject, ...tests, 'src/untested.ts': source }));
  assert.equal(large.recommended.command, 'npx targeted-mutation analyze . src/age.ts --related --progress');
  assert.match(large.recommended.reason, /test\/age\.test\.ts/);
  const small = diagnoseProject(makeProject(t, vitestProject), [], { projectArgument: 'packages/my app' });
  assert.equal(small.recommended.command, "npx targeted-mutation analyze 'packages/my app' --progress");
  const node = diagnoseProject(makeProject(t, { 'src/age.mjs': 'export const isAdult = age => age >= 18;\n', 'test/age.mjs': "import 'node:test';\n", 'test/helpers/setup.mjs': 'export {};\n' }, { scripts: { test: 'node --test' } }));
  assert.equal(node.size.testFiles, 1);
  assert.equal(node.recommended.command, 'npx targeted-mutation analyze . --runner node --progress');
  assert.match(diagnoseProject(makeProject(t, { 'src/age.ts': source }, {})).recommended.command, /--list$/);
  assert.equal(shellArgument("it's"), "'it'\\''s'");
  assert.equal(shellArgument('src/app/[id]/$page.tsx'), "'src/app/[id]/$page.tsx'");
});

const run = async (args: string[], cwd?: string): Promise<{ status: number | null; stdout: string; stderr: string }> => {
  const child = spawn(process.execPath, [cli, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const status = await new Promise<number | null>(resolve => child.once('close', resolve));
  return { status, stdout, stderr };
};

describe('tmt doctor', { concurrency: 3 }, () => {
  test('reports as JSON and as text, and the command it recommends works', async t => {
    const root = makeProject(t, { ...vitestProject, '.gitignore': 'node_modules\n' });
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd: root, stdio: 'ignore' });
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'fixture');
    const [json, text] = await Promise.all([run(['doctor', '--format', 'json'], root), run(['doctor', '.', 'src/age.ts', '--format', 'text'], root)]);
    assert.equal(json.status, 0, json.stderr);
    const report = JSON.parse(json.stdout) as DoctorReport;
    assert.deepEqual([report.schemaVersion, report.command, report.runner.name, report.runner.installed], [1, 'doctor', 'vitest', true]);
    assert.deepEqual(report.warnings, []);
    assert.equal(report.next?.command, 'npx targeted-mutation analyze . --since HEAD');
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /^Runner: {6}vitest \d/);
    assert.match(text.stdout, /Start with:\n {2}npx targeted-mutation analyze \. src\/age\.ts --related --progress\n/);
    const [, ...recommended] = report.recommended.command.replace('npx ', '').split(' ');
    const analysis = await run([...recommended, '--format', 'json'], root);
    assert.equal(analysis.status, 0, analysis.stderr);
    const analyzed = JSON.parse(analysis.stdout);
    assert.equal(analyzed.evaluation, 'evaluated');
    assert.ok(analyzed.mutants.length >= report.scope.edits, `${analyzed.mutants.length} edits against ${report.scope.edits}`);
  });

  test('runs none of the project, writes nothing, and takes the data-only configuration', async t => {
    const leaveMark = (name: string) => `import { writeFileSync } from 'node:fs';\nwriteFileSync(new URL('./${name}.ran', import.meta.url), '');\nexport default {};\n`;
    const root = makeProject(t, { ...vitestProject, 'vitest.config.mjs': leaveMark('vitest'), 'targeted-mutation.config.mjs': leaveMark('config') },
      { ...vitestManifest, targetedMutation: { runner: 'node', exclude: ['src/age.ts'] } });
    const before = readdirSync(root).sort();
    const { status, stdout, stderr } = await run(['doctor', root, '--format', 'json']);
    assert.equal(status, 0, stderr);
    assert.deepEqual(readdirSync(root).sort(), before);
    assert.ok(!existsSync(join(root, 'vitest.ran')) && !existsSync(join(root, 'config.ran')));
    const report = JSON.parse(stdout) as DoctorReport;
    assert.equal(report.runner.name, 'node');
    assert.equal(report.scope.edits, 0);
  });

  test('refuses what it cannot do', async t => {
    const root = makeProject(t, vitestProject);
    const [format, runner, missing] = await Promise.all([run(['doctor', root, '--format', 'sarif']), run(['doctor', root, '--runner', 'jest']), run(['doctor', join(root, 'none')])]);
    assert.deepEqual([format.status, runner.status, missing.status], [1, 1, 1]);
    assert.match(format.stderr, /--format text\|json/);
    assert.match(runner.stderr, /--runner vitest\|playwright\|node/);
    assert.match(missing.stderr, /not found/);
  });
});

test('control characters in file names do not reach the terminal', t => {
  const report = diagnoseProject(makeProject(t, vitestProject));
  report.scope.largest[0].file = 'src/\u001b[31mred.ts';
  assert.ok(!renderDoctor(report).includes('\u001b'));
});

test('detects direct imports of dist or build directories', t => {
  const root = makeProject(t, {
    ...vitestProject,
    'test/direct.test.ts': 'import { f } from "../dist";\nimport { expect, it } from "vitest";\nit("runs", () => expect(f()).toBe(1));\n',
  });
  const report = diagnoseProject(root);
  assert.ok(report.warnings.some(w => w.code === 'tests-load-build'), JSON.stringify(report.warnings));
});

test('doctor finds node:test imports without node --test', t => {
  for (const file of ['test/index.js', 'map/index.test.ts']) {
    const root = makeProject(t, { [file]: "import { test } from 'node:test'" }, { scripts: { 'test-api': file.endsWith('js') ? 'node --conditions development test/index.js' : 'better-node-test' } });
    const report = diagnoseProject(root);
    assert.equal(report.runner.name, 'node');
    assert.equal(report.size.testFiles, 1);
  }
});

test('doctor recognizes literal Vitest includes and warns about large cold runs and missing exports', t => {
  const root = makeProject(t, {
    'vitest.config.ts': "export default {test:{include:['**/__tests__/**/*.[jt]s?(x)']}}",
    '__tests__/age.tsx': "import 'subject/crypto'",
    'node_modules/vitest/package.json': '{"version":"3.2.0"}',
    'src/age.ts': Array.from({ length: 320 }, (_, i) => source.replace('isAdult', 'adult' + i)).join(''),
  }, { ...vitestManifest, exports: { '.': './dist/unused.js', './crypto': { import: './dist/index.js' } } }, { modules: false });
  const report = diagnoseProject(root);
  assert.equal(report.size.testFiles, 1);
  assert.match(renderDoctor(report), /--shard/);
  assert.ok(codes(report).includes('missing-build'));
  mkdirSync(join(root, 'dist'));
  writeFileSync(join(root, 'dist/index.js'), '');
  assert.ok(!codes(diagnoseProject(root)).includes('missing-build'));
});

test('doctor warns when node is requested for tape', t => {
  const root = makeProject(t, { 'test/a.js': "require('tape')", 'src/a.ts': source }, { scripts: { test: 'tape test/*.js' } });
  const report = diagnoseProject(root, [], { runner: 'node' });
  assert.ok(codes(report).includes('unsupported-runner'));
  assert.match(report.recommended.command, /--list/);
});

test('only direct test.include globs select Vitest files', t => {
  const root = makeProject(t, {
    'vitest.config.ts': `export default defineConfig({
      // test: { include: ['src/**/*.ts'] }
      optimizeDeps: { include: ['src/**/*.ts'] },
      test: { coverage: { include: ['src/**/*.ts'] }, include: ['./cases/**/*.ts'] }
    })`,
    'src/age.ts': source, 'cases/age.ts': vitestTest,
  });
  const report = diagnoseProject(root);
  assert.equal(report.size.testFiles, 1);
  assert.equal(report.scope.largest[0].file, 'src/age.ts');
});

test('node:test imports outweigh a Vitest dependency alone', t => {
  const root = makeProject(t, { 'test/index.js': "import 'node:test'" }, { devDependencies: { vitest: '*' } });
  assert.equal(diagnoseProject(root).runner.name, 'node');
  assert.equal(diagnoseProject(root, [], { runner: 'vitest' }).runner.name, 'vitest');
});

test('a missing build requires every runtime export branch to be absent', t => {
  for (const dir of ['build', 'out']) {
    const root = makeProject(t, { 'a.test.ts': "import 'subject'" }, {
      ...vitestManifest, exports: { import: './' + dir + '/a.js', require: './' + dir + '/a.cjs' },
    });
    assert.ok(codes(diagnoseProject(root)).includes('missing-build'));
    mkdirSync(join(root, dir));
    writeFileSync(join(root, dir, 'a.js'), '');
    assert.ok(!codes(diagnoseProject(root)).includes('missing-build'));
  }
});

test('doctor recognizes root node:test entry points only with an import', t => {
  for (const ext of ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts']) {
    const file = 'test.' + ext;
    for (const body of ["import test from 'node:test'", "require('node:test')", "// import 'node:test'\nconst x = 1", "const x = \"require('node:test')\""]) {
      const report = diagnoseProject(makeProject(t, { 'src/age.ts': source, [file]: body }, {}));
      const imported = /^(?:import|require)/.test(body);
      assert.equal(report.runner.name, imported ? 'node' : 'unknown');
      assert.equal(report.size.testFiles, Number(imported));
      if (imported) assert.ok(report.recommended.command.includes('--runner node --test ' + file));
    }
  }
});

test('doctor warns about external tsconfig paths in JSONC', t => {
  for (const field of ['"extends": "../base"', '"extends": ["./base", "../../shared"]', '"references": [{"path":"../lib"}]', '"references": [{"path":"./src/../lib"}]', '"extends": "@tsconfig/node"']) {
    const report = diagnoseProject(makeProject(t, { 'tsconfig.json': '{ // config\n' + field + ', }' }));
    assert.equal(codes(report).includes('tsconfig-outside-root'), field.includes('"..'), field);
  }
});

test('doctor checks nested browser projects without running configuration', t => {
  for (const enabled of [true, false]) {
    const browser = 'browser: { provider: setup({}), enabled: ' + enabled + ' }';
    for (const project of ["'packages/*'", '{ test: { ' + browser + ' } }']) {
      const files = { 'vitest.config.ts': 'throw Error(); export default { test: { projects: [' + project + '] } }',
        ...(project.startsWith("'") ? { 'packages/a/vitest.config.ts': 'throw Error(); export default { test: { ' + browser + ' } }' } : {}) };
      assert.equal(codes(diagnoseProject(makeProject(t, files))).includes('vitest-browser'), enabled);
    }
  }
});

test('doctor follows explicitly named project configurations', t => {
  const root = makeProject(t, {
    'vitest.config.ts': "export default { test: { projects: ['./configs/web.ts'] } }",
    'configs/web.ts': 'export default { test: { browser: { enabled: true } } }',
  });
  assert.ok(codes(diagnoseProject(root)).includes('vitest-browser'));
});

test('doctor only pins root node tests when they are the whole suite', t => {
  const root = makeProject(t, { 'src/age.ts': source, 'test.js': "import 'node:test'" }, { scripts: { test: 'node --test' } });
  assert.match(diagnoseProject(root).recommended.command, /--test test.js/);
  mkdirSync(join(root, 'test'));
  writeFileSync(join(root, 'test/age.test.js'), "import 'node:test'");
  assert.doesNotMatch(diagnoseProject(root).recommended.command, /--test /);
});

test('doctor limits browser warnings to selected configs and referenced projects', t => {
  const browser = 'export default {test:{browser:{enabled:true}}}';
  const root = makeProject(t, { 'vitest.config.ts': browser, 'vite.config.ts': browser, 'examples/vitest.config.ts': browser,
    'unit.ts': 'export default {}', 'web.ts': "export default {test:{projects:['packages/*']}}",
    'packages/a/vitest.config.ts': browser });
  for (const config of ['unit.ts', 'web.ts']) {
    assert.equal(codes(diagnoseProject(root, [], { config })).includes('vitest-browser'), config === 'web.ts');
  }
  writeFileSync(join(root, 'vitest.config.ts'), 'export default {}');
  assert.ok(!codes(diagnoseProject(root)).includes('vitest-browser'));
});

test('doctor identifies missing reporter support before Vitest 3', t => {
  for (const version of ['0.34.6', '1.6.1', '2.1.9', '3.2.0']) {
    const root = makeProject(t, { 'node_modules/vitest/package.json': JSON.stringify({ version }),
      'vitest.config.ts': 'export default { test: { typecheck: { enabled: true } } }' }, vitestManifest, { modules: false });
    assert.ok(!codes(diagnoseProject(root)).includes('vitest-typecheck'));
    const output = renderDoctor(diagnoseProject(root));
    assert.equal(/onTestRunEnd/.test(output), !version.startsWith('3.'));
    if (!version.startsWith('3.')) assert.match(output, /Upgrade to Vitest 3/);
  }
});

test('doctor reports type checking only for the selected Vitest config', t => {
  for (const file of ['vitest.config.ts', 'vite.config.js']) {
    const root = makeProject(t, { ...vitestProject, [file]: 'export default { test: { "typecheck": { enabled: true } } }',
      'quick.ts': 'export default { test: { typecheck: { enabled: false } } } // typecheck: { enabled: true }' });
    const warning = diagnoseProject(root).warnings.find(w => w.code === 'vitest-typecheck');
    assert.match(warning?.message ?? '', /source-rewrite/);
    assert.match(warning?.suggestion ?? '', /--config.*enabled: false.*--test/);
    assert.ok(!codes(diagnoseProject(root, [], { config: 'quick.ts' })).includes('vitest-typecheck'));
  }
});

test('doctor names three build consumers and counts the rest', t => {
  const root = makeProject(t, Object.fromEntries(['a', 'b', 'c', 'd'].map(n => [n + '.test.ts', "import './dist/lib.js'"])));
  const message = diagnoseProject(root).warnings.find(w => w.code === 'tests-load-build')?.message ?? '';
  assert.match(message, /4 test files.*a\.test\.ts.*b\.test\.ts.*c\.test\.ts.*\+1 more/);
  assert.doesNotMatch(message, /d\.test\.ts/);
});

test('Playwright doctor keeps explicit selections and suggests only the nested browser suite', t => {
  const root = makeProject(t, {
    ...vitestProject, 'pkg/playwright.config.ts': "export default { testDir: './checks' }",
    'pkg/checks/age.spec.ts': 'test("age", () => {})',
    'pkg/unit/age.test.tsx': vitestTest,
    'node_modules/@playwright/test/package.json': '{"version":"1.50.0"}',
    ...Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`pkg/checks/${i}.spec.ts`, ''])),
  }, vitestManifest, { modules: false });
  const runner = 'playwright';
  const auto = diagnoseProject(root, [], { runner });
  assert.equal(auto.size.testFiles, 22);
  assert.match(auto.recommended.command, /--test pkg\/checks\/age.spec.ts/);
  assert.match(auto.recommended.command, /--config pkg\/playwright.config.ts/);
  assert.ok(codes(auto).includes('playwright-config'));
  assert.ok(codes(auto).includes('playwright-version'));
  const explicit = diagnoseProject(root, ['src/age.ts'], { runner, config: 'pkg/playwright.config.ts', test: ['pkg/checks/1.spec.ts', 'pkg/checks/2.spec.ts'] });
  assert.ok(!codes(explicit).includes('playwright-config'));
  assert.match(explicit.recommended.command, /--config pkg\/playwright.config.ts --test pkg\/checks\/1.spec.ts --test pkg\/checks\/2.spec.ts/);
});

test('doctor suggests concrete copy and scan exclusions', t => {
  const root = makeProject(t, { ...vitestProject, ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`examples/${i}.ts`, source])) });
  const fd = openSync(join(root, 'archive.zip'), 'w');
  try { ftruncateSync(fd, 501 * 1024 ** 2); } finally { closeSync(fd); }
  const text = renderDoctor(diagnoseProject(root));
  assert.match(text, /--copy-exclude archive.zip/);
  assert.match(text, /--exclude '\*\*\/examples\/\*\*'/);
});

test('doctor preserves a Playwright test glob in a pasteable command', async t => {
  const root = makeProject(t, { ...vitestProject, 'browser config.ts': "export default { testDir: './checks' }", 'checks/age.spec.ts': '' });
  const result = await run(['doctor', '.', '--runner', 'playwright', '--config', 'browser config.ts', '--test', 'checks/*.spec.ts', '--format', 'json'], root);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.match(report.recommended.command, /--config 'browser config.ts' --test 'checks\/\*.spec.ts'/);
  assert.equal(report.size.testFiles, 1);
});

test('doctor keeps project defaults implicit and omits config for node', async t => {
  const root = makeProject(t, { ...vitestProject, 'test/other.test.ts': vitestTest, 'custom.ts': 'export default {}',
    'targeted-mutation.config.json': JSON.stringify({ tests: ['test/*.test.ts'], config: 'custom.ts' }) });
  for (const args of [[], ['--no-config', '--runner', 'node', '--config', 'custom.ts']]) {
    const result = await run(['doctor', '.', ...args, '--format', 'json'], root);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    if (!args.length) assert.equal(report.size.testFiles, 2);
    assert.doesNotMatch(report.recommended.command, /--config|--test /);
  }
});

test('Playwright doctor includes fixture imports across projects and unknown directories', t => {
  for (const [config, count] of [
    ["projects: [{testDir:'one'}, {testDir:'two'}]", 2],
    ["projects: [{ testDir: 'one', testMatch: '**/*.a.ts' }, { testDir: 'two', testMatch: '**/*.b.ts' }]", 0],
    ["projects: [{ testDir: 'one' }, { name: 'rest' }]", 3],
    ["testDir: base, projects: [{ testDir: 'one' }, { name: 'rest' }]", 3],
    ["testDir: 'two', projects: [{ testDir: 'one' }, { name: 'rest' }]", 2],
    ["testDir: 'one', /* testDir: 'two' */ // testDir: 'tests'\n", 1],
    ["projects: [{testDir:'one'}, {testDir:path.join(base,'tests')}]", 3],
    ['', 3],
  ] as const) {
    const root = makeProject(t, { ...vitestProject, 'playwright.ci.config.ts': 'export default {' + config + '}',
      'one/a.spec.ts': '', 'two/b.spec.ts': '', 'tests/login.spec.ts': "import { test } from './fixtures'",
      'tests/unit.spec.ts': "import {test} from 'node:test'", 'tests/j.spec.ts': "import {test} from '@jest/globals'" });
    const report = diagnoseProject(root, [], { runner: 'playwright' });
    assert.equal(report.size.testFiles, count, config);
    assert.match(report.recommended.command, /--config playwright\.ci\.config\.ts/);
  }
});

test('copy exclusion suggestions escape terminal controls', t => {
  const root = makeProject(t, vitestProject);
  const fd = openSync(join(root, 'bad\x1b.zip'), 'w');
  try { ftruncateSync(fd, 12 * 1024 ** 2); } finally { closeSync(fd); }
  assert.match(diagnoseProject(root).warnings.find(w => w.code === 'copy-exclusions')?.suggestion ?? '', /bad\?\.zip/);
});

for (const [runner, pkg, config] of [
  ['playwright', '@playwright/test', 'app/pw.config.ts'],
  ['vitest', 'vitest', 'app/vitest.config.ts'],
  ['e2e', 'e2e', 'app/e2e.config.ts'],
]) {
  test('subproject config resolves local ' + runner + ' before the root package', async t => {
    const { runnerPackage, canonicalPath } = await import('../src/vitest.mjs');
    const path = 'node_modules/' + pkg + '/package.json';
    const root = makeProject(t, { [config]: '', ['app/' + path]: '{"version":"1.2.3"}' }, {}, { modules: false });
    assert.equal(runnerPackage(root, runner, config), canonicalPath(join(root, 'app', path)));
    const report = JSON.parse(execFileSync(process.execPath, [cli, 'doctor', '--config', config, '--format', 'json', '.'], { cwd: root, encoding: 'utf8' }));
    assert.equal(report.runner.name, runner);
    assert.equal(report.runner.version, '1.2.3');
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), '{"version":"2.0.0"}');
    assert.equal(diagnoseProject(root, [], { runner, config }).runner.version, '1.2.3');
    const link = config.slice(4);
    symlinkSync(config, join(root, link));
    assert.equal(runnerPackage(root, runner, link), canonicalPath(join(root, 'app', path)));
    assert.equal(diagnoseProject(root, [], { runner, config: link }).runner.version, '1.2.3');
    assert.equal(runnerPackage(root, runner, 'other/config.ts'), canonicalPath(join(root, path)));
  });
}

test('missing runners fail before the copy directory is used', t => {
  for (const runner of ['playwright', 'vitest', 'e2e']) {
    const config = 'app/' + runner + '.config.ts';
    const root = makeProject(t, { [config]: 'export default {};', 'subject.ts': source, 'node_modules/.keep': '' }, {}, { modules: false });
    // A copy inside the project would fail with a different diagnostic.
    const result = spawnSync(process.execPath, [cli, 'analyze', '--runner', runner, '--config', config, '--temp-dir', root, '.', 'subject.ts'], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Install .* in the project or its workspace/);
  }
});

test('doctor flags Next dev servers only for browser runners and checks the selected Playwright config', t => {
  const root = makeProject(t, {
    'playwright.config.ts': 'export default defineConfig({ /* webServer: {} */ });',
    'other.config.ts': 'export default { "webServer": { command: "serve" } };',
  }, { dependencies: { next: '^16.1.0' } });
  for (const runner of ['e2e', 'playwright', 'vitest']) {
    const report = diagnoseProject(root, [], { runner });
    const warning = report.warnings.find(w => w.code === 'next-turbopack');
    assert.equal(Boolean(warning), runner !== 'vitest');
    if (warning) assert.match(warning.suggestion!, /next dev --webpack.*turbopack: \{ root: '\/' \}/);
    assert.equal(codes(report).includes('playwright-webserver'), runner === 'playwright');
  }
  assert.ok(!codes(diagnoseProject(root, [], { runner: 'playwright', config: 'other.config.ts' })).includes('playwright-webserver'));
  for (const major of [14, 15, 16]) for (const dev of ['next dev', 'next dev --webpack', 'next dev --turbo', 'next dev --turbopack']) {
    const older = makeProject(t, {}, { devDependencies: { next: String(major) }, scripts: { dev } });
    assert.equal(codes(diagnoseProject(older, [], { runner: 'e2e' })).includes('next-turbopack'), dev.includes('--turbo') || (major >= 16 && dev === 'next dev'));
  }
});

test('Next runtime hints need startup evidence and exclude selection errors', async t => {
  const { browserStartupHints } = await import('../src/browser-diagnostics.mjs');
  for (const [next, dev, expected] of [['14', 'next dev --turbo', true], ['15', 'next dev', false], ['16', 'next dev', true], ['16', 'next dev --webpack', false]] as const) {
    const root = makeProject(t, {}, { dependencies: { next }, scripts: { dev } });
    assert.equal(browserStartupHints(root, root, '', true).length, Number(expected));
    assert.deepEqual(browserStartupHints(root, root, ''), []);
    for (const error of ['No tests found', 'Project(s) "bad" not found']) {
      assert.deepEqual(browserStartupHints(root, root, 'Turbopack build failed\n' + error, true), []);
    }
  }
});

test('runner commands take precedence over package scripts in doctor and startup hints', async t => {
  const { browserStartupHints } = await import('../src/browser-diagnostics.mjs');
  for (const runner of ['playwright', 'e2e'] as const) {
    const root = makeProject(t, {
      [runner + '.config.ts']: 'export default { webServer: { command: "next dev --webpack" } };',
    }, { dependencies: { next: '16' }, scripts: { dev: 'next dev' } });
    assert.ok(!codes(diagnoseProject(root, [], { runner })).includes('next-turbopack'));
    assert.deepEqual(browserStartupHints(root, root, '', true), []);
    assert.deepEqual(browserStartupHints(root, root, 'Turbopack build failed'), []);
  }
});

test('startup hints distinguish Turbopack errors from banners and project paths', async t => {
  const { browserStartupHints } = await import('../src/browser-diagnostics.mjs');
  const root = makeProject(t, {});
  assert.deepEqual(browserStartupHints(root, root, 'Next.js 16 (Turbopack)'), []);
  for (const error of ['Turbopack build failed', 'Could not find the Next.js package', 'Filesystem root used for resolution']) {
    assert.equal(browserStartupHints(root, root, '/project/src: Module not found\n' + error).length, 1);
  }
});

test('Next diagnostics respect argument arrays and selected scripts', async t => {
  const { browserStartupHints } = await import('../src/browser-diagnostics.mjs');
  for (const [command, dev, expected] of [
    ["args: ['next', 'dev', '--webpack', '--port', '3100']", 'next dev', false],
    ["command: 'npm run dev:e2e'", 'next dev --webpack', false],
    ["executable: 'npm', args: ['run', 'dev:e2e']", 'next dev --webpack', false],
    ["executable: 'npm', args: ['run', 'dev', '--', '--webpack']", 'next dev', false],
    ["executable: 'npm', cwd: '.', args: ['run', 'dev:e2e']", 'next dev --webpack', false],
    ["command: 'pnpm', args: ['run', 'dev:e2e']", 'next dev --webpack', false],
    ["command: 'yarn dev:e2e'", 'next dev', true],
  ] as const) {
    const root = makeProject(t, {
      'e2e.config.ts': `export default { ${command} }`,
    }, { dependencies: { next: '16' }, scripts: { dev: expected ? 'next dev --webpack' : 'next dev', 'dev:e2e': dev } });
    assert.equal(codes(diagnoseProject(root, [], { runner: 'e2e' })).includes('next-turbopack'), expected, command);
    assert.equal(browserStartupHints(root, root, '', true).length > 0, expected, command);
  }
});

test('only an exported filesystem root suppresses speculative Turbopack warnings', async t => {
  const { browserStartupHints } = await import('../src/browser-diagnostics.mjs');
  for (const [config, warn] of [
    ["export default { turbopack: { root: '/' } }", false],
    ["module.exports = { turbopack: { root: '/' } }", false],
    ['export default { turbopack: { root: process.cwd() } }', true],
    ['export default { turbopack: { root: __dirname } }', true],
    ['export default { turbopack: { root: undefined } }', true],
    ["const nextConfig = { turbopack: { root: '/' } }; export default nextConfig;", false],
    ["const nextConfig = { turbopack: { root: '/' } } satisfies NextConfig; export default nextConfig;", false],
    ["const nextConfig = { turbopack: { root: '/' } }; nextConfig.turbopack.root = process.cwd(); export default nextConfig;", true],
    ["const nextConfig = { turbopack: { root: '/' } }; nextConfig['turbopack'] = { root: process.cwd() }; export default nextConfig;", true],
    ["const nextConfig = { turbopack: { root: process.cwd() } }; export default nextConfig;", true],
    ["const unused = { turbopack: { root: '/' } }; export default {}", true],
  ] as const) {
    const root = makeProject(t, { 'next.config.js': config }, { dependencies: { next: '16' } });
    assert.equal(codes(diagnoseProject(root, [], { runner: 'e2e' })).includes('next-turbopack'), warn, config);
    assert.equal(browserStartupHints(root, root, '', true).length > 0, warn, config);
    assert.equal(browserStartupHints(root, root, 'Turbopack build failed').length, 1, config);
  }
});

test('Next dev follows nested scripts and forwarded arguments and handles cycles', async () => {
  const { usesTurbopack } = await import('../src/browser-diagnostics.mjs');
  for (const major of [15, 16]) for (const [command, dev, expected] of [
    ["command: 'npm run dev:e2e'", 'next dev --turbopack', true],
    ["command: 'npm run dev:e2e'", 'next dev --webpack', false],
    ["command: 'npm run dev -- --turbopack'", 'next dev', true],
    ["command: 'bun run dev:e2e'", 'next dev --webpack', false],
    ["command: 'pnpm --filter web dev:e2e'", 'next dev --webpack', false],
    ["command: 'yarn dev:e2e'", 'next dev --webpack', false],
    ["command: 'npm run dev -- --webpack'", 'next dev', false],
    ["command: 'npm run dev:e2e -- --turbopack'", 'next dev', true],
    ["command: 'next', args: ['dev', '--webpack']", 'next dev --turbo', false],
    ["command: 'npm run dev:e2e'", 'npm run dev:e2e', true],
  ] as const) {
    const scripts = { 'dev:e2e': 'npm run dev', dev, other: 'next dev --turbo' };
    assert.equal(usesTurbopack(major, scripts, command), expected, major + ' ' + command + ' ' + dev);
  }
});

test('Playwright defaults to the nested config directory', t => {
  const root = makeProject(t, {
    'src/age.ts': source,
    ...Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`packages/dom/${i}.spec.ts`, ''])),
    'packages/dom/playwright.config.ts': 'export default {}',
    'packages/dom/age.spec.ts': '',
    'packages/aaa/test/unit/age.test.tsx': 'test("unit", () => {})',
  });
  const report = diagnoseProject(root, [], { runner: 'playwright' });
  assert.equal(report.size.testFiles, 22);
  assert.match(report.recommended.command, /packages\/dom\/age.spec.ts/);
});

test('Playwright prioritizes direct and fixture imports with spread projects', t => {
  const root = makeProject(t, {
    'src/age.ts': source,
    'playwright.config.ts': "export default { testDir: 'e2e', projects: [...spread] }",
    'a/age.spec.ts': "import '../helper'",
    'helper.ts': "import { test } from 'vitest'",
    'e2e/a.spec.ts': 'test("unit", () => {})',
    ...Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`e2e/${i}.spec.ts`, "import { test } from '@playwright/test'"])),
    'e2e/fixtures.ts': "import { test } from '@playwright/test'",
    'e2e/age.spec.ts': "import { test } from './fixtures'",
    'e2e/c.spec.ts': "import { test } from '@playwright/test'",
    'other/age.spec.ts': "import { test } from 'playwright/test'",
    'other/alias.spec.ts': "import { test } from '@workspace/fixtures'",
    'other/deep.spec.ts': "import { test } from './fixtures'",
    'other/fixtures.ts': "export { test } from '../e2e/fixtures'",
    'e2e/aaa/age.spec.ts': "import { test } from '@alias/fixtures'",
    'e2e/unit.spec.ts': "import { test } from 'vitest'",
  });
  const report = diagnoseProject(root, [], { runner: 'playwright' });
  assert.equal(report.size.testFiles, 29);
  assert.match(report.recommended.command, /e2e\/age.spec.ts/);
});

test('Playwright recognizes alternate imports even alongside a unit runner', t => {
  for (const module of ['playwright/test', '@playwright/experimental-ct-react']) {
    const root = makeProject(t, {
      'src/age.ts': source,
      'playwright.config.ts': "export default { testDir: 'e2e', projects: [unknown] }",
      ...Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`e2e/${i}.spec.ts`, ''])),
      'a/age.spec.ts': "import { test } from '@playwright/test'",
      'e2e/age.spec.ts': `import { test } from '${module}'; import { vi } from 'vitest'`,
    });
    const report = diagnoseProject(root, [], { runner: 'playwright' });
    assert.equal(report.size.testFiles, 23);
    assert.match(report.recommended.command, /e2e\/age.spec.ts/);
  }
});

test('Playwright checks webServer on exported local constants', t => {
  for (const server of ['', ', webServer: { command: "serve" }']) {
    const object = `{ testDir: 'e2e'${server} }`;
    for (const value of [object, `defineConfig(${object})`]) {
      const root = makeProject(t, {
        'playwright.config.ts': `const config: PlaywrightTestConfig = ${value}; export default config;`,
      });
      assert.equal(codes(diagnoseProject(root, [], { runner: 'playwright' })).includes('playwright-webserver'), !server);
    }
  }
});

test('Playwright recommends scripts matched by literal testMatch patterns', t => {
  for (const match of ["'**/*-test.ts'", "['**/*-test.ts']"]) {
    const root = makeProject(t, {
      'src/scroll.ts': source,
      'playwright.config.ts': `export default { testDir: 'integration', testMatch: ${match} };`,
      'integration/scroll-test.ts': "import { test } from '@playwright/test'",
      'other/scroll-test.ts': '',
      // Trigger the single-file recommendation instead of the small-suite shortcut.
      ...Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`integration/${i}-test.ts`, ''])),
    });
    const report = diagnoseProject(root, [], { runner: 'playwright' });
    assert.equal(report.size.testFiles, 22);
    assert.match(report.recommended.command, /--test\s+['"]?integration\/scroll-test\.ts/);
  }
});

test('Playwright treats modified config constants as unknown', t => {
  for (const update of ["config.webServer = server", "config['webServer'] = server", "Object.assign(config, { webServer: server })"]) {
    const root = makeProject(t, {
      'playwright.config.ts': `const config = { testDir: 'e2e' }; const server = { command: 'x' }; if (!process.env.URL) { ${update}; } export default config;`,
    });
    assert.ok(!codes(diagnoseProject(root, [], { runner: 'playwright' })).includes('playwright-webserver'), update);
  }
});

test('Playwright matches bare testMatch patterns in subdirectories', t => {
  const root = makeProject(t, {
    'playwright.config.ts': "export default { testDir: 'e2e', testMatch: '*-test.ts' };",
    'e2e/sub/a-test.ts': '',
    'other/sub/a-test.ts': '',
  });
  assert.equal(diagnoseProject(root, [], { runner: 'playwright' }).size.testFiles, 1);
});

test('Playwright doctor resolves the package from a later nested config without overriding explicit selection', t => {
  const root = makeProject(t, {
    'app/playwright.config.ts': 'export default {}',
    'website/playwright.config.ts': 'export default {}',
    'website/node_modules/@playwright/test/package.json': '{"version":"1.65.1"}',
  }, {}, { modules: false });
  const runner = 'playwright';
  const report = diagnoseProject(root, [], { runner });
  assert.equal(report.runner.installed, true);
  assert.equal(report.runner.version, '1.65.1');
  assert.ok(!codes(report).includes('runner-not-installed'));
  assert.equal(diagnoseProject(root, [], { runner, config: 'app/playwright.config.ts' }).runner.installed, false);
});

test('doctor prefers production sources over test-utils even with a matching test', t => {
  const root = makeProject(t, {
    'app/src/test-utils/browser.ts': source,
    'app/src/z.ts': source,
    'test/browser.test.ts': vitestTest,
    ...Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`test/${i}.test.ts`, vitestTest])),
  });
  assert.match(diagnoseProject(root).recommended.command, /app\/src\/z\.ts/);
});

test('Playwright doctor keeps the missing runner warning for a root config', t => {
  const root = makeProject(t, {
    'playwright.config.ts': 'export default {}',
    'website/playwright.config.ts': 'export default {}',
    'website/node_modules/@playwright/test/package.json': '{"version":"1.65.1"}',
  }, {}, { modules: false });
  const report = diagnoseProject(root, [], { runner: 'playwright' });
  assert.equal(report.runner.installed, false);
  assert.ok(codes(report).includes('runner-not-installed'));
});

test('Playwright prefers explicit imports with nested or absent config', t => {
  for (const nested of [true, false]) {
    const root = makeProject(t, {
      'src/age.ts': source,
      ...(nested ? { 'app/playwright.config.ts': "export default { testDir: 'tests', projects: [unknown] }" } : {}),
      'app/tests/age.spec.ts': "import { test } from '@alias/fixtures'",
      'app/e2e/age.spec.ts': "import { test } from '@playwright/test'",
      ...Object.fromEntries(['vitest', 'jest', '@jest/globals', 'node:test'].map((name, i) =>
        [`packages/${i}/age.test.ts`, `import { test } from '${name}'`])),
      ...Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`app/tests/${i}.spec.ts`, ''])),
    });
    const report = diagnoseProject(root, [], { runner: 'playwright' });
    assert.equal(report.size.testFiles, 23);
    assert.match(report.recommended.command, nested ? /app\/tests\/age.spec.ts/ : /app\/e2e\/age.spec.ts/);
  }
});

test('doctor explains snapshot portability and suggests concrete exclusions', t => {
  const root = makeProject(t, {
    'visual.spec.ts': 'expect(page).toHaveScreenshot(); expect(value).toMatchSnapshot();',
    'plain.spec.ts': 'test("ok", () => {});',
    'website/a.ts': 'export const = ;',
    'website/b.ts': 'export const = ;',
  });
  const report = diagnoseProject(root, [], { runner: 'playwright', test: ['visual.spec.ts'] });
  assert.equal(codes(report).filter(code => code === 'playwright-snapshots').length, 1);
  assert.match(report.warnings.find(w => w.code === 'unparsed-files')!.suggestion!, /--exclude website\.$/);
  assert.ok(!codes(diagnoseProject(root, [], { runner: 'playwright', test: ['plain.spec.ts'] })).includes('playwright-snapshots'));
});

test('doctor suggests narrowing e2e tests beside agent warnings', t => {
  const root = makeProject(t, { 'ai.e2e.ts': 'agent.assert("ok");', 'deterministic.e2e.ts': 'test("ok", () => {});' });
  execFileSync('git', ['init', '-q'], { cwd: root });
  writeFileSync(join(root, '.gitignore'), '.e2e/cache/\n');
  const report = diagnoseProject(root, [], { runner: 'e2e' });
  assert.match(report.warnings.find(w => w.code === 'e2e-cache')!.suggestion!, /for example --test deterministic\.e2e\.ts/);
  assert.match(report.warnings.find(w => w.code === 'e2e-agent')!.suggestion!, /for example --test deterministic\.e2e\.ts/);
  const single = diagnoseProject(root, [], { runner: 'e2e', test: ['ai.e2e.ts'] });
  for (const code of ['e2e-cache', 'e2e-agent']) assert.doesNotMatch(single.warnings.find(w => w.code === code)!.suggestion!, /--test/);
});

test('doctor limits parse exclusions to fully scanned broken subtrees', t => {
  for (const [scan, healthy, route] of [
    ['full', 'none', 'dynamic'],
    ['full', 'direct', 'plain'],
    ['partial', 'none', 'plain'],
    ['partial', 'direct', 'dynamic'],
    ['partial', 'nested', 'plain'],
    ['full', 'nested', 'dynamic'],
  ]) {
    const dir = route === 'dynamic' ? 'src/app/[id]' : 'src/plain';
    const files: Record<string, string> = {};
    for (let i = 0; i < (scan === 'full' ? 4 : 24); i++) files[dir + '/' + i + '.ts'] = 'export const = ;';
    if (healthy !== 'none') files[dir + (healthy === 'nested' ? '/sub' : '') + '/ok.ts'] = 'export const ok = 1;';
    const report = diagnoseProject(makeProject(t, files), [], { scanBudgetMs: 0 });
    assert.equal(report.scope.estimated, scan === 'partial');
    const suggestion = report.warnings.find(w => w.code === 'unparsed-files')!.suggestion!;
    if (scan === 'full' && healthy === 'none') assert.ok(suggestion.endsWith('--exclude ' + shellArgument(dir) + '.'), suggestion);
    else assert.equal(suggestion.match(/\.ts/g)?.length, 3, suggestion);
  }
  const report = diagnoseProject(makeProject(t, { 'bad\nfile.ts': 'export const = ;', 'other.ts': 'export const = ;' }), []);
  assert.match(report.warnings.find(w => w.code === 'unparsed-files')!.suggestion!, /use --exclude other\.ts\.$/);
});

test('doctor explains unsupported Jest suites including tsdx', t => {
  const other = diagnoseProject(makeProject(t, {}, { dependencies: { mocha: '*' } }));
  assert.doesNotMatch(renderDoctor(other), /Jest is not supported/);
  for (const manifest of [{ dependencies: { jest: '*', mocha: '*' } }, { dependencies: { jest: '*' } }, { devDependencies: { tsdx: '*' } }, { scripts: { test: 'tsdx test' } }, { scripts: { unit: 'jest' } }]) {
    const report = diagnoseProject(makeProject(t, {}, manifest));
    assert.match(renderDoctor(report), /Jest is not supported.*Vitest.*node:test.*Playwright/);
  }
});

test('doctor prefers ordinary sources and suggests exclusions for generated files and special suites', t => {
  const markers = ['// @ts-nocheck', '// autogenerated', '// AUTO-GENERATED', '// Do not edit', '/* c8 ignore start */', '/* istanbul ignore file */'];
  const files = Object.fromEntries(markers.map((marker, i) => [`a${i}.ts`, `// License\n${marker}\n${source}`]));
  const root = makeProject(t, { ...files, 'a.min.js': 'export const a=x=>x>0;', 'dense.js': 'a();'.repeat(600),
    'a.tst.ts': source, 'a.tst.tsx': source, 'benchmark/a.ts': source, 'benchmarks/b.ts': source,
    'normal.ts': source + 'const note = "// autogenerated";', 'normal.test.ts': "import './normal.ts';", 'a0.test.ts': "import './a0.ts';" }, { scripts: { test: 'node --test' } }, { modules: false });
  const report = diagnoseProject(root);
  assert.match(report.recommended.command, /normal\.ts .*--test normal\.test\.ts/);
  assert.match(report.recommended.reason, /other test files/i);
  const advice = report.warnings.map(w => w.suggestion).join(' ');
  for (const file of [...Object.keys(files), 'a.min.js', 'dense.js', 'a.tst.ts', 'a.tst.tsx', 'benchmark/a.ts', 'benchmarks/b.ts']) assert.ok(advice.includes('--exclude ' + file), advice);
  assert.ok(!advice.includes('--exclude normal.ts'));
  const named = diagnoseProject(root, ['a0.ts']).recommended;
  assert.match(named.command, /a0\.ts/);
  assert.doesNotMatch(named.reason, /other test files/i);
});

test('doctor scopes and limits workspace exclusions and respects named files', t => {
  const generated = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [
    `pkg/g${i}.ts`, '// License\n'.repeat(10) + (i ? '// auto generated\n' : '// @generated\n') + source,
  ]));
  const root = join(makeProject(t, { ...generated, 'pkg/package.json': JSON.stringify(vitestManifest),
    'pkg/tsconfig.json': '{"extends":"../base.json"}', 'pkg/age.ts': source, 'pkg/age.test.ts': vitestTest },
    { workspaces: ['pkg'] }), 'pkg');
  const advice = diagnoseProject(root).warnings.find(w => w.code === 'exclude-candidates')?.suggestion ?? '';
  assert.equal(advice.match(/--exclude pkg\/g/g)?.length, 12, advice);
  assert.match(advice, /\(\+1 more\)/);
  assert.ok(!codes(diagnoseProject(root, ['g0.ts'])).includes('exclude-candidates'));
});

test('doctor warns only for a strict subset of discovered tests', t => {
  const manifest = { scripts: { test: 'node --test' } };
  const root = makeProject(t, { 'age.ts': source, 'generated.min.js': source, 'age.test.ts': "import './age.ts';" }, manifest, { modules: false });
  const single = diagnoseProject(root).recommended;
  assert.match(single.command, /--test age.test.ts/);
  assert.doesNotMatch(single.reason, /other test files/);
  writeFileSync(join(root, 'another.test.ts'), "import './age.ts';");
  assert.match(diagnoseProject(root, [], { test: ['age.test.ts'] }).recommended.reason, /other test files/);
  assert.doesNotMatch(diagnoseProject(root, [], { test: ['age.test.ts', 'another.test.ts'] }).recommended.reason, /other test files/);
  const pinned = diagnoseProject(makeProject(t, { 'age.ts': source, 'test.js': "import 'node:test';", 'test.mjs': "import 'node:test';" }, manifest, { modules: false })).recommended;
  assert.equal(pinned.command.match(/--test /g)?.length, 2);
  assert.doesNotMatch(pinned.reason, /other test files/);
});
