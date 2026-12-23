import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { describe } from 'node:test';

interface ReportedMutant {
  location: { file: string; line: number };
  rule: string;
  replacement?: string;
  status: string;
  // Another rule asks for the same edit, and one trial answers for both.
  sharedWith?: string;
}

interface Report {
  evaluation: string;
  sessionFailure?: unknown;
  mutants: ReportedMutant[];
  trials: { workers: number; inWorker: number; isolated: number };
}

// One line per start of a test file (`loaded`) or of one of its tests.
interface LoggedRun { phase: string; file: string; test: string }

// Notes what runs in which phase: `baseline`, `trials` (the session's own), `trial` or `control` (one edit's).
const note = (file: string) => `
import { appendFileSync } from 'node:fs';
const note = (test: string) => {
  const state = (globalThis as any)[Symbol.for('targeted-mutation-ts/trial')] ?? (globalThis as any)[Symbol.for('targeted-mutation-ts/session')];
  if (process.env.TMT_FIXTURE_LOG) appendFileSync(process.env.TMT_FIXTURE_LOG, JSON.stringify({ phase: state?.phase ?? 'none', file: ${JSON.stringify(file)}, test }) + '\\n');
};
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
note('loaded');
`;

async function analyze(files: Record<string, string>, args: string[] = []): Promise<{ report: Report; log: LoggedRun[] }> {
  const root = mkdtempSync(join(tmpdir(), 'tmt-trial-schedule-'));
  const log = `${root}.log`;
  try {
    for (const [name, content] of Object.entries({
      'package.json': JSON.stringify({ name: 'trial-schedule-fixture', type: 'module', dependencies: { vitest: '*' } }), ...files })) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    const child = spawn(process.execPath, ['bin/tmt.mjs', 'analyze', root, 'src/subject.ts', '--mutators', 'full', '--timeout', '30', '--format', 'json', ...args], {
      env: { ...process.env, TMT_FIXTURE_LOG: log }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const status = await new Promise(resolve => child.once('close', resolve));
    assert.ok(stdout, `no report (exit ${status}): ${stderr}`);
    const report = JSON.parse(stdout) as Report;
    assert.equal(report.evaluation, 'evaluated', stderr + JSON.stringify(report.sessionFailure ?? stdout.slice(0, 2_000)));
    return { report, log: existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as LoggedRun) : [] };
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(log, { force: true });
  }
}

const verdicts = (report: Report) => report.mutants
  .map(({ location, rule, replacement, status }) => `${location.line} ${rule} ${replacement ?? ''} ${status}`).sort();
const statusesAt = (report: Report, line: number) => report.mutants.filter(({ location }) => location.line === line).map(({ status }) => status);
const trialsAt = (report: Report, line: number) => report.mutants.filter(({ location, sharedWith }) => location.line === line && !sharedWith).length;

describe('the schedule of in-worker trials', () => {
  test('a slow test file runs only the edits that every faster one let pass', async () => {
    const imports = "import { expect, it } from 'vitest';\nimport { double, isAdult, triple } from '../src/subject.ts';";
    const files = {
      // Declarations: an edit of an arrow function in a constant is active while the file loads and runs all its tests.
      'src/subject.ts': [
        'export function double(value: number) { return value * 2; }',
        'export function isAdult(age: number) { return age >= 18; }',
        'export function triple(value: number) { return value * 3; }',
      ].join('\n') + '\n',
      // The cheapest file reaches every edit and notices none.
      'test/cheapest.test.ts': `${note('cheapest')}${imports}
it('calls everything', () => { double(3); isAdult(18); triple(3); });
`,
      'test/fast.test.ts': `${note('fast')}${imports}
it('doubles', async () => { await wait(20); expect(double(3)).toBe(6); });
it('calls the rest', async () => { await wait(20); isAdult(18); triple(3); });
`,
      'test/slow.test.ts': `${note('slow')}${imports}
it('doubles slowly', async () => { note('double'); await wait(1_500); expect(double(3)).toBe(6); });
it('knows adults', async () => { note('isAdult'); await wait(1_500); expect([17, 18, 19].map(isAdult)).toEqual([false, true, true]); });
it('triples nothing', async () => { note('triple'); await wait(1_500); triple(3); });
`,
    };
    const { report, log } = await analyze(files, ['--concurrency', '2']);
    const fresh = await analyze(files, ['--concurrency', '1', '--isolated-trials']);
    const slowRuns = (name: string) => log.filter(run => run.phase === 'trial' && run.file === 'slow' && run.test === name).length;
    // Killed by the fast file: the slow one has nothing to add.
    assert.ok(statusesAt(report, 1).length > 0 && statusesAt(report, 1).every(status => status === 'killed'), JSON.stringify(report.mutants));
    assert.equal(slowRuns('double'), 0);
    // Passed by every faster file: the slow one still decides, once per edit.
    assert.ok(statusesAt(report, 2).includes('killed'), JSON.stringify(report.mutants));
    assert.equal(slowRuns('isAdult'), trialsAt(report, 2));
    assert.ok(statusesAt(report, 3).length > 0 && statusesAt(report, 3).every(status => status === 'survived'), JSON.stringify(report.mutants));
    assert.equal(slowRuns('triple'), trialsAt(report, 3));
    assert.deepEqual(verdicts(report), verdicts(fresh.report));
    assert.equal(report.trials.isolated, 0);
  });

  test('the workers of all Vitest instances together stay within --concurrency', async () => {
    const functions = Array.from({ length: 8 }, (_, index) => `add${index}`);
    const files: Record<string, string> = {
      'src/subject.ts': functions.map((name, index) => `export const ${name} = (value: number) => value + ${index + 2};`).join('\n') + '\n',
    };
    // Every edit survives everywhere. The long file is worth a second instance, and the short ones run beside its parts.
    for (const [file, ms] of Object.entries({ long: 500, short: 150, brief: 150 })) files[`test/${file}.test.ts`] = `
import { appendFileSync } from 'node:fs';
import { threadId } from 'node:worker_threads';
import { expect, it } from 'vitest';
import * as subject from '../src/subject.ts';
const mark = (event: string) => appendFileSync(process.env.TMT_FIXTURE_LOG!, JSON.stringify({
  phase: (globalThis as any)[Symbol.for('targeted-mutation-ts/trial')]?.phase ?? 'other', file: '${file}', test: event + ' ' + threadId }) + '\\n');
it('takes a while', async () => {
  mark('begin');
  await new Promise(resolve => setTimeout(resolve, ${ms}));
  for (const name of ${JSON.stringify(functions)}) (subject as any)[name](1);
  mark('end');
  expect(1).toBe(1);
});
`;
    const { report, log } = await analyze(files, ['--concurrency', '3']);
    assert.ok(report.trials.workers > 1, JSON.stringify(report.trials));
    const running = new Set<string>();
    let most = 0;
    for (const { phase, file, test: event } of log) {
      if (phase === 'other') continue;
      const [kind, thread] = event.split(' ');
      if (kind === 'begin') running.add(`${thread} ${file}`);
      else running.delete(`${thread} ${file}`);
      most = Math.max(most, running.size);
    }
    assert.ok(most > 1 && most <= 3, `${most} test files ran at the same time; ${JSON.stringify(report.trials)}`);
  });

  test('test files that are slow to start stay in one Vitest instance and start no worker for nothing', async () => {
    const wide = 40;
    const functions = Array.from({ length: 20 }, (_, index) => `add${index}`);
    const callsAll = `import * as subject from '../src/subject.ts';
const callAll = () => { for (const name of ${JSON.stringify(functions)}) (subject as any)[name](1); };`;
    const files: Record<string, string> = {
      'vitest.config.ts': `
import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { isolate: false, environment: './slow-environment.mjs' } });
`,
      'slow-environment.mjs': `
import { appendFileSync } from 'node:fs';
export default { name: 'slow', viteEnvironment: 'ssr', async setup() {
  if (process.env.TMT_FIXTURE_LOG) appendFileSync(process.env.TMT_FIXTURE_LOG, JSON.stringify({ phase: 'environment', file: '', test: '' }) + '\\n');
  await new Promise(resolve => setTimeout(resolve, 500));
  return { teardown() {} };
} };
`,
      'src/subject.ts': functions.map((name, index) => `export const ${name} = (value: number) => value + ${index + 2};`).join('\n') + '\n',
      // Every edit survives in every file. This file is slower than each wide file, but its total work stays well below
      // the remaining wide files, so opening another instance cannot finish the suite sooner.
      'test/long.test.ts': `${note('long')}
import { expect, it } from 'vitest';
${callsAll}
it('takes a while', async () => { await wait(50); callAll(); expect(1).toBe(1); });
`,
    };
    for (let index = 0; index < wide; index++) files[`test/wide${index}.test.ts`] = `${note(`wide${index}`)}
import { expect, it } from 'vitest';
${callsAll}
it('checks nothing', () => { callAll(); expect(1).toBe(1); });
`;
    const { report, log } = await analyze(files, ['--concurrency', '2']);
    const environments = log.filter(({ phase }) => phase === 'environment').length;
    assert.equal(report.trials.workers, 1, JSON.stringify({ ...report.trials, environments }));
    assert.equal(report.trials.isolated, 0);
    assert.ok(report.mutants.length >= 16 && report.mutants.every(({ status }) => status === 'survived'), JSON.stringify(report.mutants));
    // Two workers of the baseline, one start per file, and a few for the first file and for files cut by a deadline.
    assert.ok(environments <= 2 + (wide + 1) + 8, `${environments} environments`);
  });
});
