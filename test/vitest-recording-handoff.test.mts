import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { analyzeConventional } from '../src/conventional.mjs';
import { analyzeOperators } from '../src/operator-analysis.mjs';
import { analyze, interruptedComparisonReport, prepareAnalysis, baselineRunSymbol, completeAnalysis, planComparisons, prepareAnalysisFromTrace } from '../src/analysis.mjs';
import { computeCampaignContextDetails } from '../src/checkpoint.mjs';

function fixture(t: test.TestContext, body: string, isolate = true) {
  const root = mkdtempSync(join(tmpdir(), 'tmt-recording-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(join(root, 'subject.mjs'), 'export function check(n) { return n >= 10; }' + (isolate ? '' : '\nexport function other(n) { return n < 5; }'));
  writeFileSync(join(root, 'a.test.mjs'), `
    import { it, expect, beforeEach, onTestFinished } from 'vitest';
    import vm from 'node:vm';
    import { readFileSync } from 'node:fs';
    import { execFileSync } from 'node:child_process';
    import { check } from './subject.mjs';
    ${body}`);
  if (!isolate) {
    writeFileSync(join(root, 'vitest.config.mjs'), 'export default { test: { isolate: false, maxWorkers: 1 } };');
    writeFileSync(join(root, 'b.test.mjs'), "import { it, expect } from 'vitest'; import { other } from './subject.mjs'; it('second', () => expect(other(8)).toBe(false));");
  }
  const run = (route: string | undefined, ...args: string[]) => {
    const run = spawnSync(process.execPath, ['bin/tmt.mjs', 'analyze', root, 'subject.mjs', '--runner', 'vitest', '--format', 'json', '--no-fail-on-gaps', ...args], {
      env: { ...process.env, TMT_VITEST_RECORDING: route }, encoding: 'utf8', timeout: 120_000,
    });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  };
  return Object.assign(run, { root });
}

function stable(report: unknown) {
  return JSON.parse(JSON.stringify(report, (key, value) => /Ms$|^(timings|comparisonRecording)$/.test(key) ? undefined : value));
}

const matrix = readFileSync('verification/pict/vitest-recording-handoff.tsv', 'utf8').trim().split(/\r?\n/).slice(1);
for (const row of matrix) {
  const [profile, concurrency, isolate] = row.split('\t');
  test(`golden ${profile} concurrency=${concurrency} isolate=${isolate}`, t => {
    const run = fixture(t, "it('boundary', () => { expect(check(7)).toBe(false); expect(check(12)).toBe(true); });", isolate === 'true');
    const args = ['--mutators', profile, '--concurrency', concurrency];
    const previous = run('separate', ...args);
    const current = run(undefined, ...args);
    assert.equal(current.trials.comparisonRecording.route, 'session');
    assert.equal(current.timings.recordingMs, 0);
    assert.deepEqual(stable(current), stable(previous));
  });
}

for (const hook of ['beforeEach(() => () => check(7))', 'beforeEach(() => onTestFinished(() => check(7)))']) {
  test(hook, t => {
    const run = fixture(t, `${hook}; it('cleanup', () => { check(12); });`);
    const report = run('session');
    assert.equal(report.trials.comparisonRecording.route, 'session');
    assert.ok(report.mutants.some((m: { rule: string }) => m.rule === 'comparison-threshold/v1'));
    assert.deepEqual(stable(report), stable(run('separate')));
  });
}

for (const [name, action, reason, ...args] of [
  ['unrelated vm', "vm.runInNewContext('42')", ''],
  ['git', "execFileSync('git', ['--version'])", ''],
  ['child', "execFileSync(process.execPath, ['--input-type=module', '-e', \"import { check } from './subject.mjs'; check(5); process.exit(0)\"])", 'foreign-realm'],
  ['serial', 'for (let i=0;i<1025;i++) check(i+0.5)', 'values-capped', '--concurrency', '1'],
  ['parallel', 'for (let i=0;i<1025;i++) check(i+0.5)', 'values-capped', '--concurrency', '2'],
  ['integer overflow', 'for (let i=0;i<1025;i++) check(i)', ''],
  ['comparison only', 'check(12)', 'no-static-mutants', '--exclude-rule', 'comparison-boundary/v1'],
]) {
  test(name, t => {
    const run = fixture(t, `it('exercise', () => { check(7); ${action}; });`);
    const report = run('session', ...args);
    assert.equal(report.evaluation, 'evaluated');
    assert.deepEqual(report.trials.comparisonRecording, reason ? { route: 'separate', reason } : { route: 'session' });
  });
}

test('a script in a context without process reports its foreign evaluation', async t => {
  const { root } = fixture(t, `it('vm', () => vm.runInNewContext(readFileSync('subject.mjs', 'utf8').replace('export ', '') + ';check(5)'));`);
  const outcomes = [];
  await analyzeConventional(root, ['subject.mjs'], {
    async onBaselineRecorded(outcome) {
      outcomes.push(outcome);
      return [];
    },
  });
  assert.deepEqual(outcomes, [{ version: 1, status: 'unavailable', reason: 'foreign-realm' }]);
});

test('shared workers write each comparison once, including cleanup', async t => {
  const { root } = fixture(t, `beforeEach(() => () => check(7)); it('first', () => onTestFinished(() => check(12)));`, false);
  const payloads = [];
  const session = await analyzeConventional(root, ['subject.mjs'], {
    concurrency: 1,
    async onBaselineRecorded(outcome) {
      if (outcome.status === 'recorded') {
        for (const file of outcome.files) payloads.push(JSON.parse(readFileSync(file, 'utf8')));
      }
      return [];
    },
  });
  assert.equal(session.evaluation, 'evaluated');
  assert.equal(payloads.length, 2);
  const counts = payloads.map(payload => {
    assert.equal(payload.loadedComparisons.length, 2);
    const entries = Object.values(payload.comparisons);
    assert.equal(entries.length, 1);
    const ids = Object.keys(entries[0]);
    assert.equal(ids.length, 1);
    assert.ok(ids[0]);
    return entries[0][ids[0]].rows.length;
  });
  assert.deepEqual(counts.sort(), [1, 2]);
});

test('checkpoint context separates the opt-out route only for Vitest', () => {
  const hash = (env, runner = 'vitest') => computeCampaignContextDetails([], { runner }, null, env).context;
  const session = { TMT_VITEST_RECORDING: 'session' };
  assert.notEqual(hash({}), hash({ TMT_VITEST_RECORDING: 'separate' }));
  assert.equal(hash({}), hash(session));
  assert.equal(hash({}), hash({ TMT_CONTROL_BATCH: '8' }));
  assert.notEqual(hash({}), hash({ TMT_CONTROL_BATCH: '1' }));
  assert.equal(hash({}, 'node'), hash({ TMT_CONTROL_BATCH: '1' }, 'node'));
  assert.equal(hash({ TMT_VITEST_RECORDING: 'separate' }, 'node'), hash(session, 'node'));
});

test('abort before planning retains unevaluated comparisons', async t => {
  const { root } = fixture(t, '');
  const original = process.env.TMT_VITEST_RECORDING;
  t.after(() => {
    if (original === undefined) delete process.env.TMT_VITEST_RECORDING;
    else process.env.TMT_VITEST_RECORDING = original;
  });
  process.env.TMT_VITEST_RECORDING = 'session';
  const report = await analyzeOperators(root, ['subject.mjs'], { runner: 'vitest', signal: AbortSignal.abort('SIGINT') });
  assert.equal(report.interrupted, true);
  assert.deepEqual(report.mutants.map(m => m.status), ['unevaluated']);
});

for (const [passed, audit] of [[true, false], [false, false], [false, true]]) {
  test(`plain baseline precedes rewrites and is reused (passed=${passed}, audit=${audit})`, async t => {
    const { root } = fixture(t, '');
    const files = ['subject.mjs'];
    const options = { runner: 'vitest', 'audit-ignores': audit };
    const plan = planComparisons(root, files, options);
    const identity = { id: 'warm', name: 'warm', file: 'a.test.mjs', project: '' };
    const baseline = { status: 'passed', tests: [{ ...identity, status: 'passed' }] };
    const prepared = prepareAnalysisFromTrace(root, files, options, {
      ...plan, baseline, trace: [7, 12].map(n => ({ site: plan.subjects[0].sites[0].id, identity, operands: [n, 10], operator: '>=', result: n >= 10 })),
    });
    if (audit) for (const trial of prepared.trials) Object.assign(trial, { ignored: 'test ignore' });
    const calls = [];
    const report = await completeAnalysis({ ...prepared, attempt: async ({ isBaseline }) => {
      calls.push(isBaseline ? 'plain' : 'rewrite');
      const status = passed ? 'passed' : 'failed';
      return { status, tests: [{ ...identity, id: 'plain', name: 'plain', status }] };
    } });
    assert.ok(report.mutants.length > 1);
    assert.deepEqual(calls, ['plain', ...report.mutants.flatMap(() => passed ? ['rewrite'] : [])]);
    assert.equal(report[baselineRunSymbol].plain, passed);
    if (audit) return assert.ok(report.mutants.every(m => m.status === 'ignored' && m.auditStatus === 'unevaluated'));
    assert.ok(report.mutants.every(m => m.status === (passed ? 'survived' : 'unevaluated')));
  });
}

test('a recorder-only baseline failure retries without recording', t => {
  const run = fixture(t, `it('baseline', () => {
    if (readFileSync('subject.mjs', 'utf8').includes('__tmtCmp')) throw new Error('recorder overhead');
    expect(check(7)).toBe(false);
  });`);
  const report = run('session');
  assert.equal(report.evaluation, 'evaluated');
  assert.deepEqual(report.trials.comparisonRecording, { route: 'separate', reason: 'baseline-not-reproduced' });
});

test('planner rejection is distinct from an empty reply', async t => {
  const { root } = fixture(t, "it('exercise', () => { check(12); });");
  let callbacks = 0;
  const report = await analyzeConventional(root, ['subject.mjs'], {
    async onBaselineRecorded() {
      callbacks++;
      throw new Error('planning failed');
    },
  });
  assert.equal(callbacks, 1);
  assert.equal(report.evaluation, 'incomplete');
  assert.match((report.sessionFailure as { reason: string }).reason, /planning failed/);
});

test('shard planning shares the original bytes with the comparison recorder', t => {
  const run = fixture(t, "it('exercise', () => { check(7); check(12); });");
  const args = ['--shard', '0/2'];
  const report = run('session', ...args);
  assert.equal(report.trials.comparisonRecording.route, 'session');
  assert.deepEqual(stable(report), stable(run('separate', ...args)));
});

function recordingRoute(t, route) {
  const previous = process.env.TMT_VITEST_RECORDING;
  t.after(() => {
    if (previous === undefined) delete process.env.TMT_VITEST_RECORDING;
    else process.env.TMT_VITEST_RECORDING = previous;
  });
  process.env.TMT_VITEST_RECORDING = route;
}

for (const action of [
  'vm.compileFunction(code, [], { parsingContext: vm.createContext() })()',
  'vm.runInContext(code, vm.createContext())',
  'vm.runInNewContext(code, vm.constants.DONT_CONTEXTIFY)',
]) {
  test(action, async t => {
    const { root } = fixture(t, `it('vm', () => {
      const code = readFileSync('subject.mjs', 'utf8').replace('export ', '') + ';check(5)';
      ${action};
    });`);
    const outcomes = [];
    await analyzeConventional(root, ['subject.mjs'], {
      async onBaselineRecorded(outcome) { outcomes.push(outcome); return []; },
    });
    assert.deepEqual(outcomes, [{ version: 1, status: 'unavailable', reason: 'foreign-realm' }]);
  });
}

test('SIGINT during plain baseline after independent recording', async t => {
  const { root } = fixture(t, "it('ok', () => { check(7); check(12); });");
  const controller = new AbortController();
  const { prepareAnalysis } = await import('../src/analysis.mjs');
  const prepared = await prepareAnalysis(root, ['subject.mjs'], { runner: 'vitest', traceIsBaseline: true, signal: controller.signal });
  assert.equal(prepared.report[baselineRunSymbol]?.plain, false);
  const calls = [];
  const report = await completeAnalysis({ ...prepared, attempt: async ({ isBaseline }) => {
    calls.push(isBaseline);
    controller.abort('SIGINT');
    return { status: 'error', tests: [] };
  } });
  assert.deepEqual(calls, [true]);
  assert.equal(report.mutants[0].statusReason, 'Interrupted by signal (SIGINT)');
});

const unexpected = async () => { throw new Error('Unexpected execution'); };
const unused = { analyze: unexpected, completeAnalysis: unexpected, prepareAnalysis: unexpected };
const foreign = { version: 1, status: 'unavailable', reason: 'foreign-realm' } as const;

for (const route of ['session', 'separate']) {
  test(`unsupported ${route} session goes directly to source rewrite`, async t => {
    recordingRoute(t, route);
    const { root } = fixture(t, "it('unexpected baseline', () => { throw new Error('unexpected'); });");
    const calls: string[] = [];
    const messages: string[] = [];
    const report = await analyzeOperators(root, ['subject.mjs'], { runner: 'vitest', onProgress: message => messages.push(message) }, {
      ...unused,
      runPlainTests: unexpected,
      async prepareAnalysis() {
        calls.push('prepare');
        return { report: { mutants: [], evaluation: 'no_sites' } };
      },
      async analyzeConventional() {
        calls.push('session');
        return { mutants: [], evaluation: 'baseline_error', baseline: { status: 'error', tests: 0 }, unsupportedSession: true, unsupportedReason: 'unsupported typecheck' };
      },
      async analyze() {
        calls.push('rewrite');
        return { mutants: [], evaluation: 'no_sites' };
      },
    });
    assert.deepEqual(calls, route === 'session' ? ['session', 'rewrite'] : ['session', 'prepare', 'rewrite']);
    assert.equal(report.operatorExecution, 'source-rewrite');
    assert.ok(messages.some(message => message.includes('unsupported typecheck')));
  });
}

test('parallel preparation exception is rethrown once after session exit', async t => {
  recordingRoute(t, 'session');
  const { root } = fixture(t, '');
  let count = 0;
  const error = new Error('failure');
  await assert.rejects(analyzeOperators(root, ['subject.mjs'], { concurrency: 2 }, {
    ...unused,
    async prepareAnalysis() { count++; throw error; },
    async analyzeConventional(_project, _files, options: Parameters<typeof analyzeConventional>[2]) {
      await options.onBaselineRecorded(foreign, new AbortController().signal).catch(() => {});
      return { evaluation: 'incomplete', mutants: [] };
    },
  }), e => e === error);
  assert.equal(count, 1);
});

test('serial interruption after foreign execution retains static verdicts', async t => {
  recordingRoute(t, 'session');
  const { root } = fixture(t, '');
  const controller = new AbortController();
  const report = await analyzeOperators(root, ['subject.mjs'], { concurrency: 1, signal: controller.signal }, {
    ...unused,
    async analyzeConventional(_project, _files, options: Parameters<typeof analyzeConventional>[2]) {
      assert.deepEqual(await options.onBaselineRecorded(foreign, controller.signal), []);
      controller.abort('SIGINT');
      return { evaluation: 'evaluated', mutants: [{ id: 'static', status: 'killed', location: { file: 'subject.mjs', line: 1, column: 1, start: 0, end: 1 } }] };
    },
  });
  assert.deepEqual(report.mutants.map(m => m.status).sort(), ['killed', 'unevaluated']);
  assert.equal(report.unevaluatedCount, 1);
});

test('reproduced baseline errors have identical plain failures', async t => {
  const { root } = fixture(t, '');
  const run = route => {
    recordingRoute(t, route);
    return analyzeOperators(root, ['subject.mjs'], { concurrency: 2 }, {
      ...unused,
      async prepareAnalysis() { return { report: { evaluation: 'no_sites', mutants: [] } }; },
      async analyzeConventional() {
        return { evaluation: 'baseline_error', baseline: { status: 'error', tests: 1, failedTests: [{ file: 'a.test.mjs' }] }, mutants: [] };
      },
      async runPlainTests() { return { status: 'failed', tests: [{ file: 'a.test.mjs', name: 'plain', status: 'failed', failures: ['oops'] }] }; },
    });
  };
  const current = await run('session');
  assert.equal(current.baseline.status, 'failed');
  assert.equal(current.baseline.failedTests[0].name, 'plain');
  assert.deepEqual(current.baseline, (await run('separate')).baseline);
});

test('golden mixed diagnostic and valid comparison', async t => {
  const { root } = fixture(t, "it('ok', () => { check(7); check(12); });");
  writeFileSync(join(root, 'broken.mjs'), 'export const a = ;');
  const run = route => {
    recordingRoute(t, route);
    return analyzeOperators(root, ['subject.mjs', 'broken.mjs'], { runner: 'vitest', concurrency: 1 });
  };
  const previous = await run('separate');
  assert.ok(previous.mutants.length);
  assert.ok(previous.extraction.some(file => file.path === 'diagnostic'));
  assert.deepEqual(stable(await run('session')), stable(previous));
});

test('parallel planner cancels the session on a terminal baseline report', async t => {
  recordingRoute(t, 'session');
  const { root } = fixture(t, '');
  const report = await analyzeOperators(root, ['subject.mjs'], { concurrency: 2 }, {
    ...unused,
    async prepareAnalysis() { return { report: { evaluation: 'baseline_error', mutants: [], baseline: { status: 'failed', tests: 1 } } }; },
    async analyzeConventional(_project, _files, options: Parameters<typeof analyzeConventional>[2]) {
      await options.onBaselineRecorded(foreign, new AbortController().signal);
      assert.equal(options.signal.aborted, true);
      return { evaluation: 'incomplete', interrupted: true, mutants: [] };
    },
  });
  assert.equal(report.evaluation, 'baseline_error');
});

for (const abortOuter of [false, true]) {
  test(`session exit during independent recording (outer abort=${abortOuter})`, async t => {
    recordingRoute(t, 'session');
    const { root } = fixture(t, "it('ok', () => { check(7); check(12); });");
    const stop = new AbortController();
    const outer = new AbortController();
    let attempts = 0;
    let completions = 0;
    const report = await analyzeOperators(root, ['subject.mjs'], { concurrency: 2, signal: abortOuter ? outer.signal : undefined }, {
      analyze: unexpected,
      async prepareAnalysis(project, files, options) {
        const plan = options.comparisonPlan as ReturnType<typeof planComparisons>;
        if (++attempts === 2) {
          assert.deepEqual(plan.report.mutants, []);
          return prepareAnalysis(project, files, options);
        }
        if (abortOuter) outer.abort('SIGINT');
        stop.abort('session ended');
        assert.ok((options.signal as AbortSignal).aborted);
        return { report: interruptedComparisonReport(plan, options) };
      },
      async completeAnalysis(prepared, settled) {
        completions++;
        return completeAnalysis(prepared, settled);
      },
      async analyzeConventional(_project, _files, options: Parameters<typeof analyzeConventional>[2]) {
        await assert.rejects(options.onBaselineRecorded(foreign, stop.signal), /Planning interrupted/);
        return { evaluation: 'incomplete', interrupted: true, mutants: [{
          id: 'static', status: 'survived', location: planComparisons(root, ['subject.mjs'], {}).subjects[0].sites[0].location,
        }] };
      },
    });
    assert.equal(attempts, abortOuter ? 1 : 2);
    assert.equal(completions, abortOuter ? 0 : 1);
    assert.equal(Boolean(report.interrupted), abortOuter);
    assert.ok(report.mutants.some(m => m.id === 'static' && m.status === 'survived'));
    assert.ok(report.mutants.length > 1);
    assert.equal(new Set(report.mutants.map(m => m.id)).size, report.mutants.length);
    if (!abortOuter) assert.ok(report.mutants.every(m => m.status !== 'unevaluated'));
  });
}

const logicalSource = 'export function check(n) { return n && n.enabled; }';

for (const mutators of ['targeted', 'full']) {
  for (const comparison of [false, true]) {
    test(`rewrite restores ${mutators} static edits (comparison=${comparison})`, async t => {
      recordingRoute(t, 'session');
      const { root } = fixture(t, "it('ok', () => { check({enabled:true}); });");
      writeFileSync(join(root, 'subject.mjs'), logicalSource + (comparison ? 'export const more = n => n >= 2;' : ''));
      const report = await analyzeOperators(root, ['subject.mjs'], { runner: 'vitest', concurrency: 1, mutators }, {
        analyze, prepareAnalysis, completeAnalysis,
        async analyzeConventional() {
          return { evaluation: 'baseline_error', mutants: [], baseline: { status: 'failed', tests: 1, failedTests: [{ file: 'a.test.mjs', name: 'ok' }] } };
        },
        async runPlainTests() { return { status: 'passed', tests: [] }; },
      });
      const edits = planComparisons(root, ['subject.mjs'], { mutators }).subjects[0].sites.filter(site => site.replacement.includes('n.enabled'));
      assert.ok(edits.length);
      for (const edit of edits) assert.ok(report.mutants.some(m => m.replacement === edit.replacement));
    });
  }
}

test('mixed diagnostic and static edits without comparisons', async t => {
  const { root } = fixture(t, "it('ok', () => { check({enabled:true}); });");
  writeFileSync(join(root, 'subject.mjs'), logicalSource);
  writeFileSync(join(root, 'broken.mjs'), 'export const a = ;');
  const run = route => {
    recordingRoute(t, route);
    return analyzeOperators(root, ['subject.mjs', 'broken.mjs'], { runner: 'vitest', concurrency: 1 });
  };
  const current = await run('session');
  assert.ok(current.mutants.some(m => m.status === 'survived'));
  assert.ok(current.extraction.some(file => file.path === 'diagnostic'));
  assert.deepEqual((current.trials as { comparisonRecording: unknown }).comparisonRecording, { route: 'separate', reason: 'no-comparisons' });
  assert.deepEqual(stable(current), stable(await run('separate')));
});

test('interrupted boundary keeps the matching settled swap exactly once', async t => {
  recordingRoute(t, 'session');
  const { root } = fixture(t, '');
  const controller = new AbortController();
  const site = planComparisons(root, ['subject.mjs'], {}).subjects[0].sites[0];
  const report = await analyzeOperators(root, ['subject.mjs'], { concurrency: 1, signal: controller.signal }, {
    ...unused,
    async analyzeConventional(_project, _files, options: Parameters<typeof analyzeConventional>[2]) {
      await options.onBaselineRecorded(foreign, controller.signal);
      controller.abort('SIGINT');
      return { evaluation: 'incomplete', interrupted: true, mutants: [{
        id: 'static', status: 'survived', location: site.location, operatorSwap: [site.edit[0], site.replacement],
      }] };
    },
  });
  assert.deepEqual(report.mutants.map(m => m.status), ['survived']);
  assert.equal(report.unevaluatedCount, 0);
});

test('heavy and light files agree across dynamic lanes including recorded thresholds', t => {
  const run = fixture(t, `
    import * as subject from './subject.mjs';
    it('heavy', async () => {
      for (let i = 0; i < 16; i++) {
        const compare = subject['compare' + i];
        expect(compare(7)).toBe(false);
        expect(compare(i % 2 ? 10 : 12)).toBe(true);
      }
      await new Promise(resolve => setTimeout(resolve, 65));
    });`);
  const functions = Array.from({ length: 16 }, (_, i) => `export function compare${i}(n) { return n >= 10; }`);
  writeFileSync(join(run.root, 'subject.mjs'), ['export function check(n) { return n >= 10; }', ...functions].join('\n'));
  for (const name of ['b', 'c']) writeFileSync(join(run.root, name + '.test.mjs'),
    "import { it, expect } from 'vitest'; import { check } from './subject.mjs'; it('light', () => expect(check(12)).toBe(true));");
  const serial = run(undefined, '--concurrency', '1');
  const parallel = run(undefined, '--concurrency', '4');
  assert.equal(parallel.trials.comparisonRecording.route, 'session');
  assert.ok(parallel.trials.workers > 1, JSON.stringify(parallel.trials));
  type Edit = { rule: string; status: string; location: { line: number }; replacement?: string };
  const verdicts = (edits: Edit[]) => edits.map(e => [e.location.line, e.rule, e.replacement, e.status].join('/')).sort();
  assert.ok(parallel.mutants.some((e: Edit) => e.rule === 'comparison-threshold/v1'));
  for (const status of ['killed', 'survived']) assert.ok(parallel.mutants.some((e: Edit) => e.status === status));
  assert.deepEqual(verdicts(parallel.mutants), verdicts(serial.mutants));
});
