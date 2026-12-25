import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { verdict } from '../src/analysis.mjs';
import { renderMarkdown, renderText } from '../src/cli-output.mjs';
import { describeCiWebServerDifference, warnCiDependentWebServer } from '../src/playwright-config.mjs';
import { expectTimeoutCapMs, isExpectWait, isMaxFailuresNotice } from '../src/playwright-plan.mjs';
import { analyzeOperators } from '../src/operator-analysis.mjs';
import { readProcProcessTable, serverRuntimeFallback, buildPlaywrightTestArgs, classifyPlaywright, createPlaywrightConfigWrapper, playwrightCollectionReason, runPlaywright, summarizePlaywrightSession } from '../src/playwright.mjs';
import { withCopy } from '../src/vitest.mjs';

async function project(files: Record<string, string>, action: (root: string) => unknown) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-pw-quick-')));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    await action(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function withEnvironment(values: Record<string, string | undefined>, action: () => unknown) {
  const before = Object.keys(values).map(name => [name, process.env[name]] as const);
  const apply = (entries: Iterable<readonly [string, string | undefined]>) => {
    for (const [name, value] of entries) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  apply(Object.entries(values));
  try {
    await action();
  } finally {
    apply(before);
  }
}

test('source-rewrite runs never retry, and only a run with an edit stops at its first failure', () => {
  const args = (bail?: boolean) => buildPlaywrightTestArgs({ wrapper: 'w.mts', outputDir: 'out', filters: ['a'], ...(bail === undefined ? {} : { bail }) });
  assert.ok(args().includes('--retries=0'));
  assert.ok(!args().some(arg => arg.startsWith('--max-failures')));
  assert.ok(!args(false).some(arg => arg.startsWith('--max-failures')));
  assert.deepEqual(args(true).filter(arg => /^--(retries|max-failures)/.test(arg)), ['--retries=0', '--max-failures=1']);
});

test('a run that --max-failures ended is a kill, not a runner error', () => {
  const report = (statuses: string[], errors: string[] = []) => ({
    config: { rootDir: '/w', projects: [{ name: 'chromium', metadata: { tmtBrowser: 'chromium' } }] },
    errors: errors.map(message => ({ message })),
    suites: [{ specs: statuses.map((status, index) => ({
      id: `t${index}`, file: 'a.spec.ts', title: `t${index}`,
      tests: [{ projectName: 'chromium', status: { passed: 'expected', failed: 'unexpected', skipped: 'skipped' }[status]!, results: status === 'skipped' ? [] : [{ status }] }],
    })) }],
  });
  const notice = 'Testing stopped early after 1 maximum allowed failures.';
  const baseline = classifyPlaywright(report(['passed', 'passed', 'passed']) as any, 0);
  assert.equal('bailed' in baseline, false);
  const stopped = classifyPlaywright(report(['passed', 'failed', 'skipped'], [notice]) as any, 1);
  assert.deepEqual([stopped.status, stopped.bailed, stopped.errors], ['failed', true, []]);
  assert.equal(verdict(stopped as any, baseline as any), 'killed');
  // A test skipped without the notice is a different inventory, and any other error still counts.
  assert.equal(verdict(classifyPlaywright(report(['passed', 'failed', 'skipped']) as any, 1) as any, baseline as any), 'unstable');
  assert.equal(classifyPlaywright(report(['passed', 'failed', 'skipped'], [notice, 'boom']) as any, 1).status, 'error');
});

test('only the exact --max-failures message is taken for its notice', () => {
  for (const [message, expected] of [
    ['Testing stopped early after 1 maximum allowed failures.', true],
    ['\nTesting stopped early after 10 maximum allowed failures.\n', true],
    ['Error: Testing stopped early after 1 maximum allowed failures.', false],
    ['Testing stopped early after 1 maximum allowed failures. boom', false],
    [undefined, false],
  ] as const) assert.equal(isMaxFailuresNotice(message as any), expected, String(message));
});

test('the expect limit is three times the longest baseline wait and at least a second', () => {
  assert.equal(expectTimeoutCapMs(undefined), undefined);
  assert.deepEqual([0, 333, 334, 400.1, 400.5, 5_000].map(expectTimeoutCapMs), [1_000, 1_000, 1_002, 1_201, 1_202, 15_000]);
  assert.equal(isExpectWait({ category: 'expect', title: 'Expect "toBeVisible"', duration: 3 }), true);
  assert.equal(isExpectWait({ category: 'expect', title: 'Expect "poll toBe"', duration: 0 }), true);
  assert.equal(isExpectWait({ category: 'expect', title: 'the page shows toPass', duration: 3 }), true);
  assert.equal(isExpectWait({ category: 'expect', title: 'retry: expect.toPass', duration: 3 }), true);
  assert.equal(isExpectWait({ category: 'expect', title: 'expect.toPassQuickly', duration: 3 }), true);
  for (const step of [
    undefined,
    { category: 'pw:api', title: 'Click', duration: 3 },
    { category: 'expect', title: 'Expect "toBeVisible"' },
    { category: 'expect', title: 'Expect "toPass"', duration: 3 },
    { category: 'expect', title: 'Expect "soft not toPass"', duration: 3 },
    { category: 'expect', title: 'expect.soft.toPass', duration: 3 },
    { category: 'expect', title: 'expect.soft.not.toPass', duration: 3 },
  ]) assert.equal(isExpectWait(step), false, JSON.stringify(step));
});

