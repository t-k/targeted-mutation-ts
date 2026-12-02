import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { computeCampaignContextDetails, openCheckpoint } from '../src/checkpoint.mjs';
import { compile } from '../src/compiler.mjs';
import { extract, sourceDialect } from '../src/extract.mjs';
import { classifyNodeTestEvents } from '../src/node-test.mjs';
import { attachPlaywrightSpecWitnesses } from '../src/operator-analysis.mjs';
import { readPidStartSignature, terminateRecordedPids } from '../src/playwright.mjs';
import { selectScope } from '../src/scope.mjs';

const CLI = join(process.cwd(), 'bin/tmt.mjs');

function runCli(args, { cwd = process.cwd(), env = process.env, timeout = 60_000 } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: 'utf8', timeout });
}

test('O1/O2: checkpoint fingerprints non-code fixtures and declared env vars without storing plaintext env values, and matches fresh vs resumed CI exits', () => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-v0114-ckpt-'));
  const ckpt = join(root, '.tmt-ckpt.jsonl');
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'test'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'ckpt-fixture-test', type: 'module' }));
    writeFileSync(join(root, 'src/ticket.mjs'), 'export function isAdult(age) {\n  return age >= 18;\n}\n');
    writeFileSync(join(root, 'test/ages.txt'), '17:false\n18:true\n21:true\n');
    writeFileSync(join(root, 'test/ticket.test.mjs'), `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isAdult } from '../src/ticket.mjs';

test('checks ages from fixture', () => {
  const rows = readFileSync(new URL('./ages.txt', import.meta.url), 'utf8').trim().split('\\n');
  for (const row of rows) {
    const [age, expected] = row.split(':');
    assert.equal(isAdult(Number(age)), expected === 'true');
  }
});
`);

    // 1. Initial run with boundary ages (17, 18, 21) -> killed, exit 0.
    const run1 = runCli(['analyze', root, 'src/ticket.mjs', '--runner', 'node', '--test', 'test/ticket.test.mjs',
      '--checkpoint', ckpt, '--fail-on-gaps', '--format', 'json']);
    assert.equal(run1.status, 0, run1.stderr + run1.stdout);
    const json1 = JSON.parse(run1.stdout);
    assert.equal(json1.gate.exitCode, 0);
    assert.equal(json1.gate.reason, 'passed');

    // 2. Remove boundary cases from fixture ONLY (source and test code are byte-identical).
    writeFileSync(join(root, 'test/ages.txt'), '21:true\n');

    const resumedWeak = runCli(['analyze', root, 'src/ticket.mjs', '--runner', 'node', '--test', 'test/ticket.test.mjs',
      '--checkpoint', ckpt, '--fail-on-gaps', '--format', 'json']);
    const freshWeak = runCli(['analyze', root, 'src/ticket.mjs', '--runner', 'node', '--test', 'test/ticket.test.mjs',
      '--fail-on-gaps', '--format', 'json']);
    assert.equal(resumedWeak.status, 2, `expected exit 2 on weakened fixture resume, got ${resumedWeak.status}\n${resumedWeak.stderr}`);
    assert.equal(freshWeak.status, 2, `expected exit 2 on fresh weak run, got ${freshWeak.status}`);
    const resumedWeakJson = JSON.parse(resumedWeak.stdout);
    assert.equal(resumedWeakJson.checkpoint.resumed, false);
    assert.deepEqual(resumedWeakJson.checkpoint.invalidationCategories, ['fixture']);
    assert.match(resumedWeakJson.checkpoint.invalidationReason, /fixture files changed/);

    // 3. Reverse direction: restore boundary cases in fixture ONLY -> resumed run must kill and exit 0.
    writeFileSync(join(root, 'test/ages.txt'), '17:false\n18:true\n21:true\n');
    const resumedStrong = runCli(['analyze', root, 'src/ticket.mjs', '--runner', 'node', '--test', 'test/ticket.test.mjs',
      '--checkpoint', ckpt, '--fail-on-gaps', '--format', 'json']);
    assert.equal(resumedStrong.status, 0, `expected exit 0 on restored fixture resume, got ${resumedStrong.status}\n${resumedStrong.stderr}`);
    const resumedStrongJson = JSON.parse(resumedStrong.stdout);
    assert.equal(resumedStrongJson.checkpoint.resumed, false);
    assert.deepEqual(resumedStrongJson.checkpoint.invalidationCategories, ['fixture']);

    // 4. Declared env var invalidates checkpoint and NEVER stores secret value in plaintext.
    const secretA = 'SUPER_SECRET_TOKEN_ALPHA_999';
    const secretB = 'SUPER_SECRET_TOKEN_BETA_888';
    const envCkpt = join(root, '.tmt-env-ckpt.jsonl');
    const detailsA = computeCampaignContextDetails([], { runner: 'node', 'checkpoint-env': ['MY_BEHAVIOR_KEY'] }, root, { MY_BEHAVIOR_KEY: secretA });
    const storeA = openCheckpoint(envCkpt, detailsA.context, detailsA);
    assert.equal(storeA.matched, false);
    const rawCkpt = readFileSync(envCkpt, 'utf8');
    assert.ok(!rawCkpt.includes(secretA), 'checkpoint file must not store environment variable values in plaintext');

    const detailsB = computeCampaignContextDetails([], { runner: 'node', 'checkpoint-env': ['MY_BEHAVIOR_KEY'] }, root, { MY_BEHAVIOR_KEY: secretB });
    assert.notEqual(detailsA.envHash, detailsB.envHash);
    assert.notEqual(detailsA.context, detailsB.context);
    const storeB = openCheckpoint(envCkpt, detailsB.context, detailsB);
    assert.equal(storeB.matched, false);
    assert.deepEqual(storeB.invalidationCategories, ['env']);
    assert.match(storeB.invalidationReason, /environment variables changed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('O3: multiline logical operand survives --lines and --since scans with identical mutation ID', () => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-v0114-multiline-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'test'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'multiline-test', type: 'module' }));
    writeFileSync(join(root, 'src/scheduler.mjs'), [
      'export function canRun(job) {',
      '  return (',
      '    job.enabled &&',
      '    job.ready &&',
      '    !job.paused',
      '  );',
      '}',
    ].join('\n') + '\n');
    writeFileSync(join(root, 'test/scheduler.test.mjs'), `
import assert from 'node:assert/strict';
import test from 'node:test';
import { canRun } from '../src/scheduler.mjs';
test('runs active job', () => {
  assert.equal(canRun({ enabled: true, ready: true, paused: false }), true);
});
`);

    const fullList = JSON.parse(runCli(['analyze', root, 'src/scheduler.mjs', '--runner', 'node', '--list', '--format', 'json']).stdout);
    const line3 = fullList.mutants.filter(m => m.rule === 'ignored-operand/v1' && m.location.line === 3);
    const line4 = fullList.mutants.filter(m => m.rule === 'ignored-operand/v1' && m.location.line === 4);
    const line5 = fullList.mutants.filter(m => m.rule === 'ignored-operand/v1' && m.location.line === 5);
    assert.ok(line3.length >= 1, 'expected ignored-operand on first line (line 3)');
    assert.ok(line4.length >= 1, 'expected ignored-operand on middle line (line 4)');
    assert.ok(line5.length >= 1, 'expected ignored-operand on final line (line 5)');

    for (const [targetLine, expected] of [[3, line3], [4, line4], [5, line5]]) {
      const focused = JSON.parse(runCli(['analyze', root, 'src/scheduler.mjs', '--runner', 'node', '--lines', `src/scheduler.mjs:${targetLine}`, '--list', '--format', 'json']).stdout);
      const matched = focused.mutants.filter(m => m.rule === 'ignored-operand/v1' && m.location.line === targetLine);
      assert.ok(matched.length >= 1, `expected --lines ${targetLine} to keep ignored-operand/v1`);
      assert.deepEqual(matched.map(m => m.id), expected.map(m => m.id), `mutation IDs must match unscoped run for line ${targetLine}`);
    }

    // Also verify --since on a modified multiline operand line.
    execFileSync('git', ['-C', root, 'init', '-q']);
    execFileSync('git', ['-C', root, 'add', '.']);
    execFileSync('git', ['-C', root, '-c', 'user.name=T', '-c', 'user.email=t@e.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init']);
    writeFileSync(join(root, 'src/scheduler.mjs'), [
      'export function canRun(job) {',
      '  return (',
      '    job.enabled &&',
      '    job.ready &&',
      '    !job.paused &&',
      '    !job.locked',
      '  );',
      '}',
    ].join('\n') + '\n');
    const sinceRes = JSON.parse(runCli(['analyze', root, 'src/scheduler.mjs', '--runner', 'node', '--since', 'HEAD', '--list', '--format', 'json']).stdout);
    const lockedMutant = sinceRes.mutants.find(m => m.rule === 'ignored-operand/v1' && m.location.line === 6);
    assert.ok(lockedMutant, `expected --since HEAD to include new multiline operand on line 6, got ${JSON.stringify(sinceRes.mutants)}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('O4: --since passes --text to git diff so .gitattributes binary does not drop changed JS/TS lines', () => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-v0114-gitattr-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, '.gitattributes'), '*.mjs binary\n');
    writeFileSync(join(root, 'src/app.mjs'), 'export const ok = (x) => x > 10;\n');
    execFileSync('git', ['-C', root, 'init', '-q']);
    execFileSync('git', ['-C', root, 'add', '.']);
    execFileSync('git', ['-C', root, '-c', 'user.name=T', '-c', 'user.email=t@e.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init']);
    writeFileSync(join(root, 'src/app.mjs'), 'export const ok = (x) => x > 20;\n');

    const scoped = selectScope(root, ['src/app.mjs'], { since: 'HEAD' });
    assert.equal(scoped.length, 1);
    assert.equal(scoped[0].selected(1), true, 'line 1 must be selected even with .gitattributes *.mjs binary');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('O5: Node baseline load failure preserves bracketed error code and first application frame', () => {
  const stderr = [
    'node:internal/modules/run_main:107',
    '    triggerUncaughtException(err, true);',
    '    ^',
    'AssertionError [ERR_ASSERTION]: deliberate red baseline',
    '    at file:///tmp/app/test/failure.mjs:2:8',
    '    at ModuleJob.run (node:internal/modules/esm/module_job:274:25)',
  ].join('\n');
  const classified = classifyNodeTestEvents({
    events: [
      { type: 'test:fail', file: 'test/failure.mjs', name: 'test/failure.mjs', nesting: 0, line: 1, column: 1, error: { message: 'test failed' } },
    ],
    fileStderr: { 'test/failure.mjs': stderr },
  }, 1, ['test/failure.mjs']);
  assert.equal(classified.status, 'error');
  assert.match(classified.errors[0], /AssertionError \[ERR_ASSERTION\]: deliberate red baseline/);
  assert.match(classified.errors[0], /test\/failure\.mjs:2:8/);
});

test('O7: Node instrumented and --audit runs assign identical public IDs to common edits', () => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-v0114-node-ids-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'test'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'node-ids-test', type: 'module' }));
    writeFileSync(join(root, 'src/calc.mjs'), [
      'export function score(x, flag) {',
      '  if (x >= 10 && flag) return x + 1;',
      '  return 0;',
      '}',
    ].join('\n') + '\n');
    writeFileSync(join(root, 'test/calc.test.mjs'), `
import assert from 'node:assert/strict';
import test from 'node:test';
import { score } from '../src/calc.mjs';
test('scores', () => {
  assert.equal(score(10, true), 11);
  assert.equal(score(9, true), 0);
  assert.equal(score(10, false), 0);
});
`);
    const normal = JSON.parse(runCli(['analyze', root, 'src/calc.mjs', '--runner', 'node', '--test', 'test/calc.test.mjs', '--format', 'json']).stdout);
    const audit = JSON.parse(runCli(['analyze', root, 'src/calc.mjs', '--runner', 'node', '--test', 'test/calc.test.mjs', '--audit', '--format', 'json']).stdout);
    const keyOf = m => `${m.location.file}:${m.edit?.[0]}:${m.edit?.[1]}:${m.rule}:${m.replacement}`;
    const normalByKey = new Map(normal.mutants.map(m => [keyOf(m), m]));
    let common = 0;
    for (const am of audit.mutants) {
      const nm = normalByKey.get(keyOf(am));
      if (!nm) continue;
      common++;
      assert.equal(am.id, nm.id, `expected matching ID for ${keyOf(am)}: audit=${am.id} vs normal=${nm.id}`);
    }
    assert.ok(common >= 3, `expected at least 3 common edits, got ${common}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('O8: --list warns and emits configNotice when targeted-mutation.config.mjs is skipped', () => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-v0114-mjs-list-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      name: 'mjs-list-test',
      type: 'module',
      targetedMutation: { files: ['src/inventory.mjs'] },
    }));
    writeFileSync(join(root, 'targeted-mutation.config.mjs'), 'export default { files: ["src/pricing.mjs"] };\n');
    writeFileSync(join(root, 'src/pricing.mjs'), 'export const p = (x) => x >= 10;\n');
    writeFileSync(join(root, 'src/inventory.mjs'), 'export const inv = (x) => x >= 5;\n');

    const res = runCli(['analyze', root, '--list', '--format', 'json']);
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(res.stderr, /Skipped executable config targeted-mutation\.config\.mjs in --list mode/);
    assert.match(res.stderr, /package\.json#targetedMutation/);
    const json = JSON.parse(res.stdout);
    assert.equal(json.configNotice?.skipped, 'targeted-mutation.config.mjs');
    assert.equal(json.configNotice?.used, 'package.json#targetedMutation');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('O9: extract and sourceDialect infer TSX case-insensitively for .TSX files', () => {
  assert.equal(sourceDialect('Upper.TSX'), 'tsx');
  assert.equal(sourceDialect('Upper.JSX'), 'tsx');
  const code = 'export const View = ({ n }: { n: number }) => <div>{n >= 10}</div>;\n';
  const ext = extract(code, { file: 'Upper.TSX' });
  assert.notEqual(ext.path, 'diagnostic', `expected Upper.TSX to extract cleanly, got ${JSON.stringify(ext)}`);
  assert.equal(ext.candidates.length, 1);
  assert.equal(ext.candidates[0].operator, '>=');
});

test('O10: standalone compiler applies one diagnostic policy to invalid JSX entities across native, explicit, sourcemap, es2018, and SharedArrayBuffer inputs', () => {
  const invalidSrc = 'export const a = <div title="&#x110000;" />;\n';
  const validBoundary = 'export const a = <div title="&#x10FFFF;" />;\n';
  const invalidBytes = Buffer.from(invalidSrc, 'utf8');
  const sab = new SharedArrayBuffer(invalidBytes.length);
  const sabView = new Uint8Array(sab);
  sabView.set(invalidBytes);

  for (const input of [invalidSrc, invalidBytes, sab, sabView]) {
    for (const opts of [
      { file: 'a.tsx' },
      { file: 'a.tsx', module: 'esm' },
      { file: 'a.tsx', sourceMap: true },
      { file: 'a.tsx', target: 'es2018' },
    ]) {
      const res = compile(input, opts);
      assert.equal(res.code, null, `expected diagnostic rejection for ${JSON.stringify(opts)}`);
      assert.ok(res.diagnostics.length >= 1);
      assert.equal(res.diagnostics[0].code, 'INVALID_JSX_ENTITY');
      assert.equal(res.diagnostics[0].file, 'a.tsx');
      assert.ok(res.diagnostics[0].start > 0 && res.diagnostics[0].end > res.diagnostics[0].start);
    }
  }
  for (const opts of [{ file: 'a.tsx' }, { file: 'a.tsx', target: 'es2018' }]) {
    const ok = compile(validBoundary, opts);
    assert.equal(typeof ok.code, 'string', `expected U+10FFFF boundary entity to compile for ${JSON.stringify(opts)}`);
    assert.equal(ok.diagnostics.length, 0);
  }
});

test('O11: CLI help documents --checkpoint FILE as required argument', () => {
  const res = runCli(['--help']);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /--checkpoint FILE\b/);
  assert.doesNotMatch(res.stdout, /--checkpoint \[FILE\]/);
});

