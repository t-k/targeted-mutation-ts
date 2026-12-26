import assert from 'node:assert/strict';
import { execFileSync, fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { openCheckpoint } from '../src/checkpoint.mjs';
import { withoutTestFiles } from '../src/scope.mjs';

const CLI = resolve('bin/tmt.mjs');
const REPO_NODE_MODULES = (() => {
  for (let dir = resolve('.'); ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules');
    if (existsSync(join(candidate, 'vitest'))) return candidate;
    if (dir === dirname(dir)) break;
  }
  return resolve('node_modules');
})();

function makeProject(t: TestContext, files: Record<string, string>, { linkNodeModules = true }: { linkNodeModules?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-astra-max-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries({ 'package.json': '{"type":"module"}', ...files })) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  if (linkNodeModules) {
    symlinkSync(REPO_NODE_MODULES, join(root, 'node_modules'), 'dir');
  }
  return root;
}

function runTmt(root: string, args: string[], expectedCode: number, env = process.env) {
  const run = spawnSync(process.execPath, [CLI, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 120_000,
    env,
  });
  assert.equal(run.status, expectedCode, `exit=${run.status}\nstderr:\n${run.stderr}\nstdout:\n${run.stdout.slice(0, 2000)}`);
  return { raw: run.stdout, stderr: run.stderr, json: JSON.parse(run.stdout) };
}

function makeE2eProject(t: TestContext, cliScript: string, extraFiles: Record<string, string> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-astra-e2e-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (file: string, data: string) => {
    const full = join(root, file);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, data);
  };
  put('package.json', JSON.stringify({ type: 'module', devDependencies: { e2e: '*' } }));
  put('e2e.config.ts', 'export default {};');
  put('age.e2e.ts', 'test("age", () => {});');
  put('node_modules/e2e/package.json', JSON.stringify({ name: 'e2e', version: '1.0.0', exports: './cli.mjs', bin: { e2e: 'cli.mjs' } }));
  put('node_modules/e2e/cli.mjs', cliScript);
  for (const [file, data] of Object.entries(extraFiles)) put(file, data);
  return root;
}

// ---------------------------------------------------------------------------
// M1: Vitest warm re-execution preserves original external hook order
// ---------------------------------------------------------------------------
test('M1: Vitest warm re-execution preserves external hook order registered before setup hooks', t => {
  const root = makeProject(t, {
    'package.json': JSON.stringify({ type: 'module', devDependencies: { vitest: '*' } }),
    'vitest.config.ts': `export default {
      test: {
        setupFiles: ['./setup.ts'],
        include: ['a.test.ts'],
      },
    };`,
    'setup.ts': `
      import 'fake-ext-hooks';
      import { beforeEach, afterEach } from 'vitest';
      beforeEach(() => { (globalThis.__hookOrder ??= []).push('setup-before'); });
      afterEach(() => { (globalThis.__hookOrder ??= []).push('setup-after'); });
    `,
    'a.ts': `
      export const mul = (a: number, b: number) => a * b;
      export const check = (n: number) => n >= 10;
    `,
    'a.test.ts': `
      import { describe, it, expect } from 'vitest';
      import { mul, check } from './a';
      describe('hook order across warm trials', () => {
        it('first test observes ext-before then setup-before', () => {
          expect(globalThis.__hookOrder).toEqual(['ext-before', 'setup-before']);
          expect(mul(2, 3)).toBe(6);
          expect(check(10)).toBe(true);
          expect(check(9)).toBe(false);
        });
        it('second test observes setup-after then ext-after (LIFO) from first test', () => {
          expect(globalThis.__hookOrder).toEqual([
            'ext-before', 'setup-before',
            'setup-after', 'ext-after',
            'ext-before', 'setup-before',
          ]);
          expect(mul(3, 4)).toBe(12);
        });
      });
    `,
  }, { linkNodeModules: false });

  // Create a local node_modules with symlinks to real deps plus our fake external hook package.
  mkdirSync(join(root, 'node_modules', 'fake-ext-hooks'), { recursive: true });
  for (const dep of ['vitest', '@vitest', 'vite', 'tinypool', 'tinyspy', 'chai', 'expect-type', 'magic-string', 'pathe', 'std-env', 'strip-literal', 'why-is-node-running', 'birpc', 'esbuild', 'fdir', 'picomatch', 'tinybench', 'tinyexec', 'tinyglobby', 'tinyrainbow', '@types']) {
    const src = join(REPO_NODE_MODULES, dep);
    if (existsSync(src)) symlinkSync(src, join(root, 'node_modules', dep), 'dir');
  }
  writeFileSync(join(root, 'node_modules', 'fake-ext-hooks', 'package.json'), JSON.stringify({
    name: 'fake-ext-hooks',
    version: '1.0.0',
    type: 'module',
    exports: './index.mjs',
  }));
  writeFileSync(join(root, 'node_modules', 'fake-ext-hooks', 'index.mjs'), `
    import { beforeEach, afterEach } from 'vitest';
    let firstInFile = true;
    beforeEach(() => {
      if (firstInFile) {
        globalThis.__hookOrder = [];
        firstInFile = false;
      }
      globalThis.__hookOrder.push('ext-before');
    });
    afterEach(() => {
      globalThis.__hookOrder.push('ext-after');
      if (globalThis.__hookOrder.length >= 6) firstInFile = true;
    });
  `);

  const { json } = runTmt(root, ['analyze', '.', 'a.ts', '--runner', 'vitest', '--format', 'json'], 0);
  assert.equal(json.evaluation, 'evaluated');
  assert.equal(json.operatorExecution, 'session');
  assert.ok(json.mutants.length >= 2);
  assert.ok(json.mutants.every((m: { status: string }) => m.status === 'killed'), JSON.stringify(json.mutants));
});

