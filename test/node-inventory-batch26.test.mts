import assert from 'node:assert/strict';
import test from 'node:test';
import { verdict } from '../src/analysis.mjs';
import { alignNodeTrial, classifyNodeTestEvents } from '../src/node-test.mjs';

test('only missing descendants of a failed parent in the same test file are explained', () => {
  let seed = 26;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let i = 0; i < 150; i++) {
    const file = `test/${random()}.js`;
    const parent = { file, testFile: file, name: 'P' + random(), id: 'p', status: 'passed' };
    const child = { ...parent, id: 'c', name: parent.name + ' > sub'.repeat(1 + random() % 4) };
    const run = { status: 'failed', tests: [{ ...parent, status: 'failed' }] };
    const check = missing => verdict(run, { tests: [parent, missing] });
    assert.equal(check(child), 'killed');
    assert.equal(check({ ...child, nodeAncestors: [] }), 'unstable');
    assert.equal(check({ ...child, nodeAncestors: [parent.name] }), 'killed');
    assert.equal(verdict(run, { tests: run.tests }), 'unstable');
    assert.equal(check({ ...child, name: parent.name + '2 > sub' }), 'unstable');
    assert.equal(check({ ...child, testFile: 'other.js' }), 'unstable');
    assert.equal(verdict({ status: 'passed', tests: [parent] }, { tests: [parent, child] }), 'unstable');
    assert.equal(verdict({ status: 'failed', tests: [parent] }, { tests: [parent, child] }), 'unstable');
    const sibling = { ...child, id: 's', name: 'independent' };
    assert.equal(verdict({ ...run, bailed: true }, { tests: [parent, sibling] }), 'killed');
    assert.equal(verdict({ ...run, errors: ['partial'] }, { tests: [parent, sibling] }), 'killed');
    assert.equal(verdict({ ...run, status: 'passed' }, { tests: [parent, child] }), 'unstable');
    assert.equal(verdict({ ...run, tests: [{ ...run.tests[0], testFile: undefined }] },
      { tests: [{ ...parent, testFile: undefined }, { ...child, testFile: undefined }] }), 'unstable');
    assert.equal(verdict({ status: 'failed', tests: [parent, { ...sibling, status: 'failed' }] },
      { tests: [parent, sibling, child] }), 'unstable');
    const otherFailure = { ...sibling, status: 'failed' };
    assert.equal(verdict({ ...run, tests: [otherFailure, ...run.tests] }, { tests: [parent, sibling, child] }), 'killed');
    const skipped = { ...parent, status: 'skipped' };
    assert.equal(verdict({ ...run, tests: [skipped, otherFailure] }, { tests: [skipped, sibling, child] }), 'unstable');
    assert.equal(verdict({ ...run, tests: [skipped, otherFailure] }, { tests: [skipped, sibling] }), 'killed');
    const pass = { type: 'test:pass', file, name: parent.name };
    const summary = { type: 'test:file-summary', file };
    const base = classifyNodeTestEvents({ events: [pass, summary], summary: { success: true } }, 0, [file]);
    const failure = { type: 'test:fail', name: file, file, line: 1, column: 1,
      error: { message: 'test failed', code: 'ERR_TEST_FAILURE', exitCode: 1, failureType: 'testCodeFailure' } };
    const classify = (message, owner = file, name = file) => verdict(classifyNodeTestEvents({
      events: [pass, { type: 'test:diagnostic', file: owner, message }, summary, { ...failure, name }],
      summary: { success: false },
    }, 1, [file], { trial: true }), base);
    const message = 'Error: Test generated asynchronous activity after the test ended. This activity created the error "Error: late" and would have caused the test to fail, but instead triggered an ' + (random() & 256 ? 'uncaughtException' : 'unhandledRejection') + ' event.';
    assert.equal(classify(message), 'killed');
    assert.equal(classify(message, 'other.js'), 'unstable');
    assert.equal(classify(message, file, 'another'), 'unstable');
    assert.equal(classify(message.replace('Error: late', 'SyntaxError: invalid')), 'error');
    assert.equal(classify(message.replace('Error: late', 'Error: ENOENT')), 'error');
  }
});

test('a failure in the first P cannot explain a missing child of the second P', () => {
  const file = 'duplicate.js';
  const start = { type: 'test:start', name: 'P', file };
  const pass = { ...start, type: 'test:pass' };
  const child = { ...start, name: 'child', nesting: 1 };
  const summary = { type: 'test:file-summary', file };
  const baseline = classifyNodeTestEvents({ events: [start, pass, start, child, { ...child, type: 'test:pass' }, pass, summary], summary: { success: true } }, 0, [file]);
  const trial = classifyNodeTestEvents({ events: [start, { ...pass, type: 'test:fail' }, start, pass, summary], summary: { success: false } }, 1, [file], { trial: true });
  assert.equal(verdict(trial, baseline), 'unstable');
});

test('align duplicate children by parent registration', () => {
  const file = 'duplicate.js';
  const start = { type: 'test:start', name: 'P', file };
  const child = { ...start, name: 'child', nesting: 1 };
  const parent = state => [start, ...(state === 'pass' ? [child, { ...child, type: 'test:pass' }] : []),
    { ...start, type: state === 'fail' ? 'test:fail' : 'test:pass' }];
  const run = (first, second, success = false) => classifyNodeTestEvents({
    events: [...parent(first), ...parent(second), { type: 'test:file-summary', file }], summary: { success },
  }, success ? 0 : 1, [file], { trial: !success });
  const baseline = run('pass', 'pass', true);
  for (const [first, second, expected] of [
    ['fail', 'pass', 'killed'], ['pass', 'fail', 'killed'], ['fail', 'fail', 'killed'], ['missing', 'fail', 'unstable'],
  ]) {
    const trial = run(first, second);
    const aligned = alignNodeTrial(trial, baseline);
    assert.equal(verdict({ ...trial, tests: aligned.tests }, { tests: aligned.baselineTests }), expected);
    assert.equal(verdict(trial, baseline), expected);
  }
});
