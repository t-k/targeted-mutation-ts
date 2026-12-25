import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));
const modules = fileURLToPath(new URL('../node_modules', import.meta.url));

function suites(t) {
  const root = mkdtempSync(join(tmpdir(), 'tmt-suites-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  symlinkSync(modules, join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const write = (name, body) => writeFileSync(join(root, name), body);
  write('limit.mjs', 'export const eligible = n => n >= 10;\n');
  for (const [name, value] of [['unit', 5], ['integration', 9], ['final', null], ['audit', null]]) {
    write(name + '.test.mjs', [
      name === 'audit' ? "import { test } from 'vitest';" : "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { eligible } from './limit.mjs';",
      "test('eligibility', () => {",
      ...(value === null ? ["  assert.equal(typeof eligible, 'function');"] : [
        `  assert.equal(eligible(${value}), false);`,
        '  assert.equal(eligible(10), true);',
      ]),
      '});',
    ].join('\n'));
  }
  const run = (name, ...extra) => spawnSync(process.execPath, [
    cli, 'analyze', '.', 'limit.mjs', '--runner', name === 'audit' ? 'vitest' : 'node',
    '--test', name + '.test.mjs', '--format', 'json', '--fail-on-gaps', ...extra,
  ], { cwd: root, encoding: 'utf8', timeout: 120_000 });
  const report = (name, status, ...flags) => {
    const result = run(name, ...flags);
    assert.equal(result.status, status, result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  };
  return { root, run, write, report };
}

test('an observed boundary closes the input gap even beside a reused kill and across either report order', t => {
  const { report, root, write } = suites(t);
  const unit = report('unit', 2);
  const shift = unit.mutants.find(m => m.rule === 'comparison-threshold/v1');
  assert.equal(shift.replacement, '9');
  assert.equal(shift.status, 'survived');
  write('unit.json', JSON.stringify(unit, (key, value) => key === 'durationMs' ? undefined : value));
  const second = report('integration', 0, '--skip-killed-from', 'unit.json');
  assert.deepEqual(second.mutants.map(m => [m.rule, m.status, m.evidence, m.integerBoundaryPinned]),
    [['comparison-boundary/v1', 'killed', 'prior-report', true]]);
  assert.equal(second.mutants[0].durationMs, undefined);
  assert.deepEqual(second.diagnostics, []);
  write('integration.json', JSON.stringify(second));
  for (const [first, last] of [['integration', 'unit'], ['unit', 'integration']]) {
    const final = report('final', 0, '--skip-killed-from', first + '.json', '--skip-killed-from', last + '.json', '--write-baseline', 'baseline.json');
    assert.deepEqual(final.mutants.map(m => [m.rule, m.status]), [['comparison-boundary/v1', 'killed']]);
    assert.deepEqual(final.diagnostics, []);
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'baseline.json'), 'utf8')).findings, []);
  }
  const control = report('final', 2, '--skip-killed-from', 'unit.json');
  assert.ok(control.diagnostics.some(gap => gap.priorSurvived));
});

test('audit reports only the present suite and still rejects a missing prior report', t => {
  const { report, run, write } = suites(t);
  const unit = report('unit', 2);
  write('unit.json', JSON.stringify(unit));
  const plain = report('audit', 0, '--audit');
  for (const m of plain.mutants) assert.ok(Number.isInteger(m.durationMs) && m.durationMs >= 0);
  const withPrior = report('audit', 0, '--audit', '--skip-killed-from', 'unit.json');
  const withoutDuration = ({ durationMs: _duration, ...mutant }) => mutant;
  assert.deepEqual(withPrior.mutants.map(withoutDuration), plain.mutants.map(withoutDuration));
  assert.deepEqual(withPrior.diagnostics, plain.diagnostics);
  const invalid = run('audit', '--audit', '--skip-killed-from', 'missing.json');
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Prior report file not found/);
});

test('a later assertion gap stays visible when the first suite only planned a missing threshold', t => {
  const { report, write } = suites(t);
  const unit = report('unit', 2, '--exclude-rule', 'comparison-boundary/v1');
  assert.deepEqual(unit.diagnostics.map(gap => gap.kind), ['INPUT GAP']);
  assert.deepEqual(unit.mutants.map(m => m.rule), ['comparison-threshold/v1']);
  write('unit.json', JSON.stringify(unit));
  write('assertion.test.mjs', [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { eligible } from './limit.mjs';",
    "test('boundary', () => { assert.equal(eligible(9), false); eligible(10); });",
  ].join('\n'));
  const assertion = report('assertion', 2);
  assert.deepEqual(assertion.diagnostics.map(gap => gap.kind), ['ASSERTION GAP']);
  assert.equal(assertion.mutants[0].integerBoundaryPinned, true);
  write('assertion.json', JSON.stringify(assertion));
  for (const [first, second] of [['unit', 'assertion'], ['assertion', 'unit']]) {
    const final = report('final', 2, '--skip-killed-from', first + '.json', '--skip-killed-from', second + '.json');
    assert.deepEqual(final.diagnostics.map(gap => gap.kind), ['ASSERTION GAP']);
    assert.deepEqual(final.mutants.map(m => [m.rule, m.status]), [['comparison-boundary/v1', 'survived']]);
    assert.match(final.diagnostics[0].priorSurvived.source, /assertion\.json$/);
  }
});

test('Node audit progress keeps control characters in file names off the terminal', { skip: process.platform === 'win32' }, t => {
  const { root, write } = suites(t);
  const file = 'unsafe\r\n\x1b[2J\x9b.mjs';
  write(file, '// tmt:ignore boundary\nexport const check = n => n >= 10;\n');
  write('safe.test.mjs', `import test from 'node:test'; import { check } from ${JSON.stringify('./' + encodeURIComponent(file))};
    test('boundary', () => { if (!check(10)) throw Error('boundary'); });`);
  const run = spawnSync(process.execPath, [cli, 'analyze', '.', file, '--runner', 'node', '--test', 'safe.test.mjs',
    '--audit', '--audit-ignores', '--progress', '--format', 'json'], { cwd: root, encoding: 'utf8', timeout: 30_000 });
  assert.equal(run.status, 0, run.stderr + run.stdout);
  assert.doesNotMatch(run.stderr, /[\r\x1b\x9b]/);
  const mutant = JSON.parse(run.stdout).mutants[0];
  assert.equal(mutant.auditStatus, 'killed');
  assert.ok(Number.isInteger(mutant.durationMs) && mutant.durationMs >= 0);
  assert.ok(run.stderr.includes(`unsafe???[2J?.mjs:2 killed ${mutant.durationMs}ms`), run.stderr);
});
