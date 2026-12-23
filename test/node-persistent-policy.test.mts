import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { baselineHits, driftedSwitches, judgeRun, needsOwnProcess, switchOf } from '../src/node-persistent-policy.mjs';
import { exceedsIdle } from '../src/node-persistent-protocol.mjs';

const file = 'test/a.test.mjs';
const event = (type, name, extra = {}) => ({ type, file, name, nesting: 0, line: 3, column: 1, ...extra });
const passed = name => [event('test:start', name), event('test:pass', name, { testType: 'test' })];
const failed = (name, error: object = { message: 'expected 1', failureType: 'testCodeFailure' }, extra = {}) =>
  [event('test:start', name), event('test:fail', name, { testType: 'test', error, ...extra })];
const fileRun = (events, extra = {}) => ({ file, events, failed: events.some(e => e.type === 'test:fail' && !e.todo), durationMs: 5, problems: [], exitListeners: 0, sharesState: false, hits: {}, ...extra });
const reply = (files, extra = {}) => ({ files, activations: 1, heapUsed: 0, ...extra });
const baselineTest = name => ({ id: JSON.stringify([file, name, 0]), project: '', file, name, status: 'passed', failures: [], timeout: false, testFile: file });
const baseline = { tests: [baselineTest('one'), baselineTest('two')] };

describe('judgeRun', () => {
  it('takes a complete passing run as survived and a failed assertion as killed', () => {
    const survived = judgeRun(reply([fileRun([...passed('one'), ...passed('two')])]), [file], baseline);
    assert.equal(survived.status, 'survived');
    const killed = judgeRun(reply([fileRun([...passed('one'), ...failed('two')])]), [file], baseline);
    assert.equal(killed.status, 'killed');
    assert.deepEqual(killed.run!.tests.filter(test => test.status === 'failed').map(test => test.id), [baseline.tests[1].id]);
  });

  it('accepts the files that a failure left unstarted, and nothing else that is missing', () => {
    const files = [file, 'test/b.test.mjs'];
    assert.equal(judgeRun(reply([fileRun([...passed('one'), ...failed('two')])]), files, baseline).status, 'killed');
    assert.equal(judgeRun(reply([fileRun([...passed('one'), ...passed('two')])]), files, baseline).status, undefined);
  });

  it('leaves everything to a process of its own that is not a plain pass or a failed assertion', () => {
    const cases: Array<[string, unknown]> = [
      ['a missing test', fileRun(passed('one'))],
      ['an additional test', fileRun([...passed('one'), ...passed('two'), ...passed('three')])],
      ['no test at all', fileRun([])],
      ['a reported problem', fileRun([...passed('one'), ...passed('two')], { problems: ['open-handles'] })],
      ...['hookFailed', 'uncaughtException', 'unhandledRejection', 'testTimeoutFailure', 'cancelledByParent'].map(failureType =>
        [failureType, fileRun([...passed('one'), ...failed('two', { message: 'x', failureType })])] as [string, unknown]),
      ['a port in use', fileRun([...passed('one'), ...failed('two', { message: 'x', failureType: 'testCodeFailure', code: 'EADDRINUSE' })])],
    ];
    for (const [name, run] of cases) {
      const judged = judgeRun(reply([run]) as never, [file], baseline);
      assert.equal(judged.status, undefined, name);
      assert.ok(judged.problem, name);
    }
  });

  it('does not count a failure of a todo test', () => {
    const todo = { tests: [baselineTest('one'), { ...baselineTest('two'), id: JSON.stringify([file, 'two', 'todo', 0]), status: 'todo' }] };
    const events = [...passed('one'), ...failed('two', { message: 'later', failureType: 'testCodeFailure' }, { todo: true })];
    assert.equal(judgeRun(reply([fileRun(events)]), [file], todo).status, 'survived');
  });

  it('does not count a failure of a skipped test, and counts one of a subtest', () => {
    const skipped = { tests: [baselineTest('one'), { ...baselineTest('two'), status: 'skipped' }] };
    const events = [...passed('one'), ...failed('two', { message: 'later', failureType: 'hookFailed' }, { skip: true })];
    assert.notEqual(judgeRun(reply([fileRun(events, { failed: false })]), [file], skipped).status, 'killed');
    const nested = failed('two', { message: '1 subtest failed', failureType: 'subtestsFailed' });
    assert.equal(judgeRun(reply([fileRun([...passed('one'), ...nested])]), [file], baseline).status, 'killed');
  });

  it('takes a run as failed when only its last file failed', () => {
    const other = 'test/b.test.mjs';
    const both = { tests: [...baseline.tests, { ...baselineTest('three'), id: JSON.stringify([other, 'three', 0]), file: other, testFile: other }] };
    const third = fileRun(failed('three').map(entry => ({ ...entry, file: other })), { file: other });
    const judged = judgeRun(reply([fileRun([...passed('one'), ...passed('two')]), third]), [file, other], both);
    assert.equal(judged.status, 'killed');
    assert.deepEqual(judged.run!.tests.map(test => [test.name, test.status]), [['one', 'passed'], ['two', 'passed'], ['three', 'failed']]);
  });

  it('says whether the tests differed or the run broke', () => {
    assert.equal(judgeRun(reply([fileRun([...passed('one'), ...passed('two'), ...passed('three')])]), [file], baseline).problem, 'tests-differ');
    assert.equal(judgeRun(reply([fileRun([])]), [file], baseline).problem, 'runtime-failure');
    assert.equal(judgeRun(reply([fileRun(passed('one'), { problems: ['port', 'open-handles'] })]), [file], baseline).problem, 'port');
  });

  it('allows as many exit listeners as the first run of the file added, and no more', () => {
    const run = exitListeners => reply([fileRun([...passed('one'), ...passed('two')], { exitListeners })]);
    assert.equal(judgeRun(run(1), [file], baseline).problem, 'exit-listener');
    assert.equal(judgeRun(run(1), [file], baseline, () => 1).status, 'survived');
    assert.equal(judgeRun(run(2), [file], baseline, () => 1).problem, 'exit-listener');
  });
});

