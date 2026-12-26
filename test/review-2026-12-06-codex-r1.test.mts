import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { annotateFindingIds, carryPriorSurvivors, loadPriorSurvivorsFromReports, priorKilledKeysForMutant as priorKilledKeysForMutantOf } from '../src/baseline.mjs';
import { computeCampaignContext } from '../src/checkpoint.mjs';
import { nodeTestCommand } from '../src/node-test.mjs';
import { mergeProjectConfig } from '../src/project-config.mjs';
import { extractReachability } from '../src/reachability.mjs';
import { createCopy, setWorkerEnv } from '../src/vitest.mjs';
import { parseWorkerEnv } from '../src/worker-env.mjs';

// Regressions for the review of the integrated 0.11.7 branch.

function temporaryProject(action) {
  const root = mkdtempSync(join(tmpdir(), 'tmt-review-r1-'));
  try {
    return action(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// A factory table lookup must not find properties every object inherits.
test('a size read from a user factory named like an Object.prototype member gives no constraint', () => {
  for (const receiver of ['constructor.from(input)', 'toString.of(input)', 'hasOwnProperty.keys(input)', '__proto__.from(input)']) {
    assert.equal(extractReachability(`${receiver}.length`), null, receiver);
  }
  assert.deepEqual(extractReachability('Array.from(input).length'), { kind: 'nonNegative', min: 0 });
  // A known receiver with a method that is not one of its array factories.
  assert.equal(extractReachability('Array.isArray(input).length'), null);
  assert.equal(extractReachability('Object.assign(input).length'), null);
});

// `related` in a runner section must not drop inherited tests under a runner that cannot use it.
for (const runner of ['node', 'playwright']) {
  test(`"related": true in the ${runner} section keeps the top-level tests`, () => {
    const warnings = [];
    const merged = mergeProjectConfig({ runner, tests: ['test/smoke.test.js'], [runner]: { related: true } }, {}, [],
      { onWarning: message => warnings.push(message) });
    assert.equal(merged.values.related, undefined);
    assert.deepEqual(merged.values.test, ['test/smoke.test.js']);
    assert.ok(warnings.some(message => /Ignoring "related".*--related requires Vitest/.test(message)), warnings.join('\n'));
  });
}

test('"related": true in the vitest section still replaces the top-level tests', () => {
  const merged = mergeProjectConfig({ tests: ['test/smoke.test.js'], vitest: { related: true } }, {}, []);
  assert.equal(merged.values.related, true);
  assert.equal(merged.values.test, undefined);
});

// The per-copy environment is part of what a checkpointed verdict was produced under.
test('the checkpoint context follows --worker-env, whatever order the variables are given in', () => {
  const targets = [{ file: 'src/a.ts', input: Buffer.from('export const x = 1;') }];
  const context = workerEnv => computeCampaignContext(targets, { mutators: 'targeted', 'worker-env': workerEnv });
  assert.notEqual(context(['FEATURE=off']), context(['FEATURE=on']));
  assert.notEqual(context(['FEATURE=on']), context(undefined));
  assert.equal(context([]), context(undefined));
  assert.equal(context(['A=1', 'B=2']), context(['B=2', 'A=1']));
  const given = ['B=2', 'A=1'];
  context(given);
  assert.deepEqual(given, ['B=2', 'A=1'], 'the option is left in the order it was given');
});

// The observation preload is added to the copy's NODE_OPTIONS.
test('the instrumented node:test run keeps NODE_OPTIONS given by --worker-env', () => temporaryProject(project => {
  writeFileSync(join(project, 'a.test.mjs'), '');
  setWorkerEnv(parseWorkerEnv(['NODE_OPTIONS=--conditions=custom']));
  const copy = createCopy(project);
  try {
    const recorded = nodeTestCommand(copy.root ?? project, copy.temp, { testFiles: ['a.test.mjs'], recordObservations: true });
    assert.match(recorded.options.env.NODE_OPTIONS, /^--conditions=custom --import \S*node-test-preload\.mjs --max-old-space-size=[1-9]\d*$/);
    const plain = nodeTestCommand(copy.root ?? project, copy.temp, { testFiles: ['a.test.mjs'] });
    assert.match(plain.options.env.NODE_OPTIONS, /^--conditions=custom --max-old-space-size=[1-9]\d*$/);
  } finally {
    setWorkerEnv([]);
    copy.dispose();
  }
}));

// A copy cannot be made below the directory it copies.
test('a copy directory inside the project is refused before anything is copied', () => temporaryProject(project => {
  writeFileSync(join(project, 'index.js'), 'export const x = 1;\n');
  mkdirSync(join(project, '.tmp'));
  const before = process.env.TMT_TMPDIR;
  try {
    for (const inner of [join(project, '.tmp'), project]) {
      process.env.TMT_TMPDIR = inner;
      assert.throws(() => createCopy(project), /is inside the project; pass --temp-dir \(or TMT_TMPDIR\) a directory outside/);
    }
    const outside = mkdtempSync(join(tmpdir(), 'tmt-review-r1-out-'));
    try {
      process.env.TMT_TMPDIR = outside;
      const copy = createCopy(project);
      assert.ok(copy.temp.includes('tmt-review-r1-out-'));
      copy.dispose();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    if (before === undefined) delete process.env.TMT_TMPDIR;
    else process.env.TMT_TMPDIR = before;
  }
}));

// Two-stage runs -------------------------------------------------------------------------------------------------

const at = (line, start) => ({ file: 'src/limit.ts', line, column: start + 1, start, end: start + 1 });
const edit = (id, line, start, status, extra = {}): any => ({
  id, site: `site-${line}`, location: at(line, start), rule: 'comparison-boundary/v1', original: '<', replacement: '<=',
  edit: [start, start + 1], status, evidence: 'reexecuted', ...extra,
});
const threshold = (id, line, start, status, extra = {}) => edit(id, line, start, status,
  { rule: 'comparison-threshold/v1', original: '10', replacement: '9', edit: [start + 2, start + 4], ...extra });
const gapAt = (line, start, rule = 'comparison-boundary/v1') => ({
  kind: 'INPUT GAP', site: `site-${line}`, location: at(line, start), rule, code: 'n < 10',
  mutations: [{ rule, edit: [start, start + 1], replacement: '<=', original: '<' }],
});

function stageOne(root, report) {
  mkdirSync(join(root, 'src'), { recursive: true });
  const source = 'export const a = (n: number) => n < 10;\nexport const b = (n: number) => n < 10;\n';
  writeFileSync(join(root, 'src/limit.ts'), source);
  const path = join(root, 'unit.json');
  writeFileSync(path, JSON.stringify({
    runner: 'vitest', evaluation: 'evaluated',
    sourceDigests: { 'src/limit.ts': createHash('sha256').update(source).digest('hex') }, ...report,
  }));
  return path;
}

test('stage two: a survivor is carried beside an edit of the same place that the first stage killed', () => temporaryProject(root => {
  const path = stageOne(root, {
    mutants: [edit('boundary', 1, 10, 'killed'), threshold('threshold', 1, 10, 'survived')],
    diagnostics: [gapAt(1, 10, 'comparison-threshold/v1')],
  });
  const prior = loadPriorSurvivorsFromReports([path], { root });
  // The second stage never calls the function: the boundary kill is reused and no threshold is synthesized.
  const current: any = {
    runner: 'vitest', evaluation: 'evaluated',
    mutants: [edit('boundary', 1, 10, 'killed', { evidence: 'prior-report' })], diagnostics: [],
  };
  const merged = carryPriorSurvivors(current, prior);
  assert.deepEqual(merged.mutants.map(mutant => [mutant.id, mutant.status, mutant.evidence]),
    [['boundary', 'killed', 'prior-report'], ['threshold', 'survived', 'prior-report']]);
  assert.deepEqual(merged.diagnostics.map(gap => [gap.rule, gap.priorSurvived?.source]), [['comparison-threshold/v1', path]]);
}));

test('stage two: a place this stage decided an edit at keeps only this stage\'s verdicts', () => temporaryProject(root => {
  const path = stageOne(root, {
    mutants: [edit('boundary', 1, 10, 'killed'), threshold('threshold', 1, 10, 'survived')],
    diagnostics: [gapAt(1, 10, 'comparison-threshold/v1')],
  });
  const prior = loadPriorSurvivorsFromReports([path], { root });
  for (const status of ['killed', 'survived', 'timeout']) {
    const current: any = {
      runner: 'vitest', evaluation: 'evaluated',
      mutants: [edit('boundary', 1, 10, 'killed', { evidence: 'prior-report' }), threshold('other', 1, 10, status, { replacement: '11' })],
      diagnostics: [],
    };
    assert.deepEqual(carryPriorSurvivors(current, prior), current, status);
  }
}));

test('stage two: an edit of a rule this run excludes is not carried', () => temporaryProject(root => {
  const path = stageOne(root, {
    mutants: [edit('boundary', 1, 10, 'survived'), threshold('threshold', 1, 10, 'survived')],
    diagnostics: [gapAt(1, 10), gapAt(1, 10, 'comparison-threshold/v1')],
  });
  const prior = loadPriorSurvivorsFromReports([path], { root });
  const current: any = { runner: 'vitest', evaluation: 'evaluated', mutants: [edit('boundary', 1, 10, 'unreached')], diagnostics: [] };
  const merged = carryPriorSurvivors(current, prior, { excludeRules: ['comparison-threshold/v1'] });
  assert.deepEqual(merged.mutants.map(mutant => [mutant.id, mutant.status]), [['boundary', 'survived']]);
  assert.deepEqual(merged.diagnostics.map(gap => gap.rule), ['comparison-boundary/v1']);
  const all = carryPriorSurvivors(current, prior);
  assert.deepEqual(all.mutants.map(mutant => mutant.id), ['boundary', 'threshold']);
  assert.equal(all.diagnostics.length, 2);
}));

test('stage two: a carried gap and a gap of this stage on the same code get distinct finding IDs', () => temporaryProject(root => {
  // The first report numbered its only gap (line 1) as occurrence 0; this stage finds the same code on line 2.
  const firstStageGap = annotateFindingIds([gapAt(1, 10)])[0];
  const path = stageOne(root, { mutants: [edit('a', 1, 10, 'survived')], diagnostics: [firstStageGap] });
  const prior = loadPriorSurvivorsFromReports([path], { root });
  const current: any = {
    runner: 'vitest', evaluation: 'evaluated',
    mutants: [edit('a', 1, 10, 'unreached'), edit('b', 2, 50, 'survived')], diagnostics: [gapAt(2, 50)],
  };
  const merged = carryPriorSurvivors(current, prior);
  // Source order, so numbering does not depend on which stage found a gap.
  assert.deepEqual(merged.diagnostics.map(gap => gap.location.line), [1, 2]);
  const ids = annotateFindingIds(merged.diagnostics).map(gap => gap.findingId);
  assert.equal(new Set(ids).size, 2, ids.join(' '));
  assert.equal(ids[0], firstStageGap.findingId);
}));

// Playwright isolated trials ---------------------------------------------------------------------------------------

test('an isolated Playwright trial selects the reaching spec file by its exact path', async () => temporaryProject(async root => {
  const { isolatedTrialSelection } = await import('../src/playwright-plan.mjs');
  const { exactTestFilters } = await import('../src/playwright.mjs');
  const { canonicalPath } = await import('../src/vitest.mjs');
  mkdirSync(join(root, 'e2e'), { recursive: true });
  mkdirSync(join(root, 'packages/app/e2e'), { recursive: true });
  writeFileSync(join(root, 'e2e/foo.spec.ts'), '');
  writeFileSync(join(root, 'packages/app/e2e/foo.spec.ts'), '');
  const workspace = canonicalPath(root);
  const passedTests = new Map([['t1', { id: 't1', file: 'e2e/foo.spec.ts' }]]);
  const { locations } = isolatedTrialSelection({ serverStatic: false, orderedTestIds: ['t1'] }, passedTests, [],
    files => exactTestFilters(workspace, files));
  assert.equal(locations.length, 1);
  const { fileFilter } = createRequire(import.meta.url)('playwright/lib/common').suiteUtils.createFiltersFromArguments(locations);
  assert.ok(fileFilter(join(workspace, 'e2e/foo.spec.ts')));
  assert.equal(fileFilter(join(workspace, 'e2e/Foo.spec.ts')), false);
  assert.equal(fileFilter(join(workspace, 'packages/app/e2e/foo.spec.ts')), false);
  // The same filters the baseline is given for --test e2e/foo.spec.ts.
  assert.deepEqual(locations, exactTestFilters(workspace, ['e2e/foo.spec.ts']));
}));

// Signals --------------------------------------------------------------------------------------------------------

test('a node source-rewrite run whose baseline is interrupted is incomplete, not a baseline error', async () => {
  const { analyzeNodeAsync } = await import('../src/analysis.mjs');
  const root = mkdtempSync(join(tmpdir(), 'tmt-review-r1-node-'));
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'r1-node', type: 'module' }));
    writeFileSync(join(root, 'limit.mjs'), 'export const under = n => n < 10;\n// tmt:ignore[comparison-boundary] fixed by the protocol\nexport const over = n => n > 20;\n');
    writeFileSync(join(root, 'limit.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { under } from './limit.mjs';\ntest('under', () => assert.equal(under(1), true));\n");
    const controller = new AbortController();
    controller.abort('SIGINT');
    const report = await analyzeNodeAsync(root, ['limit.mjs'], { test: ['limit.test.mjs'], mutators: 'targeted', signal: controller.signal });
    assert.equal(report.evaluation, 'incomplete');
    assert.equal(report.interrupted, true);
    assert.equal(report.baseline, undefined);
    const unevaluated = report.mutants.filter(mutant => mutant.status === 'unevaluated');
    assert.ok(unevaluated.length >= 1);
    assert.equal(report.unevaluatedCount, unevaluated.length);
    for (const mutant of unevaluated) assert.equal(mutant.statusReason, 'Interrupted by signal (SIGINT)');
    assert.ok(report.mutants.every(mutant => ['unevaluated', 'ignored'].includes(mutant.status)), JSON.stringify(report.mutants.map(m => m.status)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Session limits ---------------------------------------------------------------------------------------------------

test('the Vitest session limit gives each edit a trial and a control run of up to the per-run limit', async () => {
  const { inWorkerWatchdogLimit, plannedEditShareMs } = await import('../src/session-deadline.mjs');
  const { readFileSync } = await import('node:fs');
  // An 18 s suite under --timeout 20: the trial and its control take 36 s, which the share must cover.
  const perPass = inWorkerWatchdogLimit(18_000, 20_000);
  assert.equal(perPass, 20_000);
  assert.ok(plannedEditShareMs(20_000) >= 2 * perPass);
  assert.equal(plannedEditShareMs(20_000), 50_000);
  assert.equal(plannedEditShareMs(undefined), 10_000);
  assert.equal(plannedEditShareMs(-5), 10_000);
  // The estimate and the grant for derived edits both use the share.
  assert.match(readFileSync(new URL('../src/conventional.mjs', import.meta.url), 'utf8'), /plannedEditShareMs\(runTimeoutMs\) \* sessionRunnable\.length/);
  assert.match(readFileSync(new URL('../src/standard-session.mjs', import.meta.url), 'utf8'), /grantDeadline\(plannedEditShareMs\(runTimeout\) \* extras\.length\)/);
});

test('stage two: carried gaps take their place in source order among this stage\'s gaps, file by file', () => temporaryProject(root => {
  // The first stage's gaps name their rule only through their edit, as reports before 0.11.7 wrote them.
  const bare = ({ rule: _rule, ...gap }) => gap;
  const path = stageOne(root, {
    mutants: [edit('a', 1, 10, 'survived'), edit('c', 3, 90, 'survived')],
    diagnostics: [bare(gapAt(1, 10)), bare(gapAt(3, 90))],
  });
  const prior = loadPriorSurvivorsFromReports([path], { root });
  const inOther = (file, start) => ({ ...gapAt(1, start), location: { ...at(1, start), file } });
  const current: any = {
    runner: 'vitest', evaluation: 'evaluated',
    mutants: [edit('a', 1, 10, 'unreached'), edit('b', 2, 50, 'survived'), edit('c', 3, 90, 'unreached')],
    diagnostics: [inOther('src/before.ts', 500), gapAt(2, 50), inOther('src/zz.ts', 0), { kind: 'NOTE' }],
  };
  const merged = carryPriorSurvivors(current, prior);
  assert.deepEqual(merged.diagnostics.map(gap => [gap.location?.file, gap.location?.start, Boolean(gap.priorSurvived)]), [
    ['src/before.ts', 500, false], ['src/limit.ts', 10, true], ['src/limit.ts', 50, false], ['src/limit.ts', 90, true],
    ['src/zz.ts', 0, false], [undefined, undefined, false],
  ]);
  // No gap of this stage in the file: the carried one goes last.
  const alone = carryPriorSurvivors({ ...current, diagnostics: [inOther('src/zz.ts', 0)] }, prior);
  assert.deepEqual(alone.diagnostics.map(gap => [gap.location.file, gap.location.start]), [['src/zz.ts', 0], ['src/limit.ts', 10], ['src/limit.ts', 90]]);
  // A rule named only through the gap's edit is still excluded.
  const excluded = carryPriorSurvivors(current, prior, { excludeRules: ['comparison-boundary/v1'] });
  assert.equal(excluded.diagnostics.filter(gap => gap.priorSurvived).length, 0);
}));

// PICT: the boundary edit's state now x a survivor only the first stage tried x an excluded rule x a gap of this run on
// the same code (verification/pict/prior-survivors-mixed.pict).
const { readFileSync: readTable } = await import('node:fs');
const mixedRows = readTable(new URL('../verification/pict/prior-survivors-mixed.tsv', import.meta.url), 'utf8')
  .trim().split('\n').slice(1).map(line => line.split('\t'));

test('stage two mixed table has every required case', () => {
  const table = new Set(mixedRows.map(row => row.join('\t')));
  const seeds = readTable(new URL('../verification/pict/prior-survivors-mixed.seed.tsv', import.meta.url), 'utf8').trim().split('\n').slice(1);
  for (const seed of seeds) assert.ok(table.has(seed), seed);
});

for (const [boundary, priorOnly, excludedRule, otherGap] of mixedRows) {
  test(`stage two mixed: ${boundary} / ${priorOnly} / ${excludedRule} / ${otherGap}`, () => temporaryProject(root => {
    const boundarySurvivedBefore = boundary !== 'ReusedKill';
    const path = stageOne(root, {
      mutants: [
        edit('boundary', 1, 10, boundarySurvivedBefore ? 'survived' : 'killed'),
        ...(priorOnly === 'Survived' ? [threshold('threshold', 1, 10, 'survived')] : []),
      ],
      diagnostics: annotateFindingIds([
        ...(boundarySurvivedBefore ? [gapAt(1, 10)] : []),
        ...(priorOnly === 'Survived' ? [gapAt(1, 10, 'comparison-threshold/v1')] : []),
      ]),
    });
    const now = {
      Unreached: edit('boundary', 1, 10, 'unreached'),
      ReusedKill: edit('boundary', 1, 10, 'killed', { evidence: 'prior-report' }),
      DecidedKilled: edit('boundary', 1, 10, 'killed'),
      DecidedSurvived: edit('boundary', 1, 10, 'survived'),
    }[boundary];
    const current: any = {
      runner: 'vitest', evaluation: 'evaluated',
      mutants: [now, ...(otherGap === 'SameCodeElsewhere' ? [edit('elsewhere', 2, 50, 'survived')] : [])],
      diagnostics: [
        ...(boundary === 'DecidedSurvived' ? [gapAt(1, 10)] : []),
        ...(otherGap === 'SameCodeElsewhere' ? [gapAt(2, 50)] : []),
      ],
    };
    const excludeRules = excludedRule === 'Threshold' ? ['comparison-threshold/v1'] : [];
    const merged = carryPriorSurvivors(current, loadPriorSurvivorsFromReports([path], { root }), { excludeRules });
    const undecided = boundary === 'Unreached' || boundary === 'ReusedKill';
    const carried = undecided && (boundarySurvivedBefore || priorOnly === 'Survived');
    if (!carried) {
      assert.deepEqual(merged, current);
      return;
    }
    const thresholdCarried = priorOnly === 'Survived' && excludedRule === 'No';
    assert.deepEqual(merged.mutants.map(mutant => [mutant.id, mutant.status, mutant.evidence]), [
      ['boundary', boundary === 'Unreached' ? 'survived' : 'killed', 'prior-report'],
      ...(thresholdCarried ? [['threshold', 'survived', 'prior-report']] : []),
      ...(otherGap === 'SameCodeElsewhere' ? [['elsewhere', 'survived', 'reexecuted']] : []),
    ]);
    const expectedGaps = [
      ...(boundarySurvivedBefore ? [[1, 'comparison-boundary/v1', path]] : []),
      ...(thresholdCarried ? [[1, 'comparison-threshold/v1', path]] : []),
      ...(otherGap === 'SameCodeElsewhere' ? [[2, 'comparison-boundary/v1', undefined]] : []),
    ];
    assert.deepEqual(merged.diagnostics.map(gap => [gap.location.line, gap.rule, gap.priorSurvived?.source]), expectedGaps);
    const ids = annotateFindingIds(merged.diagnostics).map(gap => gap.findingId);
    assert.equal(new Set(ids).size, ids.length, ids.join(' '));
  }));
}

// Second review round ---------------------------------------------------------------------------------------------

test('stage three: a kill reused from one report is not replaced by another report\'s survivor of the same edit', () => temporaryProject(root => {
  const unit = stageOne(root, {
    mutants: [edit('boundary', 1, 10, 'survived'), threshold('threshold', 1, 10, 'survived')],
    diagnostics: [gapAt(1, 10), gapAt(1, 10, 'comparison-threshold/v1')],
  });
  const prior = loadPriorSurvivorsFromReports([unit], { root });
  // The integration report killed the boundary edit; this third run reuses that kill and reaches nothing here.
  const current: any = {
    runner: 'vitest', evaluation: 'evaluated',
    mutants: [edit('boundary', 1, 10, 'killed', { evidence: 'prior-report', tests: [{ name: 'integration' }] })], diagnostics: [],
  };
  const merged = carryPriorSurvivors(current, prior);
  assert.deepEqual(merged.mutants.map(mutant => [mutant.id, mutant.status, mutant.evidence, mutant.priorSurvived]), [
    ['boundary', 'killed', 'prior-report', undefined],
    ['threshold', 'survived', 'prior-report', { source: unit }],
  ]);
  assert.deepEqual(merged.mutants[0].tests, [{ name: 'integration' }]);
  // The gap of the detected edit is gone; the gap of the edit nobody detects stays.
  assert.deepEqual(merged.diagnostics.map(gap => gap.rule), ['comparison-threshold/v1']);
}));

test('the checkpoint context follows the --worker-env values in effect when a name is given twice', () => {
  const targets = [{ file: 'src/a.ts', input: Buffer.from('export const x = 1;') }];
  const context = workerEnv => computeCampaignContext(targets, { mutators: 'targeted', 'worker-env': workerEnv });
  assert.notEqual(context(['FEATURE=off', 'FEATURE=on']), context(['FEATURE=on', 'FEATURE=off']));
  assert.equal(context(['FEATURE=off', 'FEATURE=on']), context(['FEATURE=on']));
  assert.equal(context(['A=x=y', 'B']), context(['B=', 'A=x=y']));
  assert.notEqual(context(['A=x=y']), context(['A=x']));
});

test('cutBySignal tells a run the signal stopped from one that finished', async () => {
  const { cutBySignal } = await import('../src/analysis.mjs');
  const aborted = new AbortController();
  aborted.abort('SIGTERM');
  assert.equal(cutBySignal(aborted.signal, { status: 'error' }), true);
  assert.equal(cutBySignal(aborted.signal, { status: 'timeout' }), true);
  assert.equal(cutBySignal(aborted.signal, undefined), true);
  assert.equal(cutBySignal(aborted.signal, { status: 'passed' }), false);
  assert.equal(cutBySignal(aborted.signal, { status: 'failed' }), false);
  assert.equal(cutBySignal(new AbortController().signal, { status: 'error' }), false);
  assert.equal(cutBySignal(undefined, { status: 'error' }), false);
});

test('the Vitest session limit grows by two passes for every further test module that reaches an edit', async () => {
  const { furtherModulesGrantMs } = await import('../src/session-deadline.mjs');
  const { readFileSync } = await import('node:fs');
  // 40 test files reach one edit under a 10 s in-worker limit: 39 further trial and control pairs.
  assert.equal(furtherModulesGrantMs(40, 10_000), 780_000);
  assert.equal(furtherModulesGrantMs(2, 10_000), 20_000);
  assert.equal(furtherModulesGrantMs(1, 10_000), 0);
  assert.equal(furtherModulesGrantMs(0, 10_000), 0);
  assert.equal(furtherModulesGrantMs(undefined, 10_000), 0);
  assert.equal(furtherModulesGrantMs(3, undefined), 0);
  assert.equal(furtherModulesGrantMs(3, -1), 0);
  assert.match(readFileSync(new URL('../src/standard-session.mjs', import.meta.url), 'utf8'),
    /grantDeadline\(\[\.\.\.plansById\.values\(\)\]\.reduce\(\(sum, entry\) => sum \+ furtherModulesGrantMs\(Object\.keys\(entry\)\.length, limit\), 0\)\)/);
});

test('the Playwright session reserves the configured webServer startup time before starting the server', async () => {
  const { webServerStartAllowanceMs } = await import('../src/playwright-plan.mjs');
  const { readFileSync } = await import('node:fs');
  assert.equal(webServerStartAllowanceMs([{ timeout: 180_000 }]), 180_000);
  assert.equal(webServerStartAllowanceMs([{ timeout: 180_000 }, {}]), 240_000, 'an entry without a timeout waits 60 s');
  assert.equal(webServerStartAllowanceMs([{ timeout: 0 }, { timeout: -1 }, { timeout: 'soon' }, null]), 240_000);
  assert.equal(webServerStartAllowanceMs([]), 0);
  assert.equal(webServerStartAllowanceMs(undefined), 0);
  const session = readFileSync(new URL('../src/playwright-session.mjs', import.meta.url), 'utf8');
  const reserve = session.indexOf('grantDeadline(allowance);');
  const start = session.indexOf('return await startManagedServerOnce();');
  assert.ok(reserve > 0 && reserve < start, 'the grant is written before the server starts');
  assert.match(session, /const allowance = webServerStartAllowanceMs\(loadedConfig\.webServers\);/);
  assert.match(session, /grantDeadline\(Date\.now\(\) - startedAt - allowance\);/);
});

// Milestone review ------------------------------------------------------------------------------------------------

test('stage three: another report\'s kill of an edit this run never planned stands against a survivor', () => temporaryProject(root => {
  // A gap names the edit it is about, as reports do.
  const thresholdGap = { ...gapAt(1, 10, 'comparison-threshold/v1'),
    mutations: [{ rule: 'comparison-threshold/v1', edit: [12, 14], original: '10', replacement: '9' }] };
  const unit = stageOne(root, {
    mutants: [edit('boundary', 1, 10, 'survived'), threshold('threshold', 1, 10, 'survived')],
    diagnostics: [gapAt(1, 10), thresholdGap],
  });
  const prior = loadPriorSurvivorsFromReports([unit], { root });
  // The integration report killed the threshold edit; this run plans only the boundary edit and does not reach it.
  const killedKeys = new Map(priorKilledKeysForMutantOf(threshold('threshold', 1, 10, 'killed')).map(key => [key, { source: 'integration.json' }]));
  const current: any = { runner: 'vitest', evaluation: 'evaluated', mutants: [edit('boundary', 1, 10, 'unreached')], diagnostics: [] };
  const merged = carryPriorSurvivors(current, prior, { killedKeys });
  assert.deepEqual(merged.mutants.map(mutant => [mutant.id, mutant.status]), [['boundary', 'survived']]);
  assert.deepEqual(merged.diagnostics.map(gap => gap.rule), ['comparison-boundary/v1']);
  // Without the kill both stand.
  assert.equal(carryPriorSurvivors(current, prior, { killedKeys: new Map() }).mutants.length, 2);
  assert.equal(carryPriorSurvivors(current, prior).diagnostics.length, 2);
}));

test('shards and --list order a path alike whichever separator the platform writes', async () => {
  const { candidateOrder } = await import('../src/shard.mjs');
  const candidate = file => ({ location: { file, start: 0, end: 1 }, rule: 'r', replacement: 'x' });
  const order = files => files.map(candidate).sort(candidateOrder).map(entry => entry.location.file.replaceAll('\\', '/'));
  // '/' sorts before letters and '\\' after capitals: without one spelling the two platforms disagree.
  assert.deepEqual(order(['apiClient.ts', 'api/get.ts']), ['api/get.ts', 'apiClient.ts']);
  assert.deepEqual(order(['apiClient.ts', 'api\\get.ts']), ['api/get.ts', 'apiClient.ts']);
  assert.deepEqual(order(['api\\get.ts', 'apiClient.ts', 'Zed.ts']), ['Zed.ts', 'api/get.ts', 'apiClient.ts']);
  // Every separator of a nested path, not only the first.
  assert.deepEqual(order(['a/bZ.ts', 'a\\b\\c.ts']), ['a/b/c.ts', 'a/bZ.ts']);
  // A candidate without a file sorts first; within a file the earlier start does.
  assert.deepEqual([{ location: { file: 'a.ts', start: 0 } }, { rule: 'none' }].sort(candidateOrder).map(entry => entry.rule ?? 'a'), ['none', 'a']);
  assert.deepEqual([{ location: { file: 'a.ts', start: 9 } }, { location: { file: 'a.ts', start: 2 } }].sort(candidateOrder).map(entry => entry.location.start), [2, 9]);
});

test('a globalSetup in the root Vitest config counts as a shared resource for the lane limit', async () => {
  const { readFileSync } = await import('node:fs');
  const session = readFileSync(new URL('../src/standard-session.mjs', import.meta.url), 'utf8');
  assert.match(session, /const projectHasSharedStateConfig = hasGlobalSetup\(baselineLane\.context\.config\) \|\| userSerialProjects \|\| baselineLane\.context\.projects\.some\(/);
});

// 0.11.8 ---------------------------------------------------------------------------------------------------------

// A git worktree checked out inside the project (`.claude/worktrees/x`, `wt/feature`) is another copy of the whole
// repository with its own build output: copying it into every trial copy multiplies the copy's size.
test('a trial copy leaves out git worktrees nested in the project, and keeps submodules', () => temporaryProject(project => {
  const put = (file, content) => { mkdirSync(dirname(join(project, file)), { recursive: true }); writeFileSync(join(project, file), content); };
  put('src/a.mjs', 'export const a = 1;\n');
  put('.claude/worktrees/feature/.git', 'gitdir: /repo/.git/worktrees/feature\n');
  put('.claude/worktrees/feature/src/a.mjs', 'export const a = 2;\n');
  put('wt/windows/.git', 'gitdir: C:\\repo\\.git\\worktrees\\windows\r\n');
  put('wt/windows/src/a.mjs', 'export const a = 3;\n');
  put('vendor/lib/.git', 'gitdir: ../../.git/modules/vendor/lib\n');
  put('vendor/lib/index.mjs', 'export const lib = 1;\n');
  put('notes/.git', 'not a pointer\n');
  put('notes/readme.md', 'kept\n');
  // Only a pointer to a worktree entry itself counts: not a line that merely mentions one, nor a path below one.
  put('mention/.git', 'see gitdir: /repo/.git/worktrees/feature\n');
  put('mention/readme.md', 'kept\n');
  put('below/.git', 'gitdir: /repo/.git/worktrees/feature/modules/lib\n');
  put('below/readme.md', 'kept\n');
  const copied = (options = {}) => {
    const copy = createCopy(project, options);
    try {
      const at = copy.root ?? (copy as any).workspace;
      return Object.fromEntries(['src/a.mjs', '.claude/worktrees/feature/src/a.mjs', '.claude/worktrees/feature', 'wt/windows/src/a.mjs', 'vendor/lib/index.mjs', 'notes/readme.md', 'mention/readme.md', 'below/readme.md']
        .map(file => [file, existsSync(join(at, file))]));
    } finally {
      copy.dispose();
    }
  };
  assert.deepEqual(copied(), {
    'src/a.mjs': true,
    '.claude/worktrees/feature/src/a.mjs': false,
    '.claude/worktrees/feature': false,
    'wt/windows/src/a.mjs': false,
    'vendor/lib/index.mjs': true,
    'notes/readme.md': true,
    'mention/readme.md': true,
    'below/readme.md': true,
  });
  // Asked for by name, a worktree is copied.
  assert.equal(copied({ include: ['wt/windows'] })['wt/windows/src/a.mjs'], true);
  assert.equal(copied({ include: ['wt/windows'] })['.claude/worktrees/feature/src/a.mjs'], false);
  // Naming something inside it asks for the worktree too.
  assert.equal(copied({ include: ['wt/windows/src'] })['wt/windows/src/a.mjs'], true);
  // An inclusion elsewhere, or of a sibling whose name starts alike, does not.
  mkdirSync(join(project, 'wt/windows-old'), { recursive: true });
  assert.equal(copied({ include: ['wt/windows-old', 'src'] })['wt/windows/src/a.mjs'], false);
}));

test('a project that is itself a git worktree is copied as a whole', async () => {
  const { selectScope } = await import('../src/scope.mjs');
  temporaryProject(project => {
    mkdirSync(join(project, 'src'), { recursive: true });
    writeFileSync(join(project, '.git'), 'gitdir: /repo/.git/worktrees/this-project\n');
    writeFileSync(join(project, 'src/a.mjs'), 'export const a = n => n > 1;\n');
    assert.doesNotThrow(() => selectScope(project, ['src/a.mjs']));
    const copy = createCopy(project);
    try {
      assert.equal(existsSync(join(copy.root, 'src/a.mjs')), true);
    } finally {
      copy.dispose();
    }
  });
});

test('a source file inside a nested git worktree is refused, as other paths left out of the copy are', async () => {
  const { selectScope } = await import('../src/scope.mjs');
  temporaryProject(project => {
    mkdirSync(join(project, 'wt/feature/src'), { recursive: true });
    mkdirSync(join(project, 'src'), { recursive: true });
    writeFileSync(join(project, 'wt/feature/.git'), 'gitdir: /repo/.git/worktrees/feature\n');
    writeFileSync(join(project, 'wt/feature/src/a.mjs'), 'export const a = n => n > 1;\n');
    writeFileSync(join(project, 'src/a.mjs'), 'export const a = n => n > 1;\n');
    assert.throws(() => selectScope(project, ['wt/feature/src/a.mjs']), /Source is excluded from trial copies: wt\/feature\/src\/a\.mjs/);
    assert.doesNotThrow(() => selectScope(project, ['src/a.mjs']));
    assert.doesNotThrow(() => selectScope(project, ['wt/feature/src/a.mjs'], { 'copy-include': ['wt/feature'] }));
    assert.doesNotThrow(() => selectScope(project, ['wt/feature/src/a.mjs'], { 'copy-include': ['wt/feature/src'] }));
    assert.throws(() => selectScope(project, ['wt/feature/src/a.mjs'], { 'copy-include': ['src'] }), /Source is excluded from trial copies/);
  });
});

test('discovery without file arguments skips a nested git worktree instead of failing on its files', async () => {
  const { selectScope } = await import('../src/scope.mjs');
  temporaryProject(project => {
    mkdirSync(join(project, 'wt/feature/src'), { recursive: true });
    mkdirSync(join(project, 'src'), { recursive: true });
    writeFileSync(join(project, 'wt/feature/.git'), 'gitdir: /repo/.git/worktrees/feature\n');
    writeFileSync(join(project, 'wt/feature/src/a.mjs'), 'export const a = n => n > 1;\n');
    writeFileSync(join(project, 'src/a.mjs'), 'export const a = n => n > 1;\n');
    const files = scope => [...new Set(scope.map(entry => entry.file ?? entry))].sort();
    assert.deepEqual(files(selectScope(project, [])), ['src/a.mjs']);
    assert.deepEqual(files(selectScope(project, [], { 'copy-include': ['wt/feature'] })), ['src/a.mjs', 'wt/feature/src/a.mjs']);
  });
});

test('a submodule whose path ends like a worktree entry is told apart by its git directory', async () => {
  const { isLinkedWorktree } = await import('../src/vitest.mjs');
  temporaryProject(project => {
    const put = (file, content) => { mkdirSync(dirname(join(project, file)), { recursive: true }); writeFileSync(join(project, file), content); };
    // A submodule at vendor/worktrees/feature: its git directory has no `commondir`.
    put('.git/modules/vendor/worktrees/feature/HEAD', 'ref: refs/heads/main\n');
    put('vendor/worktrees/feature/.git', 'gitdir: ../../../.git/modules/vendor/worktrees/feature\n');
    assert.equal(isLinkedWorktree(join(project, 'vendor/worktrees/feature')), false);
    // A linked worktree: its entry in the repository has one.
    put('.git/worktrees/topic/commondir', '../..\n');
    put('checkouts/topic/.git', `gitdir: ${join(project, '.git/worktrees/topic')}\n`);
    assert.equal(isLinkedWorktree(join(project, 'checkouts/topic')), true);
    // A pointer whose target is gone is judged by its path.
    put('stale/.git', 'gitdir: /nowhere/.git/worktrees/stale\n');
    assert.equal(isLinkedWorktree(join(project, 'stale')), true);
    assert.equal(isLinkedWorktree(join(project, 'vendor')), false);
  });
});

test('the hook wrappers run the command only after a run with an edit in place that did not pass', async () => {
  const { hookAfterFailedRuns, hookAfterFailedRunsAsync } = await import('../src/analysis.mjs');
  const project = mkdtempSync(join(tmpdir(), 'tmt-review-r1-'));
  try {
    const seen = join(project, 'seen.txt');
    const options = { 'after-failed-trial': `echo "$TMT_FAILED_TRIAL_REASON $TMT_MUTANT_ID $SLOT" >> ${JSON.stringify(seen)}` };
    const lines = () => (existsSync(seen) ? readFileSync(seen, 'utf8').trim().split('\n') : []);
    const trial = { site: { id: 'm1' } };
    const sync = hookAfterFailedRuns((settings: any) => ({ status: settings.status }), project, options);
    sync({ status: 'failed', isBaseline: true });
    sync({ status: 'passed', trial });
    assert.deepEqual(lines(), []);
    sync({ status: 'failed', trial });
    sync({ status: 'timeout', trial });
    sync({ status: 'failed', witness: {} });
    assert.deepEqual(lines().map(line => line.trim()), ['killed m1', 'timeout m1', 'killed']);
    rmSync(seen);
    const parallel = hookAfterFailedRunsAsync(async (settings: any) => ({ status: settings.status, copyEnv: { SLOT: settings.slot } }), project, options);
    await parallel({ status: 'failed', isBaseline: true, slot: 'b' });
    await parallel({ status: 'passed', trial, slot: 'p' });
    assert.deepEqual(lines(), []);
    assert.deepEqual(await parallel({ status: 'failed', trial, slot: 's3' }), { status: 'failed', copyEnv: { SLOT: 's3' } });
    assert.deepEqual(lines(), ['killed m1 s3']);
    // Without the option the attempt is handed back as it is.
    const plain = () => ({ status: 'failed' });
    assert.equal(hookAfterFailedRuns(plain, project, {}), plain);
    assert.equal(hookAfterFailedRunsAsync(plain, project, {}), plain);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('file and test patterns do not reach into a nested git worktree, and work there does not change the checkpoint context', async () => {
  const { validateAndExpandInputs } = await import('../src/project-config.mjs');
  temporaryProject(project => {
    const put = (file, content) => { mkdirSync(dirname(join(project, file)), { recursive: true }); writeFileSync(join(project, file), content); };
    put('src/a.mjs', 'export const a = n => n > 1;\n');
    put('src/a.test.mjs', '');
    put('checkouts/feature/.git', 'gitdir: /repo/.git/worktrees/feature\n');
    put('checkouts/feature/src/a.mjs', 'export const a = n => n > 2;\n');
    put('checkouts/feature/src/a.test.mjs', '');
    const expanded = options => validateAndExpandInputs(project, ['**/src/a.mjs'], { test: ['**/*.test.mjs'], ...options });
    const plain: any = expanded({});
    assert.deepEqual(plain.files.map(file => file.replaceAll('\\', '/')), ['src/a.mjs']);
    assert.deepEqual((plain.options?.test ?? plain.test ?? plain.tests).map(file => file.replaceAll('\\', '/')), ['src/a.test.mjs']);
    const asked = expanded({ 'copy-include': ['checkouts/feature'] });
    assert.deepEqual(asked.files.map(file => file.replaceAll('\\', '/')).sort(), ['checkouts/feature/src/a.mjs', 'src/a.mjs']);
    // A pattern that matches only inside the worktree matches nothing.
    assert.throws(() => validateAndExpandInputs(project, ['checkouts/**/a.mjs'], {}), /Source file pattern matched no files/);

    const targets = [{ file: 'src/a.mjs', input: Buffer.from('export const a = n => n > 1;\n') }];
    const context = options => computeCampaignContext(targets, { mutators: 'targeted', ...options }, project);
    const before = context({});
    const beforeIncluded = context({ 'copy-include': ['checkouts/feature'] });
    put('checkouts/feature/src/a.mjs', 'export const a = n => n > 3;\n');
    assert.equal(context({}), before);
    assert.notEqual(context({ 'copy-include': ['checkouts/feature'] }), beforeIncluded);
    put('src/a.mjs', 'export const a = n => n > 5;\n');
    assert.notEqual(context({}), before);
  });
});
