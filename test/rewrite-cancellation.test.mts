import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { renderText } from '../src/cli-output.mjs';
import { baselineRunSymbol, completeAnalysis, makeAttempt } from '../src/analysis.mjs';

const rows = readFileSync(new URL('../verification/pict/rewrite-cancellation.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
const seed = { id: '1', name: 'gate', project: 'one', file: 'gate.test.ts', status: 'passed' };
const pass = { status: 'passed', tests: [seed] };
const fail = { status: 'failed', tests: [{ ...seed, status: 'failed' }] };
const broken = { status: 'error', tests: [], output: 'aborted' };
function trial(id) {
  const site = { id: String(id), rule: 'comparison-boundary/v1', location: { file: 'gate.ts', line: id, column: 2, start: id, end: id + 1 },
    operator: '>', replacement: '>=', edit: [id, id + 1], unobserved: true };
  return { site, rule: site.rule, edit: site.edit, replacement: site.replacement,
    observation: { complete: false, rows: [], observed: new Map() } };
}
function plan(options, attempt, runner = 'vitest') {
  return { options, report: { runner, mutants: [], diagnostics: [], instrumented: {} }, attempt, baseline: pass,
    skips: new Set(), trials: [trial(1), trial(2)], trace: null, traced: {} };
}

for (const row of rows) {
  const [stage, engine, outcome, audit] = row.split('\t');
  test('rewrite interruption ' + row.replaceAll('\t', ' '), async () => {
    const controller = new AbortController();
    const saved = [];
    const checkpointStore = { get() {}, record(key, mutant) { saved.push(mutant.id); } };
    const options = { audit: audit === 'yes', signal: controller.signal, checkpointStore };
    const calls = [];
    if (stage === 'Before') controller.abort('SIGTERM');
    const prepared = plan(options, async settings => {
      assert.equal(controller.signal.aborted, false, 'started another attempt after cancellation');
      calls.push(settings.trial.site.id);
      await tick();
      if (stage === 'During' || stage === 'After') controller.abort('SIGTERM');
      if (stage === 'During') return { ...broken, status: 'timeout' };
      return { Pass: pass, Fail: fail, Error: broken }[outcome];
    }, engine);
    const report = await completeAnalysis(prepared);
    const cut = stage === 'Before' || stage === 'During' || (stage === 'After' && outcome === 'Error');
    const expected = { Pass: 'survived', Fail: 'killed', Error: 'error' }[outcome];
    assert.deepEqual(calls, stage === 'Before' ? [] : stage === 'None' ? ['1', '2'] : ['1']);
    assert.deepEqual(report.mutants.map(m => m.status), [cut ? 'unevaluated' : expected, stage === 'None' ? expected : 'unevaluated']);
    assert.deepEqual(saved, cut ? [] : stage === 'None' ? ['1', '2'] : ['1']);
    assert.equal(report.evaluation, stage === 'None' && outcome !== 'Error' ? 'evaluated' : 'incomplete');
    for (const m of report.mutants.filter(m => m.status === 'unevaluated')) assert.match(m.statusReason, /SIGTERM/);
    if (stage !== 'None') assert.equal(report.interrupted, true);
  });
}

test('a cut audit probe cannot turn a completed kill into a mismatch', async () => {
  const controller = new AbortController();
  const prepared = plan({ signal: controller.signal, audit: true }, async settings => {
    if (settings.trial) return fail;
    controller.abort('SIGINT');
    return { ...broken, status: 'timeout', trace: [{ site: '1', operator: '>=' }] };
  });
  prepared.trials[0].observation.rows.push({ site: '1', operator: '>' });
  prepared.trace = prepared.trials[0].observation.rows;
  const report = await completeAnalysis(prepared);
  assert.equal(report.mutants[0].status, 'killed');
  assert.equal(report.mutants[0].audit.status, 'inconclusive');
  assert.equal(report.mutants[1].status, 'unevaluated');
});

test('an interrupted imitation of a plain Playwright baseline cannot confirm a trial', async () => {
  const controller = new AbortController();
  const settings = [];
  const prepared = plan({ signal: controller.signal }, async run => {
    settings.push(run.isBaseline ? 'baseline' : 'trial');
    if (run.isBaseline) {
      controller.abort('SIGINT');
      return broken;
    }
    return fail;
  }, 'playwright');
  prepared.report[baselineRunSymbol] = { ...pass, plain: false };
  const report = await completeAnalysis(prepared);
  assert.deepEqual(settings, ['trial', 'baseline']);
  assert.deepEqual(report.mutants.map(m => m.status), ['unevaluated', 'unevaluated']);
});

test('a known result and an ignored edit remain present after the first trial is stopped', async () => {
  const controller = new AbortController();
  const prepared = plan({ signal: controller.signal }, async () => {
    controller.abort('SIGTERM');
    return broken;
  });
  prepared.trials.push({ ...trial(3), ignored: 'known equivalent' } as any);
  const report = await completeAnalysis(prepared, (row: any) => row.site.id === '2' ? { status: 'killed', tests: [] } : undefined);
  assert.deepEqual(report.mutants.map(m => m.status), ['unevaluated', 'killed', 'ignored']);
});

for (const cancel of [false, true]) {
  test('a trace retry waits for asynchronous cleanup and respects cancellation ' + cancel, async t => {
    const root = mkdtempSync(join(tmpdir(), 'tmt-overlap-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const controller = new AbortController();
    const events = [];
    const runner = async (workspace, temp, settings) => {
      await tick();
      assert.ok(existsSync(workspace));
      events.push(settings.synchronousTrace ? 'retry' : 'first');
      writeFileSync(settings.trace, settings.synchronousTrace ? '' :
        '{"traceWriter":"w1"}\n{"traceBuffer":"open"}\n{"traceWriter":"w2"}\n');
      return settings.synchronousTrace ? pass : fail;
    };
    const after = async run => {
      await tick();
      events.push(run.status);
      if (cancel) controller.abort('SIGTERM');
    };
    const result = await makeAttempt(root, [], runner, [], new Map(),
      { tracing: true, activate: 'site-1', signal: controller.signal }, [], after);
    assert.deepEqual(events, cancel ? ['first', 'failed'] : ['first', 'failed', 'retry', 'passed']);
    if (!cancel) assert.equal(result.status, 'passed');
  });
}

test('audit progress excludes interrupted edits and retains runner failure details', async () => {
  const controller = new AbortController();
  const messages = [];
  const prepared = plan({ audit: true, signal: controller.signal, onProgress: message => messages.push(message) }, async settings => {
    if (settings.trial.site.id === '2') controller.abort('SIGTERM');
    return { ...broken, output: 'missing vitest.json report\nmore details' };
  });
  prepared.report.mutants.push({ id: 'previous', status: 'killed' });
  const report = await completeAnalysis(prepared);
  assert.match(messages.at(-1), /Audit finished: 1\/2 settled/);
  assert.match(report.mutants.at(1).statusReason, /missing vitest.json/);
  assert.match(renderText(report as any), /error .*\(missing vitest.json report\)/);
  assert.ok(report.timings.trialsMs >= 0);
});
