import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

function parseCheckpointLines(path) {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, 'utf8');
  return raw.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function createWarmAndIsolatedFixture(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'test'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    name: 'vitest-live-checkpoint-fixture',
    type: 'module',
    dependencies: { vitest: '*' },
  }));
  writeFileSync(join(root, 'vitest.config.ts'), `
import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    testTimeout: 15000,
  },
});
`);
  // 1. `polluteOnFlip` (line 2): when `flag` is mutated to `false`, sets `globalThis.__tmtPolluted = true`
  //    so the in-worker post-trial control run fails (`control-differs`), routing this mutant to isolated fallback.
  //    Placing it before `warmAdd` also ensures it is first in `freshQueue` during `--verify-trials` testing.
  // 2. `warmAdd` (line 10): pure arithmetic, cleanly killed in-worker (warm settled).
  writeFileSync(join(root, 'src/subject.ts'), [
    'export async function polluteOnFlip(flag: boolean): Promise<string> {',
    '  if (flag) {',
    '    return (globalThis as Record<string, unknown>).__tmtPolluted ? "polluted" : "ok";',
    '  }',
    '  (globalThis as Record<string, unknown>).__tmtPolluted = true;',
    '  const delay = Number(process.env.TMT_FIXTURE_DELAY_MS ?? 0);',
    '  if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));',
    '  return "flipped";',
    '}',
    '',
    'export function warmAdd(n: number): number {',
    '  return n + 1;',
    '}',
  ].join('\n') + '\n');

  writeFileSync(join(root, 'test/subject.test.ts'), [
    'import { expect, it } from "vitest";',
    'import { polluteOnFlip, warmAdd } from "../src/subject.ts";',
    '',
    'it("keeps polluteOnFlip clean", async () => {',
    '  expect(await polluteOnFlip(true)).toBe("ok");',
    '});',
    '',
    'it("kills warmAdd mutation in worker", () => {',
    '  expect(warmAdd(2)).toBe(3);',
    '});',
  ].join('\n') + '\n');
  return root;
}

