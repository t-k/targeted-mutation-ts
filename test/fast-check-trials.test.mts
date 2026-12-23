import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/tmt.mjs', import.meta.url));
const vitest = fileURLToPath(new URL('../node_modules/vitest', import.meta.url));

// Has the parts of fast-check that matter here, with the same merging of global and own parameters: a failing property
// is shrunk one step at a time unless `endOnFailure` is set. Notes each call of a predicate and the seed of each run.
const standIn = `
import { appendFileSync } from 'node:fs';
let globalParameters = {};
export const configureGlobal = parameters => { globalParameters = parameters; };
export const readConfigureGlobal = () => globalParameters;
const note = entry => appendFileSync(process.env.TMT_FIXTURE_LOG, JSON.stringify({
  phase: (globalThis[Symbol.for('targeted-mutation-ts/trial')] ?? globalThis[Symbol.for('targeted-mutation-ts/session')])?.phase, ...entry }) + '\\n');
export function check(predicate, own) {
  const parameters = { numRuns: 100, seed: 'random', ...globalParameters, ...own };
  note({ run: parameters.seed, numRuns: parameters.numRuns });
  const holds = (value, step) => { note({ step, value }); return predicate(value); };
  for (let run = 0; run < parameters.numRuns; run++) {
    let value = run * 7;
    if (holds(value, 'draw')) continue;
    if (!parameters.endOnFailure) while (value > 0 && !holds(value - 1, 'shrink')) value--;
    return { failed: true, counterexample: value };
  }
  return { failed: false };
}
export function assert(predicate, own) {
  const { failed, counterexample } = check(predicate, own);
  if (failed) throw new Error('Property failed for ' + counterexample);
}
`;

const project: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'fast-check-fixture', type: 'module', dependencies: { vitest: '*' } }),
  'node_modules/fast-check/package.json': JSON.stringify({ name: 'fast-check', version: '4.0.0', type: 'module', exports: './index.js' }),
  'node_modules/fast-check/index.js': standIn,
  'src/subject.ts': `export function isLarge(value: number) { return value >= 50; }
export function double(value: number) { return value * 2; }
`,
  'test/properties.test.ts': `import * as fc from 'fast-check';
import { expect, it } from 'vitest';
import { double } from '../src/subject.ts';
fc.configureGlobal({ numRuns: 9 });
it('doubles', () => { fc.assert(value => double(value) === value + value); expect(double(2)).toBe(4); });
`,
};

// Passes only when the property that is meant to fail is shrunk to its smallest counterexample.
const shrinkDependent: Record<string, string> = {
  'test/smallest.test.ts': `import * as fc from 'fast-check';
import { expect, it } from 'vitest';
import { isLarge } from '../src/subject.ts';
it('finds the smallest large value', () => { expect(fc.check(value => !isLarge(value))).toEqual({ failed: true, counterexample: 50 }); });
`,
};

interface Entry { phase?: string; step?: string; run?: unknown; numRuns?: number }
interface Mutant { status: string; rule: string; replacement?: string; location: { line: number } }
interface Outcome { mutants: Mutant[]; trials: { inWorker: number; isolated: number }; log: Entry[]; stderr: string; status: number | null }

async function analyze(files: Record<string, string>, env: Record<string, string> = {}): Promise<Outcome> {
  const root = mkdtempSync(join(tmpdir(), 'tmt-fast-check-'));
  const log = `${root}.log`;
  try {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    symlinkSync(vitest, join(root, 'node_modules/vitest'), 'dir');
    const child = spawn(process.execPath, [cli, 'analyze', root, 'src/subject.ts', '--mutators', 'full', '--concurrency', '1', '--format', 'json'],
      { env: { ...process.env, TMT_FIXTURE_LOG: log, ...env }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const status = await new Promise<number | null>(resolve => child.once('close', resolve));
    const report = stdout ? JSON.parse(stdout) : { mutants: [], trials: {} };
    if (stdout) assert.equal(report.evaluation, 'evaluated', stderr + stdout.slice(0, 2_000));
    return { mutants: report.mutants, trials: report.trials, status, stderr,
      log: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Entry) : [] };
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(log, { force: true });
  }
}

const verdicts = ({ mutants }: Outcome) => mutants.map(({ location, rule, replacement, status }) => `${location.line} ${rule} ${replacement ?? ''} ${status}`).sort();
const shrinks = ({ log }: Outcome, phase: string) => log.filter(entry => entry.phase === phase && entry.step === 'shrink').length;
const seeds = ({ log }: Outcome, phase: string) => [...new Set(log.filter(entry => entry.phase === phase && entry.run !== undefined).map(entry => entry.run))];

test('a property that a mutation breaks is not shrunk in a worker, and the verdicts stay the same', async () => {
  const [byDefault, shrinking] = await Promise.all([analyze(project), analyze(project, { TMT_FAST_CHECK_SHRINK: '1' })]);
  assert.ok(byDefault.mutants.some(({ status, location }) => location.line === 2 && status === 'killed'), JSON.stringify(byDefault.mutants));
  assert.equal(shrinks(byDefault, 'trial'), 0);
  assert.ok(shrinks(shrinking, 'trial') > 0);
  assert.deepEqual(verdicts(byDefault), verdicts(shrinking));
  // The project's own global parameters stay in force.
  assert.deepEqual([...new Set(byDefault.log.filter(entry => entry.run !== undefined).map(entry => entry.numRuns))], [9]);
  // Without TMT_FAST_CHECK_SEED every run draws its own seed.
  assert.deepEqual(seeds(byDefault, 'trial'), ['random']);
});

test('a test that needs the shrunk counterexample is decided by a fresh run that shrinks', async () => {
  const files = { ...project, ...shrinkDependent };
  const [byDefault, shrinking] = await Promise.all([analyze(files), analyze(files, { TMT_FAST_CHECK_SHRINK: '1' })]);
  assert.deepEqual(verdicts(byDefault), verdicts(shrinking));
  assert.ok(byDefault.trials.isolated > 0, JSON.stringify(byDefault.trials));
  assert.equal(shrinking.trials.isolated, 0, JSON.stringify(shrinking.trials));
});

test('TMT_FAST_CHECK_SEED gives the baseline and every trial the same seed, and has to be an integer', async () => {
  const [seeded, invalid] = await Promise.all([analyze(project, { TMT_FAST_CHECK_SEED: '42' }), analyze(project, { TMT_FAST_CHECK_SEED: 'soon' })]);
  for (const phase of ['baseline', 'trial', 'control']) assert.deepEqual(seeds(seeded, phase), [42], phase);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Expected TMT_FAST_CHECK_SEED to be an integer/);
});