test('the wrapped configuration shortens waits and drops artifacts only while a warm run asks for it', () => project({
  'package.json': '{"type":"module"}',
  'playwright.config.ts': `export default {
    expect: { timeout: 8000, toHaveScreenshot: { maxDiffPixels: 3 } },
    use: { trace: 'on', video: { mode: 'on' }, screenshot: 'on', locale: 'ja' },
    webServer: { command: 'node s.mjs', url: 'http://127.0.0.1:4599' },
    projects: [
      { name: 'inherits' },
      { name: 'own', expect: { timeout: 700 }, use: { video: 'on', colorScheme: 'dark' } },
      { name: 'unlimited', expect: { timeout: 0 } },
      { name: 'default', expect: {} },
    ],
  };`,
}, async root => {
  await withEnvironment({ TMT_WORKSPACE: root, TMT_ORIGINAL: undefined, TMT_PW_ARTIFACTS_OFF: undefined, TMT_PW_EXPECT_TIMEOUT_CAP_MS: undefined }, async () => {
    const { default: config } = await import(pathToFileURL(createPlaywrightConfigWrapper(root)).href);
    const limits = () => [config.expect.timeout, ...config.projects.map((p: any) => p.expect?.timeout)];
    const plain = () => {
      assert.deepEqual(limits(), [8_000, undefined, 700, 0, undefined]);
      assert.deepEqual(config.use, { trace: 'on', video: { mode: 'on' }, screenshot: 'on', locale: 'ja' });
      assert.deepEqual(config.projects.map((p: any) => p.use), [undefined, { video: 'on', colorScheme: 'dark' }, undefined, undefined]);
    };
    plain();
    await withEnvironment({ TMT_PW_EXPECT_TIMEOUT_CAP_MS: '1200', TMT_PW_ARTIFACTS_OFF: '1' }, () => {
      // Never above the project's own limit; no limit and the default of five seconds are both capped.
      assert.deepEqual(limits(), [1_200, undefined, 700, 1_200, 1_200]);
      assert.deepEqual(config.expect.toHaveScreenshot, { maxDiffPixels: 3 });
      const off = { trace: 'off', video: 'off', screenshot: 'off' };
      assert.deepEqual(config.use, { ...off, locale: 'ja' });
      assert.deepEqual(config.projects[1].use, { ...off, colorScheme: 'dark' });
    });
    await withEnvironment({ TMT_PW_EXPECT_TIMEOUT_CAP_MS: '20000' }, () => assert.equal(config.expect.timeout, 8_000));
    plain();
  });
}));

test('webServer differences between a run with CI and one without are described without values that may be secret', () => {
  const server = { command: 'vite dev', url: 'http://localhost:5173', reuseExistingServer: true, timeout: 1, env: { CI: '', KEY: 'a' } };
  assert.equal(describeCiWebServerDifference([{ ...server, reuseExistingServer: false, timeout: 2, env: { CI: 'true', KEY: 'a' } }], [server]), null);
  assert.equal(describeCiWebServerDifference([], []), null);
  assert.equal(describeCiWebServerDifference([server], []), 'it has 1 webServer entries with CI and 0 without');
  const changed = describeCiWebServerDifference(
    [{ ...server, command: 'TOKEN=hunter2 NAME="two words" vite preview --token s3cret', url: 'https://user:pw@example.test/', port: 4173, env: { KEY: 'hunter3' } }], [server])!;
  assert.match(changed, /webServer\.command differs with and without CI/);
  assert.match(changed, /webServer\.url differs with and without CI/);
  assert.match(changed, /webServer\.port is 4173 with CI and not set without/);
  assert.match(changed, /webServer\.env differs in KEY/);
  assert.doesNotMatch(changed, /hunter|two words|s3cret|user:pw/);
  assert.match(describeCiWebServerDifference([server, { command: 'a' }], [server, { command: 'b' }])!, /webServer\[1\]\.command/);
  assert.equal(describeCiWebServerDifference(
    [{ command: "KEY='hunter two' a", url: 'http://localhost:1', cwd: 'dist', env: { B: '1', A: '1' } }], [{ command: 'a', url: 'http://localhost:2' }]),
  'webServer.command differs with and without CI; webServer.url differs with and without CI; ' +
    'webServer.cwd differs with and without CI; webServer.env differs in A, B');
  assert.ok(describeCiWebServerDifference([{ command: 'x'.repeat(5_000) }], [{ command: 'a' }])!.length < 400, 'a long command is cut');
  assert.equal(isMaxFailuresNotice('\u001b[31mTesting stopped early after 1 maximum allowed failures.\u001b[39m'), true);
});

const configFor = (server: string) => ({
  'package.json': '{"type":"module"}',
  'playwright.config.ts': `import { defineConfig } from '@playwright/test';\nexport default defineConfig({ webServer: ${server} });\n`,
});
async function ciWarnings(server: string, times = 1, { files = configFor(server) as Record<string, string>, configs = [undefined] as Array<string | undefined> } = {}) {
  const warnings: string[] = [];
  await project(files, async root => {
    symlinkSync(resolve('node_modules'), join(root, 'node_modules'), 'dir');
    const temp = join(root, 'temp');
    mkdirSync(temp);
    for (let i = 0; i < times; i++) {
      for (const config of configs) await warnCiDependentWebServer(root, temp, { config, original: root, onWarning: message => { warnings.push(message); } });
    }
  });
  return warnings;
}

test('a webServer that depends on CI is announced once before the run', async () => {
  const [changing, fixed] = await Promise.all([
    ciWarnings("{ command: process.env.CI ? 'vite preview' : 'vite dev', url: 'http://localhost:4173', reuseExistingServer: !process.env.CI }", 2),
    ciWarnings("{ command: 'vite dev', url: 'http://localhost:4173', reuseExistingServer: !process.env.CI, timeout: process.env.CI ? 2 : 1 }"),
  ]);
  assert.equal(changing.length, 1);
  assert.match(changing[0], /^Warning: playwright\.config\.ts starts a different webServer when CI is set, and tmt always sets CI=true: webServer\.command differs with and without CI\./);
  assert.match(changing[0], /--config/);
  assert.deepEqual(fixed, []);
});

test('a configuration that does not load gives no CI warning', async () => {
  // Also when it loads only with CI, or only without: there is nothing to compare.
  const all = await Promise.all([
    ciWarnings('(() => { throw new Error("no") })()'),
    ciWarnings("(() => { if (!process.env.CI) throw new Error('no'); return { command: 'a', port: 1 }; })()"),
    ciWarnings("(() => { if (process.env.CI) throw new Error('no'); return { command: 'a', port: 1 }; })()"),
    ciWarnings('', 1, { files: { 'package.json': '{}' } }),
  ]);
  assert.deepEqual(all, [[], [], [], []]);
});

test('the CI check reads the configuration that --config names, and each configuration on its own', async () => {
  const files = { ...configFor("{ command: 'fixed', port: 1 }"), 'other.config.ts': configFor("{ command: process.env.CI ? 'a' : 'b', port: 1 }")['playwright.config.ts'] };
  const warnings = await ciWarnings('', 1, { files, configs: [undefined, 'other.config.ts'] });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^Warning: other\.config\.ts starts/);
});

const cacheState = (directory: string) => readdirSync(directory, { recursive: true }).map(String).sort()
  .map(path => { const st = statSync(join(directory, path)); return [path, st.mtimeMs, st.isFile() ? readFileSync(join(directory, path), 'utf8') : null]; });

