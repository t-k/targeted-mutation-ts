import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { detectPrebuiltServeCommand, diagnoseProject, matchingTest, normalizeTestStem } from '../src/doctor.mjs';
import { parseE2eReport, runE2eTrial } from '../src/e2e.mjs';
import { selectScope } from '../src/scope.mjs';

const CLI = join(import.meta.dirname, '../bin/tmt.mjs');
const row = { id: 'a', file: 'age.e2e.ts', titlePath: ['age'], status: 'passed' };
const encode = (run: object) => JSON.stringify({ schemaVersion: 'report-1', run: { errors: [], serialGroups: [], ...run } }, null, 2);

function makePrng(seed: number) {
  let state = seed >>> 0;
  return (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 0x100000000) * limit);
  };
}

function makeE2eProject(t: TestContext, cliScript: string, extraFiles: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tmt-batch31-e2e-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (file: string, data: string) => {
    const full = join(root, file);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, data);
  };
  put('package.json', JSON.stringify({ devDependencies: { e2e: '*' } }));
  put('e2e.config.ts', 'export default {};');
  put('age.e2e.ts', 'test("age", () => {});');
  put('node_modules/e2e/package.json', JSON.stringify({ name: 'e2e', version: '1.0.0', exports: './cli.mjs', bin: { e2e: 'cli.mjs' } }));
  put('node_modules/e2e/cli.mjs', cliScript);
  for (const [file, data] of Object.entries(extraFiles)) put(file, data);
  return root;
}

// ---------------------------------------------------------------------------
// P1-1: --runner e2e reachability probe + prebuilt bundle detection
// ---------------------------------------------------------------------------

test('P1-1: --runner e2e detects prebuilt bundle via reachability probe and preserves auditIgnored/sampledPrior', t => {
  // Simulates `next start` / `vite preview`: always passes without loading edited source files.
  const prebuiltCli = `
    import { writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const out = args[args.indexOf('--output') + 1];
    writeFileSync(out + '/report.json', JSON.stringify({
      schemaVersion: 'report-1',
      run: { status: 'passed', exitCode: 0, results: [${JSON.stringify(row)}], errors: [], serialGroups: [] },
    }));
  `;
  const root = makeE2eProject(t, prebuiltCli, {
    'app.mjs': [
      'export const a = x => x >= 18;',
      '// tmt:ignore intentional',
      'export const b = x => x >= 65;',
      'export const c = x => x > 0;',
    ].join('\n'),
  });

  // Standard run (with --progress too, exercising options.onProgress): probe survives -> all non-ignored mutants become unevaluated, evaluation incomplete, exit 3, stderr warns.
  const res = spawnSync(process.execPath, [CLI, 'analyze', '.', 'app.mjs', '--runner', 'e2e', '--test', 'age.e2e.ts', '--progress', '--format', 'json'], {
    cwd: root, encoding: 'utf8',
  });
  assert.equal(res.status, 3, res.stderr + res.stdout);
  const report = JSON.parse(res.stdout);
  assert.equal(report.evaluation, 'incomplete');
  assert.equal(report.audit, undefined);
  assert.match(res.stderr, /prebuilt bundle/i);
  const evaluated = report.mutants.filter((m: { status: string }) => m.status !== 'ignored');
  assert.ok(evaluated.length >= 2);
  for (const mutant of evaluated) {
    assert.equal(mutant.status, 'unevaluated');
    assert.equal(mutant.audit, undefined);
    assert.match(mutant.statusReason, /prebuilt bundle/i);
  }
  // Without --progress, warning still writes to stderr without polluting stdout JSON.
  const quiet = spawnSync(process.execPath, [CLI, 'analyze', '.', 'app.mjs', '--runner', 'e2e', '--test', 'age.e2e.ts', '--format', 'json'], {
    cwd: root, encoding: 'utf8',
  });
  assert.equal(quiet.status, 3, quiet.stderr + quiet.stdout);
  assert.match(quiet.stderr, /prebuilt bundle/i);
  assert.equal(JSON.parse(quiet.stdout).evaluation, 'incomplete');

  // With --audit-ignores: ignored mutant stays status='ignored' with auditStatus='unevaluated'.
  const auditIgn = spawnSync(process.execPath, [CLI, 'analyze', '.', 'app.mjs', '--runner', 'e2e', '--test', 'age.e2e.ts', '--audit-ignores', '--format', 'json'], {
    cwd: root, encoding: 'utf8',
  });
  assert.equal(auditIgn.status, 3, auditIgn.stderr + auditIgn.stdout);
  const auditIgnReport = JSON.parse(auditIgn.stdout);
  assert.equal(auditIgnReport.evaluation, 'incomplete');
  const ignoredMutants = auditIgnReport.mutants.filter((m: { status: string }) => m.status === 'ignored');
  assert.ok(ignoredMutants.length >= 1);
  for (const m of ignoredMutants) {
    assert.equal(m.auditStatus, 'unevaluated');
  }

  // With --skip-killed-from + --sample-prior-killed: sampled prior mutant retains priorKilled on unevaluated.
  const priorPath = join(root, 'prior.json');
  const priorMutants = report.mutants
    .filter((m: { status: string }) => m.status === 'unevaluated')
    .map((m: Record<string, unknown>) => ({ ...m, status: 'killed', evidence: 'reexecuted' }));
  writeFileSync(priorPath, JSON.stringify({ ...report, evaluation: 'evaluated', mutants: priorMutants }));
  const sampled = spawnSync(process.execPath, [CLI, 'analyze', '.', 'app.mjs', '--runner', 'e2e', '--test', 'age.e2e.ts', '--skip-killed-from', priorPath, '--sample-prior-killed', '2', '--format', 'json'], {
    cwd: root, encoding: 'utf8',
  });
  assert.equal(sampled.status, 3, sampled.stderr + sampled.stdout);
  const sampledReport = JSON.parse(sampled.stdout);
  assert.equal(sampledReport.evaluation, 'incomplete');
  const unevalSampled = sampledReport.mutants.filter((m: { status: string; priorKilled?: unknown }) => m.status === 'unevaluated' && m.priorKilled);
  assert.equal(unevalSampled.length, 2);
});

