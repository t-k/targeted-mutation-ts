import assert from 'node:assert/strict';
import test from 'node:test';
import { verdict } from '../src/analysis.mjs';
import { serializeTestEvent } from '../src/node-test-events.mjs';
import { snapshotVitestRun } from '../src/vitest-reporter.mjs';

for (const root of ['/tmp/tmt-1/project', 'C:\\tmp\\tmt-2\\project']) {
  test(`runner identities normalize the workspace ${root}`, () => {
    const suffix = ' (' + root + '/child) ' + root + '-other ' + root + '.bak';
    const name = 'in ' + root + ' and ' + root.replaceAll('\\', '/') + suffix;
    const expected = 'in <root> and <root> (<root>/child) ' + root + '-other ' + root + '.bak';
    const entry = { id: name, fullName: name, project: { name: '' }, options: {}, result: () => ({ state: 'passed' }) };
    const module = { moduleId: root + '/a.ts', children: { allTests: () => [entry], allSuites: () => [] }, errors: () => [] };
    const [row] = snapshotVitestRun(root, [module], []).tests;
    assert.equal(row.name, expected);
    assert.equal(row.id, expected);
    const baseline = { tests: [{ ...row, name: expected, id: expected }] };
    assert.equal(verdict({ status: 'passed', tests: [row] }, baseline), 'survived');
    assert.equal(verdict({ status: 'passed', tests: [{ ...row, name: row.name + ' changed' }] }, baseline), 'unstable');
    assert.equal(serializeTestEvent(root, 'test:pass', { name }).name, expected);
  });
}
