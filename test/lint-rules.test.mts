import assert from 'node:assert/strict';
import test from 'node:test';
import { lintText } from '@pulsec/lint';
import config from '../lint.config.mts';

test('pulsec-lint custom rules reject function as-any calls, direct vitestApi.TestRunner, and copied runtime relative imports', () => {
  const fnAsAny = lintText('(parseSourceFile as any)(ts, file, text);\n', { fileName: 'sample.mts', rules: config.rules });
  assert.ok(fnAsAny.some(d => d.ruleId === 'no-function-as-any'));

  const validCall = lintText('parseSourceFile(ts, file, text);\n', { fileName: 'sample.mts', rules: config.rules });
  assert.ok(!validCall.some(d => d.ruleId === 'no-function-as-any'));

  const directRunner = lintText('const r = vitestApi.TestRunner;\n', { fileName: 'sample.mts', rules: config.rules });
  assert.ok(directRunner.some(d => d.ruleId === 'no-direct-vitest-test-runner'));

  const safeRunner = lintText('const r = (vitestApi as Record<string, any>).TestRunner;\n', { fileName: 'sample.mts', rules: config.rules });
  assert.ok(!safeRunner.some(d => d.ruleId === 'no-direct-vitest-test-runner'));

  const badCopyImport = lintText('import { x } from "./helper.mjs";\n', { fileName: 'probe-runtime.mts', rules: config.rules });
  assert.ok(badCopyImport.some(d => d.ruleId === 'no-copied-runtime-imports'));

  const typeOnlyCopyImport = lintText('import type { X } from "./helper.mjs";\n', { fileName: 'probe-runtime.mts', rules: config.rules });
  assert.ok(!typeOnlyCopyImport.some(d => d.ruleId === 'no-copied-runtime-imports'));

  const normalFileImport = lintText('import { x } from "./helper.mjs";\n', { fileName: 'analysis.mts', rules: config.rules });
  assert.ok(!normalFileImport.some(d => d.ruleId === 'no-copied-runtime-imports'));
});