test('P1-1: --runner e2e with live dev server passes probe and evaluates normally without prebuilt warning', t => {
  const liveCli = `
    import { writeFileSync } from 'node:fs';
    import { pathToFileURL } from 'node:url';
    const args = process.argv.slice(2);
    const out = args[args.indexOf('--output') + 1];
    const { adult } = await import(pathToFileURL(process.cwd() + '/app.mjs'));
    const status = adult(18) ? 'passed' : 'failed';
    process.exitCode = Number(status === 'failed');
    writeFileSync(out + '/report.json', JSON.stringify({
      schemaVersion: 'report-1',
      run: { status, exitCode: process.exitCode, results: [{ ...${JSON.stringify(row)}, status }], errors: [], serialGroups: [] },
    }));
  `;
  const root = makeE2eProject(t, liveCli, {
    'app.mjs': 'export const adult = x => x >= 18; export const senior = x => x >= 65;\n',
  });
  const res = spawnSync(process.execPath, [CLI, 'analyze', '.', 'app.mjs', '--runner', 'e2e', '--test', 'age.e2e.ts', '--format', 'json'], {
    cwd: root, encoding: 'utf8',
  });
  assert.equal(res.status, 2, res.stderr + res.stdout);
  assert.doesNotMatch(res.stderr, /prebuilt bundle/i);
  const report = JSON.parse(res.stdout);
  assert.equal(report.evaluation, 'evaluated');
  assert.ok(report.mutants.some((m: { status: string }) => m.status === 'killed'));
  assert.ok(report.mutants.some((m: { status: string }) => m.status === 'survived'));
});

