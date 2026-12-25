import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { analyzeOperators } from '../src/operator-analysis.mjs';
import { decideIsolatedTrial, decideWarmTrial } from '../src/playwright-confirm.mjs';
import { assessIsolatedPlaywrightPass, classifyPlaywrightWarmTrial } from '../src/playwright-plan.mjs';

const EDIT = 'edit-1';
const identity = (id: string) => ({ id, project: 'chromium', file: 'e2e/app.spec.ts', name: id });
const passedTests = new Map(['reached', 'other'].map(id => [id, identity(id)]));
const plan = { hitLimit: 100, orderedTestIds: ['reached'], perTestHits: new Map([['reached', 1]]) };

// State outside the web server (a database), as the tests see it. Restarting the server does not clean it.
class World {
  dirty: boolean;
  runs: string[] = [];
  resets: string[] = [];
  hook: string;

  constructor({ dirty = false, hook = 'None' } = {}) {
    this.dirty = dirty;
    this.hook = hook;
  }

  run({ active, breaks, pollutes = false, failingTest = 'reached' }: { active: boolean; breaks: boolean; pollutes?: boolean; failingTest?: string }) {
    this.runs.push(active ? 'trial' : 'control');
    const fails = this.dirty || (active && breaks);
    if (active && pollutes) this.dirty = true;
    const tests = fails
      ? [...(failingTest === 'other' ? [{ ...identity('reached'), status: 'passed' }] : []), { ...identity(failingTest), status: 'failed' }]
      : ['reached', 'other'].map(id => ({ ...identity(id), status: 'passed' }));
    return {
      status: fails ? 'failed' : 'passed',
      tests,
      errors: [],
      totalHits: 1,
      records: [{ testId: 'reached', coverage: { perTest: { reached: { [EDIT]: 1 } } } }],
    };
  }

  reset = async (reason: string) => {
    if (this.hook === 'None') return { ran: false, ok: true };
    this.resets.push(reason);
    if (this.hook === 'Fails') return { ran: true, ok: false };
    this.dirty = false;
    return { ran: true, ok: true };
  };
}

interface EditBehavior { breaks: boolean; pollutes?: boolean; failingTest?: string }

const warm = (world: World, edit: EditBehavior) => decideWarmTrial({
  activeId: EDIT,
  plan,
  passedTests,
  runTrial: async () => world.run({ active: true, ...edit }),
  runControl: async () => world.run({ active: false, breaks: false, failingTest: edit.failingTest }),
  reset: world.reset,
});

const isolated = (world: World, edit: EditBehavior) => decideIsolatedTrial({
  runTrial: async () => {
    const isoPass = world.run({ active: true, ...edit });
    const reset = isoPass.status === 'passed' ? { ran: false, ok: true } : await world.reset(isoPass.status);
    return {
      outcome: assessIsolatedPlaywrightPass({ isoPass, plan, expectedTestIds: ['reached'], passedTests, activeId: EDIT }),
      ranTestIds: isoPass.tests.map(t => t.id),
      reset,
    };
  },
  runControl: async () => ({ ok: world.run({ active: false, breaks: false, failingTest: edit.failingTest }).status === 'passed' }),
  reset: world.reset,
});

// The verdict the session reports: the warm one, or that of the isolated run the warm trial is left to.
async function verdictOf(path: string, world: World, edit: EditBehavior): Promise<string> {
  if (path === 'Warm') {
    const { decision } = await warm(world, edit);
    if (decision.verdict === 'settled') return decision.result.status;
  }
  return (await isolated(world, edit)).status;
}

test('a harmless edit is not killed by the pollution an earlier survivor left, with a hook, without one, or isolated', async () => {
  for (const [path, hook] of [['Warm', 'Resets'], ['Warm', 'None'], ['Isolated', 'None'], ['Isolated', 'Resets']]) {
    const world = new World({ hook });
    assert.equal(world.run({ active: true, breaks: false, pollutes: true }).status, 'passed', 'the earlier edit survives and pollutes');
    const status = await verdictOf(path, world, { breaks: false });
    assert.equal(status, hook === 'Resets' ? 'survived' : 'unstable', `${path} ${hook}`);
  }
});

test('a failed control run is reset and repeated, so a survivor that pollutes stays warm and leaves a clean state', async () => {
  const world = new World({ hook: 'Resets' });
  const { decision } = await warm(world, { breaks: false, pollutes: true });
  assert.deepEqual(decision, { verdict: 'settled', result: { status: 'survived' } });
  assert.deepEqual(world.runs, ['trial', 'control', 'control']);
  assert.deepEqual(world.resets, ['control-failed']);
  assert.equal(world.dirty, false);
});