for (const [place, cache] of [
  ['project', 'node_modules/.slidev'],
  ['project', 'node_modules/.vite'],
  ['project', 'node_modules/.cache'],
  ['project', 'node_modules/.pnpm-task-run-state-v1'],
  ['workspace package', 'packages/app/node_modules/.vite'],
  ['workspace package', 'packages/app/node_modules/.pnpm-task-run-state-v1'],
]) {
  test(`a copy has its own empty ${cache} (${place})`, () => project({
    'package.json': '{}',
    'node_modules/dep/index.js': 'module.exports = 1;',
    [`${cache}/deps/react.js`]: 'prebundled',
    [`${cache}/deps/_metadata.json`]: '{"hash":"original"}',
  }, root => {
    const original = join(root, cache);
    utimesSync(join(original, 'deps/react.js'), 1_000, 1_000);
    const before = cacheState(original);
    const beforeDirectory = statSync(original).mtimeMs;
    withCopy(root, workspace => {
      const own = join(workspace, cache);
      assert.equal(lstatSync(own).isDirectory(), true);
      assert.deepEqual(readdirSync(own), []);
      assert.equal(readFileSync(join(workspace, 'node_modules/dep/index.js'), 'utf8'), 'module.exports = 1;');
      // What Vite does when the hash of the root differs: drop the directory and write its own.
      rmSync(join(own, 'deps'), { recursive: true, force: true });
      mkdirSync(join(own, 'deps'), { recursive: true });
      writeFileSync(join(own, 'deps/_metadata.json'), '{"hash":"copy"}');
    });
    assert.deepEqual(cacheState(original), before);
    assert.equal(statSync(original).mtimeMs, beforeDirectory);
  }));
}

test('tool caches are private while runtime directories and metadata stay linked', () => {
  const caches = ['.vite-temp', '.nuxt', '.docusaurus', '.turbo', '.parcel-cache', '.vitest', '.rspack',
    '.rsbuild', '.rollup.cache', '.swc', '.esbuild', '.next'];
  const dirs = ['.pnpm', '.pnpm-store', '.yarn', '.prisma'];
  const files = ['.modules.yaml', '.package-lock.json', '.yarn-integrity', '.astro'];
  return project({
    'package.json': '{}',
    ...Object.fromEntries([...caches, ...dirs].map(name => [`node_modules/${name}/data`, 'original'])),
    ...Object.fromEntries(files.map(name => [`node_modules/${name}`, 'original'])),
  }, root => withCopy(root, workspace => {
    for (const name of caches) {
      const path = join(workspace, 'node_modules', name);
      assert.ok(lstatSync(path).isDirectory(), name);
      assert.deepEqual(readdirSync(path), []);
    }
    for (const name of [...dirs, ...files]) {
      const path = join(workspace, 'node_modules', name);
      assert.ok(lstatSync(path).isSymbolicLink(), name);
      assert.equal(realpathSync(path), realpathSync(join(root, 'node_modules', name)));
    }
  }));
});

test('a cache hoisted above the project is not shared with the copy either', () => project({
  'node_modules/.vite/deps/react.js': 'prebundled',
  'node_modules/.astro/data': 'original',
  'node_modules/.bin/hoisted': 'shim',
  'node_modules/.pnpm-task-run-state-v1/state': 'original',
  'node_modules/dep/index.js': '',
  'app/package.json': '{}',
}, root => withCopy(join(root, 'app'), workspace => {
  assert.ok(lstatSync(join(workspace, 'node_modules/.bin')).isDirectory());
  assert.ok(lstatSync(join(workspace, 'node_modules/.bin/hoisted')).isFile());
  assert.ok(lstatSync(join(workspace, 'node_modules/.astro')).isDirectory());
  assert.deepEqual(readdirSync(join(workspace, 'node_modules/.astro')), []);
  assert.deepEqual(readdirSync(join(workspace, 'node_modules/.vite')), []);
  const state = join(workspace, 'node_modules/.pnpm-task-run-state-v1');
  assert.ok(lstatSync(state).isDirectory());
  assert.deepEqual(readdirSync(state), []);
  assert.equal(existsSync(join(workspace, 'node_modules/dep/index.js')), true);
})));

const location = { file: 'src/a.ts', line: 1, column: 1, start: 0, end: 1 };
const pullRequestReport = (extra = {}) => ({
  schemaVersion: 1, runner: 'playwright', evaluation: 'evaluated', baseline: { status: 'passed', tests: 2 }, diagnostics: [],
  mutants: [
    { id: 'a', site: 'a', rule: 'r/v1', location, status: 'survived', warmServer: true },
    { id: 'b', site: 'b', rule: 'r/v1', location, status: 'killed', warmServer: true },
  ],
  trials: { workers: 1, inWorker: 2, isolated: 3, fallbackReasons: { 'server-static': 1, 'control-differs': 2 } },
  ...extra,
});

test('text and Markdown both say which results are not confirmed and why the session was left', () => {
  const report = pullRequestReport({ sessionFallbackReason: 'missing-test-records', sourceApplication: 'unconfirmed' });
  for (const output of [renderText(report as any), renderMarkdown(report as any), renderMarkdown(report as any, { summaryOnly: true })]) {
    assert.match(output, /1 survivor was decided on a warm webServer.*--verify-trials 1/);
    assert.match(output, /Isolated fallback \(3 edits\): 2 control-differs, 1 server-static\./);
    assert.match(output, /Session fallback: some tests left no coverage record \(missing-test-records\)\./);
    assert.match(output, /no runtime switch observations were recorded and source-rewrite edits may not have reached the app/i);
  }
  assert.match(renderText(pullRequestReport({ sessionFallbackReason: 'something-new' }) as any), /Session fallback: something-new\./);
});

test('Markdown stays free of these notes when there is nothing to report, and for a listing', () => {
  const quiet = renderMarkdown(pullRequestReport({ mutants: [], trials: { workers: 1, inWorker: 2, isolated: 0 } }) as any);
  const listing = renderMarkdown(pullRequestReport({ evaluation: 'listed', sessionFallbackReason: 'missing-test-records', sourceApplication: 'unconfirmed' }) as any);
  for (const output of [quiet, listing]) assert.doesNotMatch(output, /Session fallback|Isolated fallback|warm webServer|\*\*Warning:\*\*/);
});