test('R1: a single e2e survivor is probed once after the trial', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-probe-order-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const order = join(dir, 'order.txt');
  const root = makeE2eProject(t, `
    import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
    const source = readFileSync('single.mjs', 'utf8');
    appendFileSync(${JSON.stringify(order)}, source.includes('__tmt_reachability_probe__') ? 'P' : source.includes('>=') ? 'B' : 'M');
    writeFileSync(process.argv[process.argv.indexOf('--output') + 1] + '/report.json',
      ${JSON.stringify(encode({ status: 'passed', exitCode: 0, results: [row] }))});
  `);
  for (const flags of [[], ['--audit'], ['--audit', '--audit-ignores']]) {
    const ignored = flags.includes('--audit-ignores');
    writeFileSync(order, '');
    writeFileSync(join(root, 'single.mjs'), (ignored ? '// tmt:ignore intentional\n' : '') + 'export const adult = x => x >= 18;');
    const res = spawnSync(process.execPath, [CLI, 'analyze', '.', 'single.mjs', '--runner', 'e2e', '--test', 'age.e2e.ts',
      ...flags, '--format', 'json'], { cwd: root, encoding: 'utf8' });
    assert.equal(res.status, 3, res.stderr + res.stdout);
    assert.match(res.stderr, /prebuilt bundle/i);
    assert.equal(readFileSync(order, 'utf8'), 'BMP');
    const report = JSON.parse(res.stdout);
    assert.equal(report.evaluation, 'incomplete');
    assert.deepEqual(report.audit, flags.includes('--audit') ? { reexecuted: 0, inconclusive: 1 } : undefined);
    assert.equal(report.mutants.length, 1);
    const [m] = report.mutants;
    assert.equal(m.status, ignored ? 'ignored' : 'unevaluated');
    if (ignored) {
      assert.equal(m.evidence, 'ignored');
      assert.equal(m.auditStatus, 'unevaluated');
    } else assert.match(m.statusReason, /prebuilt bundle/i);
  }
});

test('R1: only server commands and preceding build commands count', () => {
  assert.equal(detectPrebuiltServeCommand("export default { use: { storageState: 'fixtures/next start.json' } }"), undefined);
  assert.equal(detectPrebuiltServeCommand("server('echo next build && next start')"), 'next start');
  assert.equal(detectPrebuiltServeCommand("server('next start ; next build')"), 'next start');
  assert.equal(detectPrebuiltServeCommand("server('NODE_ENV=production pnpm exec next build && next start')"), undefined);
  assert.equal(detectPrebuiltServeCommand("export default { services: { api: { command: ['vite', 'preview'] } } }"), 'vite preview');
  assert.equal(detectPrebuiltServeCommand("server({ command: 'next', args: ['start'] })"), 'next start');
});

test('P1-1: doctor warns on prebuilt serve commands without a build step for e2e and playwright', t => {
  assert.equal(detectPrebuiltServeCommand("export default { app: { command: 'next start' } };"), 'next start');
  assert.equal(detectPrebuiltServeCommand("export default { webServer: { command: 'vite preview --port 4173' } };"), 'vite preview');
  assert.equal(detectPrebuiltServeCommand("export default { services: { app: server({ command: ['pnpm', 'exec', 'astro', 'preview'] }) } };"), 'astro preview');
  assert.equal(detectPrebuiltServeCommand("export default { webServer: { command: 'npm run start' } };", { start: 'next start -p 3000' }), 'next start');
  assert.equal(detectPrebuiltServeCommand("export default { webServer: { command: 'pnpm preview' } };", { preview: 'vite preview' }), 'vite preview');
  // Commands with a build step or dev server must NOT trigger the warning.
  assert.equal(detectPrebuiltServeCommand("export default { webServer: { command: 'next build && next start' } };"), undefined);
  assert.equal(detectPrebuiltServeCommand("export default { webServer: { command: 'npm run build && npm run start' } };", { build: 'node build.mjs', start: 'next start' }), undefined);
  assert.equal(detectPrebuiltServeCommand("export default { webServer: { command: 'pnpm start' } };", { start: 'vite build && vite preview' }), undefined);
  assert.equal(detectPrebuiltServeCommand("export default { webServer: { command: 'next dev' } };"), undefined);
  assert.equal(detectPrebuiltServeCommand("export default { webServer: { command: 'npm run dev' } };", { dev: 'vite' }), undefined);

  const root = mkdtempSync(join(tmpdir(), 'tmt-batch31-doctor-prebuilt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    scripts: { start: 'next start', 'build-and-start': 'next build && next start' },
    devDependencies: { e2e: '*', '@playwright/test': '*' },
  }));
  writeFileSync(join(root, 'e2e.config.ts'), "export default { app: { command: 'npm run start' } };");
  writeFileSync(join(root, 'e2e.build.config.ts'), "export default { app: { command: 'npm run build-and-start' } };");
  writeFileSync(join(root, 'playwright.config.ts'), "export default { webServer: { command: 'vite preview', url: 'http://localhost:4173' } };");
  writeFileSync(join(root, 'age.e2e.ts'), '');
  writeFileSync(join(root, 'app.ts'), 'export const f = (x: number) => x >= 1;\n');

  const e2eWarn = diagnoseProject(root, [], { runner: 'e2e', config: 'e2e.config.ts' });
  assert.ok(e2eWarn.warnings.some(w => w.code === 'prebuilt-server' && w.message.includes('next start')));

  const e2eBuildOk = diagnoseProject(root, [], { runner: 'e2e', config: 'e2e.build.config.ts' });
  assert.ok(!e2eBuildOk.warnings.some(w => w.code === 'prebuilt-server'));

  const pwWarn = diagnoseProject(root, [], { runner: 'playwright', config: 'playwright.config.ts' });
  assert.ok(pwWarn.warnings.some(w => w.code === 'prebuilt-server' && w.message.includes('vite preview')));
});