test('a control run that still fails after the reset leaves the edit to an isolated run on a restarted server', async () => {
  const world = new World({ hook: 'Resets' });
  let controls = 0;
  const { decision } = await decideWarmTrial({
    activeId: EDIT, plan, passedTests,
    runTrial: async () => world.run({ active: true, breaks: false }),
    runControl: async () => { controls++; return { status: 'failed', tests: [{ ...identity('reached'), status: 'failed' }] }; },
    reset: world.reset,
  });
  assert.deepEqual(decision, { verdict: 'fallback', reason: 'control-differs', needsServerRestart: true });
  assert.equal(controls, 2);
});

test('a kill followed by a reset is kept only when the edit fails again from the reset state', async () => {
  const world = new World({ hook: 'Resets' });
  const { decision } = await warm(world, { breaks: true });
  assert.equal(decision.result?.status, 'killed');
  assert.deepEqual(world.runs, ['trial', 'trial', 'control']);
  assert.deepEqual(world.resets, ['failed', 'failed']);

  const fresh = new World({ hook: 'Resets' });
  assert.equal((await isolated(fresh, { breaks: true })).status, 'killed');
  assert.deepEqual(fresh.runs, ['trial', 'trial', 'control']);
});

test('without a hook a warm kill costs no additional run', async () => {
  const world = new World();
  const { decision } = await warm(world, { breaks: true });
  assert.equal(decision.result?.status, 'killed');
  assert.deepEqual(world.runs, ['trial', 'control']);
});

test('a reset that fails sends the edit to an isolated run and requests a server restart', async () => {
  const { decision } = await warm(new World({ hook: 'Fails' }), { breaks: true });
  assert.deepEqual(decision, { verdict: 'fallback', reason: 'after-failed-trial-error', needsServerRestart: true });
});

test('timeouts and hit limits are not repeated after a reset', async () => {
  for (const pass of [
    { status: 'timeout', timedOut: true, tests: [], totalHits: 1 },
    { status: 'failed', tests: [{ ...identity('reached'), status: 'failed', failures: ['Mutation hit limit reached'] }], totalHits: 101 },
  ]) {
    const world = new World({ hook: 'Resets' });
    let trials = 0;
    const { decision } = await decideWarmTrial({
      activeId: EDIT, plan, passedTests,
      runTrial: async () => { trials++; return pass; },
      runControl: async () => world.run({ active: false, breaks: false }),
      reset: world.reset,
    });
    assert.equal(decision.result?.status, 'timeout');
    assert.equal(trials, 1);
  }
});

test('an isolated kill that the tests also show without the edit is unstable and says so', async () => {
  const outcome = await isolated(new World({ dirty: true }), { breaks: false });
  assert.equal(outcome.status, 'unstable');
  assert.match(outcome.statusReason!, /also fail without the edit/);
  assert.equal(outcome.tests, undefined);
});

test('only outcomes that claim a kill need the run without the edit', async () => {
  for (const status of ['survived', 'timeout', 'unstable', 'error']) {
    let controls = 0;
    const outcome = await decideIsolatedTrial({
      runTrial: async () => ({ outcome: { status }, ranTestIds: ['reached'], reset: { ran: false, ok: true } }),
      runControl: async () => { controls++; return { ok: true }; },
      reset: async () => ({ ran: false, ok: true }),
    });
    assert.deepEqual([outcome.status, controls], [status, 0]);
  }
});

test('a failure in tests that never ran the edit is not a kill, unless that test ran it in the trial', () => {
  const failing = (id: string, records: any[] = []) => ({
    status: 'failed', totalHits: 1, errors: [], records,
    tests: [{ ...identity('reached'), status: id === 'reached' ? 'failed' : 'passed' }, ...(id === 'other' ? [{ ...identity('other'), status: 'failed' }] : [])],
  });
  const assess = (pass: any, extra = {}) => assessIsolatedPlaywrightPass({
    isoPass: pass, plan: { ...plan, ...extra }, expectedTestIds: ['reached'], passedTests, activeId: EDIT,
  });
  const missing = assess({ status: 'passed', totalHits: 0, tests: [{ ...identity('other'), status: 'passed' }, { ...identity('outside'), status: 'skipped' }] });
  assert.match(missing.statusReason!, /missing "reached"/);
  assert.doesNotMatch(missing.statusReason!, /extra /);
  assert.equal(assess(failing('reached')).status, 'killed');
  assert.equal(assess(failing('other')).status, 'unstable');
  assert.match(assess(failing('other')).statusReason!, /never ran this edit/);
  // The edit itself can take a test to code it did not reach in the baseline.
  assert.equal(assess(failing('other', [{ coverage: { perTest: { other: { [EDIT]: 1 } } } }])).status, 'killed');
  // The server ran a `server-static` edit before any test, so every test counts.
  assert.equal(assess(failing('other'), { serverStatic: true }).status, 'killed');

  const warmDecision = classifyPlaywrightWarmTrial({
    activeId: EDIT, plan, trialPass: failing('other'), executedTestIds: ['reached'], passedTests,
    controlPass: { status: 'passed', tests: [{ id: 'reached', status: 'passed' }], records: [{ coverage: { perTest: { reached: { [EDIT]: 1 } } } }] },
  });
  assert.deepEqual(warmDecision, { verdict: 'fallback', reason: 'unreached-test-failed', needsServerRestart: false });
});