test('--spec redirects Playwright test files to --test and leaves JSON parsing alone', async () => {
  const { validateAndExpandInputs } = await import('../src/project-config.mjs');
  const names = ['foo.spec.ts', 'foo.test.jsx', 'foo.e2e.coffee', 'source.mjs'];
  await project({ 'app.ts': '', 'foo.spec.json': '{', ...Object.fromEntries(names.map(name => [name, 'test()'])) }, root => {
    for (const spec of names) {
      assert.throws(() => validateAndExpandInputs(root, ['app.ts'], { spec }), (error: Error) =>
        error.message.includes('--spec expects a JSON specification file') && error.message.includes(`--test ${spec}`));
    }
    assert.doesNotThrow(() => validateAndExpandInputs(root, ['app.ts'], { spec: 'foo.spec.json' }));
  });
});

test('--spec accepts JSON even with a test-like name or source extension', async () => {
  const { validateAndExpandInputs } = await import('../src/project-config.mjs');
  const names = ['contract.test.json', 'contract.spec.data', 'contract.spec.ts'];
  await project({ 'app.ts': '', ...Object.fromEntries(names.map(name => [name, '{"playwright":[]}'])) }, root => {
    for (const spec of names) assert.doesNotThrow(() => validateAndExpandInputs(root, ['app.ts'], { spec }));
  });
});

test('Playwright reports setup separately and warns once on consecutive control failures', async () => {
  const { controlFallbackWarning } = await import('../src/playwright-plan.mjs');
  const warn = controlFallbackWarning();
  const failures = ['control-differs', undefined, 'control-differs', 'control-differs', 'control-differs', undefined, 'control-differs', 'control-differs'];
  assert.deepEqual(failures.map(reason => warn(reason)), [false, false, false, true, false, false, false, false]);
  const summary = summarizePlaywrightSession([{ serverStartupMs: 17 }, { baseline: { status: 'passed', elapsedMs: 40 } }], 100);
  assert.deepEqual(summary.timings, { serverStartupMs: 17, baselineMs: 40, recordingMs: 40 });
});

test('Playwright measures unfinished trials until session exit and prefers completed timings', async () => {
  const { summarizePlaywrightSession } = await import('../src/playwright.mjs');
  const started = [{ baseline: { status: 'passed' } }, { trialsStartedAt: 100 }];
  assert.equal(summarizePlaywrightSession([...started, { error: 'timeout' }], 825).timings.trialsMs, 725);
  assert.equal(summarizePlaywrightSession([...started, { trials: {}, trialsMs: 0 }], 825).timings.trialsMs, 0);
  assert.equal(summarizePlaywrightSession(started, 90).timings.trialsMs, 0);
});

test('failed Playwright baseline publishes elapsed time only in timings and omits trials', async () => {
  const { summarizePlaywrightSession } = await import('../src/playwright.mjs');
  const baseline = { status: 'failed', output: 'failure' };
  const summary = summarizePlaywrightSession([{ baseline: { ...baseline, elapsedMs: 42 } }], 825);
  assert.deepEqual(summary.baseline, baseline);
  assert.deepEqual(summary.timings, { baselineMs: 42, recordingMs: 42 });
});

test('Playwright audit suppresses tsc --noEmit only in rewritten TSX copies', async () => {
  const original = 'export const adult = (age: number) => age >= 18;';
  await project({
    'playwright.config.js': 'module.exports = {};',
    'age.tsx': original,
    'node_modules/@playwright/test/package.json': '{"name":"@playwright/test","main":"cli.js"}',
    'node_modules/@playwright/test/cli.js': `
      const fs = require('fs');
      const source = fs.readFileSync('age.tsx', 'utf8');
      const changed = source !== ${JSON.stringify(original)};
      if (changed && !source.startsWith('// @ts-nocheck\\n')) process.exit(3);
      fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, JSON.stringify({
        config: { rootDir: process.cwd(), projects: [] }, errors: [],
        suites: [{ specs: [{ id: 'age', file: 'age.spec.ts', title: 'age', tests: [
          { projectName: '', status: changed ? 'unexpected' : 'expected', results: [{ status: changed ? 'failed' : 'passed' }] }
        ] }] }]
      }));
      if (changed) process.exitCode = 1;
    `,
  }, async root => {
    const result = await analyzeOperators(root, ['age.tsx'], { runner: 'playwright', audit: true });
    assert.ok(result.mutants.length > 0, JSON.stringify(result.baseline));
    for (const mutant of result.mutants) assert.equal(mutant.status, 'killed');
    assert.equal(readFileSync(join(root, 'age.tsx'), 'utf8'), original);
  });
});