// ---------------------------------------------------------------------------
// M2: Browser --audit-ignores marks evaluation incomplete when actualStatus === 'error'
// ---------------------------------------------------------------------------
test('M2: e2e --audit-ignores marks evaluation incomplete when audited trial errors', t => {
  const row = { id: 'a', file: 'age.e2e.ts', titlePath: ['age'], status: 'passed' };
  // Baseline passes; any mutated source returns an e2e APP_UNREACHABLE error.
  const errorOnTrialCli = `
    import { readFileSync, writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const out = args[args.indexOf('--output') + 1];
    const src = readFileSync('app.mjs', 'utf8');
    if (src.includes('x > 18')) {
      writeFileSync(out + '/report.json', JSON.stringify({
        schemaVersion: 'report-1',
        run: { status: 'error', exitCode: 1, results: [], errors: [{ code: 'APP_UNREACHABLE', message: 'App exited before becoming ready (exit code 1)' }], serialGroups: [] },
      }));
      process.exit(1);
    }
    writeFileSync(out + '/report.json', JSON.stringify({
      schemaVersion: 'report-1',
      run: { status: 'passed', exitCode: 0, results: [${JSON.stringify(row)}], errors: [], serialGroups: [] },
    }));
  `;
  const root = makeE2eProject(t, errorOnTrialCli, {
    'app.mjs': '// tmt:ignore intentional\nexport const adult = x => x >= 18;\n',
  });

  const { json } = runTmt(root, ['analyze', '.', 'app.mjs', '--runner', 'e2e', '--test', 'age.e2e.ts', '--audit-ignores', '--format', 'json'], 3);
  assert.equal(json.evaluation, 'incomplete');
  assert.equal(json.mutants.length, 1);
  assert.equal(json.mutants[0].status, 'ignored');
  assert.equal(json.mutants[0].auditStatus, 'error');
});