const rows = readFileSync(new URL('../verification/pict/playwright-external-state.tsv', import.meta.url), 'utf8')
  .trim().split(/\r?\n/).slice(1).map(row => row.split('\t'));
for (const [path, hook, edit, before, leaves, failingTest] of rows) {
  test(`external state: ${[path, hook, edit, before, leaves, failingTest].join(' / ')}`, async () => {
    const world = new World({ dirty: before === 'Dirty', hook });
    const status = await verdictOf(path, world, {
      breaks: edit === 'Breaks', pollutes: leaves === 'Pollution', failingTest: failingTest === 'Reached' ? 'reached' : 'other',
    });
    if (status === 'killed') assert.deepEqual([edit, failingTest], ['Breaks', 'Reached']);
    const undisturbed = before === 'Clean' && leaves === 'Nothing' && hook !== 'Fails';
    if (undisturbed && edit === 'Breaks' && failingTest === 'Reached') assert.equal(status, 'killed');
    if (undisturbed && edit === 'Harmless') assert.equal(status, 'survived');
    if (hook === 'Resets' && edit === 'Harmless') assert.equal(status, 'survived');
  });
}

test('an edit the session could not attribute is reported as it is, not decided by one more run with the edit', async () => {
  const trial = {
    site: { location: { file: 'src/a.ts', line: 1 }, edit: [0, 1], rule: 'comparison-boundary/v1' },
    edit: [0, 1], replacement: '>', rule: 'comparison-boundary/v1',
  };
  const verdictOf = async (status: string, runner: string) => {
    let seen: any;
    const session = {
      schemaVersion: 1, evaluation: 'evaluated', baseline: { status: 'passed', tests: 1 }, extraction: [], diagnostics: [],
      mutants: [{ id: 'm', location: { file: 'src/a.ts', line: 1 }, operatorSwap: [0, '>'], edit: [0, 1], replacement: '>', status, statusReason: 'why', fallback: 'isolated-trials' }],
    };
    const report = { schemaVersion: 1, runner, evaluation: 'evaluated', extraction: [], mutants: [], diagnostics: [], baseline: { status: 'passed', tests: 1 } };
    await analyzeOperators('.', [], { runner, mutators: 'targeted' } as any, {
      analyzePlaywrightSession: async () => session,
      analyzeConventional: async () => session,
      prepareAnalysis: () => ({ trials: [trial], subjects: [], options: {}, report }),
      prepareAnalysisFromTrace: () => ({ trials: [trial], subjects: [], options: {}, report }),
      completeAnalysis: (_prepared: unknown, settled: (t: unknown) => unknown) => { seen = settled(trial); return report; },
    } as any);
    return seen;
  };
  const unstable = await verdictOf('unstable', 'playwright');
  assert.deepEqual([unstable?.status, unstable?.statusReason, unstable?.fallback], ['unstable', 'why', 'isolated-trials']);
  assert.equal((await verdictOf('killed', 'playwright'))?.status, 'killed');
  // A trial that broke down says nothing about the edit, so it is still run again.
  assert.equal(await verdictOf('error', 'playwright'), undefined);
});

test('a control run is repeated only after a reset that worked, and the hook is told why it runs', async () => {
  for (const [hook, controls, reasons] of [['None', 1, []], ['Fails', 1, ['control-failed']], ['Resets', 2, ['control-failed']]] as const) {
    const warmWorld = new World({ hook });
    await decideWarmTrial({
      activeId: EDIT, plan, passedTests, reset: warmWorld.reset,
      runTrial: async () => warmWorld.run({ active: true, breaks: false }),
      runControl: async () => { warmWorld.runs.push('failing control'); return { status: 'failed', tests: [{ ...identity('reached'), status: 'failed' }] }; },
    });
    assert.deepEqual([warmWorld.runs.filter(run => run === 'failing control').length, warmWorld.resets], [controls, reasons], `warm ${hook}`);

    const isolatedWorld = new World({ hook });
    let runs = 0;
    const outcome = await decideIsolatedTrial({
      runTrial: async () => ({ outcome: { status: 'killed', fallback: 'isolated-trials' }, ranTestIds: ['reached'], reset: { ran: false, ok: true } }),
      runControl: async ids => { assert.deepEqual(ids, ['reached']); return { ok: ++runs === 2 }; },
      reset: isolatedWorld.reset,
    });
    assert.deepEqual([runs, isolatedWorld.resets], [controls, reasons], `isolated ${hook}`);
    assert.deepEqual([outcome.status, outcome.fallback], [hook === 'Resets' ? 'killed' : 'unstable', 'isolated-trials']);
  }
});