test('Playwright audit measures both phases, reports each edit once and diagnoses Next startup failures', async () => {
  const { analyzeOperators: analyze } = await import('../src/operator-analysis.mjs');
  await project({
    'package.json': JSON.stringify({ dependencies: { next: '16' } }),
    'playwright.config.js': 'module.exports = {};',
    'age.js': 'exports.adult = age => age >= 18;',
    'node_modules/@playwright/test/package.json': '{"name":"@playwright/test","main":"cli.js"}',
    'node_modules/@playwright/test/cli.js': `
      const source = require('fs').readFileSync('age.js', 'utf8');
      const failed = source.includes('tmt:ignore') && source.includes('age <= 12');
      if (failed) process.exitCode = 1;
      const timeout = source.includes('exports.child') && source.includes('age > 18');
      require('fs').writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, JSON.stringify({
        config: { rootDir: process.cwd(), projects: [{ name: 'chromium' }] }, errors: [],
        suites: [{ specs: [{ id: 'age', file: 'age.spec.js', title: 'age', tests: [
          { projectName: 'chromium', status: timeout || failed ? 'unexpected' : 'expected', results: [{ status: timeout ? 'timedOut' : failed ? 'failed' : 'passed' }] }
        ] }] }]
      }));
    `,
  }, async root => {
    const runs = join(root, 'runs');
    const cli = join(root, 'node_modules/@playwright/test/cli.js');
    writeFileSync(cli, `require('fs').appendFileSync(${JSON.stringify(runs)}, 'x');` + readFileSync(cli, 'utf8'));
    const messages: string[] = [];
    const run = () => analyze(root, ['age.js'], { runner: 'playwright', audit: true, onProgress: message => messages.push(message) });
    const result = await run();
    assert.equal(result.evaluation, 'evaluated', JSON.stringify(result.baseline));
    assert.ok(result.timings!.copyMs >= 0);
    for (const m of result.mutants) assert.ok(Number.isInteger(m.durationMs) && m.durationMs! >= 0);
    assert.ok(messages.some(line => /^Trials: 1\/\d+ completed \(age\.js:1 survived, \d+\.\ds\)(?:, ~\d+s remaining)?$/.test(line)));
    assert.ok(result.timings!.baselineMs > 0 && result.timings!.trialsMs > 0);
    assert.ok(result.mutants.length > 0);
    assert.equal(readFileSync(runs, 'utf8').length, 1 + result.mutants.length);
    assert.equal(result.audit?.reexecuted, result.mutants.length);
    for (const mutant of result.mutants) assert.equal((mutant.audit as { status?: string } | undefined)?.status, 'reexecuted');
    assert.ok(!messages.some(line => line.startsWith('Trial estimate:')));
    assert.equal(messages.filter(message => message.startsWith('Trials:')).length, result.mutants.length);
    if (process.platform !== 'win32') {
      const file = 'unsafe\r\n\x1b[2J\x9b.js';
      writeFileSync(join(root, file), 'exports.adult = age => age >= 18;');
      const progress: string[] = [];
      await analyze(root, [file], { runner: 'playwright', audit: true, onProgress: line => progress.push(line) });
      assert.ok(progress.some(line => line.includes('unsafe???[2J?.js:1 survived')), JSON.stringify(progress));
    }
    writeFileSync(join(root, 'age.js'), '// tmt:ignore adult boundary\nexports.adult = age => age >= 18;\n// tmt:ignore child boundary\nexports.child = age => age < 12;');
    const ignored = await analyze(root, ['age.js'], { runner: 'playwright', audit: true, 'audit-ignores': true });
    assert.deepEqual(ignored.mutants.map(m => m.auditStatus).sort(), ['killed', 'timeout']);
    assert.deepEqual(ignored.audit, { reexecuted: 1, inconclusive: 1 });
    writeFileSync(join(root, 'age.js'), 'exports.adult = age => age >= 18; exports.child = age => age < 12;');
    const mixed = await run();
    assert.equal(mixed.mutants.filter(m => m.status === 'timeout').length, 1);
    assert.deepEqual(mixed.audit, { reexecuted: 1, inconclusive: 1 });
    writeFileSync(cli, `
      if (require('fs').readFileSync('age.js', 'utf8').includes('age > 18')) {
        require('fs').writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, JSON.stringify({
          config: { projects: [] }, errors: [{ message: 'Server startup failed' }], suites: []
        }));
        process.exit(1);
      }
    ` + readFileSync(cli, 'utf8'));
    const isolated = await analyze(root, ['age.js'], { runner: 'playwright', 'isolated-trials': true });
    assert.equal(isolated.mutants.find(m => m.status === 'error')?.statusReason, 'Server startup failed');
    const startupFailure = (await run()).mutants.find(m => m.status === 'error');
    assert.equal(startupFailure?.statusReason, 'Server startup failed');
    writeFileSync(cli, 'process.exit(1)');
    assert.doesNotMatch(JSON.stringify((await run()).baseline), /next dev --webpack/);
    for (const message of ['No tests found', 'Project(s) "foo" not found', 'Turbopack failed']) {
      writeFileSync(join(root, 'node_modules/@playwright/test/cli.js'), `console.error(${JSON.stringify(message)}); process.exit(1)`);
      assert.equal(JSON.stringify((await run()).baseline).includes('next dev --webpack'), message.startsWith('Turbopack'));
    }
  });
});

test('only a fresh Playwright test timeout confirms source rewrites', async () => {
  const { annotatePlaywrightSourceRewriteFallback } = await import('../src/operator-analysis.mjs');
  const { checkpointRestoredSymbol } = await import('../src/checkpoint.mjs');
  const run = classifyPlaywright({
    config: { projects: [] }, errors: [],
    suites: [{ specs: [{ id: 't', title: 'button', file: 'a.spec.ts',
      tests: [{ projectName: '', status: 'unexpected', results: [{ status: 'timedOut' }] }] }] }],
  } as any, 1);
  const check = (extra: object, confirmed: boolean) => {
    const report = annotatePlaywrightSourceRewriteFallback({
      evaluation: 'evaluated', diagnostics: [],
      mutants: [{ id: 'a', location, status: 'timeout', run, ...extra },
        ...['b', 'c'].map(id => ({ id, location, status: 'survived' }))],
    } as any, 'no-runtime-switch-observations');
    assert.equal(report.sourceApplication, confirmed ? undefined : 'unconfirmed');
    assert.deepEqual(report.mutants.map(m => m.status), ['timeout', ...Array(2).fill(confirmed ? 'survived' : 'unevaluated')]);
  };
  check({ run: { status: 'timeout' }, statusReason: 'Playwright timed out after 30s' }, false);
  check({ evidence: 'prior-report' }, false);
  check({ [checkpointRestoredSymbol]: true }, false);
  check({}, true);
});

test('CI channel changes warn without exposing channel values', async () => {
  for (const use of ["use: { channel: process.env.CI ? 'private-channel' : undefined }",
    "projects: [{ use: { channel: process.env.CI ? 'private-channel' : 'chrome' } }]"]) {
    const warnings = await ciWarnings("{ command: 'fixed', port: 1 }, " + use, 2);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /use\.channel.*CI=true/);
    assert.doesNotMatch(warnings[0], /private-channel|chrome/);
  }
});

test('pnpm state stored as a file stays untouched', () => project({
  'package.json': '{}', 'node_modules/.pnpm-task-run-state-v1': 'original',
}, root => {
  const state = 'node_modules/.pnpm-task-run-state-v1';
  withCopy(root, workspace => {
    const own = join(workspace, state);
    assert.ok(lstatSync(own).isDirectory());
    assert.deepEqual(readdirSync(own), []);
    writeFileSync(join(own, 'state'), 'copy');
  });
  assert.equal(readFileSync(join(root, state), 'utf8'), 'original');
}));

