import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { applyBaseline, parseBaselineWithReasons, partialRunSelection, serializeBaseline, writeBaseline } from '../src/baseline.mjs';
import { mergeProjectConfig } from '../src/project-config.mjs';
import { candidateOrder } from '../src/shard.mjs';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));

const table = name => {
  const [header, ...rows] = readFileSync(new URL(`../verification/pict/${name}.tsv`, import.meta.url), 'utf8').trim().split(/\r?\n/);
  const names = header.split('\t');
  return rows.map(row => Object.fromEntries(row.split('\t').map((value, index) => [names[index], value])));
};

function project(files) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-review-baseline-')));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content as any);
  }
  return root;
}

const runCli = (args, cwd) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', timeout: 120_000 });

// --- A3: partial-run baseline IDs ----------------------------------------------------------------------------

const twoComparisons = 'export function f(x) { return x > 0; }\nexport function g(x) { return x > 0; }\n';
const gap = line => ({
  kind: 'INPUT GAP',
  rule: 'comparison-boundary/v1',
  location: { file: 'src/a.mjs', line },
  comparison: { expression: 'x > 0' },
  mutations: [{ rule: 'comparison-boundary/v1', original: '>', replacement: '>=' }],
});
const selectionValues = {
  None: {},
  Lines: { lines: ['src/a.mjs:1'] },
  Since: { since: 'HEAD' },
  Shard: { shard: '0/2' },
  Test: { test: ['test/t.test.mjs'] },
  Related: { related: true },
  Project: { project: ['unit'] },
  Spec: { spec: 'spec.json' },
  ExcludeRule: { 'exclude-rule': ['comparison-threshold/v1'] },
  CopyExclude: { 'copy-exclude': ['fixtures'] },
  // Another suite of the project: it may find a gap at only some of the places the usual suite does.
  SuiteConfig: { config: 'vitest.integration.config.ts' },
};