// ---------------------------------------------------------------------------
// M3 + N3: Node streaming checkpoint excludes _cachedDiagnostic and skips inapplicable survivors
// ---------------------------------------------------------------------------
test('M3 + N3: Node streaming checkpoint strips _cachedDiagnostic and does not persist inapplicable survivors as INPUT GAP', t => {
  const root = makeProject(t, {
    'a.ts': `
      export const hasKey = (k: string, o: Record<string, unknown>) => k in o;
      export const fee = (a: number, b: number) => a * b;
    `,
    'a.test.mjs': `
      import test from 'node:test';
      import { hasKey, fee } from './a.ts';
      test('exercises hasKey with null-prototype object and weak fee', () => {
        if (process.env.FORCE_PLAIN && process.env.TMT_NODE_OBS_DIR) throw Error('plain only');
        const dict = Object.create(null);
        dict.x = 1;
        hasKey('x', dict);
        fee(2, 3);
      });
    `,
  });

  const args = ['analyze', '.', 'a.ts', '--runner', 'node', '--test', 'a.test.mjs', '--checkpoint', 'ckpt.jsonl', '--format', 'json', '--fail-on-gaps'];
  const first = runTmt(root, args, 2);
  assert.equal(first.json.operatorExecution, 'instrumented-baseline');

  // Verify inapplicable own-key/v1 was settled to ignored in first run and NOT persisted as survived+INPUT GAP.
  const ownKeyMutant = first.json.mutants.find((m: { rule?: string }) => m.rule === 'own-key/v1');
  assert.ok(ownKeyMutant, 'expected own-key/v1 mutant');
  assert.equal(ownKeyMutant.status, 'ignored');
  const ckptText = readFileSync(join(root, 'ckpt.jsonl'), 'utf8');
  assert.doesNotMatch(ckptText, /"own-key\/v1".*"status":"survived"/);
  assert.doesNotMatch(ckptText, /"inapplicable"/);

  // Resume on instrumented path: restored fee mutant must not leak _cachedDiagnostic into public JSON.
  const resumedInst = runTmt(root, args, 2);
  assert.equal(resumedInst.json.operatorExecution, 'instrumented-baseline');
  assert.ok(resumedInst.json.checkpoint.applied >= 1);
  assert.equal(resumedInst.raw.includes('_cachedDiagnostic'), false, 'public JSON must not contain _cachedDiagnostic');
  for (const m of resumedInst.json.mutants) {
    assert.equal('_cachedDiagnostic' in m, false);
  }

  // Also verify source-rewrite fallback applies suppressEnclosingDiagnostics on restored diagnostics.
  const ckptLines = readFileSync(join(root, 'ckpt.jsonl'), 'utf8').trimEnd().split('\n');
  const startedLine = JSON.parse(ckptLines[1]);
  const ownKeyKey = `a.ts:${ownKeyMutant.edit[0]}:${ownKeyMutant.edit[1]}:${ownKeyMutant.rule}:${ownKeyMutant.replacement}`;
  writeFileSync(join(root, 'ckpt.jsonl'), [
    ...ckptLines,
    JSON.stringify({
      event: 'outcome',
      key: ownKeyKey,
      context: startedLine.context,
      outcome: {
        status: 'survived',
        evidence: 'reexecuted',
        diagnostic: {
          kind: 'INPUT GAP',
          site: ownKeyMutant.site ?? ownKeyMutant.id,
          location: ownKeyMutant.location,
          rule: ownKeyMutant.rule,
          inapplicable: 'synthetic inapplicable reason',
        },
      },
    }),
  ].join('\n') + '\n');

  const resumedPlain = runTmt(root, args, 2, { ...process.env, FORCE_PLAIN: '1' });
  assert.equal(resumedPlain.json.operatorExecution, 'source-rewrite');
  const plainOwnKey = resumedPlain.json.mutants.find((m: { rule?: string }) => m.rule === 'own-key/v1');
  assert.equal(plainOwnKey?.status, 'ignored');
  assert.equal(plainOwnKey?.statusReason, 'synthetic inapplicable reason');
  assert.equal(resumedPlain.json.diagnostics.some((d: { rule?: string }) => d.rule === 'own-key/v1'), false);
});

// ---------------------------------------------------------------------------
// M4: Source-rewrite --audit-ignores includes non-comparison mutants (arithmetic-swap)
// ---------------------------------------------------------------------------
test('M4: source-rewrite --audit-ignores audits tmt:ignore non-comparison mutants while excluding Stryker disable', t => {
  const root = makeProject(t, {
    'a.ts': [
      '// tmt:ignore[arithmetic-swap] intentional mul',
      'export const mul = (a: number, b: number) => a * b;',
      '// Stryker disable next-line all',
      'export const add = (a: number, b: number) => a + b;',
    ].join('\n'),
    'a.test.mjs': `
      import test from 'node:test';
      import assert from 'node:assert/strict';
      import { mul, add } from './a.ts';
      test('checks mul and add', () => {
        assert.equal(mul(2, 3), 6);
        assert.equal(add(2, 3), 5);
      });
    `,
  });

  // Node --audit --audit-ignores uses source-rewrite path.
  const { json } = runTmt(root, ['analyze', '.', 'a.ts', '--runner', 'node', '--test', 'a.test.mjs', '--audit', '--audit-ignores', '--format', 'json'], 0);
  assert.equal(json.operatorExecution, 'source-rewrite');
  const mulAudit = json.mutants.find((m: { rule?: string; original?: string }) => m.rule === 'arithmetic-swap/v1' && m.original === 'a * b');
  assert.ok(mulAudit, `expected arithmetic-swap/v1 for a * b in ${JSON.stringify(json.mutants)}`);
  assert.equal(mulAudit.status, 'ignored');
  assert.equal(mulAudit.auditStatus, 'killed');
  assert.equal(mulAudit.statusReason, 'intentional mul');
  assert.equal(json.mutants.some((m: { original?: string }) => m.original === 'a + b'), false, 'Stryker disable must remain excluded');
});