// ---------------------------------------------------------------------------
// P1-2: APP_UNREACHABLE immediate abnormal exit -> error (not timeout) + PBT
// ---------------------------------------------------------------------------

test('P1-2: APP_UNREACHABLE early exit classifies as error while startup timeout remains timeout', t => {
  const earlyExit = parseE2eReport(
    encode({ results: [], errors: [{ category: 'infrastructure', code: 'APP_UNREACHABLE', message: 'App exited with code 1 before becoming ready' }] }),
    '', true, undefined, undefined, true,
  );
  assert.equal(earlyExit.status, 'error');
  assert.match(earlyExit.statusReason ?? '', /exited with code 1 before becoming ready/);

  const timedOut = parseE2eReport(
    encode({ results: [], errors: [{ category: 'infrastructure', code: 'APP_UNREACHABLE', message: 'Timed out waiting for http://localhost:3000' }] }),
    '', true, undefined, undefined, true,
  );
  assert.equal(timedOut.status, 'timeout');

  // End-to-end CLI check: mutation causing build/type error exits early -> status='error', evaluation='incomplete', exit 3.
  const earlyExitPayload = encode({
    results: [],
    errors: [{ category: 'infrastructure', code: 'APP_UNREACHABLE', message: 'next build exited with code 1 before becoming ready' }],
  });
  const passedPayload = encode({ status: 'passed', exitCode: 0, results: [row] });
  const cli = `
    if (process.argv.includes('--max-failures')) {
      console.log(${JSON.stringify(earlyExitPayload)});
      process.exit(2);
    }
    console.log(${JSON.stringify(passedPayload)});
  `;
  const root = makeE2eProject(t, cli, {
    'single.mjs': 'export const adult = x => x >= 18;\n',
  });
  const res = spawnSync(process.execPath, [CLI, 'analyze', '.', 'single.mjs', '--runner', 'e2e', '--test', 'age.e2e.ts', '--format', 'json'], {
    cwd: root, encoding: 'utf8',
  });
  assert.equal(res.status, 3, res.stderr + res.stdout);
  const report = JSON.parse(res.stdout);
  assert.equal(report.evaluation, 'incomplete');
  assert.equal(report.mutants.length, 1);
  assert.equal(report.mutants[0].status, 'error');
  assert.match(report.mutants[0].statusReason, /exited with code 1 before becoming ready/);
});

