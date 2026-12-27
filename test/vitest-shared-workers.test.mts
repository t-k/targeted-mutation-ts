import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { describe } from 'node:test';

interface ReportedMutant {
  location: { file: string; line: number };
  rule: string;
  replacement?: string;
  status: string;
  statusReason?: string;
  fallback?: string;
}

interface Report {
  timings: Record<string, number>;
  evaluation: string;
  sessionFailure?: unknown;
  mutants: ReportedMutant[];
  diagnostics: Array<{ rule: string; returnValue?: { status: string }; effects?: unknown }>;
  trials: { verified?: { sampled: number; mismatches: unknown[] }; inWorker: number; isolated: number; fallbackReasons?: Record<string, number>; workerStops?: Array<{ detail: string }> };
}

interface LoggedFile { phase: string; file: string; earlier: string[] }

// Every test file notes which files ran before it in the same worker, and in which phase of the session.
const note = (file: string) => `
import { appendFileSync } from 'node:fs';
{
  const earlier = ((globalThis as any).__fixtureFiles ??= []) as string[];
  const phase = (globalThis as any)[Symbol.for('targeted-mutation-ts/session')]?.phase ?? 'none';
  if (process.env.TMT_FIXTURE_LOG) appendFileSync(process.env.TMT_FIXTURE_LOG, JSON.stringify({ phase, file: ${JSON.stringify(file)}, earlier: [...earlier] }) + '\\n');
  earlier.push(${JSON.stringify(file)});
}
`;

const vitestConfig = (isolate: boolean) => `
import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { isolate: ${isolate} } });
`;

// Another Vitest than the installed one, as in vitest-5-compat.test.mts.
const otherModules = process.env.TMT_VITEST5_NODE_MODULES;
function linkVitest(root: string): void {
  if (!otherModules) return;
  mkdirSync(join(root, 'node_modules', '@vitest'), { recursive: true });
  for (const name of ['vitest', 'vite', ...readdirSync(join(otherModules, '@vitest')).map(entry => `@vitest/${entry}`)]) {
    if (existsSync(join(otherModules, name))) symlinkSync(join(otherModules, name), join(root, 'node_modules', name), 'dir');
  }
}

