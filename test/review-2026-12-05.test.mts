import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { applyBaseline, findingId, parseBaselineWithReasons, serializeBaseline, writeBaseline } from '../src/baseline.mjs';
import { computeCampaignContextDetails } from '../src/checkpoint.mjs';
import { validateAndExpandInputs } from '../src/project-config.mjs';
import { listSource, matchesExcludePattern } from '../src/scope.mjs';
import { MAX_TIMER_MS, clampTimerMs } from '../src/timer-limit.mjs';
import { copyPathIsExcluded, createCopy } from '../src/vitest.mjs';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));
const supervisor = fileURLToPath(new URL('../src/runner-process.mjs', import.meta.url));

const table = name => {
  const [header, ...rows] = readFileSync(new URL(`../verification/pict/${name}.tsv`, import.meta.url), 'utf8').trim().split(/\r?\n/);
  const names = header.split('\t');
  return rows.map(row => Object.fromEntries(row.split('\t').map((value, index) => [names[index], value])));
};

function project(files) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-review-')));
  for (const [name, content] of Object.entries<any>(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return root;
}

// --- Reserved directory names -------------------------------------------------------------------------------

const directoryNames = { 'stryker-tmp': '.stryker-tmp', git: '.git', plain: 'helpers' };
const neverCopied = new Set(['stryker-tmp', 'node_modules', 'git']);
const copiedOnlyBelowRoot = new Set(['reports', 'docs.local']);
const packageOutput = new Set(['build', 'dist', 'coverage']);

for (const row of table('reserved-directories')) {
  const { Name, Depth, PackageSibling, Consumer } = row;
  test(`reserved directory: ${Name} / ${Depth} / package sibling ${PackageSibling} / ${Consumer}`, () => {
    const directory = directoryNames[Name] ?? Name;
    const parent = Depth === 'Root' ? '' : 'src/';
    const file = `${parent}${directory}/value.ts`;
    const root = project({
      'package.json': '{}',
      'src/keep.ts': 'export const keep = 1;\n',
      [file]: 'export const value = 1;\n',
      ...(Depth === 'Nested' && PackageSibling === 'Yes' ? { 'src/package.json': '{}' } : {}),
    });
    try {
      const copied = !neverCopied.has(Name) && !(copiedOnlyBelowRoot.has(Name) && Depth === 'Root');
      if (Consumer === 'Copy') {
        assert.equal(copyPathIsExcluded(root, resolve(root, file), [], []), !copied);
      } else if (Consumer === 'Discovery') {
        const generated = packageOutput.has(Name) && (Depth === 'Root' || PackageSibling === 'Yes');
        const listed = listSource(root).map(entry => entry.split(sep).join('/'));
        assert.equal(listed.includes(file), copied && !generated, `listed: ${listed.join(', ')}`);
        assert.ok(listed.includes('src/keep.ts'));
      } else {
        const before = computeCampaignContextDetails([], {}, root).context;
        writeFileSync(join(root, file), 'export const value = 2;\n');
        const after = computeCampaignContextDetails([], {}, root).context;
        // The coverage directory of a package is rewritten by the runs themselves and is not part of the context.
        const toolState = Name === 'coverage' && (Depth === 'Root' || PackageSibling === 'Yes');
        assert.equal(before !== after, copied && !toolState);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('a project copy keeps src/reports and leaves out the reports directory under the root', () => {
  const root = project({
    'package.json': '{}',
    'src/reports/summary.ts': 'export const a = 1;\n',
    'src/docs.local/note.ts': 'export const b = 1;\n',
    'reports/mutation.html': '<html></html>\n',
    'docs.local/log.md': 'log\n',
  });
  const copy = createCopy(root);
  try {
    assert.ok(existsSync(join(copy.root, 'src/reports/summary.ts')));
    assert.ok(existsSync(join(copy.root, 'src/docs.local/note.ts')));
    assert.ok(!existsSync(join(copy.root, 'reports')));
    assert.ok(!existsSync(join(copy.root, 'docs.local')));
  } finally {
    copy.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('the node runner finds and decides an edit in src/reports', () => {
  const root = project({
    'package.json': '{ "type": "module" }',
    'src/reports/summary.mjs': 'export const isLarge = n => n >= 100;\n',
    'test/summary.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      "import { isLarge } from '../src/reports/summary.mjs';",
      "test('large', () => { assert.equal(isLarge(100), true); assert.equal(isLarge(99), false); });",
      '',
    ].join('\n'),
  });
  try {
    const run = spawnSync(process.execPath, [cli, 'analyze', '.', 'src', '--runner', 'node', '--test', 'test/summary.test.mjs', '--format', 'json'],
      { cwd: root, encoding: 'utf8', timeout: 120_000 });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.evaluation, 'evaluated');
    assert.deepEqual([...new Set(report.mutants.map(mutant => mutant.location.file))], ['src/reports/summary.mjs']);
    assert.ok(report.mutants.some(mutant => mutant.status === 'killed'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a checkpoint context follows files under src/build and dot directories, and not node_modules', () => {
  const root = project({
    'package.json': '{}',
    'src/build/limit.ts': 'export const LIMIT = 100;\n',
    'src/.config/flags.json': '{ "a": 1 }\n',
    'packages/web/package.json': '{}',
    'packages/web/.fixtures/ages.json': '[17, 20]\n',
    '.claude/worktrees/other/draft.ts': 'export const draft = 1;\n',
    'node_modules/dep/index.js': 'module.exports = 1;\n',
  });
  try {
    const context = () => computeCampaignContextDetails([], {}, root);
    const first = context();
    writeFileSync(join(root, 'src/build/limit.ts'), 'export const LIMIT = 50;\n');
    const second = context();
    assert.notEqual(second.sourceHash, first.sourceHash);
    writeFileSync(join(root, 'src/.config/flags.json'), '{ "a": 2 }\n');
    const third = context();
    assert.notEqual(third.sourceHash, second.sourceHash);
    writeFileSync(join(root, 'packages/web/.fixtures/ages.json'), '[17, 18, 20]\n');
    const fourth = context();
    assert.notEqual(fourth.context, third.context);
    writeFileSync(join(root, 'node_modules/dep/index.js'), 'module.exports = 2;\n');
    writeFileSync(join(root, '.claude/worktrees/other/draft.ts'), 'export const draft = 2;\n');
    assert.equal(context().context, fourth.context);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- Baseline entries in a run over part of a file ----------------------------------------------------------

const gap = (line, extra = {}) => ({
  kind: 'INPUT GAP', site: `site-${line}`, location: { file: 'src/a.ts', line },
  comparison: { expression: 'age >= 18' },
  mutations: [{ rule: 'comparison-boundary/v1', edit: [line * 10, line * 10 + 2], replacement: '>', original: '>=' }],
  ...extra,
});
const baselineOf = diagnostics => {
  const { findings } = serializeBaseline(diagnostics);
  return { ids: new Set(findings.map(entry => entry.id)), reasons: new Map(), entries: findings };
};

for (const row of table('baseline-partial-scope')) {
  const { Scope, TextOccurrences, BaselinedSameKey, Line } = row;
  test(`baseline entry in a ${Scope} run: text ${TextOccurrences} / baselined ${BaselinedSameKey} / line ${Line}`, () => {
    const occurrences = { Zero: 0, One: 1, Many: 2 }[TextOccurrences];
    const source = Array.from({ length: occurrences }, (_, index) => `export const f${index} = (age: number) => age  >=\n  18;`).join('\n') +
      '\nexport const other = 1;\n';
    // The recorded findings: one, or one for every place the comparison occurs.
    const recorded = BaselinedSameKey === 'All' ? Array.from({ length: Math.max(1, occurrences) }, (_, index) => gap(10 + index)) : [gap(10)];
    const baseline = baselineOf(recorded);
    if (Line === 'Missing') for (const entry of baseline.entries) delete entry.line;
    const seen = gap(Line === 'Same' ? 10 : 40);
    const result = applyBaseline({ diagnostics: [seen] }, baseline, { partialScope: Scope === 'Partial', readSource: () => source });
    // Entries without a line cannot be told apart and count as one recorded place. The recorded line itself
    // decides nothing: a new occurrence inserted above an old one takes over its line.
    // Code that is not found in the file at all leaves nothing to count, and the entry is applied as before.
    const recordedPlaces = Line === 'Missing' ? 1 : recorded.length;
    const safe = Scope === 'Full' || recordedPlaces >= occurrences;
    assert.equal(result.diagnostics.length, safe ? 0 : 1);
    assert.equal(result.suppressed.baseline, safe ? 1 : 0);
    assert.deepEqual((result.suppressed as any).ambiguous?.map(item => [item.file, item.line, item.baselineLine]),
      safe ? undefined : [['src/a.ts', seen.location.line, Line === 'Missing' ? undefined : 10]]);
  });
}

test('a run over changed lines keeps a new finding that repeats a recorded comparison', () => {
  const source = 'const a = (age) => age >= 18;\n'.repeat(2);
  const baseline = baselineOf([gap(1)]);
  const scoped = applyBaseline({ diagnostics: [gap(2)] }, baseline, { partialScope: true, readSource: () => source });
  assert.deepEqual(scoped.diagnostics.map(item => item.location.line), [2]);
  const full = applyBaseline({ diagnostics: [gap(1), gap(2)] }, baseline);
  assert.deepEqual(full.diagnostics.map(item => item.location.line), [2]);
  // A new occurrence inserted above the recorded one takes over its line and its position: it is still kept.
  const inserted = applyBaseline({ diagnostics: [gap(1)] }, baseline, { partialScope: true, readSource: () => source });
  assert.deepEqual(inserted.suppressed.ambiguous, [{ id: baseline.entries[0].id, file: 'src/a.ts', line: 1, baselineLine: 1 }]);
  assert.equal(inserted.diagnostics.length, 1);
  // Two recorded replacements at one place are one recorded place, not two.
  const twice = baselineOf([gap(1), gap(1, { mutations: [{ rule: 'comparison-boundary/v1', edit: [10, 12], replacement: '<', original: '>=' }] })]);
  assert.equal(applyBaseline({ diagnostics: [gap(2)] }, twice, { partialScope: true, readSource: () => source }).diagnostics.length, 1);
  // A file that cannot be read leaves nothing to count, and the entry is applied as it was before.
  const unreadable = applyBaseline({ diagnostics: [gap(1)] }, baseline, { partialScope: true, readSource: () => { throw new Error('gone'); } });
  assert.equal(unreadable.diagnostics.length, 0);
  // So does a finding that carries no code, such as an UNTESTED CHANGE.
  const change = { kind: 'UNTESTED CHANGE', site: 'change-3', location: { file: 'src/a.ts', line: 3 } };
  assert.equal(applyBaseline({ diagnostics: [change] }, baselineOf([change]), { partialScope: true, readSource: () => source }).diagnostics.length, 0);
  // An entry without metadata (a list of bare IDs) has nothing to compare and is applied as before.
  const bare = { ids: baseline.ids, reasons: new Map(), entries: baseline.entries.map(({ id }) => ({ id, kind: 'GAP', file: '', code: '', reason: '' })) };
  assert.equal(applyBaseline({ diagnostics: [gap(2)] }, bare, { partialScope: true, readSource: () => source }).diagnostics.length, 0);
});

// --- Watchdog delays ----------------------------------------------------------------------------------------

test('a watchdog delay never exceeds what a timer can hold', () => {
  assert.equal(MAX_TIMER_MS, 2147483647);
  assert.equal(clampTimerMs(60_000), 60_000);
  assert.equal(clampTimerMs('60000'), 60_000);
  assert.equal(clampTimerMs(MAX_TIMER_MS), MAX_TIMER_MS);
  assert.equal(clampTimerMs(MAX_TIMER_MS + 1), MAX_TIMER_MS);
  assert.equal(clampTimerMs(2_160_210_000), MAX_TIMER_MS);
  assert.equal(clampTimerMs(2_160_210_000, 5_000), MAX_TIMER_MS - 5_000);
  assert.equal(clampTimerMs(MAX_TIMER_MS - 5_000, 5_000), MAX_TIMER_MS - 5_000);
  assert.equal(clampTimerMs(MAX_TIMER_MS - 4_999, 5_000), MAX_TIMER_MS - 5_000);
  assert.equal(clampTimerMs(Infinity), MAX_TIMER_MS);
  assert.equal(clampTimerMs(0), 1);
  assert.equal(clampTimerMs(-5), 1);
  assert.equal(clampTimerMs(NaN), 1);
  assert.equal(clampTimerMs(1.9), 1);
});

const supervise = (args, options = {}) => new Promise(settle => {
  const child = spawn(process.execPath, [supervisor, ...args], { stdio: 'ignore', ...options });
  child.once('close', status => settle(status));
});

test('the supervisor outlives a delay beyond the timer range and retires the PID file of a finished child', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-review-pid-')));
  try {
    const script = join(directory, 'child.mjs');
    const marker = join(directory, 'ran');
    writeFileSync(script, `import { writeFileSync } from 'node:fs';\nawait new Promise(done => setTimeout(done, 300));\nwriteFileSync(${JSON.stringify(marker)}, 'ok');\nprocess.exit(7);\n`);
    const pid = join(directory, 'run.pid');
    const status = await supervise([pid, '2160210000', script]);
    // With an unclamped delay the watchdog fires after 1 ms: the child never writes and the status is 124.
    assert.equal(status, 7);
    assert.equal(readFileSync(marker, 'utf8'), 'ok');
    assert.ok(!existsSync(pid), 'a finished child leaves no .pid file for cleanup to signal');
    assert.match(readFileSync(pid + '.done', 'utf8'), /^\d+$/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the supervisor still ends a child at its deadline', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'tmt-review-pid-')));
  try {
    const script = join(directory, 'child.mjs');
    writeFileSync(script, 'setInterval(() => {}, 1000);\n');
    const pid = join(directory, 'run.pid');
    assert.equal(await supervise([pid, '400', script]), 124);
    assert.ok(!existsSync(pid));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

// --- Names that read as patterns ----------------------------------------------------------------------------

const spellings = {
  Bracket: { literal: 'src/app/[id]/page.ts', other: 'src/app/i/page.ts' },
  Brace: { literal: 'src/{a,b}/page.ts', other: 'src/a/page.ts' },
  Star: { literal: 'src/app/*/page.ts', other: 'src/app/x/page.ts' },
  Plain: { literal: 'src/app/page.ts', other: 'src/app/other.ts' },
};

for (const row of table('literal-glob-paths')) {
  const { Kind, Spelling, LiteralExists } = row;
  test(`path spelling: ${Kind} / ${Spelling} / literal exists ${LiteralExists}`, () => {
    const { literal, other } = spellings[Spelling];
    const suffix = Kind === 'Test' ? name => name.replace(/\.ts$/, '.test.ts') : name => name;
    const named = suffix(literal);
    const sibling = suffix(other);
    const root = project({
      'package.json': '{}',
      'src/keep.ts': 'export const keep = 1;\n',
      [sibling]: 'export const sibling = 1;\n',
      ...(LiteralExists === 'Yes' ? { [named]: 'export const named = 1;\n' } : {}),
    });
    try {
      const posix = list => list.map(entry => entry.split(sep).join('/'));
      if (Kind === 'Exclude') {
        const { files } = validateAndExpandInputs(root, ['src'], { exclude: [named] });
        const kept = posix(files);
        if (LiteralExists === 'Yes') {
          assert.ok(!kept.includes(named), 'the named file is excluded');
          assert.equal(matchesExcludePattern(named, named), true);
        }
        // The pattern reading applies only when no file or directory has the name as written.
        assert.equal(kept.includes(sibling), Spelling === 'Plain' || LiteralExists === 'Yes');
        assert.equal(matchesExcludePattern(sibling, named, { literal: true }), false);
        if (LiteralExists === 'Yes') {
          const dotted = named.replace('src/', 'src/./');
          assert.ok(!posix(validateAndExpandInputs(root, ['src'], { exclude: [dotted] }).files).includes(named));
        }
        assert.ok(kept.includes('src/keep.ts'));
        return;
      }
      const select = () => (Kind === 'Source'
        ? posix(validateAndExpandInputs(root, [named], {}).files)
        : posix(validateAndExpandInputs(root, [], { test: [named] }).tests));
      if (LiteralExists === 'Yes') {
        assert.deepEqual(select(), [named]);
      } else if (Spelling === 'Plain') {
        assert.throws(select, /not found/);
      } else {
        // Without a file of that name the pattern reading applies.
        assert.deepEqual(select(), [sibling]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

// --- Coverage of a child process that a test stops with a signal -------------------------------------------

// Windows ends a signalled process without running its code (docs/analysis.md), so the case is POSIX only.
test('the node runner reaches a mutation in a server that the test stops with SIGTERM', { skip: process.platform === 'win32' }, () => {
  const root = project({
    'package.json': '{ "type": "module" }',
    'src/limit.mjs': 'export const isLarge = n => n >= 100;\n',
    'src/server.mjs': [
      "import { createServer } from 'node:http';",
      "import { isLarge } from './limit.mjs';",
      "const server = createServer((request, response) => response.end(String(isLarge(Number(request.url.slice(1))))));",
      "server.listen(0, '127.0.0.1', () => console.log(server.address().port));",
      '',
    ].join('\n'),
    'test/server.test.mjs': [
      "import assert from 'node:assert/strict';",
      "import { spawn } from 'node:child_process';",
      "import { once } from 'node:events';",
      "import test from 'node:test';",
      "test('the server answers at the limit', async () => {",
      "  const child = spawn(process.execPath, ['src/server.mjs'], { stdio: ['ignore', 'pipe', 'inherit'] });",
      "  try {",
      "    const [chunk] = await once(child.stdout, 'data');",
      "    const port = Number(String(chunk).trim());",
      "    assert.equal(await (await fetch(`http://127.0.0.1:${port}/100`)).text(), 'true');",
      "    assert.equal(await (await fetch(`http://127.0.0.1:${port}/99`)).text(), 'false');",
      "  } finally {",
      "    child.kill('SIGTERM');",
      "    const [, signal] = await once(child, 'exit');",
      "    assert.equal(signal, 'SIGTERM');",
      "  }",
      "});",
      '',
    ].join('\n'),
  });
  try {
    const run = spawnSync(process.execPath, [cli, 'analyze', '.', 'src/limit.mjs', '--runner', 'node', '--test', 'test/server.test.mjs', '--format', 'json'],
      { cwd: root, encoding: 'utf8', timeout: 120_000 });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    const report = JSON.parse(run.stdout);
    assert.ok(report.mutants.length > 0);
    assert.deepEqual(report.mutants.filter(mutant => mutant.status !== 'killed').map(mutant => [mutant.replacement, mutant.status]), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- Runner breakdowns and gates ----------------------------------------------------------------------------

test('a Playwright session with a managed-server breakdown does not end as complete', async () => {
  const { playwrightSessionEndEvent } = await import('../src/playwright-plan.mjs');
  const { formatSessionFailure } = await import('../src/cli-output.mjs');
  assert.deepEqual(playwrightSessionEndEvent([]), { complete: true });
  assert.deepEqual(playwrightSessionEndEvent([{ id: 'm1', outcome: { status: 'killed' } }]), { complete: true });
  const end: any = playwrightSessionEndEvent([
    { id: 'm1', outcome: { status: 'killed' } },
    { id: 'm2', outcome: { status: 'error', statusReason: 'Playwright webServer failed to start for isolated trial' } },
    { id: 'm3', outcome: { status: 'error', statusReason: 'later' } },
  ]);
  assert.deepEqual(end, { error: 'Playwright webServer failed to start for isolated trial', activeMutants: [{ id: 'm2' }] });
  assert.equal((end as any).complete, undefined);
  assert.equal(playwrightSessionEndEvent([{ id: 'm4', outcome: { status: 'error' } }]).error,
    'Playwright runner broke down during an isolated trial');
  // The parent reads the last event: without `complete` the evaluation is incomplete and the reason is reported.
  const failure = formatSessionFailure({ runnerLabel: 'Playwright', events: [{ id: 'm1', status: 'killed' }, end], run: { status: 0 } });
  assert.equal(failure.reason, 'Playwright webServer failed to start for isolated trial');
  assert.deepEqual(failure.activeMutants, [{ id: 'm2' }]);
});

const gateProject = () => project({
  'package.json': '{ "type": "module" }',
  'src/limit.mjs': 'export const isLarge = n => n >= 100;\n',
  'test/limit.test.mjs': [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "import { isLarge } from '../src/limit.mjs';",
    "test('large', () => { assert.equal(isLarge(500), true); assert.equal(isLarge(1), false); });",
    '',
  ].join('\n'),
});

test('a report keeps the digest of a source only while the source is what the run began with', () => {
  const root = gateProject();
  try {
    const args = [cli, 'analyze', '.', 'src/limit.mjs', '--runner', 'node', '--test', 'test/limit.test.mjs', '--format', 'json'];
    const steady = JSON.parse(spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: 120_000 }).stdout);
    assert.match(steady.sourceDigests['src/limit.mjs'], /^[0-9a-f]{64}$/);
    // However the file is named or found, the digest is recorded under the name the report uses.
    for (const scope of [['./src/limit.mjs'], []]) {
      const other = [...args.slice(0, 3), ...scope, ...args.slice(4)];
      const report = JSON.parse(spawnSync(process.execPath, other, { cwd: root, encoding: 'utf8', timeout: 120_000 }).stdout);
      assert.equal(report.sourceDigests?.['src/limit.mjs'], steady.sourceDigests['src/limit.mjs'], `scope ${JSON.stringify(scope)}`);
    }
    // The test edits the source in the project while the trials run on copies.
    writeFileSync(join(root, 'test/limit.test.mjs'), [
      "import assert from 'node:assert/strict';",
      "import { appendFileSync } from 'node:fs';",
      "import test from 'node:test';",
      "import { isLarge } from '../src/limit.mjs';",
      `test('large', () => { appendFileSync(${JSON.stringify(join(root, 'src/limit.mjs'))}, '// edited\\n'); assert.equal(isLarge(500), true); });`,
      '',
    ].join('\n'));
    const edited = JSON.parse(spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: 120_000 }).stdout);
    assert.ok(edited.mutants.length > 0);
    assert.equal(edited.sourceDigests?.['src/limit.mjs'], undefined);
    // The same holds when the scope is discovered instead of named.
    writeFileSync(join(root, 'src/limit.mjs'), 'export const isLarge = n => n >= 100;\n');
    const discover = args.filter(arg => arg !== 'src/limit.mjs');
    const discovered = JSON.parse(spawnSync(process.execPath, discover, { cwd: root, encoding: 'utf8', timeout: 120_000 }).stdout);
    assert.ok(discovered.mutants.length > 0);
    assert.equal(discovered.sourceDigests?.['src/limit.mjs'], undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('--require-exercised takes a survivor as exercised only where reachability is recorded', async () => {
  const { countExercisedMutants, reportRecordsReachability } = await import('../src/exercise-gate.mjs');
  const mutants = [
    { status: 'survived' }, { status: 'timeout' }, { status: 'unreached' }, { status: 'error' },
    { status: 'killed', evidence: 'prior-report' },
  ];
  // A switched session (Vitest, Playwright) records coverage and declares nothing.
  assert.equal(reportRecordsReachability({ runner: 'playwright' }), true);
  assert.equal(countExercisedMutants({ runner: 'playwright', mutants }), 2);
  assert.equal(countExercisedMutants({ runner: 'vitest', mutants: [...mutants, { status: 'killed' }] }), 3);
  // Source rewrites (`--runner playwright --audit`, or a session that fell back) declare that they do not.
  const rewrites = { runner: 'playwright', capabilities: { reachability: false }, mutants };
  assert.equal(reportRecordsReachability(rewrites), false);
  assert.equal(countExercisedMutants(rewrites), 0);
  assert.equal(countExercisedMutants({ ...rewrites, mutants: [...mutants, { status: 'killed', evidence: 'reexecuted' }] }), 1);
  // The node runner: only its instrumented run records reachability.
  assert.equal(reportRecordsReachability({ runner: 'node' }), false);
  assert.equal(countExercisedMutants({ runner: 'node', mutants }), 0);
  assert.equal(countExercisedMutants({ runner: 'node', capabilities: { reachability: true }, mutants }), 2);
  assert.equal(countExercisedMutants({ runner: 'node' }), 0);
});

test('the session takes over a campaign option only when it is set', async () => {
  const { sessionPassThrough } = await import('../src/operator-analysis.mjs');
  assert.deepEqual(sessionPassThrough({}), {});
  const onProgress = () => {};
  const shardKeys = new Set(['a']);
  assert.deepEqual(sessionPassThrough({
    'audit-ignores': true, emptyScope: true, shardKeys, onProgress, tsconfig: 'tsconfig.app.json', 'exclude-rule': ['r'],
    'sample-prior-killed': 0, 'baseline-timeout': 0, 'baseline-workers': 2, progressIntervalMs: 0,
    'copy-include': ['a'], exclude: ['b'], testSpecs: [{ file: 't' }],
    lines: ['1'], since: 'main', unknown: 1,
  }), {
    'audit-ignores': true, emptyScope: true, shardKeys, onProgress, tsconfig: 'tsconfig.app.json', 'exclude-rule': ['r'],
    'sample-prior-killed': 0, 'baseline-timeout': 0, 'baseline-workers': 2, progressIntervalMs: 0,
    'copy-include': ['a'], exclude: ['b'], testSpecs: [{ file: 't' }],
  });
  // Unset, false and empty values leave the session's defaults in place.
  assert.deepEqual(sessionPassThrough({
    'audit-ignores': false, emptyScope: false, tsconfig: '', 'type-check': undefined,
    'baseline-timeout': undefined, 'copy-include': [], exclude: [], testSpecs: undefined,
  }), {});
});

// --- Cases the self mutation run found unasserted -----------------------------------------------------------

test('output directories under a root without package.json, and exclude entries compared as paths', () => {
  const root = project({
    'src/keep.ts': 'export const keep = 1;\n',
    'dist/out.ts': 'export const out = 1;\n',
    'src/dist/inner.ts': 'export const inner = 1;\n',
    'coverage/lcov.ts': 'export const lcov = 1;\n',
    'src/.hidden/secret.ts': 'export const secret = 1;\n',
    'src/app/a.ts': 'export const a = 1;\n',
    'src/lib/b.ts': 'export const b = 1;\n',
  });
  try {
    const listed = listSource(root).map(entry => entry.split(sep).join('/')).sort();
    assert.deepEqual(listed, ['src/app/a.ts', 'src/dist/inner.ts', 'src/keep.ts', 'src/lib/b.ts']);
    const before = computeCampaignContextDetails([], {}, root).context;
    writeFileSync(join(root, 'coverage/lcov.ts'), 'export const lcov = 2;\n');
    assert.equal(computeCampaignContextDetails([], {}, root).context, before);
    writeFileSync(join(root, 'dist/out.ts'), 'export const out = 2;\n');
    assert.notEqual(computeCampaignContextDetails([], {}, root).context, before);
    // Every entry excludes on its own.
    const kept = validateAndExpandInputs(root, ['src'], { exclude: ['src/app', 'src/lib'] }).files.map(entry => entry.split(sep).join('/')).sort();
    assert.deepEqual(kept, ['src/dist/inner.ts', 'src/keep.ts']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.equal(matchesExcludePattern('src/app/a.ts', 'src/app'), true);
  assert.equal(matchesExcludePattern('lib/src/app/a.ts', 'src/app'), false);
  assert.equal(matchesExcludePattern('src/application/a.ts', 'src/app'), false);
  assert.equal(matchesExcludePattern('src/app/a.ts', 'src/*/a.ts'), true);
  assert.equal(matchesExcludePattern('src/app/a.ts', 'src/*/a.ts', { literal: true }), false);
  assert.equal(matchesExcludePattern('src/app/a.ts', 'src/lib'), false);
});

test('a session end without a stated reason still carries an error', async () => {
  const { playwrightSessionEndEvent } = await import('../src/playwright-plan.mjs');
  const { sessionPassThrough } = await import('../src/operator-analysis.mjs');
  const { countExercisedMutants } = await import('../src/exercise-gate.mjs');
  assert.equal(playwrightSessionEndEvent([{ id: 'm', outcome: { status: 'error', statusReason: '' } }]).error,
    'Playwright runner broke down during an isolated trial');
  // `null` is a value that was set, and is passed like one.
  assert.deepEqual(sessionPassThrough({ 'baseline-timeout': null }), { 'baseline-timeout': null });
  assert.equal(countExercisedMutants({ runner: 'vitest', mutants: null }), 0);
  assert.equal(clampTimerMs(-Infinity), 1);
  assert.equal(clampTimerMs(-1.5), 1);
});

test('a partial run reads each occurrence of the recorded code in the file', () => {
  // No comparison: the replaced expression itself is what is counted.
  const call = (line, extra = {}) => ({
    kind: 'ASSERTION GAP', site: `call-${line}`, location: { file: 'src/b.ts', line }, expression: 'Math.floor(n)',
    mutations: [{ rule: 'rounding-swap/v1', edit: [line, line + 1], replacement: 'Math.ceil(n)', original: 'Math.floor(n)' }],
    ...extra,
  });
  const one = 'export const f = n => Math.floor(n);\n';
  const recorded = baselineOf([call(1)]);
  const apply = (diagnostics, baseline, source) => applyBaseline({ diagnostics }, baseline, { partialScope: true, readSource: () => source });
  assert.equal(apply([call(1)], recorded, one).diagnostics.length, 0);
  assert.equal(apply([call(1)], recorded, one + one).diagnostics.length, 1);
  assert.equal(apply([call(1)], recorded, 'export const f = n => n;\n').diagnostics.length, 0);
  // The source is read once per file, and a non-text answer leaves the entry unapplied.
  let reads = 0;
  const counted = applyBaseline({ diagnostics: [call(1), call(2)] }, baselineOf([call(1), call(2)]),
    { partialScope: true, readSource: () => { reads++; return one + one; } });
  assert.equal(counted.diagnostics.length, 0);
  assert.equal(reads, 1);
  assert.equal(applyBaseline({ diagnostics: [call(1)] }, recorded, { partialScope: true, readSource: () => null }).diagnostics.length, 0);
  assert.equal(applyBaseline({ diagnostics: [call(1)] }, recorded, { partialScope: true }).diagnostics.length, 0);
  // Only the original text of the mutation is known.
  const bare = call(1, { expression: undefined });
  assert.equal(apply([bare], baselineOf([bare]), one).diagnostics.length, 0);
  assert.equal(apply([bare], baselineOf([bare]), one + one).diagnostics.length, 1);
});

const beforeReplacement = (line: number) => gap(line, { mutations: [{ ...gap(line).mutations[0], replacement: undefined }] });
const beforeComparison = (line: number) => ({ ...beforeReplacement(line), comparison: undefined });

test('mixed IDs leave the historical match available for the second diagnostic', () => {
  const data = serializeBaseline([gap(1), gap(2)]);
  data.findings[1].id = findingId(beforeReplacement(2));
  const result = applyBaseline({ diagnostics: [gap(1), gap(2)] }, parseBaselineWithReasons(JSON.stringify(data)));
  assert.equal(result.suppressed.baseline, 2);
});

test('mixed IDs preserve reasons across three partial writes for generated sibling positions', t => {
  const root = project({});
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'baseline.json');
  for (let line = 2; line <= 21; line++) {
    const data = serializeBaseline([gap(1), gap(line)]);
    data.findings[0].reason = line % 2 ? 'first' : '';
    data.findings[1].reason = 'second';
    data.findings[1].id = findingId(beforeReplacement(line), line % 3);
    writeFileSync(path, JSON.stringify(data));
    const expected = data.findings.map(e => [e.id, e.reason]).reverse();
    for (let round = 0; round < 3; round++) {
      const result = writeBaseline(path, [gap(1)], { partialInFile: true });
      assert.deepEqual(result.findings.map(e => [e.id, e.reason]), expected);
    }
  }
});

test('bare IDs without comparisons cannot suppress a different comparison', () => {
  const id = findingId(beforeComparison(1));
  const diagnostics = [gap(1, { comparison: { expression: 'score >= 80' } })];
  for (const baseline of [new Set([id]), ...[[id], { version: 2, findings: [id] }].map(data => parseBaselineWithReasons(JSON.stringify(data)))]) {
    assert.equal(applyBaseline({ diagnostics }, baseline).suppressed.baseline, 0);
  }
});

test('regexp whitespace distinguishes replacements even during historical migration', () => {
  const regex = (replacement: string) => gap(1, { mutations: [{ ...gap(1).mutations[0], replacement }] });
  const a = regex('/a  b/');
  const b = regex('/a b/');
  assert.notEqual(findingId(a), findingId(b));
  for (const id of [findingId(a), findingId(beforeReplacement(1))]) {
    const entry = { ...serializeBaseline([a]).findings[0], id };
    assert.equal(applyBaseline({ diagnostics: [b] }, { ids: new Set([id]), entries: [entry], reasons: new Map() }).suppressed.baseline, 0);
  }
});

test('historical lookup bounds metadata reads across replacements of one comparison', () => {
  const diagnostics = Array.from({ length: 150 }, (_, i) => gap(i + 1, {
    mutations: [{ ...gap(i + 1).mutations[0], replacement: String(i) }],
  }));
  let reads = 0;
  const entries = serializeBaseline(diagnostics).findings.map((entry, i) => ({
    ...entry, id: findingId(beforeComparison(i + 1), diagnostics.length + i), reason: String(i),
    get replacement() { reads++; return entry.replacement; },
  }));
  const result = serializeBaseline([...diagnostics].reverse(), new Map(), entries);
  assert.deepEqual(result.findings.map(e => e.reason), diagnostics.map((_, i) => String(i)).reverse());
  assert.ok(reads < 25 * diagnostics.length, String(reads));
});

test('ambiguous scoped writes preserve both siblings without replacement metadata', t => {
  const data = serializeBaseline([beforeReplacement(1), beforeReplacement(2)]);
  const root = project({ 'baseline.json': JSON.stringify(data) });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = writeBaseline(join(root, 'baseline.json'), [gap(3)], {
    scopedFiles: new Set(['src/a.ts']), ambiguousScope: true, readSource: () => 'age >= 18;'.repeat(3),
  });
  assert.deepEqual(result.findings.map(e => e.id), data.findings.map(e => e.id));
});

test('an entry found by migrating an older ID passes the same partial-run guard', () => {
  // A baseline written before the comparison became part of the ID: the ID of the key without it.
  const { findings } = serializeBaseline([gap(10)]);
  findings[0].id = findingId(beforeComparison(10));
  const legacy = { ids: new Set([findings[0].id]), reasons: new Map(), entries: findings };
  const line = 'export const f = (age) => age >= 18;\n';
  const once = applyBaseline({ diagnostics: [gap(15)] }, legacy, { partialScope: true, readSource: () => line });
  assert.equal(once.diagnostics.length, 0);
  assert.deepEqual((once.suppressed as any).migrated?.map(item => item.from), [findings[0].id]);
  assert.equal(once.suppressed.ambiguous, undefined);
  const twice = applyBaseline({ diagnostics: [gap(15)] }, legacy, { partialScope: true, readSource: () => line + line });
  assert.deepEqual(twice.diagnostics.map(item => item.location.line), [15]);
  assert.equal(twice.suppressed.migrated, undefined);
  assert.deepEqual(twice.suppressed.ambiguous, [{ id: findings[0].id, file: 'src/a.ts', line: 15, baselineLine: 10 }]);
  // A full run migrates it as before.
  const full = applyBaseline({ diagnostics: [gap(15)] }, legacy);
  assert.equal(full.diagnostics.length, 0);
  assert.equal((full.suppressed as any).migrated.length, 1);
  // The comparison is what is counted, not the looser expression a diagnostic may also carry.
  const both = gap(1, { expression: 'age' });
  const source = 'const a = (age) => age >= 18;\n';
  assert.equal(applyBaseline({ diagnostics: [both] }, baselineOf([both]), { partialScope: true, readSource: () => source }).diagnostics.length, 0);
});