test('P1-2 PBT: APP_UNREACHABLE classification invariants across 150 seeded trials', () => {
  const rand = makePrng(31012);
  const categories = [undefined, 'infrastructure', 'runtime', 'startup'];
  const earlyMessages = [
    (n: number) => `App process exited with code ${n} before becoming ready`,
    (n: number) => `Command exited with status ${n}`,
    () => 'Server process exited unexpectedly',
    () => 'Dev server exited with signal SIGABRT',
    (n: number) => `next build terminated with code ${n}`,
    () => 'Service crashed before becoming ready',
    () => 'App exited before becoming ready',
  ];
  const timeoutMessages = [
    (n: number) => `Timed out after ${n}000ms waiting for http://localhost:3000`,
    () => 'startup expired',
    () => 'connect ECONNREFUSED 127.0.0.1:3000',
    () => 'healthcheck did not respond in time',
    () => '',
    () => undefined,
  ];
  for (let i = 0; i < 150; i++) {
    const isEarly = rand(2) === 0;
    const mutation = rand(4) !== 0; // 75% mutation, 25% baseline
    const category = categories[rand(categories.length)];
    const codeNum = 1 + rand(127);
    const message = isEarly
      ? earlyMessages[rand(earlyMessages.length)](codeNum)
      : timeoutMessages[rand(timeoutMessages.length)](codeNum);
    const errObj = {
      ...(category ? { category } : {}),
      code: 'APP_UNREACHABLE',
      ...(message !== undefined ? { message } : {}),
    };
    const parsed = parseE2eReport(encode({ results: [], errors: [errObj] }), '', mutation, undefined, undefined, mutation);
    if (!mutation || isEarly) {
      assert.equal(parsed.status, 'error', `iter=${i} mutation=${mutation} isEarly=${isEarly} msg=${message}`);
    } else {
      assert.equal(parsed.status, 'timeout', `iter=${i} mutation=${mutation} isEarly=${isEarly} msg=${message}`);
    }
    if (message) {
      assert.ok(parsed.statusReason?.includes(message), `statusReason should preserve message: ${parsed.statusReason}`);
    }
  }
});

// ---------------------------------------------------------------------------
// P2-1: doctor respects selected e2e.config.* tests glob
// ---------------------------------------------------------------------------

test('P2-1: doctor filters e2e tests by selected e2e.config.* tests glob', t => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-batch31-doctor-e2e-glob-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (file: string, data: string) => {
    const full = join(root, file);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, data);
  };
  put('package.json', JSON.stringify({ devDependencies: { e2e: '*' } }));
  put('e2e.config.ts', "export default { tests: 'tests/**/*.e2e.ts' };");
  put('e2e.agent.config.ts', "const pattern = ['tests-agent/**/*.e2e.ts'];\nexport default defineConfig({ tests: pattern });");
  put('e2e.dynamic.config.ts', 'export default { tests: process.env.E2E_TESTS };');
  put('src/app.ts', 'export const ok = (x: number) => x >= 1;\n');
  put('tests/aria-hidden-flow.e2e.ts', 'test("deterministic", () => {});\n');
  put('tests-agent/agent-flow.e2e.ts', 'agent.assert("visible");\n');
  put('tests-agent/plain-agent-dir.e2e.ts', 'test("plain", () => {});\n');

  // Selecting e2e.config.ts: only tests/aria-hidden-flow.e2e.ts matches -> no e2e-agent warning!
  const std = diagnoseProject(root, [], { runner: 'e2e', config: 'e2e.config.ts' });
  assert.equal(std.size.testFiles, 1);
  assert.ok(!std.warnings.some(w => w.code === 'e2e-agent'));

  // Selecting e2e.agent.config.ts: only tests-agent/*.e2e.ts matches -> e2e-agent warning fires,
  // and --test example points to tests-agent/plain-agent-dir.e2e.ts, NOT tests/aria-hidden-flow.e2e.ts!
  const agent = diagnoseProject(root, [], { runner: 'e2e', config: 'e2e.agent.config.ts' });
  assert.equal(agent.size.testFiles, 2);
  const agentWarn = agent.warnings.find(w => w.code === 'e2e-agent');
  assert.ok(agentWarn);
  assert.match(agentWarn.suggestion ?? '', /--test tests-agent\/plain-agent-dir\.e2e\.ts/);
  assert.doesNotMatch(agentWarn.suggestion ?? '', /aria-hidden-flow/);

  // Dynamic tests expression falls back to all 3 .e2e.ts files.
  const dyn = diagnoseProject(root, [], { runner: 'e2e', config: 'e2e.dynamic.config.ts' });
  assert.equal(dyn.size.testFiles, 3);
  assert.ok(dyn.warnings.some(w => w.code === 'e2e-agent'));

  for (const method of ['push', 'unshift', 'splice']) {
    put('e2e.modified.config.ts', `const tests = ['tests/**/*.e2e.ts']; tests.${method}('tests-agent/**/*.e2e.ts'); export default { tests };`);
    assert.equal(diagnoseProject(root, [], { runner: 'e2e', config: 'e2e.modified.config.ts' }).size.testFiles, 3);
  }

  // Multiple positive globs + negated glob + nested config excluding parent-directory tests.
  put('nested/e2e.config.ts', "export default { tests: ['././a/**/*.e2e.ts', 'b/**/*.e2e.ts', '!././a/skip.e2e.ts'] };");
  put('nested/a/keep.e2e.ts', 'test("a", () => {});\n');
  put('nested/a/skip.e2e.ts', 'agent.assert("skip");\n');
  put('nested/b/keep.e2e.ts', 'test("b", () => {});\n');
  const nested = diagnoseProject(root, [], { runner: 'e2e', config: 'nested/e2e.config.ts' });
  assert.equal(nested.size.testFiles, 2);
  assert.ok(!nested.warnings.some(w => w.code === 'e2e-agent'));
});