// ---------------------------------------------------------------------------
// M5: withoutTestFiles skips deprecated vitest.workspace.* for Vitest >= 4
// ---------------------------------------------------------------------------
test('M5: withoutTestFiles skips vitest.workspace.* on Vitest >= 4 and preserves it on Vitest 3 / unknown', t => {
  const workspaceFile = "export default [{ test: { include: ['src/keep.ts'] } }];\n";
  const candidateFiles = ['src/keep.ts', 'src/other.ts'];

  // Case 1: package.json specifies Vitest 4
  const v4Pkg = makeProject(t, {
    'package.json': JSON.stringify({ type: 'module', devDependencies: { vitest: '^4.0.0' } }),
    'vitest.workspace.ts': workspaceFile,
    'src/keep.ts': 'export const a = 1;\n',
    'src/other.ts': 'export const b = 2;\n',
  }, { linkNodeModules: false });
  assert.deepEqual(withoutTestFiles(v4Pkg, candidateFiles), ['src/keep.ts', 'src/other.ts']);

  // Case 2: installed node_modules/vitest/package.json is 4.1.0 (even without package.json devDep)
  const v4Installed = makeProject(t, {
    'package.json': JSON.stringify({ type: 'module' }),
    'node_modules/vitest/package.json': JSON.stringify({ name: 'vitest', version: '4.1.0' }),
    'vitest.workspace.ts': workspaceFile,
    'src/keep.ts': 'export const a = 1;\n',
    'src/other.ts': 'export const b = 2;\n',
  }, { linkNodeModules: false });
  assert.deepEqual(withoutTestFiles(v4Installed, candidateFiles), ['src/keep.ts', 'src/other.ts']);

  // Case 3: package.json specifies Vitest 3 -> workspace file still honored
  const v3Pkg = makeProject(t, {
    'package.json': JSON.stringify({ type: 'module', devDependencies: { vitest: '^3.2.0' } }),
    'vitest.workspace.ts': workspaceFile,
    'src/keep.ts': 'export const a = 1;\n',
    'src/other.ts': 'export const b = 2;\n',
  }, { linkNodeModules: false });
  assert.deepEqual(withoutTestFiles(v3Pkg, candidateFiles), ['src/other.ts']);

  // Case 4: Vitest version unknown -> workspace file still honored for compatibility
  const unknownPkg = makeProject(t, {
    'package.json': JSON.stringify({ type: 'module' }),
    'vitest.workspace.ts': workspaceFile,
    'src/keep.ts': 'export const a = 1;\n',
    'src/other.ts': 'export const b = 2;\n',
  }, { linkNodeModules: false });
  assert.deepEqual(withoutTestFiles(unknownPkg, candidateFiles), ['src/other.ts']);
});

// ---------------------------------------------------------------------------
// S1 + S2: --since forwards testProjects/testSpecs to --suggest-assertions & assertion-session caches by project
// ---------------------------------------------------------------------------
test('S1: --since auto-related forwards testProjects and testSpecs into --suggest-assertions', t => {
  const root = makeProject(t, {
    'a.ts': 'export const fee = (cents: number, rate: number) => cents + rate;\n',
    'unit/a.test.ts': `
      import { it, expect } from 'vitest';
      import { fee } from '../a';
      it('charges', () => { expect(fee(200, 3)).toBeGreaterThan(0); });
    `,
    'browser/b.test.ts': "throw Error('browser project must not run');\n",
    'vitest.config.ts': `export default { test: { projects: [
      { test: { name: 'unit', include: ['unit/**/*.test.ts'] } },
      { test: { name: 'browser', include: ['browser/**/*.test.ts'], browser: { enabled: true, instances: [{ browser: 'chromium' }] } } },
    ] } };`,
  });

  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e' },
  });
  git('init', '-q');
  git('add', '.');
  git('commit', '--no-gpg-sign', '-q', '-m', 'base');
  writeFileSync(join(root, 'a.ts'), 'export const fee = (cents: number, rate: number) => cents * rate;\n');
  git('add', 'a.ts');
  git('commit', '--no-gpg-sign', '-q', '-m', 'change');

  const { json } = runTmt(root, ['analyze', '.', '--since', 'HEAD~1', '--suggest-assertions', '--format', 'json'], 2);
  assert.equal(json.evaluation, 'evaluated');
  assert.ok(json.relatedTests?.files === 1 && !json.relatedTests?.wholeSuite, JSON.stringify(json.relatedTests));
  assert.ok(
    json.diagnostics.some((gap: { suggestedTest?: string }) => gap.suggestedTest === 'expect(fee(200, 3)).toBe(600)'),
    JSON.stringify(json.diagnostics),
  );
});