test('doctor and explain strip ANSI before replacing remaining controls', async () => {
  const { diagnoseProject, renderDoctor } = await import('../src/doctor.mjs');
  const { renderExplain } = await import('../src/explain.mjs');
  const decorated = '\x1b[31mred\x1b[0m\x01.ts';
  await project({ 'playwright.config.ts': 'export default {}', 'other.ts': 'export default { use: { channel: process.env.CI ? "private" : undefined } }' }, root => {
    const report = diagnoseProject(root, [], { runner: 'playwright', config: 'other.ts' });
    assert.match(renderDoctor(report), /^Config:\s+other\.ts$/m);
    assert.ok(report.warnings.some(w => w.message.includes('use.channel') && !w.message.includes('private')));
    report.runner.configFiles = [decorated];
    assert.match(renderDoctor(report), /^Config:\s+red\?\.ts$/m);
  });
  assert.match(renderExplain({ mutants: [{ id: 'abc', status: 'timeout', location: { file: decorated } }] } as any, 'abc'), /Location: red\?\.ts/);
});

test('a failed config probe cannot reuse a previous result in the same temp directory', async () => {
  const files = { ...configFor("{ command: process.env.CI ? 'a' : 'b', port: 1 }"), 'broken.config.ts': "throw new Error('no');" };
  const warnings = await ciWarnings('', 1, { files, configs: [undefined, 'broken.config.ts'] });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^Warning: playwright\.config\.ts starts/);
});

test('wait-only webServer accepts managed loopback origins and requires readiness', async () => {
  for (const [baseURL, wait, error] of [
    ['http://localhost:3100/path', true, null],
    ['https://example.org', true, /loopback/],
    ['ftp://localhost', true, /loopback/],
    ['http://localhost', 'empty', /Playwright webServer must set url, port, or wait/],
    ['http://localhost', false, /Playwright webServer must set url, port, or wait/],
  ] as const) await project({
    'package.json': '{"type":"module"}',
    's.mjs': "console.log('error TS2345'); process.exitCode = 2;",
    'playwright.config.ts': `export default { use: { baseURL: '${baseURL}' }, webServer: { command: 'node s.mjs', reuseExistingServer: true, ${wait === 'empty' ? 'wait: {}' : wait ? 'wait: { stdout: /ready/ }' : ''} } };`,
  }, root => withEnvironment({ TMT_WORKSPACE: root, TMT_ORIGINAL: undefined }, async () => {
    const originsFile = join(root, 'origins.json');
    const wrapped = import(pathToFileURL(createPlaywrightConfigWrapper(root, undefined, { originsFile })).href);
    if (error) return assert.rejects(wrapped, error);
    const { default: { webServer } } = await wrapped;
    assert.equal(webServer.reuseExistingServer, false);
    assert.equal(webServer.stdout, 'pipe');
    assert.equal(webServer.stderr, 'pipe');
    assert.deepEqual(webServer.wait.stdout, /ready/);
    assert.deepEqual(JSON.parse(readFileSync(originsFile, 'utf8')), ['http://localhost:3100']);
  }));
});

test('an empty Playwright baseline surfaces the session load error', () => {
  const { baseline } = summarizePlaywrightSession([{ baseline: { status: 'error', errors: [], output: '', failedTests: [] } }], 0, 'Cannot load unit.test.ts');
  assert.equal(baseline?.status, 'error');
  assert.match(renderText({ evaluation: 'baseline_error', baseline }), /ERROR Cannot load unit.test.ts/);
});

test('silent Playwright CLI collection failure reports the exit code', async () => {
  await project({
    'playwright.config.ts': 'export default {}',
    'node_modules/@playwright/test/package.json': '{"name":"@playwright/test","version":"1.65.0"}',
    'node_modules/@playwright/test/cli.js': 'process.exit(3)',
  }, root => {
    const baseline = runPlaywright(root, root, { isBaseline: true });
    assert.equal(baseline.status, 'error');
    assert.match(renderText({ evaluation: 'baseline_error', baseline }), /ERROR Playwright .*exit 3/);
  });
});

test('a Playwright report with no tests or reporter errors explains the empty baseline', async () => {
  await project({
    'playwright.config.ts': 'export default {}',
    'node_modules/@playwright/test/package.json': '{"name":"@playwright/test","version":"1.65.0"}',
    'node_modules/@playwright/test/cli.js': `
      require('node:fs').writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE,
        JSON.stringify({ config: { rootDir: process.cwd(), projects: [] }, suites: [], errors: [] }));
      process.exitCode = 1;
    `,
  }, root => {
    const baseline = runPlaywright(root, root, { isBaseline: true });
    assert.equal(baseline.status, 'error');
    assert.match(renderText({ evaluation: 'baseline_error', baseline }), /ERROR Playwright collected no tests \(exit 1\)/);
  });
});

test('Playwright keeps the zero-test reason alongside server logs', () => {
  const statusReason = playwrightCollectionReason([]);
  assert.match(statusReason!, /collected no tests/);
  const { baseline } = summarizePlaywrightSession([{ baseline: { status: 'error', statusReason, output: 'server ready' } }], 0);
  assert.deepEqual(baseline?.errors, [statusReason]);
  assert.equal(baseline?.output, 'server ready');
});

test('Playwright explains a successful run with only skipped tests', () => {
  const report = { config: { rootDir: '.', projects: [] }, errors: [], suites: [{ specs: [
    { id: 'a', file: 'a.spec.ts', title: 'a', tests: [{ projectName: '', status: 'skipped', results: [] }] },
  ] }] };
  const baseline = classifyPlaywright(report as any, 0);
  assert.deepEqual(baseline.errors, ['All collected Playwright tests were skipped.']);
});

test('Playwright preserves existing output, stderr and abnormal session termination', () => {
  for (const termination of [{ exitCode: 3 }, { signal: 'SIGTERM' }]) {
    const failure = { ...termination, reason: 'runner failed', stderr: 'worker crashed' };
    const { baseline } = summarizePlaywrightSession([{ baseline: { status: 'error', errors: ['load error'], output: 'server ready' } }], 0, 'runner failed', failure);
    assert.equal(baseline?.output, 'server ready');
    assert.ok(baseline?.errors?.includes('load error'));
    assert.ok(baseline?.errors?.includes('worker crashed'));
    assert.match(String(baseline?.errors), /exit 3|SIGTERM/);
  }
});

for (const kind of ['file', 'dangling symlink']) {
  test(`workspace copy ignores a .bin that is a ${kind}`, { skip: kind === 'dangling symlink' && process.platform === 'win32' }, () => project({
    'package.json': '{}',
    'node_modules/dep/index.js': '',
  }, root => {
    const bin = join(root, 'node_modules/.bin');
    if (kind === 'file') writeFileSync(bin, 'invalid');
    else symlinkSync('missing', bin);
    withCopy(root, copy => assert.ok(lstatSync(join(copy, 'node_modules/.bin')).isDirectory()));
  }));
}