test('Vitest live checkpoint persists settled warm kills before isolated fallback, survives SIGINT, and resumes by reusing warm kills', async () => {
  const root = createWarmAndIsolatedFixture('tmt-vitest-live-ckpt-');
  const ckptPath = join(root, 'live-ckpt.jsonl');
  try {
    // 1. Start CLI with --progress and --checkpoint; inspect checkpoint at isolated progress event, then send SIGINT.
    const interrupted: any = await new Promise((resolveRun, rejectRun) => {
      const child = spawn(process.execPath, [
        'bin/tmt.mjs', 'analyze', root, 'src/subject.ts',
        '--mutators', 'full',
        '--lines', 'src/subject.ts:2-2',
        '--lines', 'src/subject.ts:12-12',
        '--timeout', '15',
        '--baseline-timeout', '15',
        '--progress',
        '--checkpoint', ckptPath,
        '--format', 'json',
      ], {
        env: { ...process.env, TMT_FIXTURE_DELAY_MS: '4000' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let inspectedAtIsolated = null;
      let sentSigint = false;
      const killGuard = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        rejectRun(new Error(`Timed out waiting for isolated fallback progress.\nstderr:\n${stderr}\nstdout:\n${stdout}`));
      }, 60_000);

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        stderr += chunk;
        if (!sentSigint && /isolated fallback/i.test(stderr)) {
          sentSigint = true;
          inspectedAtIsolated = parseCheckpointLines(ckptPath);
          child.kill('SIGINT');
        }
      });

      child.once('error', err => {
        clearTimeout(killGuard);
        rejectRun(err);
      });
      child.once('close', (code, signal) => {
        clearTimeout(killGuard);
        resolveRun({ code, signal, stdout, stderr, inspectedAtIsolated });
      });
    });

    assert.ok(interrupted.inspectedAtIsolated, `expected isolated fallback progress event.\nstderr:\n${interrupted.stderr}`);
    const warmOutcomes = interrupted.inspectedAtIsolated.filter(
      e => e.event === 'outcome' && e.outcome?.status === 'killed' && e.key.includes('src/subject.ts:'),
    );
    assert.ok(
      warmOutcomes.length >= 1,
      `expected settled warm kill in live checkpoint at isolated fallback event, got:\n${JSON.stringify(interrupted.inspectedAtIsolated, null, 2)}`,
    );

    // Checkpoint must remain parseable after SIGINT.
    const postInterruptEntries = parseCheckpointLines(ckptPath);
    assert.ok(postInterruptEntries.some(e => e.event === 'format'));
    assert.ok(postInterruptEntries.some(e => e.event === 'campaign_started'));
    assert.ok(postInterruptEntries.some(e => e.event === 'outcome' && e.outcome?.status === 'killed'));

    // 2. Resume with the same checkpoint (fast delay now) and assert reuse of the warm kill + evaluation of the interrupted trial.
    const resumeRes = spawnSync(process.execPath, [
      'bin/tmt.mjs', 'analyze', root, 'src/subject.ts',
      '--mutators', 'full',
      '--lines', 'src/subject.ts:2-2',
      '--lines', 'src/subject.ts:12-12',
      '--timeout', '15',
      '--baseline-timeout', '15',
      '--checkpoint', ckptPath,
      '--format', 'json',
    ], {
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, TMT_FIXTURE_DELAY_MS: '50' },
    });

    assert.equal(resumeRes.status, 2, `expected exit 2 on resume, got ${resumeRes.status}\nstderr:\n${resumeRes.stderr}`);
    const resumed = JSON.parse(resumeRes.stdout);
    assert.equal(resumed.evaluation, 'evaluated');
    assert.equal(resumed.checkpoint?.resumed, true);
    assert.ok(resumed.checkpoint?.reused >= warmOutcomes.length, `expected reused >= ${warmOutcomes.length}, got ${JSON.stringify(resumed.checkpoint)}`);
    assert.ok(resumed.checkpoint?.recorded >= 1, `expected interrupted isolated trial to be evaluated and recorded on resume, got ${JSON.stringify(resumed.checkpoint)}`);
    assert.ok(resumed.mutants.some(m => m.location.line === 2 && m.status === 'killed'));
    assert.ok(resumed.mutants.some(m => m.location.line === 12 && m.status === 'killed'));
    assert.equal(resumed.mutants.filter(m => m.status === 'unevaluated').length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Vitest live checkpoint respects --verify-trials so sampled warm verdicts remain pending until fresh verification completes', async () => {
  const root = createWarmAndIsolatedFixture('tmt-vitest-live-ckpt-verify-');
  const ckptPath = join(root, 'verify-ckpt.jsonl');
  try {
    // Request --verify-trials 10 so every warm settled verdict is sampled for fresh verification.
    const interrupted: any = await new Promise((resolveRun, rejectRun) => {
      const child = spawn(process.execPath, [
        'bin/tmt.mjs', 'analyze', root, 'src/subject.ts',
        '--mutators', 'full',
        '--lines', 'src/subject.ts:2-2',
        '--lines', 'src/subject.ts:12-12',
        '--concurrency', '1',
        '--verify-trials', '10',
        '--timeout', '15',
        '--baseline-timeout', '15',
        '--progress',
        '--checkpoint', ckptPath,
        '--format', 'json',
      ], {
        env: { ...process.env, TMT_FIXTURE_DELAY_MS: '3000' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stderr = '';
      let inspectedAtIsolated = null;
      let sentSigint = false;
      const killGuard = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        rejectRun(new Error(`Timed out waiting for isolated fallback progress.\nstderr:\n${stderr}`));
      }, 60_000);

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', chunk => {
        stderr += chunk;
        if (!sentSigint && /isolated fallback/i.test(stderr)) {
          sentSigint = true;
          inspectedAtIsolated = parseCheckpointLines(ckptPath);
          child.kill('SIGINT');
        }
      });

      child.once('error', err => {
        clearTimeout(killGuard);
        rejectRun(err);
      });
      child.once('close', (code, signal) => {
        clearTimeout(killGuard);
        resolveRun({ code, signal, stderr, inspectedAtIsolated });
      });
    });

    assert.ok(interrupted.inspectedAtIsolated, `expected isolated fallback progress event.\nstderr:\n${interrupted.stderr}`);
    const warmAddOutcomes = interrupted.inspectedAtIsolated.filter(
      e => e.event === 'outcome' && e.key.includes('ArithmeticOperator'),
    );
    assert.equal(
      warmAddOutcomes.length,
      0,
      `sampled warm verdict must stay pending before fresh trial finishes, got: ${JSON.stringify(warmAddOutcomes)}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Vitest live checkpoint supports uninterrupted completion and fresh timeout recovery followed by another eligible trial', () => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-vitest-live-ckpt-complete-'));
  const ckptPath = join(root, 'complete-ckpt.jsonl');
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'test'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      name: 'vitest-live-ckpt-complete',
      type: 'module',
      dependencies: { vitest: '*' },
    }));
    writeFileSync(join(root, 'vitest.config.ts'), `
import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    testTimeout: 15000,
  },
});
`);
    writeFileSync(join(root, 'src/subject.ts'), [
      'export async function hangOnMutate(): Promise<string> {',
      '  if (true) {',
      '    return "fast";',
      '  }',
      '  await new Promise(() => {});',
      '  return "never";',
      '}',
      '',
      'export function addTwo(n: number): number {',
      '  return n + 2;',
      '}',
    ].join('\n') + '\n');

    writeFileSync(join(root, 'test/subject.test.ts'), [
      'import { expect, it } from "vitest";',
      'import { addTwo, hangOnMutate } from "../src/subject.ts";',
      '',
      'it("returns fast", async () => {',
      '  expect(await hangOnMutate()).toBe("fast");',
      '});',
      '',
      'it("adds two", () => {',
      '  expect(addTwo(3)).toBe(5);',
      '});',
    ].join('\n') + '\n');

    const res = spawnSync(process.execPath, [
      'bin/tmt.mjs', 'analyze', root, 'src/subject.ts',
      '--mutators', 'full',
      '--isolated-trials',
      '--timeout', '2',
      '--baseline-timeout', '15',
      '--checkpoint', ckptPath,
      '--format', 'json',
    ], { encoding: 'utf8', timeout: 120_000 });

    assert.equal(res.status, 2, `expected exit 2, got ${res.status}\nstderr:\n${res.stderr}`);
    const report = JSON.parse(res.stdout);
    assert.equal(report.evaluation, 'evaluated');
    assert.ok(report.mutants.some(m => m.status === 'timeout'));
    assert.ok(report.mutants.some(m => m.location.line === 10 && m.status === 'killed'));
    assert.equal(report.mutants.filter(m => m.status === 'unevaluated').length, 0);

    const entries = parseCheckpointLines(ckptPath);
    assert.ok(entries.some(e => e.event === 'campaign_completed'));
    const outcomeKeys = entries.filter(e => e.event === 'outcome').map(e => e.key);
    assert.equal(outcomeKeys.length, new Set(outcomeKeys).size, 'checkpoint must not contain duplicate outcome keys');

    // Resuming with a different --verify-trials value must invalidate the unverified checkpoint context.
    const verifyRes = spawnSync(process.execPath, [
      'bin/tmt.mjs', 'analyze', root, 'src/subject.ts',
      '--mutators', 'full',
      '--isolated-trials',
      '--verify-trials', '2',
      '--timeout', '2',
      '--baseline-timeout', '15',
      '--checkpoint', ckptPath,
      '--format', 'json',
    ], { encoding: 'utf8', timeout: 120_000 });
    assert.equal(verifyRes.status, 2, verifyRes.stderr);
    const verifiedReport = JSON.parse(verifyRes.stdout);
    assert.equal(verifiedReport.checkpoint?.resumed, false);
    assert.equal(verifiedReport.checkpoint?.reused, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const interruptRows = readFileSync(new URL('../verification/pict/vitest-interrupt.tsv', import.meta.url), 'utf8').trim().split(/\r?\n/).slice(1);
for (const row of interruptRows) {
  const [mode, signal, batch, hold] = row.split('\t');
  test(`Vitest resumes inside a warm chunk (${mode}, ${signal}, batch ${batch}, ${hold})`, { skip: process.platform === 'win32' }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'tmt-warm-interrupt-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const root = join(dir, 'project');
    mkdirSync(root);
    const checkpoint = join(dir, 'checkpoint.jsonl');
    const trace = join(dir, 'trials');
    writeFileSync(join(root, 'package.json'), '{"type":"module","dependencies":{"vitest":"*"}}');
    if (mode === 'globalSetup') {
      writeFileSync(join(root, 'vitest.config.mjs'), 'export default { test: { globalSetup: "./setup.mjs" } };');
      writeFileSync(join(root, 'setup.mjs'), 'export default function setup() {}');
    }
    writeFileSync(join(root, 'subject.mjs'), Array.from({ length: 4 }, (_, i) => `export const f${i} = n => n + 1;`).join('\n'));
    writeFileSync(join(root, 'subject.test.mjs'), `
      import { appendFileSync, existsSync, readFileSync } from 'node:fs';
      import { it, expect } from 'vitest';
      import * as subject from './subject.mjs';
      const path = process.env.TMT_TRACE;
      async function pause() {
        appendFileSync(path + '.pending', JSON.stringify(plans.map(plan => plan.id)));
        appendFileSync(path + '.waiting', 'ready');
        for (let i = 0; i < 1500; i++) {
          // Vitest runs this worker in a thread of the supervised session.
          if (existsSync(path + '.kill')) process.kill(process.pid, 'SIGKILL');
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      }
      const session = globalThis[Symbol.for('targeted-mutation-ts/session')];
      const trial = globalThis[Symbol.for('targeted-mutation-ts/trial')];
      const plans = Object.values(session?.plans ?? {}).flat();
      const held = plans.some(plan => plan.id === process.env.TMT_HOLD_ID);
      if (process.env.TMT_HOLD === 'collection' && session?.phase === 'trials' && !trial && held) {
        await pause();
        throw new Error('late file error');
      }
      it('checks alternate results', async () => {
        const id = globalThis.__stryker__?.activeMutant;
        if (id !== undefined) {
          appendFileSync(path, id + '\\n');
          if (process.env.TMT_HOLD && id === plans[0]?.id && held) {
            appendFileSync(path + '.saved', readFileSync(process.env.TMT_SAVED));
            if (process.env.TMT_HOLD === 'trial') await pause();
          }
        }
        const results = Object.values(subject).map(fn => fn(3));
        for (let i = 0; i < results.length; i += 2) expect(results[i]).toBe(4);
      });
    `);
    const args = ['bin/tmt.mjs', 'analyze', root, 'subject.mjs', '--mutators', 'targeted', '--format', 'json',
      '--concurrency', mode === 'serial' ? '1' : '2', ...(mode === 'workerEnv' ? ['--worker-env', 'EXAMPLE=1'] : [])];
    const saved = ['--checkpoint', checkpoint];
    const env = { ...process.env, TMT_TRACE: trace, TMT_CONTROL_BATCH: batch };
    const trials = () => existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n') : [];
    const finish = (options: string[]) => {
      writeFileSync(trace, '');
      const run = spawnSync(process.execPath, [...args, ...options], { env, encoding: 'utf8', timeout: 60_000 });
      assert.equal(run.status, 2, run.stderr);
      const report = JSON.parse(run.stdout);
      assert.equal(report.evaluation, 'evaluated');
      return report;
    };
    // Hold the chunk containing the last planned edit. Parallel lanes can start
    // in either order and their chunks need not have equal lengths.
    const full = finish([]);
    const ids: string[] = full.mutants.map(m => m.id);
    assert.deepEqual(trials().sort(), [...ids].sort());
    writeFileSync(trace, '');
    const child = spawn(process.execPath, [...args, ...saved, '--progress'], {
      env: { ...env, TMT_HOLD: hold, TMT_HOLD_ID: ids.at(-1), TMT_SAVED: checkpoint }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    const closed = new Promise<number | null>(done => child.once('close', done));
    try {
      // Hold the next trial or the outer collection after all its controls passed.
      const deadline = Date.now() + 60_000;
      while (child.exitCode === null && !existsSync(trace + '.waiting') && Date.now() < deadline) await new Promise(done => setTimeout(done, 40));
      assert.ok(existsSync(trace + '.waiting'), stderr);
      const outcomes = () => parseCheckpointLines(checkpoint).filter(entry => entry.event === 'outcome');
      const pending: string[] = JSON.parse(readFileSync(trace + '.pending', 'utf8'));
      const expected = ids.length - pending.length;
      assert.ok(expected > 0 && pending.length > 0);
      if (mode === 'parallel') {
        while (child.exitCode === null && outcomes().length < expected && Date.now() < deadline) await new Promise(done => setTimeout(done, 40));
      } else assert.equal(expected, 4);
      assert.deepEqual(trials().filter(id => pending.includes(id)), hold === 'trial' ? [pending[0]] : pending);
      const before = outcomes();
      if (signal === 'SIGKILL') writeFileSync(trace + '.kill', '');
      else child.kill(signal as NodeJS.Signals);
      assert.equal(await closed, signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 3, stderr);
      assert.equal(before.length, expected, stderr);
      if (mode !== 'parallel') assert.deepEqual(parseCheckpointLines(trace + '.saved').filter(entry => entry.event === 'outcome'), before);
      const partial = JSON.parse(stdout);
      assert.deepEqual(partial.mutants.filter(m => m.status === 'unevaluated').map(m => m.id).sort(), pending.sort());
      assert.equal(partial.mutants.filter(m => ['killed', 'survived'].includes(m.status)).length, expected, stdout);
      assert.deepEqual(outcomes(), before);
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
      await closed;
    }
    const pending = JSON.parse(readFileSync(trace + '.pending', 'utf8'));
    const accepted = ids.filter(id => !pending.includes(id));
    const resumed = finish(saved);
    assert.equal(resumed.checkpoint.applied, accepted.length);
    const remaining = trials();
    assert.deepEqual([...remaining].sort(), pending.sort());
    for (const id of accepted) assert.ok(!remaining.includes(id), `reran ${id}`);
    assert.deepEqual([...accepted, ...remaining].sort(), [...ids].sort());
    const verdicts = report => report.mutants.map(({ id, status, tests }) => ({ id, status, tests }));
    assert.deepEqual(verdicts(resumed), verdicts(full));
    assert.deepEqual(resumed.diagnostics, full.diagnostics);
  });
}

test('a late Vitest rejection removes the old verdict from the report and keeps the retry', async t => {
  const { SessionProgress } = await import('../src/progress-log.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'tmt-rejected-round-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'session.jsonl');
  const progress = new SessionProgress(path);
  const first = { id: 'ok', status: 'killed', durationMs: 1 };
  const rejected = { id: 'retry', status: 'survived', durationMs: 2 };
  const rows = values => values.map(value => JSON.stringify(value) + '\n').join('');
  const untimed = { id: 'unused', status: 'unreached' };
  writeFileSync(path, rows([first, untimed, rejected]));
  progress.poll();
  const withdrawn = [{ extra: 0, status: 'killed' }, { retract: 'extra:0' }, { retract: 'retry' }];
  writeFileSync(path, rows(withdrawn), { flag: 'a' });
  assert.deepEqual(progress.poll(), withdrawn);
  assert.equal(progress.recorded, 2);
  assert.deepEqual(progress.lastTrial, first);
  const retry = { ...rejected, status: 'killed' };
  writeFileSync(path, rows([retry]), { flag: 'a' });
  progress.poll();
  assert.deepEqual(progress.events.filter(event => event.status), [first, untimed, retry]);
});

test('a file error after the controls keeps only fresh answers on resume', t => {
  const root = mkdtempSync(join(tmpdir(), 'tmt-rejected-file-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), '{"type":"module","dependencies":{"vitest":"*"}}');
  writeFileSync(join(root, 'subject.mjs'), 'export const add = n => n + 1;');
  writeFileSync(join(root, 'subject.test.mjs'), `
    import { it, expect } from 'vitest';
    import { add } from './subject.mjs';
    const session = globalThis[Symbol.for('targeted-mutation-ts/session')];
    const trial = globalThis[Symbol.for('targeted-mutation-ts/trial')];
    if (session?.phase === 'trials' && !trial) throw new Error('outer collection failed');
    it('checks the result', () => expect(add(1)).toBe(2));
  `);
  const checkpoint = join(root, 'answers.jsonl');
  const run = () => {
    const result = spawnSync(process.execPath, ['bin/tmt.mjs', 'analyze', root, 'subject.mjs', '--mutators', 'targeted',
      '--concurrency', '1', '--checkpoint', checkpoint, '--format', 'json'], { encoding: 'utf8', timeout: 60_000 });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const first = run();
  assert.ok(first.trials.isolated > 0);
  assert.equal(first.checkpoint.recorded, first.trials.isolated);
  assert.equal(parseCheckpointLines(checkpoint).filter(row => row.event === 'outcome_retracted').length, 0);
  assert.equal(parseCheckpointLines(checkpoint).filter(row => row.event === 'outcome').length, first.trials.isolated);
  const resumed = run();
  assert.equal(resumed.checkpoint.applied, first.trials.isolated);
  assert.ok(resumed.mutants.every(mutant => mutant.status === 'killed' && mutant.fallback === 'not-answered'));
});

test('bulk retractions preserve order, duplicate ids and the latest retained timed trial', async t => {
  const { SessionProgress } = await import('../src/progress-log.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'tmt-progress-bulk-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'events');
  const progress = new SessionProgress(path);
  const records = Array.from({ length: 12000 }, (_, i) => ({ id: String(i), status: 'killed', durationMs: i }));
  const last = { id: '0', status: 'survived', durationMs: 12000 };
  const write = events => writeFileSync(path, events.map(e => JSON.stringify(e) + '\n').join(''), { flag: 'a' });
  write([...records, last]);
  progress.poll();
  assert.deepEqual(progress.lastTrial, last);
  write(records.map(({ id }) => ({ retract: id })));
  progress.poll();
  assert.equal(progress.recorded, 1);
  assert.deepEqual(progress.events, [records[0]]);
  assert.deepEqual(progress.lastTrial, records[0]);
});

test('retractions agree with an ordered reference after every poll', async t => {
  const { SessionProgress } = await import('../src/progress-log.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'tmt-progress-seeded-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'events');
  const progress = new SessionProgress(path);
  const retained: Array<{ id?: string; extra?: number; durationMs?: number; status: string }> = [];
  let seed = 725;
  for (let i = 0; i < 256; i++) {
    seed = seed * 48271 % 2147483647;
    const id = seed % 4;
    const key = id === 0 ? 'extra:0' : String(id);
    const event = seed % 7 < 4 ? { retract: key } : {
      ...(id === 0 ? { extra: 0 } : { id: key }), status: 'killed', ...(seed % 3 ? { durationMs: i } : {}),
    };
    if ('status' in event) retained.push(event);
    else {
      const index = retained.findLastIndex(row => (row.id ?? 'extra:0') === key);
      if (index >= 0) retained.splice(index, 1);
    }
    writeFileSync(path, JSON.stringify(event) + '\n', { flag: 'a' });
    assert.deepEqual(progress.poll(), [event]);
    assert.deepEqual(progress.events, retained);
    assert.equal(progress.recorded, retained.length);
    assert.deepEqual(progress.lastTrial, retained.findLast(row => row.durationMs !== undefined));
  }
});