test('an isolated trial is repeated only for a kill that a working reset followed', async () => {
  for (const [status, reset, expected] of [
    ['killed', { ran: true, ok: true }, 2], ['killed', { ran: true, ok: false }, 1], ['killed', { ran: false, ok: true }, 1],
    ['timeout', { ran: true, ok: true }, 1], ['survived', { ran: false, ok: true }, 1],
  ] as const) {
    let trials = 0;
    const outcome = await decideIsolatedTrial({
      runTrial: async () => { trials++; return { outcome: { status }, ranTestIds: ['reached'], reset }; },
      runControl: async () => ({ ok: true }),
      reset: async () => ({ ran: false, ok: true }),
    });
    assert.deepEqual([outcome, trials], [{ status }, expected], `${status} ${JSON.stringify(reset)}`);
  }
});

test('an unattributed failure says why the control run gave no answer', async () => {
  const reasonOf = async (reason?: string) => {
    const outcome = await decideIsolatedTrial({
      runTrial: async () => ({ outcome: { status: 'killed' }, ranTestIds: [], reset: { ran: false, ok: true } }),
      runControl: async () => ({ ok: false, ...(reason ? { reason } : {}) }),
      reset: async () => ({ ran: false, ok: true }),
    });
    assert.equal('fallback' in outcome, false);
    return String('statusReason' in outcome ? outcome.statusReason : '');
  };
  assert.match(await reasonOf('the webServer did not start'), /: the webServer did not start$/);
  assert.match(await reasonOf(), /also fail without the edit/);
});

test('the control run repeats the baseline tests that the trial ran, or the planned ones when it ran none', async () => {
  const controlled = async (ids: string[]) => {
    let received: string[] = [];
    const { executedTestIds } = await decideWarmTrial({
      activeId: EDIT, plan, passedTests, reset: async () => ({ ran: false, ok: true }),
      runTrial: async () => ({ status: 'failed', tests: ids.map(id => ({ ...identity(id), status: 'failed' })) }),
      runControl: async testIds => { received = testIds; return { status: 'passed', tests: [] }; },
    });
    assert.deepEqual(received, executedTestIds);
    return received;
  };
  assert.deepEqual(await controlled(['other', 'not in the baseline']), ['other']);
  assert.deepEqual(await controlled([]), ['reached']);
});

test('the hook receives the status of the trial, and a passing repeat needs no second reset', async () => {
  const statuses = async (...results: string[]) => {
    const reasons: string[] = [];
    await decideWarmTrial({
      activeId: EDIT, plan, passedTests,
      reset: async reason => { reasons.push(reason); return { ran: true, ok: true }; },
      runTrial: async () => ({ status: results.shift()!, tests: [] }),
      runControl: async () => ({
        status: 'passed', tests: [{ ...identity('reached'), status: 'passed' }], totalHits: 1,
        records: [{ testId: 'reached', coverage: { perTest: { reached: { [EDIT]: 1 } } } }],
      }),
    });
    return reasons;
  };
  assert.deepEqual(await statuses('failed', 'passed'), ['failed']);
  assert.deepEqual(await statuses('failed', 'timeout'), ['failed', 'timeout']);
  assert.deepEqual(await statuses('timeout'), ['timeout']);
});

test('an isolated kill names the reached baseline tests that failed and no others', () => {
  const failing = (...ids: string[]) => ({
    status: 'failed', totalHits: 1, tests: ids.map(id => ({ ...identity(id), status: 'failed' })),
    records: [{ testId: 'new test', coverage: { perTest: { 'new test': { [EDIT]: 1 } } } }],
  });
  const assess = (...ids: string[]) => assessIsolatedPlaywrightPass({ isoPass: failing(...ids), plan, expectedTestIds: ['reached'], passedTests, activeId: EDIT });
  assert.deepEqual(assess('reached', 'other', 'new test'), { status: 'killed', tests: [identity('reached')] });
  assert.equal(assess('new test').status === 'killed', false, 'a test the baseline does not know proves nothing');
});
