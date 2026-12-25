import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { selectScope } from '../src/scope.mjs';
import { validateAndExpandInputs } from '../src/project-config.mjs';
import { strengthenAssertions } from '../src/assertion-strength.mjs';
import { renderText } from '../src/cli-output.mjs';
import { analyzeOperators } from '../src/operator-analysis.mjs';

test('Vitest includes apply to discovery and glob expansion without executing config', () => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-include-'));
  try {
    writeFileSync(join(root, 'vitest.config.ts'), "throw Error(); export default { test: { include: ['**/test.ts'] } }");
    writeFileSync(join(root, 'vite.config.ts'), "export default { test: { include: ['index.ts'] } }");
    writeFileSync(join(root, 'test.ts'), '');
    writeFileSync(join(root, 'index.ts'), '');
    assert.deepEqual(selectScope(root).map(row => row.file), ['index.ts']);
    assert.deepEqual(validateAndExpandInputs(root, ['{test,index}.ts']).files, ['index.ts']);
    assert.deepEqual(selectScope(root, ['test.ts']).map(row => row.file), ['test.ts']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('count-only reach and named reach are distinct from missing reach', async () => {
  const report = await strengthenAssertions('.', { diagnostics: [{ reachedBy: 197 }, { reachedTests: [{ file: 'test.ts' }] }, {}] } as any, {});
  const summary = report.assertionSuggestions;
  assert.equal(summary.unsuggested.find(item => item.reason === 'no-reaching-test').count, 1);
  assert.ok(renderText({ diagnostics: [], assertionSuggestions: summary }).includes(summary.summary));
});

test('progress explains a failed warm baseline before source rewrite', async () => {
  const messages = [];
  const result = await analyzeOperators('.', [], { onProgress: message => messages.push(message) }, {
    prepareAnalysis: async () => ({ report: { mutants: [], evaluation: 'no_sites' } }),
    analyzeConventional: async () => ({ mutants: [], evaluation: 'baseline_error', baseline: { status: 'error', output: 'pool unavailable\nstack' } }),
    analyze: async () => ({ mutants: [], evaluation: 'evaluated' }),
  } as any);
  assert.equal(result.operatorExecution, 'source-rewrite');
  assert.ok(messages.some(message => /source-rewrite/i.test(message) && message.includes('pool unavailable') && !message.includes('\n')));
});

test('only exported Vitest patterns apply, relative to each suite and respecting exclusions', () => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-config-'));
  try {
    const config = join(root, 'vitest.config.ts');
    for (const file of ['src/index.ts', 'pkg/check.ts', 'pkg/src/index.ts', 'other/check.ts']) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), '');
    }
    const files = () => selectScope(root).map(row => row.file).sort();
    writeFileSync(config, `
      const unused = { test: { include: ['**/*.ts'] } };
      const suite = { test: { root: 'pkg', include: ['**/*.ts'], exclude: ['src/**'] } };
      export default mergeConfig({}, defineConfig(false ? unused : suite));
    `);
    assert.deepEqual(files(), ['other/check.ts', 'pkg/src/index.ts', 'src/index.ts']);
    writeFileSync(config, `export default { test: { projects: [
      { root: 'pkg', test: { dir: 'src', include: ['*.ts'] } },
      { test: { root: 'other', include: ['check.ts'] } }
    ] } }`);
    assert.deepEqual(files(), ['pkg/check.ts', 'src/index.ts']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('comparison input gaps retain individual reasons even without named tests', async () => {
  const observed = { operands: [4, 2] };
  const diagnostics = [{ observed }, { observedInputs: [4] }, { missing: 'length 2' }, { witness: { operands: [2, 2], original: false, mutant: true, expectation: 'hypothetical-operands' } }, {}, { observed, uncertain: true }, { suggestedTest: 'existing' }]
    .map(data => ({ kind: 'INPUT GAP', ...data }));
  const report = await strengthenAssertions('.', { diagnostics } as any, {});
  assert.deepEqual(report.diagnostics.map(gap => gap.unsuggestedReason),
    ['needs-new-input', 'needs-new-input', 'needs-new-input', 'needs-new-input', 'no-reaching-test', 'unnamed-reaching-tests', undefined]);
  assert.equal(report.assertionSuggestions.unsuggested.find(item => item.reason === 'needs-new-input').count, 4);
});
