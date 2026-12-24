import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkpointKeyForTrial, checkpointRestoredSymbol, computeCampaignContext } from '../src/checkpoint.mjs';
import { extract } from '../src/extract.mjs';
import { classifyNodeTestEvents } from '../src/node-test.mjs';
import { analyzeOperators } from '../src/operator-analysis.mjs';
import { instrument } from '../src/probe.mjs';

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'tmt-verdict-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const rows = readFileSync(new URL('../verification/pict/verdict-probe.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
for (const row of rows) {
  const [mode, spacing, operand, input] = row.split('\t');
  test('probe preserves return semantics ' + row, async t => {
    const root = workspace(t);
    const file = 'subject.mjs';
    const left = operand === 'Group' ? '(x)' : '[x][0]';
    const source = Buffer.from('export function f(x){return' + (spacing === 'Space' ? ' ' : '') + left + '>=18}');
    const sites = extract(source, { file }).candidates.map(site => ({ ...site, id: 'c1' }));
    assert.equal(sites.length, 1);
    const binding = mode === 'Preload' ? 'probe' : undefined;
    mkdirSync(join(root, '.tmt-probe'));
    writeFileSync(join(root, '.tmt-probe/probe-runtime.mjs'),
      'export const rows = []; export function loaded() {} export function compare(id, op, replacement, a, b) { rows.push([id, op, a, b]); return a >= b }');
    const prelude = binding ? "import * as probe from './.tmt-probe/probe-runtime.mjs';\n" : '';
    writeFileSync(join(root, file), prelude + instrument(root, file, source, sites, binding));
    const { f } = await import(pathToFileURL(join(root, file)).href);
    const runtime = await import(pathToFileURL(join(root, '.tmt-probe/probe-runtime.mjs')).href);
    for (let i = 1; i <= (input === 'Equal' ? 1 : 32); i++) {
      const x = 18 + { Below: -i, Equal: 0, Above: i }[input];
      assert.equal(f(x), x >= 18);
      assert.deepEqual(runtime.rows, [['c1', '>=', x, 18]]);
      runtime.rows.length = 0;
    }
  });
}

function analyzeNode(t, body, child = false) {
  const root = workspace(t);
  if (child) writeFileSync(join(root, 'child.mjs'), "import { eligible } from './subject.mjs'; process.send(eligible(18));");
  writeFileSync(join(root, 'subject.mjs'), 'export const eligible = x => x >= 18;');
  writeFileSync(join(root, 'subject.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict';\n" + body);
  const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'analyze', root, 'subject.mjs',
    '--runner', 'node', '--test', 'subject.test.mjs', '--no-fail-on-gaps', '--format', 'json'], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.mutants.find(m => m.rule === 'comparison-boundary/v1')?.status, 'killed');
  return report;
}

for (const argv of ['', '[], ', 'undefined, ', 'null, ']) test('a clean URL fork forces a trial with argv ' + (argv.slice(0, -2) || 'omitted'), t => {
  const report = analyzeNode(t, `
    import { fork } from 'node:child_process';
    import { once } from 'node:events';
    test('fork', async () => {
      const child = fork(new URL('./child.mjs', import.meta.url), ${argv}{ env: {} });
      const [value] = await once(child, 'message');
      assert.equal(value, true);
    });
  `, true);
  assert.equal(report.capabilities.reachability, false);
});

test('a parent assertion after a passing subtest kills the boundary', t => {
  analyzeNode(t, `
    import { eligible } from './subject.mjs';
    test('parent', async t => {
      await t.test('child', () => {});
      assert.equal(eligible(18), true);
    });
  `);
});

test('a failed subtest retains its test parent and excludes the enclosing suite', () => {
  const frames = ['suite', 'parent', 'child'].map((name, nesting) => ({ name, nesting, file: 'a.test.mjs' }));
  const events = [
    ...frames.map(frame => ({ ...frame, type: 'test:start' })),
    ...frames.reverse().map(frame => ({ ...frame, type: 'test:fail', testType: frame.nesting ? 'test' : 'suite',
      error: { failureType: frame.name === 'child' ? 'testCodeFailure' : 'subtestsFailed' } })),
  ];
  const result = classifyNodeTestEvents({ events, summary: { success: false } }, 1);
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.tests.map(entry => entry.name), ['suite > parent > child', 'suite > parent']);
});

test('unconfirmed Playwright timeouts are retried while confirmed files stay cached', async t => {
  const root = workspace(t);
  const options = { runner: 'playwright', checkpoint: join(root, '.tmt-run.jsonl') };
  const calls = [];
  const run = {
    analyzePlaywrightSession: async () => ({ evaluation: 'unsupported_session', unsupportedReason: 'no-runtime-switch-observations' }),
    analyze(project, files, { checkpointStore }) {
      const mutants = ['a', 'b', 'b'].map((file, i) => {
        const mutant = { site: String(i), location: { file }, rule: 'rule', edit: [i, i + 1], replacement: 'x' };
        const cached = checkpointStore.get(checkpointKeyForTrial(mutant as any));
        if (cached) return { ...mutant, ...cached, [checkpointRestoredSymbol]: true };
        calls.push(i);
        return { ...mutant, status: i === 1 ? 'killed' : 'timeout' };
      });
      return { evaluation: 'evaluated', mutants, diagnostics: [] };
    },
  };
  for (let i = 0; i < 2; i++) {
    const report = await analyzeOperators(root, [], options, run as any);
    assert.equal(report.evaluation, 'incomplete');
    assert.equal(report.sourceApplication, 'unconfirmed');
    assert.deepEqual(report.mutants.map(m => m.status), ['timeout', 'killed', 'timeout']);
  }
  assert.deepEqual(calls, [0, 1, 2, 0]);
});

test('copied .tmt- fixtures invalidate the campaign while declared outputs do not', t => {
  const root = workspace(t);
  mkdirSync(join(root, 'fixtures'));
  const input = join(root, 'fixtures/.tmt-input.json');
  const checkpoint = join(root, '.tmt-run.jsonl');
  const context = () => computeCampaignContext([], { checkpoint }, root);
  writeFileSync(input, '17');
  const initial = context();
  mkdirSync(join(root, 'reports'));
  writeFileSync(join(root, 'reports/ignored.json'), 'ignored');
  writeFileSync(checkpoint, 'output');
  assert.equal(context(), initial);
  writeFileSync(input, '18');
  assert.notEqual(context(), initial);
});