test('S2: assertion-session selects exact (project, file) testSpecs and keys specCache by project', async t => {
  const root = makeProject(t, {
    'shared.test.ts': `
      import { it, expect } from 'vitest';
      it('runs in selected project', () => {
        expect(process.env.PROJ_TAG).toBeTruthy();
      });
    `,
    'vitest.config.ts': `export default { test: { projects: [
      { test: { name: 'projA', include: ['shared.test.ts'], env: { PROJ_TAG: 'A' } } },
      { test: { name: 'projB', include: ['shared.test.ts'], env: { PROJ_TAG: 'B' } } },
    ] } };`,
  });

  const worker = fork(resolve('src/assertion-session.mjs'), [root, ''], { cwd: root, timeout: 30_000 });
  const exit = once(worker, 'exit');
  try {
    const [ready] = await once(worker, 'message');
    assert.equal(ready.ready, true, ready.reason);

    const makeRewrite = (collect: string) => `
      import { appendFileSync } from 'node:fs';
      import { it, expect } from 'vitest';
      it('runs in selected project', () => {
        appendFileSync(${JSON.stringify(collect)}, process.env.PROJ_TAG + '\\n');
        expect(process.env.PROJ_TAG).toBeTruthy();
      });
    `;

    worker.send({
      id: 1,
      testFile: 'shared.test.ts',
      testSpecs: [{ project: 'projA', file: 'shared.test.ts' }],
      collect: 'out-a.txt',
      rewriteContent: makeRewrite('out-a.txt'),
    });
    const [res1] = await once(worker, 'message');
    assert.equal(res1.collected?.trim(), 'A', JSON.stringify(res1));

    // Same testFile, different project: must NOT reuse projA's cached spec.
    worker.send({
      id: 2,
      testFile: 'shared.test.ts',
      testSpecs: [{ project: 'projB', file: 'shared.test.ts' }],
      collect: 'out-b.txt',
      rewriteContent: makeRewrite('out-b.txt'),
    });
    const [res2] = await once(worker, 'message');
    assert.equal(res2.collected?.trim(), 'B', JSON.stringify(res2));
  } finally {
    if (worker.connected) worker.disconnect();
    await exit;
  }
});

// ---------------------------------------------------------------------------
// S3: --audit --checkpoint permits appending latest outcomes for existing keys
// ---------------------------------------------------------------------------
test('S3: openCheckpoint overwrite option and --audit --checkpoint append latest outcomes', t => {
  const root = makeProject(t, {
    'a.ts': 'export const mul = (a: number, b: number) => a * b;\n',
    'a.test.mjs': `
      import test from 'node:test';
      import assert from 'node:assert/strict';
      import { mul } from './a.ts';
      test('checks mul', () => {
        if (process.env.WEAK_TEST) { mul(2, 3); return; }
        assert.equal(mul(2, 3), 6);
      });
    `,
  });

  // Unit check on openCheckpoint overwrite behavior
  const unitCkpt = join(root, 'unit-ckpt.jsonl');
  const s1 = openCheckpoint(unitCkpt, 'ctx-1', {});
  assert.equal(s1.record('k1', { status: 'killed', evidence: 'reexecuted' }), true);
  assert.equal(s1.record('k1', { status: 'survived', evidence: 'reexecuted' }), false);

  const s2 = openCheckpoint(unitCkpt, 'ctx-1', {}, { overwrite: true });
  assert.equal(s2.record('k1', { status: 'survived', evidence: 'reexecuted' }), true);
  assert.equal(s2.recorded, 1);

  const s3 = openCheckpoint(unitCkpt, 'ctx-1', {});
  assert.equal(s3.get('k1')?.status, 'survived');

  // End-to-end check: two --audit --checkpoint runs on the same project/context.
  const auditArgs = ['analyze', '.', 'a.ts', '--runner', 'node', '--test', 'a.test.mjs', '--audit', '--checkpoint', 'audit-ckpt.jsonl', '--format', 'json'];
  const first = runTmt(root, auditArgs, 0);
  assert.ok(first.json.checkpoint.records.recorded >= 1);

  const second = runTmt(root, auditArgs, 2, { ...process.env, WEAK_TEST: '1' });
  assert.ok(second.json.checkpoint.records.recorded >= 1, JSON.stringify(second.json.checkpoint));
  const lines = readFileSync(join(root, 'audit-ckpt.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const outcomes = lines.filter(l => l.event === 'outcome');
  assert.ok(outcomes.length >= 2, `expected appended outcome, got ${outcomes.length}`);
  assert.equal(outcomes.at(-1).outcome.status, 'survived');
});