async function analyze(files: Record<string, string>, args: string[] = [], batch = '8'): Promise<{ report: Report; log: LoggedFile[] }> {
  const root = mkdtempSync(join(tmpdir(), 'tmt-shared-workers-'));
  const log = join(root, '..', `${root.split('/').at(-1)}.log`);
  try {
    for (const [name, content] of Object.entries({
      'package.json': JSON.stringify({ name: 'shared-workers-fixture', type: 'module', dependencies: { vitest: '*' } }), ...files })) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    linkVitest(root);
    const child = spawn(process.execPath, ['bin/tmt.mjs', 'analyze', root, 'src/subject.ts', '--mutators', 'full', '--timeout', '20', '--format', 'json', ...args], {
      env: { ...process.env, TMT_CONTROL_BATCH: batch, TMT_FIXTURE_LOG: log }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const status = await new Promise(resolve => child.once('close', resolve));
    assert.ok(stdout, `no report (exit ${status}): ${stderr}`);
    const report = JSON.parse(stdout) as Report;
    assert.equal(report.evaluation, 'evaluated', stderr + JSON.stringify(report.sessionFailure ?? stdout.slice(0, 2_000)));
    return { report, log: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as LoggedFile) : [] };
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(log, { force: true });
  }
}

const verdicts = (report: Report) => report.mutants
  .map(({ location, rule, replacement, status }) => `${location.file}:${location.line} ${rule} ${replacement ?? ''} ${status}`).sort();
const atLine = (report: Report, line: number) => report.mutants.filter(mutant => mutant.location.line === line);

// `limit` is computed while the module loads and `config` once per module graph. Only b.test.ts checks the values,
// so a baseline that loads the module once for all files would leave b.test.ts out of the trials.
const statefulProject = (isolate: boolean) => ({
  'vitest.config.ts': vitestConfig(isolate),
  'src/subject.ts': [
    'const limit = 3 + 4;',
    'let cached: number | undefined;',
    'export function config(): number {',
    '  if (cached === undefined) cached = 10 * 2;',
    '  return cached;',
    '}',
    'export const readLimit = () => limit;',
    'export const isAdult = (age: number) => age >= 18;',
  ].join('\n') + '\n',
  'test/a.test.ts': `${note('a')}
import { expect, it } from 'vitest';
import { config, isAdult, readLimit } from '../src/subject.ts';
// This file is the largest, so Vitest runs it first when it has no timings. ${'-'.repeat(600)}
it('calls everything and checks little', () => { config(); readLimit(); expect(isAdult(30)).toBe(true); });
`,
  'test/b.test.ts': `${note('b')}
import { expect, it } from 'vitest';
import { config, readLimit } from '../src/subject.ts';
it('checks the computed values', () => { expect(config()).toBe(20); expect(readLimit()).toBe(7); });
`,
  'test/c.test.ts': `${note('c')}
import { expect, it } from 'vitest';
import { isAdult } from '../src/subject.ts';
it('rejects a child', () => { expect(isAdult(3)).toBe(false); });
`,
});

describe('Vitest projects with isolate: false', { concurrency: 2 }, () => {
  test('O-1: the baseline shares its workers and every verdict equals --isolated-trials and an isolated project', async () => {
    const [shared, fresh, isolated] = await Promise.all([
      analyze(statefulProject(false), ['--concurrency', '1']),
      analyze(statefulProject(false), ['--concurrency', '1', '--isolated-trials']),
      analyze(statefulProject(true), ['--concurrency', '1']),
    ]);
    const baselineOf = (log: LoggedFile[]) => log.filter(({ phase }) => phase === 'baseline');
    assert.deepEqual(baselineOf(shared.log).map(({ earlier }) => earlier.length).sort(), [0, 1, 2], 'the baseline runs all files in one worker');
    assert.deepEqual(baselineOf(fresh.log).map(({ earlier }) => earlier.length).sort(), [0, 1, 2]);
    assert.deepEqual(baselineOf(isolated.log).map(({ earlier }) => earlier.length), [0, 0, 0], 'the default isolation is kept');
    for (const { log } of [shared, fresh]) {
      const trials = log.filter(({ phase }) => phase === 'trial' || phase === 'trials');
      assert.ok(trials.length > 0);
      assert.deepEqual(trials.filter(({ file, earlier }) => earlier.some(name => name !== file)), [], 'no trial shares a worker with another file');
    }
    assert.deepEqual(verdicts(shared.report), verdicts(fresh.report));
    assert.deepEqual(verdicts(shared.report), verdicts(isolated.report));
    assert.ok(atLine(shared.report, 1).some(({ status }) => status === 'killed'), 'an edit of a load-time value is killed by the second file');
    assert.ok(atLine(shared.report, 4).some(({ status }) => status === 'killed'), 'an edit of a memoized value is killed by the second file');
    assert.ok(shared.report.trials.inWorker > 0);
    assert.equal(shared.report.trials.isolated, 0, JSON.stringify(shared.report.trials));
  });

  const needsTheGlobal = {
    'in a test': "it('needs the global of the first file', () => { config(); readLimit(); expect((globalThis as any).fixtureReady).toBe(true); });",
    'while loading': "if (!(globalThis as any).fixtureReady) throw new Error('not ready');\nit('calls everything', () => { config(); readLimit(); expect(1).toBe(1); });",
  };
  for (const [where, dependentTest] of Object.entries(needsTheGlobal)) test(`O-2: a file that only passes after another file never decides a mutation (${where})`, async () => {
    const files = {
      ...statefulProject(false),
      'test/a.test.ts': `${note('a')}
import { expect, it } from 'vitest';
import { isAdult } from '../src/subject.ts';
// This file is the largest, so Vitest runs it first when it has no timings. ${'-'.repeat(900)}
it('leaves a global for the next file', () => { (globalThis as any).fixtureReady = true; expect(isAdult(30)).toBe(true); });
`,
      'test/b.test.ts': `${note('b')}
import { expect, it } from 'vitest';
import { config, readLimit } from '../src/subject.ts';
${dependentTest}
`,
    };
    const [warm, fresh] = await Promise.all([
      analyze(files, ['--concurrency', '1']), analyze(files, ['--concurrency', '1', '--isolated-trials']),
    ]);
    assert.deepEqual(verdicts(warm.report), verdicts(fresh.report));
    const dependent = atLine(warm.report, 4);
    assert.ok(dependent.length > 0);
    for (const mutant of dependent) {
      assert.equal(mutant.status, 'unstable', JSON.stringify(mutant));
      assert.match(mutant.statusReason ?? '', /isolate: false/);
    }
    const independent = atLine(warm.report, 8);
    assert.ok(independent.some(({ status }) => status === 'killed'));
    assert.ok(independent.every(({ status }) => status === 'killed' || status === 'survived'), JSON.stringify(independent));
  });
});

describe('Vitest tests whose hit counts vary between runs', { concurrency: 2 }, () => {
  const subject = [
    'export const isAdult = (age: number) => age >= 18;',
    'export const double = (value: number) => value * 2;',
    'export const isLong = (text: string) => text.length > 4;',
    'export const half = (value: number) => value / 2;',
    'export const negate = (value: number) => -value;',
  ].join('\n') + '\n';
  const steady = [
    "it('checks ages', () => { expect(isAdult(18)).toBe(true); expect(isAdult(17)).toBe(false); });",
    "it('halves', () => { expect(half(8)).toBe(4); });",
    "it('negates', () => { expect(negate(3)).toBe(-3); });",
    "it('checks lengths', () => { expect(isLong('abcde')).toBe(true); });",
  ].join('\n');
  // A property test: a random number of random inputs, and every one of them reaches `isAdult` and `double` too.
  const property = "it('holds for random input', () => { let wrong = 0; for (let left = 100 + Math.floor(Math.random() * 400); left > 0; left--) { if (double(left) !== left + left) wrong++; isAdult(left); } expect(wrong).toBe(0); });";
  const imports = "import { expect, it } from 'vitest';\nimport { double, half, isAdult, isLong, negate } from '../src/subject.ts';";

  test('O-3: one property test does not send the other mutations to isolated runs', async () => {
    const files = { 'src/subject.ts': subject, 'test/subject.test.ts': `${imports}\n${property}\n${steady}\n` };
    const [warm, fresh] = await Promise.all([analyze(files), analyze(files, ['--isolated-trials'])]);
    assert.deepEqual(verdicts(warm.report), verdicts(fresh.report));
    assert.deepEqual(warm.report.trials.fallbackReasons ?? {}, {}, JSON.stringify(warm.report.trials));
    assert.equal(warm.report.trials.isolated, 0);
    assert.ok(warm.report.trials.inWorker > 5);
  });

  test('O-4: a worker that a steady test sees changed is still replaced, also beside a property test', async () => {
    // The table is loaded once per process: a control run in the same worker no longer reaches line 1.
    const files = {
      'src/subject.ts': [
        'export const load = () => 5 + 6;',
        '',
        'export const double = (value: number) => value * 2;',
        'export const guard = (value: number) => { if (value > 100) (globalThis as any).fixtureBroken = true; return value; };',
      ].join('\n') + '\n',
      'test/subject.test.ts': `
import { expect, it } from 'vitest';
import { double, guard, load } from '../src/subject.ts';
it('reads the table', () => { expect((globalThis as any).fixtureTable ??= load()).toBe(11); });
it('holds for random input', () => { let wrong = 0; for (let left = 100 + Math.floor(Math.random() * 400); left > 0; left--) if (double(left) !== left + left) wrong++; expect(wrong).toBe(0); });
it('fails once the worker is broken', () => { expect((globalThis as any).fixtureBroken).toBeUndefined(); expect(guard(3)).toBe(3); });
`,
    };
    const [warm, fresh] = await Promise.all([analyze(files), analyze(files, ['--isolated-trials'])]);
    assert.deepEqual(verdicts(warm.report), verdicts(fresh.report));
    for (const field of ['cleanProbeMs', 'trialRunMs', 'controlRunMs']) assert.ok(warm.report.timings[field] > 0, field);
    assert.ok(fresh.report.timings.freshRunMs > 0);
    assert.equal(fresh.report.timings.trialRunMs, 0);
    // `() => undefined` leaves nothing in the table, so its control run loads the table as in the baseline.
    const loading = atLine(warm.report, 1).filter(({ rule }) => rule !== 'ArrowFunction');
    assert.ok(loading.length > 0);
    assert.ok(loading.every(({ fallback }) => fallback === 'control-differs'), JSON.stringify(loading));
    const breaking = atLine(warm.report, 4).filter(({ fallback }) => fallback !== undefined);
    assert.ok(breaking.length > 0, 'an edit that breaks the worker for the control run gets a fresh run');
    assert.ok(atLine(warm.report, 3).every(({ fallback }) => fallback === undefined), JSON.stringify(atLine(warm.report, 3)));
    const details = new Set((warm.report.trials.workerStops ?? []).map(({ detail }) => detail));
    assert.ok(details.has('control-hits-changed'), JSON.stringify([...details]));
    assert.ok(details.has('control-failed'), JSON.stringify([...details]));
  });
});

test('batched controls retry all four edits when only the second dirties the worker', async () => {
  const files = {
    'src/subject.ts': 'export function values(n: number) { return [\n Math.max(n, 2),\n Math.max(n, 3),\n Math.max(n, 4),\n Math.max(n, 5),\n]; }',
    'test/subject.test.ts': `
import { it, expect } from 'vitest';
import { values } from '../src/subject.ts';
import { appendFileSync } from 'node:fs';
it('detects persistent dirt', () => {
  const trial = (globalThis as any)[Symbol.for('targeted-mutation-ts/trial')];
  if (trial) appendFileSync(process.env.TMT_FIXTURE_LOG!, JSON.stringify({ phase: trial.phase }) + '\\n');
  const result = values(1);
  if (result[1] !== 3) (globalThis as any).dirty = true;
  expect((globalThis as any).dirty).toBeUndefined();
  expect(result).toEqual([2,3,4,5]);
});`,
  };
  const args = ['--mutators', 'targeted', '--lines', 'src/subject.ts:2-5', '--verify-trials', '4'];
  const { report, log } = await analyze(files, args);
  assert.deepEqual(log.slice(0, 5).map(e => e.phase), ['trial', 'trial', 'trial', 'trial', 'control']);
  const solo = await analyze(files, args, '1');
  assert.deepEqual(verdicts(report), verdicts(solo.report));
  assert.equal(report.trials.inWorker, 3, JSON.stringify(report.trials));
  assert.equal(report.trials.isolated, 1);
  assert.deepEqual(report.mutants.map(m => m.fallback), [undefined, 'control-differs', undefined, undefined]);
  assert.deepEqual(report.trials.verified?.mismatches, []);
});

test('batched controls compare surviving returns and run fewer controls', async () => {
  const files = {
    'src/subject.ts': `export function visible(n: number) { return n || 7; }
export function hidden(n: number) { const x = n || 1; return x >= 0 ? 'ok' : 'bad'; }
export function checked(n: number) { return n || 9; }`,
    'test/subject.test.ts': `
import { it, expect } from 'vitest';
import { appendFileSync } from 'node:fs';
import { visible, hidden, checked } from '../src/subject.ts';
it('checks only one return', () => {
  visible(0); hidden(0);
  expect(checked(0)).toBe(9);
  if (globalThis[Symbol.for('targeted-mutation-ts/trial')]?.phase === 'control')
    appendFileSync(process.env.TMT_FIXTURE_LOG, JSON.stringify({ phase: 'control', file: 'subject', earlier: [] }) + '\\n');
});`,
  };
  const args = ['--mutators', 'targeted'];
  const { report, log } = await analyze(files, args);
  const { report: solo, log: soloLog } = await analyze(files, args, '1');
  assert.deepEqual(verdicts(report), verdicts(solo));
  const effects = (r: Report) => r.diagnostics.map(({ rule, returnValue, effects }) => ({ rule, returnValue, effects }));
  assert.deepEqual(effects(report), effects(solo));
  const statuses = report.diagnostics.map(d => d.returnValue?.status);
  assert.ok(statuses.includes('changed') && statuses.includes('same'), JSON.stringify(statuses));
  assert.ok(report.mutants.some(m => m.status === 'killed'));
  assert.ok(log.length > 0 && log.length < soloLog.length, JSON.stringify([log, soloLog]));
});

test('batched controls never combine a prerequisite with its dependent test', async () => {
  const files = {
    'src/subject.ts': `export function first(n: number) { return Math.max(n, 3); }
export function second(n: number) { return Math.max(n, 4); }`,
    'test/subject.test.ts': `
import { it, expect } from 'vitest';
import { first, second } from '../src/subject.ts';
let ready = false;
it('t1', () => { ready = true; expect(first(1)).toBe(3); });
it('t2', () => { const value = second(1); expect(ready).toBe(true); expect(value).toBe(4); });`,
  };
  const args = ['--mutators', 'targeted'];
  const { report } = await analyze(files, args);
  const solo = (await analyze(files, args, '1')).report;
  assert.deepEqual(verdicts(report), verdicts(solo));
  assert.equal(report.trials.inWorker, 1);
  assert.equal(atLine(report, 2)[0].fallback, 'control-differs');
});
