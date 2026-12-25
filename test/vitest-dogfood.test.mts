import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runVitest, runVitestAsync } from '../src/vitest.mjs';
import { renderText, renderMarkdown } from '../src/cli-output.mjs';

function fixture(t, version, script) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tmt reporter ')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'node_modules/vitest');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ version }));
  writeFileSync(join(dir, 'vitest.mjs'), script);
  return root;
}

test('Vitest 3 can load the reporter with filesystem access restricted to the copied root', async t => {
  const root = fixture(t, '3.2.6', `
    import { relative, resolve } from 'node:path';
    import { pathToFileURL } from 'node:url';
    const file = resolve(process.argv[process.argv.indexOf('--reporter') + 1]);
    if (relative(process.cwd(), file).startsWith('..')) throw Error('ERR_LOAD_URL');
    const { default: Reporter } = await import(pathToFileURL(file));
    new Reporter().onTestRunEnd([], [], 'passed');
  `);
  const run = await runVitestAsync(root, root, { product: true });
  assert.deepEqual(run.errors, ['No tests were collected.'], run.output);
});

test('silent legacy reporter exit explains the absent report and hook', t => {
  const root = fixture(t, '1.6.1', '');
  const run = runVitest(root, root, { product: true });
  assert.equal(run.status, 'error');
  assert.match(run.output, /Vitest 1\.6\.1.*exit code 0.*vitest.json.*onTestRunEnd/);
});

test('reporter failure retains both streams and exit details in baseline formats', t => {
  const root = fixture(t, '4.1.12', "console.error('ERR_LOAD_URL'); console.log('details'); process.exitCode = 7");
  const baseline = runVitest(root, root, { product: true });
  const report = { evaluation: 'baseline_error', baseline: { ...baseline, errors: ['collection failed'] } };
  for (const output of [baseline.output, renderText(report), renderMarkdown(report)]) {
    assert.match(output, /Vitest 4\.1\.12.*exit code 7.*vitest.json/);
    assert.match(output, /ERR_LOAD_URL/);
    assert.match(output, /details/);
  }
});