test('O16: CLI handles EPIPE cleanly without unhandled exception stack trace', async () => {
  const code = await new Promise((resolveDone, rejectDone) => {
    const child = spawn(process.execPath, [CLI, '--help'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.stdout.once('data', () => { child.stdout.destroy(); });
    child.on('error', rejectDone);
    child.on('close', exitCode => resolveDone({ exitCode, stderr }));
  });
  assert.equal(code.stderr, '', `expected clean EPIPE exit with no stderr, got: ${code.stderr}`);
});

test('O12: --audit --progress emits baseline, recording, and audit phase progress with elapsed timings', () => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-v0114-audit-prog-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'test'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'audit-progress-test', type: 'module' }));
    writeFileSync(join(root, 'src/rate.mjs'), 'export const discount = (n) => n >= 10 ? 5 : 0;\n');
    writeFileSync(join(root, 'test/rate.test.mjs'), `
import assert from 'node:assert/strict';
import test from 'node:test';
import { discount } from '../src/rate.mjs';
test('discount', () => {
  assert.equal(discount(10), 5);
  assert.equal(discount(9), 0);
});
`);
    const res = runCli(['analyze', root, 'src/rate.mjs', '--runner', 'node', '--test', 'test/rate.test.mjs', '--audit', '--progress', '--format', 'json']);
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(res.stderr, /Baseline passed/);
    assert.match(res.stderr, /Mutants: \d+\/\d+ completed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('O13: attachPlaywrightSpecWitnesses matches diagnostic rule identity without cross-attaching to sibling comparison-threshold/v1', () => {
  const site = 'site-cmp-1';
  const loc = { file: 'src/price.ts', line: 10, column: 12, start: 100, end: 102 };
  const allMutants = [
    { id: 'm-boundary', site, location: loc, rule: 'comparison-boundary/v1', operator: '>=', edit: [100, 102], replacement: '>', status: 'survived' },
    { id: 'm-threshold', site, location: loc, rule: 'comparison-threshold/v1', operator: '>=', edit: [100, 105], replacement: '>= (10 + 1)', status: 'survived' },
  ];
  const diagnostics = [
    { kind: 'INPUT GAP', site, location: loc, rule: 'comparison-boundary/v1', operator: '>=', mutations: [{ rule: 'comparison-boundary/v1', edit: [100, 102], replacement: '>' }] },
    { kind: 'INPUT GAP', site, location: loc, rule: 'comparison-threshold/v1', operator: '>=', mutations: [{ rule: 'comparison-threshold/v1', edit: [100, 105], replacement: '>= (10 + 1)' }] },
  ];
  const prepared = {
    specification: {
      playwright: [
        {
          file: 'src/price.ts',
          line: 10,
          rule: 'comparison-boundary/v1',
          requirement: 'Boundary at 10 must be covered',
          witness: 'test("boundary", async () => {});',
        },
        {
          file: 'src/price.ts',
          line: 10,
          rule: 'comparison-threshold/v1',
          requirement: 'Threshold at 11 must be covered',
          witness: 'test("threshold", async () => {});',
        },
      ],
    },
    attempt: ({ isBaseline, trial }) => {
      const baseTest = { id: 't1', project: 'chromium', file: 'e2e/app.spec.ts', name: 'base', status: 'passed' };
      if (isBaseline) return { status: 'passed', tests: [baseTest] };
      if (!trial) return { status: 'passed', witnessFile: 'e2e/w.spec.ts', tests: [baseTest, { id: 'w1', project: 'chromium', file: 'e2e/w.spec.ts', name: 'w', status: 'passed' }] };
      return { status: 'failed', witnessFile: 'e2e/w.spec.ts', tests: [baseTest, { id: 'w1', project: 'chromium', file: 'e2e/w.spec.ts', name: 'w', status: 'failed' }] };
    },
  };
  const { diagnostics: out } = attachPlaywrightSpecWitnesses(prepared, diagnostics, allMutants);
  assert.equal(out.length, 2);
  assert.equal(out[0].requirement, 'Boundary at 10 must be covered');
  assert.equal(out[0].verification.rewriteWithWitness, 'failed');
  assert.equal(out[1].requirement, 'Threshold at 11 must be covered');
  assert.equal(out[1].verification.rewriteWithWitness, 'failed');

  // When only comparison-boundary/v1 is specified, sibling comparison-threshold/v1 must NOT inherit it.
  const singleSpecPrepared = {
    ...prepared,
    specification: { playwright: [prepared.specification.playwright[0]] },
  };
  const { diagnostics: singleOut } = attachPlaywrightSpecWitnesses(singleSpecPrepared, diagnostics, allMutants);
  assert.equal(singleOut[0].requirement, 'Boundary at 10 must be covered');
  assert.equal(singleOut[1].requirement, undefined);

  // When only comparison-boundary/v1 is diagnosed initially, a survived sibling comparison-threshold/v1
  // at the same site still receives its own spec witness with exact trial edit/replacement.
  const seenTrials = [];
  const thresholdOnlySpec = {
    specification: { playwright: [prepared.specification.playwright[1]] },
    attempt: args => {
      if (args.trial) seenTrials.push(args.trial);
      return prepared.attempt(args);
    },
  };
  const { diagnostics: seededOut } = attachPlaywrightSpecWitnesses(thresholdOnlySpec, [diagnostics[0]], allMutants);
  assert.equal(seededOut.length, 2);
  assert.equal(seededOut[0].requirement, undefined);
  assert.equal(seededOut[1].rule, 'comparison-threshold/v1');
  assert.equal(seededOut[1].requirement, 'Threshold at 11 must be covered');
  assert.equal(seenTrials.length, 1);
  assert.deepEqual(seenTrials[0].edit, [100, 105]);
  assert.equal(seenTrials[0].replacement, '>= (10 + 1)');
});

test('O1/O2 extra: >4MiB fixture, nested fixtures/test-results/expected.json, and trimmed --checkpoint-file protection', () => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-v0114-large-ckpt-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'fixtures', 'test-results'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'large-ckpt', type: 'module' }));
    writeFileSync(join(root, 'src/a.mjs'), 'export const f = x => x >= 1;\n');
    const bigPath = join(root, 'fixtures/big.csv');
    const pad = 'a'.repeat(4 * 1024 * 1024 + 1024);
    writeFileSync(bigPath, pad + '1\n');
    const d1 = computeCampaignContextDetails([], { runner: 'node' }, root);
    writeFileSync(bigPath, pad + '2\n');
    const d2 = computeCampaignContextDetails([], { runner: 'node' }, root);
    assert.notEqual(d1.fixtureHash, d2.fixtureHash, 'changing a >4MiB fixture at identical byte size must change fixtureHash');
    assert.notEqual(d1.context, d2.context);

    // Nested fixtures/test-results/expected.json must NOT be skipped
    const nestedFixture = join(root, 'fixtures/test-results/expected.json');
    writeFileSync(nestedFixture, '{"ok":true}\n');
    const d3 = computeCampaignContextDetails([], { runner: 'node' }, root);
    writeFileSync(nestedFixture, '{"ok":false}\n');
    const d4 = computeCampaignContextDetails([], { runner: 'node' }, root);
    assert.notEqual(d3.context, d4.context, 'changing fixtures/test-results/expected.json must invalidate checkpoint');

    // Output collision protection for --checkpoint-file including whitespace trimming
    const declaredPath = join(root, 'fixtures/cases.txt');
    writeFileSync(declaredPath, 'original-content\n');
    const bad = runCli(['analyze', root, 'src/a.mjs', '--runner', 'node', '--list',
      '--checkpoint-file', ' fixtures/cases.txt ', '--json-out', declaredPath]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /Refusing to use project input file as --json-out output/);
    assert.equal(readFileSync(declaredPath, 'utf8'), 'original-content\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('O14: terminateRecordedPids requires matching lstart signature on Unix and refuses missing or mismatched signatures', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-v0114-pids-'));
  const pidsFile = join(root, 'pids.jsonl');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    detached: process.platform !== 'win32',
    stdio: 'ignore',
  });
  const isAlive = pid => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  try {
    assert.ok(child.pid > 1);
    if (process.platform !== 'win32') {
      // 1. Missing lstart must NOT kill the process.
      writeFileSync(pidsFile, JSON.stringify({ kind: 'webServer', pid: child.pid }) + '\n', 'utf8');
      terminateRecordedPids(pidsFile);
      assert.equal(isAlive(child.pid), true, 'PID without lstart must not be killed on Unix');

      // 2. Mismatched lstart must NOT kill the process.
      writeFileSync(pidsFile, JSON.stringify({ kind: 'webServer', pid: child.pid, lstart: 'Mon Jan  1 00:00:00 1970' }) + '\n', 'utf8');
      terminateRecordedPids(pidsFile);
      assert.equal(isAlive(child.pid), true, 'PID with mismatched lstart must not be killed on Unix');
    }

    // 3. Matching lstart MUST terminate the process.
    const sig = readPidStartSignature(child.pid);
    writeFileSync(pidsFile, JSON.stringify({ kind: 'webServer', pid: child.pid, ...(sig ? { lstart: sig } : {}) }) + '\n', 'utf8');
    terminateRecordedPids(pidsFile);
    await new Promise(resolveWait => setTimeout(resolveWait, 150));
    assert.equal(isAlive(child.pid), false, `expected recorded PID ${child.pid} with matching lstart to be terminated`);
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});