describe('hit counts', () => {
  const record = (file, extra = {}) => ({ file, coverage: { static: { s1: 1 }, perTest: { t1: { s1: 2, s2: 1 }, t2: { s2: 4 } } }, ...extra });

  it('adds up the load-time and per-test hits of each test file, without child processes', () => {
    const hits = baselineHits([record('a'), record('b'), record('a', { isChildProcess: true })]);
    assert.deepEqual([...hits.keys()], ['a', 'b']);
    assert.deepEqual(hits.get('a'), { s1: 3, s2: 5 });
    assert.deepEqual(baselineHits([record('a'), record('a'), { file: 'none' }, { coverage: {} }]), new Map([['a', { s1: 6, s2: 10 }], ['none', {}]]));
  });

  it('names the switches whose count changed, appeared or is gone', () => {
    assert.deepEqual(driftedSwitches({ same: 2, more: 3, added: 1 }, { same: 2, more: 2, gone: 1 }).sort(), ['added', 'gone', 'more']);
    assert.deepEqual(driftedSwitches({}, undefined), []);
  });
});

describe('needsOwnProcess', () => {
  it('lists test files that started a process or Worker, or ran code in another context', () => {
    assert.deepEqual([...needsOwnProcess([
      { file: 'plain' }, { file: 'child', childSpawned: true }, { file: 'untracked', untrackedChildSpawned: true },
      { file: 'vm', foreignContext: true }, { file: 'inner', isChildProcess: true, foreignContext: true },
    ])], ['child', 'untracked', 'vm', 'inner']);
  });
});

describe('exceedsIdle', () => {
  it('finds a resource that was not there before the run', () => {
    assert.equal(exceedsIdle(['PipeWrap', 'Timeout'], ['PipeWrap']), true);
    assert.equal(exceedsIdle(['Timeout', 'Timeout'], ['Timeout']), true);
    assert.equal(exceedsIdle(['PipeWrap'], ['PipeWrap', 'Timeout']), false);
    assert.equal(exceedsIdle([], []), false);
  });
});

describe('switchOf', () => {
  const site = { rule: 'comparison-boundary/v1' };
  it('uses the switch of a boundary edit as it is and shifts the others', () => {
    assert.deepEqual(switchOf({ site, rule: site.rule }, 'id', new Map()), { active: 'id', shift: 0 });
    assert.deepEqual(switchOf({ site, rule: 'comparison-threshold/v1', adjustment: -1 }, 'id', new Map()), { active: 'id', shift: -1 });
  });
  it('switches the edit that answers for another one', () => {
    assert.deepEqual(switchOf({ site: {} }, 'builtin', new Map([['builtin', 'probe']])), { active: 'probe', shift: 0 });
  });
  it('has no switch for a shifted edit without a usable distance', () => {
    for (const adjustment of [undefined, 0, 1.5, Number.NaN]) assert.equal(switchOf({ site, rule: 'comparison-margin/v1', adjustment }, 'id', new Map()), undefined);
    assert.equal(switchOf({ site, rule: site.rule }, undefined, new Map()), undefined);
  });
});