for (const { Selection, Source, Direction, Recorded } of table('baseline-partial-selection')) {
  test(`baseline over a ${Selection} selection from ${Source}: ${Direction} with ${Recorded} places recorded`, () => {
    const values = selectionValues[Selection];
    const configKeys = Source === 'Config' ? new Set(Object.keys(values)) : new Set();
    // Every selection keeps existing entries on write; only a selection made for this run makes IDs ambiguous.
    // --config does not keep the entries a run does not see: a project that always passes it still prunes.
    assert.equal(partialRunSelection(values).length > 0, Selection !== 'None' && Selection !== 'SuiteConfig');
    const selection = partialRunSelection(values, { exclude: configKeys as any, suite: true });
    const partial = Selection !== 'None' && Source === 'Cli';
    assert.equal(selection.length > 0, partial);
    // The recorded finding is the second comparison (`g`); this run sees only the first one (`f`), which takes
    // the same position among the findings and so the same ID.
    const recordedDiagnostics = Recorded === 'All' ? [gap(1), gap(2)] : [gap(2)];
    const recorded = serializeBaseline(recordedDiagnostics).findings.map(entry => ({ ...entry, reason: `accepted line ${entry.line}` }));
    const ambiguous = partial && Recorded === 'Fewer';
    if (Direction === 'Read') {
      const baseline = { ids: new Set(recorded.map(entry => entry.id)), reasons: new Map(), entries: recorded };
      const result = applyBaseline({ diagnostics: [gap(1)] }, baseline, { partialScope: selection.length > 0, readSource: () => twoComparisons });
      assert.equal(result.diagnostics.length, ambiguous ? 1 : 0);
      assert.equal((result.suppressed as any).ambiguous?.length ?? 0, ambiguous ? 1 : 0);
    } else {
      const dir = mkdtempSync(join(tmpdir(), 'tmt-baseline-write-'));
      try {
        const path = join(dir, 'baseline.json');
        writeFileSync(path, JSON.stringify({ version: 2, findings: recorded }, null, 2));
        const written = writeBaseline(path, [gap(1)], {
          evaluation: 'evaluated',
          partialInFile: partialRunSelection(values).length > 0,
          ambiguousScope: selection.length > 0,
          readSource: () => twoComparisons,
        });
        const after = parseBaselineWithReasons(readFileSync(path, 'utf8')).entries;
        if (ambiguous) {
          // The recorded entry keeps its place and its reason; the finding this run saw is not written over it.
          assert.deepEqual(after.map(entry => [entry.line, entry.reason]), [[2, 'accepted line 2']]);
          assert.deepEqual(written.unrecorded?.map(item => [item.file, item.line, item.baselineLine]), [['src/a.mjs', 1, 2]]);
        } else {
          assert.equal(written.unrecorded?.length ?? 0, 0);
          assert.ok(after.some(entry => entry.line === 1));
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
}

test('partialRunSelection names the flags that select part of the run', () => {
  assert.deepEqual(partialRunSelection({ test: ['a'], since: 'HEAD', related: true }), ['--since', '--test', '--related']);
  assert.deepEqual(partialRunSelection({ test: [], project: [] }), []);
  assert.deepEqual(partialRunSelection({ config: 'vitest.unit.config.ts' }), []);
  assert.deepEqual(partialRunSelection({ config: 'vitest.unit.config.ts', test: ['a'] }, { suite: true }), ['--test', '--config']);
  assert.deepEqual(partialRunSelection({ config: 'vitest.unit.config.ts' }, { suite: true, exclude: new Set(['config']) }), []);
});

function a3Project() {
  return project({
    'package.json': '{"name":"a3","type":"module"}\n',
    'src/a.mjs': twoComparisons,
    // Kills the boundary of f only.
    'test/f.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { f, g } from '../src/a.mjs';\ntest('f', () => { assert.equal(f(0), false); assert.equal(f(1), true); g(5); });\n",
    // Kills the boundary of g only.
    'test/g.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { f, g } from '../src/a.mjs';\ntest('g', () => { assert.equal(g(0), false); assert.equal(g(1), true); f(5); });\n",
  });
}

test('A3 CLI: a --test run does not hide a finding behind the entry recorded for another occurrence', () => {
  const dir = a3Project();
  try {
    const write = runCli(['analyze', '.', '--runner', 'node', '--test', 'test/f.test.mjs', '--write-baseline', 'b.json', '--format', 'json'], dir);
    assert.equal(write.status, 2, write.stderr);
    const recorded = JSON.parse(readFileSync(join(dir, 'b.json'), 'utf8')).findings;
    assert.ok(recorded.length > 0 && recorded.every(entry => entry.line === 2));
    const same = runCli(['analyze', '.', '--runner', 'node', '--test', 'test/f.test.mjs', '--baseline', 'b.json', '--fail-on-gaps', '--format', 'json'], dir);
    assert.equal(same.status, 0, same.stderr);
    assert.deepEqual(JSON.parse(same.stdout).diagnostics, []);
    const read = runCli(['analyze', '.', '--runner', 'node', '--test', 'test/g.test.mjs', '--baseline', 'b.json', '--fail-on-gaps', '--format', 'json'], dir);
    assert.equal(read.status, 2, read.stderr);
    const report = JSON.parse(read.stdout);
    assert.ok(report.diagnostics.some(item => item.location.line === 1));
    assert.match(read.stderr, /Baseline entry tmt-[0-9a-f]+ recorded at line 2 was not applied to src\/a\.mjs:1/);
    assert.match(read.stderr, /Run without --test/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('A3 CLI: a --test run with --write-baseline keeps the entry of another occurrence', () => {
  const dir = a3Project();
  try {
    const first = runCli(['analyze', '.', '--runner', 'node', '--test', 'test/f.test.mjs', '--write-baseline', 'b.json', '--format', 'json'], dir);
    assert.equal(first.status, 2, first.stderr);
    const before = readFileSync(join(dir, 'b.json'), 'utf8');
    const second = runCli(['analyze', '.', '--runner', 'node', '--test', 'test/g.test.mjs', '--write-baseline', 'b.json', '--format', 'json'], dir);
    assert.equal(second.status, 2, second.stderr);
    assert.equal(readFileSync(join(dir, 'b.json'), 'utf8'), before);
    assert.match(second.stderr, /was not recorded/);
    assert.match(second.stderr, /--test/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- B3: config-file paths ------------------------------------------------------------------------------------

test('B3: config baseline and skipKilledFrom resolve against the project root, CLI flags against the cwd', () => {
  const root = project({
    'pkg/package.json': '{"name":"pkg","type":"module"}\n',
    'pkg/src/a.mjs': 'export const a = x => x > 0;\n',
    'pkg/test/a.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { a } from '../src/a.mjs';\ntest('a', () => { assert.equal(a(5), true); });\n",
    'pkg/targeted-mutation.config.json': JSON.stringify({ runner: 'node', baseline: 'tmt-baseline.json', skipKilledFrom: ['prior.json'] }),
    'pkg/tmt-baseline.json': JSON.stringify({ version: 2, findings: [] }),
    'pkg/prior.json': JSON.stringify({ mutants: [] }),
  });
  try {
    // Run from the repository root: the config keys name files beside the config.
    const fromRoot = runCli(['analyze', 'pkg', '--list', '--format', 'json'], root);
    assert.equal(fromRoot.status, 0, fromRoot.stderr);
    const analyzed = runCli(['analyze', 'pkg', '--format', 'json'], root);
    assert.doesNotMatch(analyzed.stderr, /ENOENT|not found/, analyzed.stderr);
    assert.equal(analyzed.status, 2, analyzed.stderr);
    // A CLI flag still names a path from where the command runs.
    const cliMissing = runCli(['analyze', 'pkg', '--baseline', 'tmt-baseline.json', '--format', 'json'], root);
    assert.equal(cliMissing.status, 1);
    assert.match(cliMissing.stderr, /Baseline file not found: tmt-baseline\.json .*--write-baseline tmt-baseline\.json/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- C20: legacy comparison entries ---------------------------------------------------------------------------

test('C20: checking legacy comparison entries stays linear in the size of the baseline', () => {
  const diagnostics = Array.from({ length: 3000 }, (_, index) => ({
    kind: 'INPUT GAP',
    rule: 'comparison-boundary/v1',
    location: { file: `src/f${index}.ts`, line: 1 },
    comparison: { expression: `x > ${index}` },
    mutations: [{ rule: 'comparison-boundary/v1', original: '>', replacement: '>=' }],
  }));
  const entries = serializeBaseline(diagnostics).findings;
  const baseline = { ids: new Set(entries.map(entry => entry.id)), reasons: new Map(), entries };
  const started = performance.now();
  const applied = applyBaseline({ diagnostics }, baseline);
  serializeBaseline(diagnostics, new Map(), entries);
  const elapsed = performance.now() - started;
  assert.equal(applied.suppressed.baseline, 3000);
  // The quadratic check took about 18 s here; the bound leaves room for a loaded machine.
  assert.ok(elapsed < 8000, `took ${elapsed}ms`);
});

test('C20: a legacy comparison entry is still recognised at an occurrence past the size of its group', () => {
  const diagnostic = gap(1);
  const legacyBase = JSON.stringify(['INPUT GAP', 'src/a.mjs', 'comparison-boundary/v1', '>']);
  const id = `tmt-${createHash('sha256').update(JSON.stringify([legacyBase, 5])).digest('hex').slice(0, 16)}`;
  const entry = { id, kind: 'INPUT GAP', file: 'src/a.mjs', rule: 'comparison-boundary/v1', code: '>', comparison: 'x > 0', reason: 'old' };
  const result = applyBaseline({ diagnostics: [diagnostic] }, { ids: new Set([id]), reasons: new Map([[id, 'old']]), entries: [entry] });
  assert.equal(result.suppressed.baseline, 1);
  assert.equal(result.suppressed.migrated?.[0]?.from, id);
  assert.equal(serializeBaseline([diagnostic], new Map([[id, 'old']]), [entry]).findings[0].reason, 'old');
});

test('A3: a partial write over entries without lines leaves them and reports the finding without lines', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tmt-baseline-write-'));
  try {
    const path = join(dir, 'baseline.json');
    const { location: _ignored, ...lineless } = gap(1);
    const unlined = { ...lineless, location: { file: 'src/a.mjs' } };
    const recorded = serializeBaseline([unlined]).findings;
    writeFileSync(path, JSON.stringify({ version: 2, findings: recorded }));
    const written = writeBaseline(path, [unlined], { evaluation: 'evaluated', partialInFile: true, ambiguousScope: true, readSource: () => twoComparisons });
    assert.deepEqual(written.unrecorded, [{ id: recorded[0].id, file: 'src/a.mjs' }]);
    // Without a selection made for this run the same write records the finding as usual.
    const plain = writeBaseline(path, [unlined], { evaluation: 'evaluated', partialInFile: true, readSource: () => twoComparisons });
    assert.equal(plain.unrecorded, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('partialRunSelection ignores options that are off', () => {
  assert.deepEqual(partialRunSelection({ related: false, since: null, shard: undefined }), []);
});

// --- C21: shard ordering --------------------------------------------------------------------------------------

test('C21: shard order compares paths by code unit, not by locale', () => {
  const at = file => ({ location: { file, start: 0, end: 1 }, rule: 'r', replacement: 'x' });
  const sorted = ['src/a.ts', 'src/_b.ts', 'src/B.ts', 'src/Z.ts'].map(at).sort(candidateOrder).map(item => item.location.file);
  assert.deepEqual(sorted, ['src/B.ts', 'src/Z.ts', 'src/_b.ts', 'src/a.ts']);
  const rules = ['b', 'B', '_'].map(rule => ({ location: { file: 'f', start: 0, end: 1 }, rule, replacement: '' })).sort(candidateOrder);
  assert.deepEqual(rules.map(item => item.rule), ['B', '_', 'b']);
  // Full-profile mutants name their rule as `mutatorName`; a missing replacement sorts as empty.
  const named = [{ mutatorName: 'b' }, { mutatorName: 'B', replacement: 'y' }, { mutatorName: 'B' }]
    .map(item => ({ location: { file: 'f', start: 0, end: 1 }, ...item })).sort(candidateOrder);
  assert.deepEqual(named.map(item => [item.mutatorName, item.replacement]), [['B', undefined], ['B', 'y'], ['b', undefined]]);
});

// --- C22: related with a runner that cannot use it -------------------------------------------------------------

for (const [runner, runnerFrom] of [['node', 'config'], ['node', 'cli'], ['playwright', 'config']]) {
  test(`C22: config related: true with runner ${runner} from ${runnerFrom} keeps the configured tests`, () => {
    const warnings = [];
    const config = { related: true, tests: ['test/a.test.mjs'], ...(runnerFrom === 'config' ? { runner } : {}) };
    const cliValues = runnerFrom === 'cli' ? { runner } : {};
    const merged = mergeProjectConfig(config, cliValues, [], { onWarning: message => warnings.push(message) });
    assert.equal(merged.values.related, undefined);
    assert.deepEqual(merged.values.test, ['test/a.test.mjs']);
    assert.ok(warnings.some(message => /Ignoring "related".*--related requires Vitest/.test(message)), warnings.join('\n'));
  });
}

test('C22: config related: true under Vitest still wins over config tests', () => {
  const merged = mergeProjectConfig({ related: true, tests: ['test/a.test.mjs'] }, {}, []);
  assert.equal(merged.values.related, true);
  assert.equal(merged.values.test, undefined);
});

// --- B2: witnesses with shard or checkpoint --------------------------------------------------------------------

test('B2: --witnesses rejects --shard and --checkpoint before running', () => {
  const dir = project({ 'package.json': '{"name":"b2","type":"module"}\n', 'src/a.ts': 'export const a = (x: number) => x > 0;\n' });
  try {
    for (const extra of [['--shard', '0/2'], ['--checkpoint', 'cp.json']]) {
      const run = runCli(['analyze', '.', 'src/a.ts', '--witnesses', ...extra], dir);
      assert.equal(run.status, 1);
      assert.match(run.stderr, /--witnesses does not support --shard or --checkpoint/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a scoped baseline distinguishes repeated comparisons on one line', () => {
  const at = column => ({ ...gap(1), location: { ...gap(1).location, column } });
  const options = { scopeDigest: () => 'same', readSource: () => '[x > 0, x > 0]', partialScope: true };
  const dir = project({});
  try {
    const path = join(dir, 'baseline.json');
    writeBaseline(path, [at(2)], { ...options, evaluation: 'evaluated' });
    const baseline = parseBaselineWithReasons(readFileSync(path, 'utf8'));
    const remaining = column => applyBaseline({ diagnostics: [at(column)] }, baseline, options).diagnostics.length;
    assert.equal(remaining(2), 0);
    assert.equal(remaining(9), 1);
    delete baseline.entries[0].column;
    assert.equal(remaining(2), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('copy exclusions retain unseen reasons and distinguish alternate test suites', () => {
  const dir = a3Project();
  try {
    const path = join(dir, 'b.json');
    const legacy = { ...gap(1), location: { file: 'src/legacy/a.mjs', line: 1 } };
    const saved = serializeBaseline([legacy]);
    saved.findings[0].reason = 'accepted legacy gap';
    mkdirSync(join(dir, 'src/legacy'));
    writeFileSync(join(dir, legacy.location.file), twoComparisons);
    writeFileSync(path, JSON.stringify(saved));
    const run = (omit, ...args) => runCli(['analyze', '.', '--runner', 'node', '--copy-exclude', 'src/legacy',
      '--copy-exclude', omit, '--format', 'json', ...args], dir);
    const written = run('test/g.test.mjs', '--write-baseline', path);
    assert.equal(written.status, 2, written.stderr);
    assert.ok(JSON.parse(readFileSync(path, 'utf8')).findings.some(entry => entry.reason === 'accepted legacy gap'));
    const same = run('test/g.test.mjs', '--baseline', path, '--fail-on-gaps');
    assert.equal(same.status, 0, same.stderr);
    const switched = run('test/f.test.mjs', '--baseline', path, '--fail-on-gaps');
    assert.equal(switched.status, 2, switched.stderr);
    assert.match(switched.stderr, /was not applied/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('scoped baselines match implicit and explicit defaults for repeated comparisons', () => {
  const dir = project({
    'package.json': '{"name":"defaults","type":"module"}',
    'src/a.mjs': twoComparisons,
    'test/a.test.mjs': "import { test, expect } from 'vitest';\nimport { f, g } from '../src/a.mjs';\ntest('positive', () => { expect(f(0)).toBe(false); expect(f(1)).toBe(true); expect(g(1)).toBe(true); });\n",
  });
  try {
    symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(dir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    const analyze = (...args: string[]) => runCli(['analyze', 'src/a.mjs', '--test', 'test/a.test.mjs', '--format', 'json', ...args], dir);
    for (const [path, flags] of [['explicit.json', ['--mutators', 'targeted']], ['implicit.json', []]] as const) {
      const write = analyze('--write-baseline', path, ...flags);
      assert.equal(write.status, 2, write.stderr);
      const entries = JSON.parse(readFileSync(join(dir, path), 'utf8')).findings;
      assert.deepEqual(new Set(entries.map(entry => entry.line)), new Set([2]));
      assert.ok(entries.every(entry => entry.scopeDigest));
    }
    for (const args of [['explicit.json'], ['implicit.json', '--mutators', 'targeted'], ['implicit.json', '--runner', 'vitest']]) {
      const read = analyze('--baseline', ...args);
      assert.equal(read.status, 0, read.stderr);
      assert.deepEqual(JSON.parse(read.stdout).diagnostics, []);
    }
    const legacyPath = join(dir, 'legacy.json');
    const saved = JSON.parse(readFileSync(join(dir, 'implicit.json'), 'utf8'));
    writeFileSync(legacyPath, JSON.stringify({ ...saved, findings: saved.findings.map(entry => ({ ...entry, replacement: '<=' })) }));
    const mismatch = analyze('--baseline', legacyPath);
    assert.match(mismatch.stderr, /expected replacement "<=", found ">="/);
    writeFileSync(join(dir, 'test/b.test.mjs'), readFileSync(join(dir, 'test/a.test.mjs')));
    // Frozen v0.17.1 digests for omitted defaults and explicit --mutators targeted.
    for (const [digest, flags] of [
      ['88302b2c955a9ab2bb12d3a60f67e3f5948841a15e296cf952da2118ae33a38d', []],
      ['6d28aebf7106ad30c5ae8d379a4f33858d406a30fa2e8e0889ba2c2fdcb83437', ['--mutators', 'targeted']],
    ] as const) {
      for (const entry of saved.findings) entry.scopeDigest = digest;
      writeFileSync(legacyPath, JSON.stringify(saved));
      const read = analyze('--baseline', legacyPath, ...flags);
      assert.equal(read.status, 0, read.stderr);
      assert.deepEqual(JSON.parse(read.stdout).diagnostics, []);
      for (const changed of [['--mutators', 'full'], ['--test', 'test/b.test.mjs']]) {
        const other = analyze('--baseline', legacyPath, ...changed);
        assert.equal(other.status, 2, other.stderr);
        assert.match(other.stderr, /Baseline entry .* was not applied/);
      }
      const rewrite = analyze('--write-baseline', legacyPath, ...flags);
      assert.equal(rewrite.status, 2, rewrite.stderr);
      assert.doesNotMatch(rewrite.stderr, /was not recorded/);
      const updated = JSON.parse(readFileSync(legacyPath, 'utf8')).findings;
      assert.deepEqual(updated.map(entry => entry.scopeDigest), saved.findings.map(() => 'cb60619c801a9d4630a1bae949f0fa980730e11a1e94340de1be5daea0b531d7'));
    }
    const full = analyze('--baseline', 'explicit.json', '--mutators', 'full');
    assert.equal(full.status, 2, full.stderr);
    assert.match(full.stderr, /Baseline entry .* was not applied/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a narrower --lines selection matches only the recorded occurrence in an unchanged file', () => {
  const dir = a3Project();
  try {
    const file = 'src/a.mjs';
    const source = '\n'.repeat(48) + twoComparisons.replace('\n', '\n'.repeat(20));
    writeFileSync(join(dir, file), source);
    writeFileSync(join(dir, 'test/f.test.mjs'), "import test from 'node:test'; import { f, g } from '../src/a.mjs'; test('positive', () => { f(1); g(1); });");
    const run = (lines: string, flag = '--baseline') => runCli(['analyze', file, '--runner', 'node', '--test', 'test/f.test.mjs',
      '--lines', file + ':' + lines, flag, 'b.json', '--format', 'json', '--fail-on-gaps'], dir);
    const write = run('43-68', '--write-baseline');
    assert.equal(write.status, 2, write.stderr);
    const same = run('49');
    assert.equal(same.status, 0, same.stderr);
    const other = run('69');
    assert.equal(other.status, 2, other.stderr);
    assert.match(other.stderr, /was not applied/);
    writeFileSync(join(dir, file), source + '// changed\n');
    const changed = run('49');
    assert.equal(changed.status, 2, changed.stderr);
    assert.match(changed.stderr, /was not applied/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a full baseline suppresses only the recorded occurrence under --lines', () => {
  const dir = a3Project();
  try {
    const testFile = join(dir, 'test/g.test.mjs');
    writeFileSync(testFile, '');
    const run = (...args: string[]) => runCli(['analyze', '.', '--runner', 'node', '--format', 'json', '--fail-on-gaps', ...args], dir);
    const write = run('--write-baseline', 'b.json');
    assert.equal(write.status, 2, write.stderr);
    const same = run('--baseline', 'b.json', '--lines', 'src/a.mjs:2');
    assert.equal(same.status, 0, same.stderr);
    assert.deepEqual(JSON.parse(same.stdout).diagnostics, []);

    // Expose the other occurrence without changing the source or suite selection.
    writeFileSync(join(dir, 'test/f.test.mjs'), "import test from 'node:test'; import { f, g } from '../src/a.mjs'; test('positive', () => { f(1); g(1); });");
    const other = run('--baseline', 'b.json', '--lines', 'src/a.mjs:1');
    assert.equal(other.status, 2, other.stderr);
    assert.match(other.stderr, /recorded at line 2 was not applied to src\/a\.mjs:1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