test('workspace copy merges local and ancestor commands', () => project({
  'app/package.json': '{}',
  'app/node_modules/.bin/vite': 'local',
  'node_modules/.bin/tsc': 'ancestor',
}, root => withCopy(join(root, 'app'), copy => {
  const bin = join(copy, 'node_modules/.bin');
  assert.equal(readFileSync(join(bin, 'vite'), 'utf8'), 'local');
  assert.equal(readFileSync(join(bin, 'tsc'), 'utf8'), 'ancestor');
})));

test('workspace npm links and pnpm shims run the copied CLI', { skip: process.platform === 'win32' }, () => project({
  'package.json': '{}',
  'packages/app/package.json': '{}',
  'packages/tool/cli.js': 'console.log("original")',
}, root => {
  const paths = ['node_modules', 'packages/app/node_modules'];
  for (const path of paths) {
    const modules = join(root, path);
    mkdirSync(join(modules, '.bin'), { recursive: true });
    symlinkSync(join(root, 'packages/tool'), join(modules, 'tool'));
    symlinkSync('../tool/cli.js', join(modules, '.bin/npm-cli'));
    const shim = join(modules, '.bin/pnpm-cli');
    writeFileSync(shim, '#!/bin/sh\nexec node "$(dirname "$0")/../tool/cli.js"\n');
    chmodSync(shim, 0o755);
  }
  withCopy(root, copy => {
    const cli = join(copy, 'packages/tool/cli.js');
    writeFileSync(cli, 'console.log("copy")');
    for (const path of paths) {
      const bin = join(copy, path, '.bin');
      assert.ok(lstatSync(bin).isDirectory());
      assert.equal(realpathSync(join(bin, 'npm-cli')), realpathSync(cli));
      assert.ok(lstatSync(join(bin, 'pnpm-cli')).isFile());
      assert.equal(execFileSync(join(bin, 'pnpm-cli'), { encoding: 'utf8' }).trim(), 'copy');
    }
  });
  assert.equal(readFileSync(join(root, 'packages/tool/cli.js'), 'utf8'), 'console.log("original")');
}));

const shimTarget = '../../../../node_modules/.pnpm/tool/cli.js';
for (const [format, command] of [
  ['absolute metadata', `"$basedir_abs"/'${shimTarget}'`],
  ['stale metadata', `"$basedir_abs"/'${shimTarget}'`],
  ['absolute metadata only', '"$basedir_abs/$target"'],
  ['single quoted spaces', `"$basedir_abs"/'../dir with space/../${shimTarget.slice(3)}'`],
  ['double quoted spaces', `"$basedir/../dir with space/../${shimTarget.slice(3)}"`],
  ['legacy', `"$basedir/${shimTarget}"`],
  ['pnpm 12', `"$basedir_abs"/'${shimTarget}'`],
  ['metadata only', '"$basedir_abs/$target"'],
  ['pnpm 12 without metadata', `"$basedir_abs"/'${shimTarget}'`],
] as const) {
  test(`${format} pnpm shims use the original only when the workspace store is outside the copy`, { skip: process.platform === 'win32' }, () => project({
    'package.json': '{}',
    'packages/app/package.json': '{}',
    'node_modules/.pnpm/tool/cli.js': 'console.log(JSON.stringify(process.argv.slice(2)))',
    'packages/app/node_modules/.bin/tool': `#!/bin/sh
basedir=$(dirname "$0")
export PATH="$basedir/../bin:$PATH"
basedir_abs=$basedir
${format === 'stale metadata' ? '# cmd-shim-target=../../../../../tool/cli.js' : format === 'pnpm 12' || format === 'metadata only' ? '# cmd-shim-target=' + shimTarget : ''}
target='${shimTarget}'
exec node ${command} "$basedir" "$@"
`,
  }, root => {
    const app = join(root, 'packages/app');
    const bin = 'node_modules/.bin/tool';
    mkdirSync(join(app, 'node_modules/dir with space'));
    if (format.startsWith('absolute')) {
      const path = join(app, bin);
      const metadata = '# cmd-shim-target=' + resolve(dirname(path), shimTarget);
      writeFileSync(path, readFileSync(path, 'utf8').replace('basedir=', metadata + '\nbasedir='));
    }
    chmodSync(join(app, bin), 0o755);
    const check = (command: string, expected: string) => {
      const output = execFileSync(command, ['two words'], { encoding: 'utf8' });
      assert.deepEqual(JSON.parse(output), [dirname(expected), 'two words']);
    };
    withCopy(app, copy => check(join(copy, bin), join(app, bin)));
    withCopy(root, copy => {
      const command = join(copy, 'packages/app', bin);
      check(command, command);
    });
  }));
}

test('warm controls tolerate render jitter but reject reachability changes and failures', async () => {
  const { verifyPlaywrightControl } = await import('../src/playwright-plan.mjs');
  const check = (b: number, c: number, status = 'passed', dependency = 'passed') => verifyPlaywrightControl({
    status: 'passed', tests: [{ id: 'a', status: 'passed' }, { id: 'b', status }, { id: 'c', status: 'passed' }, { id: 'setup', status: dependency }],
    records: [{ coverage: { perTest: { a: { sw: 68 }, b: { sw: b }, c: { sw: c } } } }],
  }, ['a', 'b', 'c'], 'sw', { a: 57, b: 52, c: 0 });
  assert.equal(check(54, 0), true);
  assert.equal(check(0, 0), false);
  assert.equal(check(54, 1), false);
  assert.equal(check(54, 0, 'failed'), false);
  assert.equal(check(54, 0, 'skipped'), false);
  assert.equal(check(54, 0, 'passed', 'skipped'), true);
  for (const status of ['failed', 'timedOut', 'unstable']) assert.equal(check(54, 0, 'passed', status), false);
});

test('server restart exhaustion explains why all edits ran isolated', () => {
  const report = pullRequestReport({ trials: { workers: 1, inWorker: 0, isolated: 2, fallbackReasons: { 'server-restart-limit': 2 } } });
  for (const output of [renderText(report as any), renderMarkdown(report as any)]) {
    assert.match(output, /2 server-restart-limit\. Use --isolated-trials/);
  }
});

