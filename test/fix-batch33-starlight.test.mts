import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { diagnoseProject } from '../src/doctor.mjs';

function fixture(t: TestContext, files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'starlight-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

function random(seed: number) {
  return (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
  };
}

test('Playwright ranks confirmed imports above name-only matches in one directory', t => {
  const root = fixture(t, {
    'playwright.config.ts': 'export default {webServer: {}}',
    'x.ts': 'export const x = a => a > 0', 'x.spec.ts': '',
    'x.test.ts': "import {test} from '@playwright/test'",
    ...Object.fromEntries(Array.from({length: 21}, (_, i) => [i + '.spec.ts', ''])),
  });
  assert.match(diagnoseProject(root).recommended.command, /--test x.test.ts/);
});

test('Playwright keeps literal paths separate from identifiers and ignores computed project names', t => {
  const root = fixture(t, {
    'playwright.config.ts': "const tests = 'missing'; export default {testDir: 'tests', projects: [{name: mobile}], webServer: {}}",
    'playwright.mobile.config.ts': "export default {testDir: 'other', projects: [{name: 'mobile'}]}",
    'tests/x.spec.ts': '', 'other/y.spec.ts': '',
  });
  assert.doesNotMatch(diagnoseProject(root).recommended.command, /--config/);
  assert.match(diagnoseProject(root, [], {project: ['mobile']}).recommended.command, /--config playwright.mobile.config.ts/);
});

test('Playwright next scopes workspace suites only when they have local sources', t => {
  const root = fixture(t, {
    'pnpm-workspace.yaml': '', 'browser/playwright.config.ts': 'export default {webServer: {}}', 'browser/x.spec.ts': '',
  });
  const pkg = join(root, 'browser');
  execFileSync('git', ['init', '-q', pkg]);
  writeFileSync(join(pkg, '.git/HEAD'), execFileSync('git', ['-C', pkg, 'write-tree']));
  assert.match(diagnoseProject(pkg).next!.command, /analyze \. --since HEAD --runner playwright --config browser\//);
  writeFileSync(join(pkg, 'x.ts'), 'export const x = a => a > 0');
  assert.match(diagnoseProject(pkg).next!.command, /analyze \. --since HEAD --runner playwright$/);
});

test('Playwright honors an explicit example before later non-example candidates', t => {
  const root = fixture(t, {
    'playwright.config.ts': "export default {testDir:'tests'}",
    'tests/x.spec.ts': '',
    'examples/playwright.config.ts': 'export default {webServer: {}}', 'examples/y.spec.ts': '',
    'z/playwright.config.ts': 'export default {webServer: {}}', 'z/z.spec.ts': '',
  });
  assert.match(diagnoseProject(root).recommended.command, /--config z/);
  assert.match(diagnoseProject(root, [], {test: ['examples/y.spec.ts']}).recommended.command, /--config examples/);
  writeFileSync(join(root, 'playwright.config.ts'), "export default {testDir:'tests', webServer:{}}");
  assert.doesNotMatch(diagnoseProject(root).recommended.command, /--config/);
});

test('Playwright uses examples when the standard root is empty and honors explicit alternatives', t => {
  const root = fixture(t, {
    'playwright.config.ts': "export default { testDir: 'missing' }",
    'examples/demo/playwright.config.ts': 'export default { webServer: {} }',
    'examples/demo/x.spec.ts': "import {test} from '@playwright/test'",
    'z/playwright.config.ts': 'export default { webServer: {} }', 'z/x.spec.ts': '',
  });
  assert.match(diagnoseProject(root).recommended.command, /--config examples/);
  writeFileSync(join(root, 'playwright.config.ts'), "export default { testDir: 'z' }");
  assert.match(diagnoseProject(root, [], { test: ['z/x.spec.ts'] }).recommended.command, /--config z/);
  assert.doesNotMatch(diagnoseProject(root).recommended.command, /--config examples/);
});

test('Implicit config and automatic Chromium selection follow the selected runner', t => {
  const config = 'playwright.config.ts';
  const root = fixture(t, {
    [config]: "export default { webServer: {}, projects: [{name:'chromium'}, {name:'webkit'}] }",
    'playwright.config.js': 'export default {webServer: {}}',
    'x.spec.ts': '', 'x.ts': 'export const x = a => a > 0',
  });
  const command = (options: Parameters<typeof diagnoseProject>[2]) => diagnoseProject(root, [], options).recommended.command;
  assert.match(command({}), /--project chromium/);
  assert.doesNotMatch(command({ project: ['webkit'] }), /chromium/);
  assert.doesNotMatch(command({ testArguments: ['x.spec.ts'] }), /chromium/);
  assert.doesNotMatch(command({ test: ['x.spec.ts'], testArguments: [] }), /chromium/);
  assert.doesNotMatch(command({ runner: 'vitest', config }), /chromium/);
  assert.match(command({ runner: 'vitest', config }), /--config playwright.config.ts/);
  assert.doesNotMatch(command({ runner: 'vitest' }), /--config/);
  assert.doesNotThrow(() => diagnoseProject(fixture(t, { 'x.spec.ts': '' }), [], { runner: 'playwright' }));
});

test('Playwright recognizes partial source affinity and avoids borrowing sibling tests', t => {
  const root = fixture(t, {
    'a/playwright.config.ts': 'export default {webServer: {}}', 'a/a.spec.ts': '',
    'z/playwright.config.ts': 'export default {webServer: {}}', 'z/z.spec.ts': '',
    'z/z.ts': 'export const z = a => a > 0', 'shared.ts': 'export const f = a => a > 0',
  });
  assert.match(diagnoseProject(root, ['shared.ts', 'z/z.ts'], {runner: 'playwright'}).recommended.command, /--config z/);
  const empty = fixture(t, {
    'playwright.a.config.ts': 'export default factory()', 'playwright.b.config.ts': 'export default {}',
  });
  assert.match(diagnoseProject(empty).recommended.command, /--config playwright.a/);
});

test('Dynamic overrides do not inherit constraints or project names without evidence', t => {
  const root = fixture(t, {
    'playwright.config.ts': "export default {testDir:'missing', projects: [dynamic]}",
    'x.spec.ts': '',
  });
  assert.equal(diagnoseProject(root).size.testFiles, 1);
  writeFileSync(join(root, 'playwright.config.ts'), "export default { testDir:'missing', projects: [{...settings}] }");
  assert.equal(diagnoseProject(root).size.testFiles, 1);
});

test('Workspace E2E keeps its own config and falls back to root Next dependencies', t => {
  for (const field of ['dependencies', 'devDependencies']) {
    const root = fixture(t, {
      'pnpm-workspace.yaml': '', 'pkg/tsconfig.json': '{"extends":"../base.json"}',
      'pkg/e2e.config.ts': 'export default {}', 'pkg/e2e.config.js': 'export default {}',
      'pkg/x.ts': 'export const x = a => a > 0', 'pkg/x.e2e.ts': '',
      'pkg/sub/e2e.config.ts': "export default {app: {command: 'npm run serve'}}",
      'pkg/package.json': JSON.stringify({ [field]: { next: '16' }, scripts: { serve: 'vite preview' } }),
      'pkg/sub/package.json': '{"scripts":{"serve":"vite"}}',
    });
    const pkg = join(root, 'pkg');
    assert.match(diagnoseProject(pkg, [], {runner: 'e2e'}).recommended.command, /--config pkg\/e2e.config.js/);
    const codes = diagnoseProject(pkg, [], {runner: 'e2e', config: 'sub/e2e.config.ts'}).warnings.map(w => w.code);
    assert.ok(codes.includes('next-turbopack'));
    assert.ok(!codes.includes('prebuilt-server'));
  }
});

test('Playwright keeps unknown paths open and distinguishes join from resolve', t => {
  for (const [expression, count] of [
    ["path.join(__dirname, '/tests')", 1],
    ["path.join(__dirname, 'tests/')", 1],
    ["path.join(__dirname, '/tests/')", 1],
    ["path.resolve(__dirname, '/tests')", 0],
    ["path.join('__dirname', 'tests')", 2],
    ["path.join(other, 'tests')", 2],
    ["path.resolve(__dirname, 'tests', dynamic)", 2],
    ["other(__dirname, 'tests')", 2],
    ['path.resolve()', 2],
    ['dynamic', 2],
  ] as const) {
    const root = fixture(t, {
      'playwright.config.ts': `export default { testDir: ${expression} }`,
      'tests/a.spec.ts': '', 'other/b.spec.ts': '',
    });
    assert.equal(diagnoseProject(root).size.testFiles, count, expression);
  }
});

test('Playwright only trusts supported exports and known project filters', t => {
  for (const expression of ['defineConfig({testDir: "a"}, overrides)', 'custom({testDir: "a"})', 'make.defineConfig({testDir: "a"})']) {
    const root = fixture(t, {
      'playwright.config.ts': 'export default ' + expression,
      'a/a.test.ts': '', 'b/b.spec.ts': '',
    });
    assert.equal(diagnoseProject(root).size.testFiles, 2);
  }
  const root = fixture(t, {
    'playwright.config.ts': `export default { webServer: [{command: "vite"}], testIgnore: 'b/ignored.*',
      projects: [{name: 'one', testDir: 'a'}, {name: 'two', testDir: 'b'}] }`,
    'a/a.test.ts': '', 'b/b.spec.ts': '', 'b/ignored.test.ts': '',
    'playwright.mobile.config.ts': "export default { testDir: 'a', projects: [{name: 'one'}, {name: 'mobile'}] }",
  });
  const one = diagnoseProject(root, [], { project: ['two'] });
  assert.equal(one.size.testFiles, 1);
  assert.ok(!one.warnings.some(w => w.code === 'playwright-webserver'));
  assert.equal(diagnoseProject(root, [], { project: ['unknown'] }).size.testFiles, 2);
  assert.match(diagnoseProject(root, [], { project: ['one', 'mobile'] }).recommended.command, /--config playwright.mobile.config.ts/);
});

test('Selected package owns both server scripts and Next diagnostics', t => {
  for (const dependency of ['dependencies', 'devDependencies']) {
    const root = fixture(t, {
      'package.json': '{"dependencies":{"next":"16"},"scripts":{"serve":"vite preview"}}',
      'playwright.config.ts': "export default {testDir: 'unused', webServer: {command: 'npm run serve'}}",
      'pkg/playwright.config.ts': "export default {projects:[{name:'chromium'}, {name:'webkit'}], webServer: {command: 'npm run serve'}}",
      'pkg/a.spec.ts': '', 'pkg/a.ts': 'export const a = x => x > 0',
      'pkg/package.json': '{}',
    });
    const codes = () => diagnoseProject(root).warnings.map(w => w.code);
    assert.ok(!codes().some(code => ['next-turbopack', 'prebuilt-server'].includes(code)));
    assert.match(diagnoseProject(root).recommended.command, /--project chromium/);
    writeFileSync(join(root, 'pkg/package.json'), JSON.stringify({ [dependency]: { next: '16' }, scripts: { serve: 'vite preview' } }));
    assert.ok(codes().includes('next-turbopack'));
    assert.ok(codes().includes('prebuilt-server'));
    writeFileSync(join(root, 'pkg/next.config.js'), "module.exports = {turbopack: {root: '/'}}");
    assert.ok(!codes().includes('next-turbopack'));
  }
});

test('Vitest configuration bindings do not cross files or enter diagnostics', t => {
  const root = fixture(t, {
    'vitest.config.ts': 'const test = { isolate: false }; export default { test: { experimental: { diagnostics: { isolate: false } } } }',
    'vitest.more.config.ts': 'export default { test }',
    'vitest.benchmark.config.ts': 'export default {test: { isolate: false }}',
  });
  const isolation = () => diagnoseProject(root).warnings.some(w => w.code === 'vitest-no-isolate');
  assert.equal(isolation(), false);
  for (const value of ['{isolate: false}', "{poolOptions: {'forks': {isolate: false}}}", '{browser: {isolate: false}}']) {
    writeFileSync(join(root, 'vitest.more.config.ts'), `const opts = ${value}; module.exports = defineConfig({ test: opts as any })`);
    assert.ok(isolation());
  }
});

test('Playwright globs cross hidden worktree ancestors', t => {
  const root = fixture(t, {
    '.worktree/.nested/app/playwright.config.ts': "export default {testDir: 'tests', testMatch: 'tests/*.spec.ts'}",
    '.worktree/.nested/app/tests/a.spec.ts': '', '.worktree/.nested/app/tests/other.test.ts': '',
  });
  assert.equal(diagnoseProject(join(root, '.worktree/.nested/app')).size.testFiles, 1);
});

test('Playwright keeps valid root suites ahead of examples unless explicitly selected', t => {
  const root = fixture(t, {
    'playwright.config.ts': "export default {testDir: 'tests'}",
    'tests/a.spec.ts': '',
    'examples/demo/playwright.config.ts': 'export default {webServer: {}}',
    'examples/demo/main.spec.ts': "import {test} from '@playwright/test'",
  });
  assert.doesNotMatch(diagnoseProject(root).recommended.command, /--config/);
  assert.match(diagnoseProject(root, [], {test: ['./examples/demo/main.spec.ts']}).recommended.command, /--config examples/);
});

test('Playwright treats uncertain settings conservatively', t => {
  for (const expression of [
    "{ testDir: 'other', [key]: value }", "{ ...defaults }", "{ projects: [unknown] }",
    "{ webServer: server }", "{ webServer: 'undefined' }", "{ webServer: [server] }",
  ]) {
    const root = fixture(t, { 'playwright.config.ts': 'export default ' + expression, 'a.spec.ts': '' });
    const report = diagnoseProject(root);
    assert.equal(report.size.testFiles, 1, expression);
    if (!expression.includes('projects')) assert.ok(!report.warnings.some(w => w.code === 'playwright-webserver'), expression);
  }
});

test('Vitest keeps unresolved options open and honors script and setup warnings', t => {
  const root = fixture(t, {
    'vitest.config.ts': 'export default {test: {poolOptions: options, projects: load()}}',
    'vitest.more.config.ts': 'export default {test: {poolOptions: {...defaults, [key]: {}}, globalSetup: "x"}}',
    'package.json': '{"scripts":{"test":"vitest --no-isolate"}}',
  });
  const report = diagnoseProject(root);
  assert.ok(report.warnings.some(w => w.code === 'vitest-no-isolate'));
  assert.ok(report.warnings.some(w => w.code === 'vitest-shared-resources'));
  assert.doesNotMatch(report.recommended.reason, /workspace root/);
});

test('Playwright keeps explicit selection ahead of implicit and managed alternatives', t => {
  const root = fixture(t, {
    'playwright.config.ts': "export default {testDir:'a', projects:[{name:'one'}, {name:'two'}]}",
    'playwright.extra.config.ts': "export default {testDir:'b', projects:[{name:'two'}], webServer:{}}",
    'a/x.spec.ts': '', 'b/y.spec.ts': '', 'a/src/x.ts': 'export const x = a => a > 0',
  });
  for (const options of [{project: ['one']}, {test: ['./a/x.spec.ts']}]) {
    assert.doesNotMatch(diagnoseProject(root, [], options).recommended.command, /--config/);
  }
  const options = { runner: 'node', config: 'playwright.extra.config.ts' };
  assert.doesNotMatch(diagnoseProject(root, [], options).recommended.command, /--config/);
});

test('Playwright avoids widening dynamic paths when local candidates exist', t => {
  const root = fixture(t, {
    'a/playwright.config.ts': "export default {projects: [{testDir: dynamic}, {testDir: 'missing'}]}",
    'a/x.spec.ts': '', 'b/y.spec.ts': '',
  });
  assert.equal(diagnoseProject(root, [], {runner: 'playwright'}).size.testFiles, 1);
  writeFileSync(join(root, 'a/playwright.config.ts'), "export default {projects: [{testDir: dynamic, testMatch:'y.spec.ts'}, {testDir:'missing'}]}");
  assert.equal(diagnoseProject(root, [], {runner: 'playwright'}).size.testFiles, 1);
});

test('Playwright keeps config, test and server warning together and prefers production sources', t => {
  const pick = random(33);
  const pairs = [['__e2e__', false, false], ['e2e', true, true], ['__tests__', true, false],
    ['__tests__', false, true], ['e2e', false, false], ['__e2e__', true, true]] as const;
  for (let i = 0; i < 100; i++) {
    const [helper, server, top] = pairs[i] ?? pairs[pick(pairs.length)];
    const pkg = 'packages/starlight' + pick(1000);
    const dir = pick(2) ? '__e2e__' : 'e2e';
    const config = pkg + '/playwright.config.ts';
    const root = fixture(t, {
      [(top ? '' : 'docs/') + 'playwright.config.ts']: "export default { testMatch: '__a11y__/*.test.ts', webServer: {} }",
      [config]: `export default defineConfig({ testDir: '${dir}', testMatch: ['*.test.ts'], ${server ? 'webServer: {}' : ''} })`,
      [pkg + '/src/basics.ts']: 'export const f = x => x > 0',
      [pkg + '/' + helper + '/test-utils.ts']: 'export const g = x => x > 0',
      [pkg + '/' + dir + '/basics.test.ts']: `import { test } from '@playwright/test'; import '../${helper}/test-utils';`,
      [pkg + '/' + dir + '/wrong.spec.ts']: '',
      ...Object.fromEntries(Array.from({ length: 21 }, (_, j) => [pkg + '/' + dir + '/' + j + '.test.ts', ''])),
    });
    const report = diagnoseProject(root, [], { runner: 'playwright' });
    const command = report.recommended.command;
    assert.ok(command.includes('--config ' + config), command);
    assert.ok(command.includes('--test ' + pkg + '/' + dir + '/basics.test.ts'), command);
    assert.ok(command.includes(' ' + pkg + '/src/basics.ts '), command);
    assert.equal(report.size.testFiles, 22);
    assert.equal(report.warnings.some(w => w.code === 'playwright-webserver'), !server);
    assert.equal(command.endsWith('--list'), !server);
  }
});

test('Vitest reads only direct test options and respects explicit bench config', t => {
  const pick = random(314);
  for (let i = 0; i < 100; i++) {
    const depth = pick(8);
    const nested = 'experimental: { diagnostics: {' + 'nested: {'.repeat(depth) + 'isolate: false, fileParallelism: false' + '}'.repeat(depth + 2);
    const root = fixture(t, {
      'vitest.config.ts': `export default defineConfig({ test: { ${nested}, isolate: true, fileParallelism: true, other: ${pick(1000)} } })`,
      'vitest.bench.config.ts': 'export default defineProject({ test: { "fileParallelism": false, isolate: false } })',
    });
    const codes = (config?: string) => diagnoseProject(root, [], { runner: 'vitest', config }).warnings.map(w => w.code).filter(c => ['vitest-no-isolate', 'vitest-shared-resources'].includes(c));
    assert.deepEqual(codes(), []);
    if (!i) assert.deepEqual(codes('vitest.bench.config.ts'), ['vitest-no-isolate', 'vitest-shared-resources']);
  }
});

test('Playwright applies inherited and overridden patterns within each project directory', t => {
  const root = fixture(t, {
    'playwright.config.ts': `export default {
      testMatch: ['one/**/ok.ts', 'other/*.pw.ts'],
      projects: [{testDir: 'first'}, {testDir: 'second', testMatch: 'case.ts'}]
    }`,
    'first/sub/one/nested/ok.ts': '',
    'first/other/a.pw.ts': '',
    'first/wrong.test.ts': '',
    'second/other/a.pw.ts': '',
    'second/case.ts': '',
    'second/wrong.spec.ts': '',
  });
  const runner = 'playwright';
  const report = diagnoseProject(root, [], { runner });
  assert.equal(report.size.testFiles, 3);
  assert.doesNotMatch(report.recommended.command, /--config/);
  assert.match(report.recommended.command, /--list$/);
  assert.match(report.recommended.reason, /No edit/);
});

test('Playwright selects a managed suite unless the caller selects another suite', t => {
  const browser = "import { test } from '@playwright/test'";
  const root = fixture(t, {
    'playwright.config.ts': "export default { testDir: 'a' }",
    'a/one.spec.ts': browser,
    'b/playwright.config.ts': "export default { webServer: { command: 'vite', url: 'http://localhost' } }",
    'b/two.spec.ts': browser,
    'c/playwright.config.ts': "export default { testDir: '../a', webServer: {} , testMatch: 'none.ts' }",
    'src/one.ts': 'export const f = x => x > 0',
  });
  const runner = 'playwright';
  const auto = diagnoseProject(root, [], { runner });
  assert.match(auto.recommended.command, /--config b\/playwright.config.ts --progress$/);
  assert.deepEqual(auto.runner.configFiles, ['playwright.config.ts', 'b/playwright.config.ts', 'c/playwright.config.ts']);
  const direct = diagnoseProject(root, [], { runner, test: ['a/one.spec.ts'] });
  assert.doesNotMatch(direct.recommended.command, /--config/);
  assert.match(direct.recommended.command, /--test a\/one.spec.ts --list$/);
  const explicit = diagnoseProject(root, [], { runner, config: 'playwright.config.ts' });
  assert.match(explicit.recommended.command, /--config playwright.config.ts --list$/);
  assert.match(explicit.recommended.reason, /webServer/);
});

test('Playwright selects all explicitly requested tests in one config', t => {
  const root = fixture(t, {
    'playwright.config.ts': "export default { testDir: 'a', webServer: {} }",
    'playwright.both.config.ts': "export default { testMatch: '**/*.spec.ts' }",
    'a/one.spec.ts': '',
    'b/two.spec.ts': '',
    'src/x.ts': 'export const f = x => x > 0',
  });
  const report = diagnoseProject(root, [], { runner: 'playwright', test: ['a/one.spec.ts', 'b/two.spec.ts'] });
  assert.match(report.recommended.command, /--config playwright.both.config.ts --test a\/one.spec.ts --test b\/two.spec.ts --list$/);
});

test('Playwright handles unknown project overrides without applying an unrelated literal pattern', t => {
  for (const projects of ["[{ ...shared, testDir: 'cases' }]", "[{ testMatch: ['*.custom.ts', /foo/] }]", 'getProjects()']) {
    const root = fixture(t, {
      'playwright.config.ts': `export default { testMatch: 'none.ts', projects: ${projects} }`,
      'cases/foo.test.ts': '',
    });
    assert.equal(diagnoseProject(root, [], { runner: 'playwright' }).size.testFiles, 1);
  }
});

test('Vitest ignores non-object test fields and recognizes quoted keys and globalSetup', t => {
  const root = fixture(t, {
    'vitest.config.ts': `export default defineConfig({ test: { projects: [
      { test: shared }, { 'test': { ...defaults, 'isolate': false, globalSetup: './setup' } }
    ] } })`,
  });
  const codes = diagnoseProject(root).warnings.map(w => w.code);
  assert.ok(codes.includes('vitest-no-isolate'));
  assert.ok(codes.includes('vitest-shared-resources'));
});

test('Playwright prefers confirmed imports, then managed servers and standard configs', t => {
  const browser = "import { test } from '@playwright/test'";
  for (const first of ["import { it } from 'vitest'; import './util'", '', browser]) {
    const root = fixture(t, {
      'a/playwright.ci.config.ts': 'export default { webServer: {} }',
      'a/a.test.ts': first,
      'b/playwright.config.ts': 'export default { webServer: {} }',
      'b/b.test.ts': browser,
    });
    assert.match(diagnoseProject(root, [], { runner: 'playwright' }).recommended.command, /--config b\/playwright.config.ts/);
  }
});

test('Playwright ranks confirmed tests above unrelated and unconfirmed suites', t => {
  const runner = 'playwright';
  for (const [other, actual] of [
    ["import { test } from 'vitest'", ''],
    ['', "import { test } from '@playwright/test'"],
  ]) {
    const root = fixture(t, {
      'a/playwright.config.ts': 'export default { webServer: {} }',
      'a/a.test.ts': other,
      'b/playwright.config.ts': 'export default {}',
      'b/b.test.ts': actual,
    });
    const auto = diagnoseProject(root, [], { runner });
    assert.match(auto.recommended.command, /--config b\/playwright.config.ts/);
    assert.equal(auto.size.testFiles, 1);
    const implicit = diagnoseProject(root, [], { runner, config: 'b/playwright.config.ts', configFromProject: true });
    assert.doesNotMatch(implicit.recommended.command, /--config/);
  }
});

test('Dynamic Playwright directories stay within the nested package during discovery', t => {
  const root = fixture(t, {
    'a/playwright.config.ts': 'export default { testDir: chooseDir(), webServer: {} }',
    'b/playwright.config.ts': 'export default {}',
    'b/b.test.ts': "import { test } from '@playwright/test'",
  });
  const report = diagnoseProject(root, [], { runner: 'playwright' });
  assert.match(report.recommended.command, /--config b\/playwright.config.ts/);
});

test('Playwright matches absolute paths and keeps literal entries beside regexes', t => {
  for (const dir of ["path.join(__dirname, 'tests')", "path.resolve(__dirname, 'tests')", "'tests' as const"]) {
    const root = fixture(t, {
      'playwright.config.ts': `export default defineConfig(({ testDir: ${dir},
        testMatch: ['./TESTS/*.pw.ts', /smoke/], testIgnore: ['tests/drop.*', /unknown/]
      } satisfies Config) as any)`,
      'tests/ok.pw.ts': '', 'tests/drop.spec.ts': '', 'tests/fallback.test.ts': '', 'tests/no.ts': '', 'other/no.spec.ts': '',
    });
    assert.equal(diagnoseProject(root).size.testFiles, 2);
  }
});

test('Playwright widens unresolved directories when necessary', t => {
  for (const expression of ['createConfig({})', '{ testDir: choose() }']) {
    const config = 'a/playwright.config.ts';
    const root = fixture(t, { [config]: 'export default ' + expression, 'other/a.spec.ts': '' });
    assert.equal(diagnoseProject(root, [], { runner: 'playwright' }).size.testFiles, 1);
    writeFileSync(join(root, 'a/local.spec.ts'), '');
    assert.equal(diagnoseProject(root, [], { runner: 'playwright', config }).size.testFiles, 2);
  }
});

test('Concrete project directories promote previously uncertain matches', t => {
  const root = fixture(t, {
    'playwright.config.ts': "export default { projects: [{testDir: dynamic}, {testDir: 'z'}], webServer: {} }",
    'a.ts': 'export const a = x => x > 0', 'z.ts': 'export const z = x => x > 0',
    'z/z.spec.ts': '', ...Object.fromEntries(Array.from({ length: 21 }, (_, i) => ['a/' + (i || 'a') + '.spec.ts', ''])),
  });
  assert.match(diagnoseProject(root).recommended.command, /--test z\/z.spec.ts/);
});

test('Playwright selects the requested root config and isolates server diagnostics', t => {
  const root = fixture(t, {
    'playwright.config.ts': "export default { testDir: 'a', webServer: {command: 'vite preview'} }",
    'playwright.config.js': "export default { testDir: 'b', projects: [{ name: 'mobile' }], webServer: {} }",
    'a/a.spec.ts': '', 'b/b.spec.ts': '', 'src/x.ts': 'export const x = a => a > 0',
  });
  for (const options of [{ project: ['mobile'] }, { test: ['./b/b.spec.ts'] }]) {
    const report = diagnoseProject(root, [], options);
    assert.match(report.recommended.command, /--config playwright.config.js/);
    assert.ok(!report.warnings.some(w => w.code === 'prebuilt-server'));
  }
  assert.doesNotMatch(diagnoseProject(root).recommended.command, /--config/);
});

test('Playwright ranks source packages and keeps examples below a usable root suite', t => {
  const pick = random(412);
  for (let i = 0; i < 12; i++) {
    const pkg = 'packages/z' + pick(999);
    const config = pkg + '/playwright.config.ts';
    const source = pkg + '/src/x.ts';
    const root = fixture(t, {
      'packages/a/playwright.config.ts': 'export default {webServer: {}}', 'packages/a/a.spec.ts': '',
      [config]: 'export default {webServer: {}}', [pkg + '/x.spec.ts']: '', [source]: 'export const x = a => a > 0',
      [pkg + '/package.json']: '{}',
    });
    assert.ok(diagnoseProject(root, [source], { runner: 'playwright' }).recommended.command.includes('--config ' + config));
    writeFileSync(join(root, 'playwright.config.ts'), "export default {testDir: 'packages/a'}");
    mkdirSync(join(root, 'examples'));
    writeFileSync(join(root, 'examples/playwright.config.ts'), 'export default {webServer: {}}');
    writeFileSync(join(root, 'examples/x.spec.ts'), "import {test} from '@playwright/test'");
    assert.doesNotMatch(diagnoseProject(root).recommended.command, /examples/);
  }
});

test('Statically empty servers suppress next and preserve workspace guidance', t => {
  const root = fixture(t, {
    'pnpm-workspace.yaml': '', 'pkg/tsconfig.json': '{"extends":"../base.json"}',
    'pkg/x.spec.ts': '', 'pkg/x.ts': 'export const x = a => a > 0',
  });
  const pkg = join(root, 'pkg');
  execFileSync('git', ['init', '-q', pkg]);
  const head = execFileSync('git', ['-C', pkg, 'write-tree']);
  writeFileSync(join(pkg, '.git/HEAD'), head);
  assert.equal(diagnoseProject(pkg).next, undefined);
  assert.doesNotMatch(diagnoseProject(pkg, [], {runner: 'vitest'}).next!.command, /--runner/);
  writeFileSync(join(pkg, 'package.json'), '{"devDependencies":{"jest":"*"}}');
  assert.equal(diagnoseProject(pkg, [], {runner: 'node'}).next, undefined);
  for (const value of ['{}', '[]', 'null', 'undefined']) {
    writeFileSync(join(pkg, 'playwright.config.ts'), `export default {webServer: ${value}}`);
    const report = diagnoseProject(pkg);
    if (value === '{}') {
      assert.match(report.next!.command, /analyze . pkg --since HEAD --runner playwright --config pkg\/playwright.config.ts/);
      continue;
    }
    assert.equal(report.next, undefined);
    assert.ok(report.warnings.some(w => w.code === 'playwright-webserver'));
    assert.match(report.recommended.command, /--list$/);
    assert.match(report.recommended.reason, /Run from the workspace root.*webServer/);
  }
});

test('Vitest resolves wrapped and referenced test objects only in supported scopes', t => {
  for (const wrapper of ['as', 'satisfies', 'const']) {
    for (const scope of ['direct', 'pool', 'browser', 'diagnostic']) {
      for (const flag of [true, false]) {
        const fields = `isolate: ${flag}, fileParallelism: ${flag}`;
        const body = scope === 'direct' ? fields : scope === 'pool' ? `poolOptions: { threads: { ${fields} } }`
          : scope === 'browser' ? `browser: { ${fields} }` : `experimental: { diagnostics: { test: { ${fields} } } }`;
        const options = wrapper === 'const' ? 'test' : `test: ({ ${body} } ${wrapper} any)`;
        const root = fixture(t, {
          'vitest.config.ts': 'const test = {isolate: false}; export default { test: {} }',
          'vitest.other.config.ts': `const test = { ${body} }; export default {test: {projects: [{${options}}]}}`,
          'vitest.benchmark.config.ts': 'export default {test: {isolate: false, fileParallelism: false}}',
        });
        const report = diagnoseProject(root);
        assert.equal(report.warnings.some(w => w.code === 'vitest-no-isolate'), !flag && scope !== 'diagnostic');
        assert.equal(report.warnings.some(w => w.code === 'vitest-shared-resources'), !flag && scope === 'direct');
      }
    }
  }
});

test('Playwright server diagnostics use the nearest package above the config', t => {
  const root = fixture(t, {
    'package.json': '{"dependencies":{"next":"16"},"scripts":{"serve":"next start"}}',
    'pkg/e2e/playwright.config.ts': "export default {webServer:{command:'npm run serve'}}",
    'pkg/e2e/a.spec.ts': '',
  });
  const codes = () => diagnoseProject(root).warnings.map(w => w.code).filter(code => ['next-turbopack', 'prebuilt-server'].includes(code));
  assert.deepEqual(codes(), ['next-turbopack', 'prebuilt-server']);
  writeFileSync(join(root, 'next.config.js'), "module.exports = {turbopack:{root:'/'}}");
  assert.deepEqual(codes(), ['prebuilt-server']);
  writeFileSync(join(root, 'pkg/package.json'), '{}');
  assert.deepEqual(codes(), []);
});

test('Vitest inspects only active test options across config forms', t => {
  const root = fixture(t, {'vitest.config.ts': ''});
  for (const form of ['mergeConfig(CONFIG, {})', 'mergeConfig({}, CONFIG)', 'defineConfig(() => (CONFIG))',
    'defineConfig(({mode}) => { return CONFIG })', 'async () => (CONFIG)', 'defineWorkspace([CONFIG])', '[CONFIG]',
    '{test:{projects:[defineProject(CONFIG)]}}']) {
    for (const [fields, expected] of [
      ['isolate:false', ['vitest-no-isolate']], ['fileParallelism:false', ['vitest-shared-resources']],
      ["globalSetup:'./setup'", ['vitest-shared-resources']],
      ["experimental:{diagnostics:{isolate:false,fileParallelism:false,globalSetup:'./setup'}}", []],
    ] as const) {
      const config = form.replace('CONFIG', '{test:{' + fields + '}}');
      writeFileSync(join(root, 'vitest.config.ts'), 'export default ' + config);
      const codes = diagnoseProject(root).warnings.map(w => w.code);
      assert.deepEqual(codes.filter(c => ['vitest-no-isolate', 'vitest-shared-resources'].includes(c)), expected, config);
    }
  }
});

test('Playwright matches project filters and requires a single compatible config', t => {
  const root = fixture(t, {
    'playwright.config.ts': "export default {projects:[{name:'webkit', testDir:'a'}],webServer:{}}",
    'playwright.fire.config.ts': "const p = {name:'firefox',testDir:'b',use:{channel:process.env.CI?'a':'b'}}; export default {projects:[p],webServer:{}}",
    'a/a.spec.ts': '', 'b/b.spec.ts': '', 'x.ts': 'export const x = a => a > 0',
  });
  for (const name of ['FIREFOX', 'fire*']) {
    const report = diagnoseProject(root, [], {project:[name]});
    assert.match(report.recommended.command, /--config playwright.fire.config.ts/);
    assert.ok(report.warnings.some(w => w.code === 'playwright-ci-channel'));
  }
  for (const options of [{project:['firefox'], test:['a/a.spec.ts']}, {test:['a/a.spec.ts', 'b/b.spec.ts']}]) {
    const report = diagnoseProject(root, [], options);
    assert.match(report.recommended.command, /--list$/);
    assert.ok(report.warnings.some(w => w.code === 'playwright-selection-mismatch'));
    assert.equal(report.next, undefined);
  }
});

test('R3 review: default testMatch rejects helpers, mixed wildcards keep valid selection, mergeConfig overrides and default function declarations work', t => {
  const pwRoot = fixture(t, {
    'playwright.config.ts': "export default {projects:[{name:'firefox', testDir:'tests'}], webServer:{}}",
    'tests/a.spec.ts': "import { test } from '@playwright/test'",
    'tests/helper.ts': 'export const h = 1;',
    'src/x.ts': 'export const x = (a: number) => a > 0;',
  });
  // Valid selection with exact + unmatched wildcard still recommends execution.
  const mixedOk = diagnoseProject(pwRoot, [], { runner: 'playwright', project: ['FIREFOX', 'nomatch*'], test: ['tests/a.spec.ts'] });
  assert.doesNotMatch(mixedOk.recommended.command, /--list$/);
  assert.ok(!mixedOk.warnings.some(w => w.code === 'playwright-selection-mismatch'));

  // Helper file does not satisfy default testMatch -> selection mismatch.
  const helperBad = diagnoseProject(pwRoot, [], { runner: 'playwright', project: ['fire*'], test: ['tests/helper.ts'] });
  assert.match(helperBad.recommended.command, /--list$/);
  assert.ok(helperBad.warnings.some(w => w.code === 'playwright-selection-mismatch'));

  // Vitest mergeConfig override (false -> true) suppresses warnings, and export default function is inspected.
  const vitestRoot = fixture(t, { 'a.test.ts': '', 'src/a.ts': 'export const a = 1;' });
  writeFileSync(join(vitestRoot, 'vitest.config.ts'),
    'export default mergeConfig({ test: { isolate: false, fileParallelism: false } }, { test: { isolate: true, fileParallelism: true } });');
  const overridden = diagnoseProject(vitestRoot, [], { runner: 'vitest' }).warnings.map(w => w.code);
  assert.deepEqual(overridden.filter(c => ['vitest-no-isolate', 'vitest-shared-resources'].includes(c)), []);

  writeFileSync(join(vitestRoot, 'vitest.config.ts'),
    "export default function config() { return { test: { isolate: false, globalSetup: './setup' } }; }");
  const fnDecl = diagnoseProject(vitestRoot, [], { runner: 'vitest' }).warnings.map(w => w.code);
  assert.deepEqual(fnDecl.filter(c => ['vitest-no-isolate', 'vitest-shared-resources'].includes(c)), ['vitest-no-isolate', 'vitest-shared-resources']);
});