// ---------------------------------------------------------------------------
// P2-2: --runner e2e --audit does not run each trial twice
// ---------------------------------------------------------------------------

test('P2-2: --runner e2e --audit executes each mutant once instead of twice', t => {
  const countFile = join(mkdtempSync(join(tmpdir(), 'tmt-batch31-audit-count-')), 'count.txt');
  t.after(() => rmSync(join(countFile, '..'), { recursive: true, force: true }));
  writeFileSync(countFile, '0');

  const cli = `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { pathToFileURL } from 'node:url';
    const countFile = ${JSON.stringify(countFile)};
    writeFileSync(countFile, String(Number(readFileSync(countFile, 'utf8')) + 1));
    const args = process.argv.slice(2);
    const out = args[args.indexOf('--output') + 1];
    const { adult } = await import(pathToFileURL(process.cwd() + '/single.mjs'));
    const status = adult(18) ? 'passed' : 'failed';
    process.exitCode = Number(status === 'failed');
    writeFileSync(out + '/report.json', JSON.stringify({
      schemaVersion: 'report-1',
      run: { status, exitCode: process.exitCode, results: [{ ...${JSON.stringify(row)}, status }], errors: [], serialGroups: [] },
    }));
  `;
  // 1 mutant in single.mjs: 1 baseline + 1 mutant trial = 2 invocations (NOT 3).
  const root = makeE2eProject(t, cli, {
    'single.mjs': 'export const adult = x => x >= 18;\n',
  });
  const res = spawnSync(process.execPath, [CLI, 'analyze', '.', 'single.mjs', '--runner', 'e2e', '--test', 'age.e2e.ts', '--audit', '--format', 'json'], {
    cwd: root, encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const report = JSON.parse(res.stdout);
  assert.equal(report.mutants.length, 1);
  assert.equal(report.mutants[0].status, 'killed');
  assert.equal(report.mutants[0].audit?.status, 'reexecuted');
  assert.deepEqual(report.audit, { reexecuted: 1 });
  assert.equal(Number(readFileSync(countFile, 'utf8')), 2);
  writeFileSync(countFile, '0');
  const plain = spawnSync(process.execPath, [CLI, 'analyze', '.', 'single.mjs', '--runner', 'e2e', '--test', 'age.e2e.ts', '--format', 'json'], { cwd: root, encoding: 'utf8' });
  assert.equal(JSON.parse(plain.stdout).mutants[0].status, 'killed');
  assert.equal(readFileSync(countFile, 'utf8'), '2');
});

// ---------------------------------------------------------------------------
// P2-3: matchingTest PascalCase/camelCase <-> kebab-case/snake_case + PBT
// ---------------------------------------------------------------------------

test('P2-3: matchingTest matches PascalCase/camelCase with kebab-case/snake_case', () => {
  const priority = new Map<string, number>();
  assert.equal(
    matchingTest('src/components/RichTextEditor.tsx', ['tests/other.e2e.ts', 'tests/rich-text-editor.e2e.ts'], priority),
    'tests/rich-text-editor.e2e.ts',
  );
  assert.equal(
    matchingTest('src/components/richTextEditor.ts', ['tests/rich_text_editor.spec.ts'], priority),
    'tests/rich_text_editor.spec.ts',
  );
  assert.equal(
    matchingTest('src/rich-text-editor.ts', ['tests/RichTextEditor.test.ts'], priority),
    'tests/RichTextEditor.test.ts',
  );
  // Exact name match is preferred over normalized match when both exist.
  assert.equal(
    matchingTest('src/RichTextEditor.tsx', ['tests/rich-text-editor.test.tsx', 'tests/RichTextEditor.test.tsx'], priority),
    'tests/RichTextEditor.test.tsx',
  );
  // Punctuation-only stems must not falsely match each other.
  assert.equal(matchingTest('src/---.ts', ['tests/___.test.ts'], priority), undefined);
  // Priority-enabled -test / _test suffixes match normalized stems only when stem matches and priority has the test.
  const withPrio = new Map<string, number>([
    ['tests/rich-text-editor-test.ts', 2],
    ['tests/other-test.ts', 2],
    ['tests/RichTextEditor-test.ts', 2],
  ]);
  assert.equal(matchingTest('src/RichTextEditor.tsx', ['tests/other-test.ts', 'tests/rich-text-editor-test.ts'], withPrio), 'tests/rich-text-editor-test.ts');
  assert.equal(matchingTest('src/RichTextEditor.tsx', ['tests/rich-text-editor-test.ts'], priority), undefined);
  assert.equal(matchingTest('src/RichTextEditor.tsx', ['tests/other-test.ts'], withPrio), undefined);
  assert.equal(matchingTest('src/RichTextEditor.tsx', ['tests/RichTextEditor-test.ts'], withPrio), 'tests/RichTextEditor-test.ts');
});

test('P2-3 PBT: matchingTest stem normalization consistency, symmetry, and no false positives across 150 trials', () => {
  const rand = makePrng(31023);
  const vocab = ['rich', 'text', 'editor', 'user', 'profile', 'auth', 'token', 'modal', 'dialog', 'table', 'row', 'cell', 'date', 'picker', 'form', 'input'];
  const cap = (w: string) => w[0].toUpperCase() + w.slice(1);
  const formatAs = (words: string[], style: number): string => {
    switch (style) {
      case 0: return words.map(cap).join(''); // PascalCase
      case 1: return words[0] + words.slice(1).map(cap).join(''); // camelCase
      case 2: return words.join('-'); // kebab-case
      case 3: return words.join('_'); // snake_case
      default: return words.join('_').toUpperCase(); // UPPER_SNAKE_CASE
    }
  };
  const suffixes = ['.e2e.ts', '.test.ts', '.spec.tsx'];
  const priority = new Map<string, number>();

  for (let i = 0; i < 150; i++) {
    const len = 2 + rand(3);
    const words: string[] = [];
    for (let j = 0; j < len; j++) words.push(vocab[rand(vocab.length)]);
    const styleA = rand(5);
    const styleB = rand(5);
    const stemA = formatAs(words, styleA);
    const stemB = formatAs(words, styleB);
    const suffix = suffixes[rand(suffixes.length)];

    // Idempotence & equivalence of normalizeTestStem
    assert.equal(normalizeTestStem(stemA), normalizeTestStem(stemB));
    assert.equal(normalizeTestStem(normalizeTestStem(stemA)), normalizeTestStem(stemA));

    // Symmetry in matchingTest
    const testB = `tests/${stemB}${suffix}`;
    const testA = `tests/${stemA}${suffix}`;
    assert.equal(matchingTest(`src/${stemA}.tsx`, [testB], priority), testB);
    assert.equal(matchingTest(`src/${stemB}.tsx`, [testA], priority), testA);

    // False-positive prevention: appending an extra word must never match
    const decoyWords = [...words, 'extra'];
    const decoyTest = `tests/${formatAs(decoyWords, rand(5))}${suffix}`;
    assert.equal(matchingTest(`src/${stemA}.tsx`, [decoyTest], priority), undefined);
  }
});

// ---------------------------------------------------------------------------
// P2-4: startupHint supports server() API
// ---------------------------------------------------------------------------

test('P2-4: startupHint adapts when output references server() API without duplicating hints', async t => {
  const serverErr = parseE2eReport(
    encode({ results: [], errors: [{ code: 'APP_UNREACHABLE', message: 'server() app failed to start' }] }),
  );
  assert.equal(serverErr.hints.length, 1);
  assert.match(serverErr.hints[0], /server\(\{ \.\.\. \}\)/);
  assert.match(serverErr.hints[0], /startupTimeout/);

  const root = mkdtempSync(join(tmpdir(), 'tmt-batch31-server-hint-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binary = join(root, 'cli.mjs');
  writeFileSync(binary, `
    console.error('services: { app: server({ command: "next dev" }) }');
    console.log(${JSON.stringify(encode({ results: [], errors: [{ code: 'APP_UNREACHABLE', message: 'failed' }] }))});
    process.exitCode = 2;
  `);
  const res = await runE2eTrial(root, root, binary, { timeout: 5000, bail: false, isBaseline: true }, false);
  const startupHints = res.hints.filter(h => /startupTimeout/.test(h));
  assert.equal(startupHints.length, 1);
  assert.match(startupHints[0], /server\(\{ \.\.\. \}\)/);

  writeFileSync(binary, `console.log(${JSON.stringify(encode({ results: [], errors: [{ code: 'APP_UNREACHABLE', message: 'failed' }] }))}); process.exitCode = 2;`);
  writeFileSync(join(root, 'e2e.config.ts'), 'export default {};');
  const config = 'custom.config.ts';
  writeFileSync(join(root, config), "export default { app: server('next dev') };");
  const selected = await runE2eTrial(root, root, binary, { config, timeout: 5000, bail: false, isBaseline: true }, false);
  assert.equal(selected.hints.length, 1);
  assert.match(selected.hints[0], /server\(\{/);
});

// ---------------------------------------------------------------------------
// P2-5: astro.config.* and framework config files excluded by default
// ---------------------------------------------------------------------------

test('P2-5: framework config files like astro.config.mjs are excluded by default in doctor and analyze --list, but allowed explicitly', t => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-batch31-framework-config-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { e2e: '*' } }));
  writeFileSync(join(root, 'e2e.config.ts'), 'export default {};');
  writeFileSync(join(root, 'age.e2e.ts'), '');
  writeFileSync(join(root, 'astro.config.mjs'), 'export default { port: 3000, check: x => x >= 18 && x < 65 };\n');
  writeFileSync(join(root, 'next.config.mjs'), 'export default { check: x => x >= 1 };\n');
  writeFileSync(join(root, 'tailwind.config.ts'), 'export default { check: (x: number) => x >= 1 };\n');
  writeFileSync(join(root, 'src/app.ts'), 'export const adult = (age: number) => age >= 18;\n');

  // Default discovery excludes astro.config.mjs / next.config.mjs / tailwind.config.ts.
  assert.deepEqual(selectScope(root).map(s => s.file), ['src/app.ts']);

  const doctor = diagnoseProject(root, [], { runner: 'e2e' });
  const listed = spawnSync(process.execPath, [CLI, 'analyze', '.', '--runner', 'e2e', '--list', '--format', 'json'], {
    cwd: root, encoding: 'utf8',
  });
  assert.equal(listed.status, 0, listed.stderr + listed.stdout);
  const listReport = JSON.parse(listed.stdout);
  assert.equal(doctor.scope.files, 1);
  assert.equal(doctor.scope.edits, listReport.mutants.length);
  assert.ok(!listReport.mutants.some((m: { location: { file: string } }) => m.location.file.includes('astro.config')));

  // Explicit file targeting still analyzes astro.config.mjs.
  assert.deepEqual(selectScope(root, ['astro.config.mjs']).map(s => s.file), ['astro.config.mjs']);
  const explicit = spawnSync(process.execPath, [CLI, 'analyze', '.', 'astro.config.mjs', '--runner', 'e2e', '--list', '--format', 'json'], {
    cwd: root, encoding: 'utf8',
  });
  assert.equal(explicit.status, 0, explicit.stderr + explicit.stdout);
  const explicitReport = JSON.parse(explicit.stdout);
  assert.ok(explicitReport.mutants.length >= 2);
});