test('Playwright trial switches preserve strict webServer builds and shebangs', async () => {
  const { renderBuiltinSwitches } = await import('../src/builtin-switches.mjs');
  const { playwrightTrialSource } = await import('../src/playwright.mjs');
  const file = 'scroll.tsx';
  const input = 'export function scroll(x: number | string) { if (typeof x === "number") { scrollTo(0, x); } }';
  const { output } = renderBuiltinSwitches(input, file);
  assert.notEqual(output, input);
  await project({ [file]: playwrightTrialSource(file, output) }, root => {
    execFileSync(process.execPath, [new URL(import.meta.resolve('typescript/bin/tsc')).pathname, '--strict', '--noEmit', '--skipLibCheck', file], { cwd: root });
  });
  const script = '#!/usr/bin/env node\r\n' + output;
  for (const ext of ['ts', 'mts', 'cts']) {
    const path = 'run.' + ext;
    const trial = playwrightTrialSource(path, script);
    assert.match(trial, /^#!\/usr\/bin\/env node\r\n\/\/ @ts-nocheck\r?\n/);
  }
  for (const ext of ['js', 'jsx', 'mjs', 'cjs']) assert.equal(playwrightTrialSource('run.' + ext, script), script);
});

test('Playwright trial directives take precedence over misleading comments', async () => {
  const { playwrightTrialSource } = await import('../src/playwright.mjs');
  const invalid = 'export const value: number = "invalid";';
  const header = '\ufeff#!/usr/bin/env node\n';
  const files = {
    'tail.ts': playwrightTrialSource('tail.ts', invalid + '\n// @ts-nocheck'),
    'template.ts': playwrightTrialSource('template.ts', 'export const text = `\n// @ts-nocheck\n`;\n' + invalid),
    'check.ts': playwrightTrialSource('check.ts', '/* license */\n// @ts-check\n' + invalid),
    'bom.ts': playwrightTrialSource('bom.ts', header + invalid),
  };
  assert.ok(files['bom.ts'].startsWith(header + '// @ts-nocheck\n'));
  await project(files, root => {
    execFileSync(process.execPath, [new URL(import.meta.resolve('typescript/bin/tsc')).pathname, '--strict', '--noEmit', '--skipLibCheck', ...Object.keys(files)], { cwd: root });
  });
});

test('only non-Node runtimes in the managed process tree invalidate switching', () => {
  assert.equal(serverRuntimeFallback(11, '11 1 node\n22 11 bunx\n33 22 node'), 'non-node-server-runtime');
  assert.equal(serverRuntimeFallback(11, ''), 'server-process-inspection-unavailable');
  for (const name of ['workerd', 'bun', 'deno', 'WORKERD.EXE', 'node', 'chromium', 'chrome', 'firefox', 'webkit', 'workerd-helper']) {
    const table = `  33  22 /path with spaces/${name}\n22 11 node\n11 1 sh\n44 1 workerd`;
    assert.equal(serverRuntimeFallback(11, table), ['workerd', 'bun', 'deno', 'WORKERD.EXE'].includes(name) ? 'non-node-server-runtime' : undefined, name);
  }
});

test('a non-Node SSR child forces source rewrite in both Playwright modes and explains why', async () => {
  for (const isolated of [false, true]) {
    const messages: string[] = [];
    const result = await analyzeOperators('.', [], { runner: 'playwright', mutators: 'targeted', 'isolated-trials': isolated, onProgress: (line: string) => messages.push(line) }, {
      analyzePlaywrightSession: async () => ({
        evaluation: 'unsupported_session', unsupportedReason: serverRuntimeFallback(10, '10 1 node\n20 10 workerd'),
      }),
      analyze: () => ({ runner: 'playwright', evaluation: 'evaluated', mutants: [{ id: 'x', status: 'killed' }] }),
    } as any);
    assert.equal(result.operatorExecution, 'source-rewrite');
    assert.equal(result.mutants[0].status, 'killed');
    assert.equal(messages.filter(line => /source-rewrite.*non-node-server-runtime/.test(line)).length, 1);
    assert.equal(result.sessionFallbackReason, 'non-node-server-runtime');
    const report = pullRequestReport({ sessionFallbackReason: result.sessionFallbackReason });
    for (const output of [renderText(report as any), renderMarkdown(report as any)]) {
      assert.match(output, /Session fallback: .*non-Node runtime.*\(non-node-server-runtime\)/);
    }
  }
});

test('Linux process inspection uses exe and falls back to comm across unusual parent names', async () => {
  await project({
    '11/stat': '11 (node) S 1 0',
    '22/stat': '22 (a ) b (c) S 11 0',
    '33/stat': '33 (node) S 22 0',
    '44/stat': '44 (bunx) S 1 0',
  }, root => {
    if (process.platform !== 'win32') symlinkSync('/bin/workerd', join(root, '33/exe'));
    const table = readProcProcessTable(root);
    assert.equal(serverRuntimeFallback(11, table), process.platform === 'win32' ? undefined : 'non-node-server-runtime');
    assert.equal(serverRuntimeFallback(44, table), 'non-node-server-runtime');
  });
});

test('optional cache links tolerate missing and cyclic targets', { skip: process.platform === 'win32' }, () => project({
  'package.json': '{}',
  'node_modules/data/file': 'original',
}, root => {
  const modules = join(root, 'node_modules');
  symlinkSync('data', join(modules, '.nuxt'));
  symlinkSync('missing', join(modules, '.turbo'));
  symlinkSync('.next', join(modules, '.next'));
  return withCopy(root, workspace => {
    const copy = join(workspace, 'node_modules');
    assert.ok(lstatSync(join(copy, '.nuxt')).isDirectory());
    assert.deepEqual(readdirSync(join(copy, '.nuxt')), []);
    for (const name of ['.turbo', '.next']) assert.ok(lstatSync(join(copy, name)).isSymbolicLink());
  });
}));

test('comparison fallback explains missing operand recording once', async () => {
  const messages: string[] = [];
  const unsupportedReason = 'comparison-without-runtime-switch';
  const result = await analyzeOperators('.', [], { runner: 'playwright', mutators: 'targeted', onProgress: message => messages.push(message) }, {
    analyzePlaywrightSession: async () => ({ evaluation: 'unsupported_session', unsupportedReason }),
    analyze: () => ({ runner: 'playwright', evaluation: 'evaluated', mutants: [] }),
  } as any);
  assert.equal(result.sessionFallbackReason, unsupportedReason);
  assert.deepEqual(messages.filter(line => line.includes(unsupportedReason)).map(line => /source-rewrite without operand recording/.test(line)), [true]);
});
