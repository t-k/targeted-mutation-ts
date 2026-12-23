import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createPersistentSession } from '../src/node-persistent-session.mjs';

// A project in memory. `edits` says what each mutation does to a run; a lane keeps the state that a process would.
interface Edit { fails?: boolean; dirties?: boolean; breaks?: string; problem?: string; unhit?: boolean; controlBreaks?: boolean; controlDrifts?: boolean; controlChangesGlobals?: boolean; changesGlobals?: boolean | string; hiddenAfterFirst?: boolean }
interface Project { files?: string[]; edits?: Record<string, Edit>; sharesState?: boolean | string[]; checkBreaks?: string[]; rerunFails?: string[]; varying?: string[]; varyingIn?: string[]; exitListeners?: number | number[]; durationMs?: number; hitsPerRun?: number; heapUsed?: number; ownProcess?: string[]; changers?: string[]; cannotOpen?: boolean }

function setup({ files = ['a'], edits = {}, sharesState = false, checkBreaks = [], rerunFails = [], varying = [], varyingIn = files, exitListeners = 0, durationMs = 1, hitsPerRun = 1, heapUsed = 0, ownProcess = [], changers = [], cannotOpen = false }: Project, options = {}) {
  const log: string[] = [];
  const limits: Array<{ hitLimit?: number; timeoutMs: number }> = [];
  const [firstListeners, laterListeners] = [exitListeners, 0].flat();
  let opened = 0;
  let closed = 0;
  let recycled = 0;
  let runs = 0;
  const testOf = file => ({ id: JSON.stringify([file, 't', 0]), project: '', file, name: 't', status: 'passed', failures: [], timeout: false, testFile: file });
  const hits = Object.fromEntries(Object.keys(edits).map(id => [id, hitsPerRun]));
  const openLane = () => {
    if (cannotOpen) throw new Error('no process');
    const id = ++opened;
    let dirty = false;
    let ran = new Map<string, number>();
    let last: Edit = {};
    return {
      async run({ files: selected, active, shift, hitLimit }, timeoutMs) {
        await null;
        limits.push({ hitLimit, timeoutMs });
        log.push(`${id}:${selected.join('+')}:${active ?? 'clean'}${shift ? `~${shift}` : ''}`);
        const edit = active === undefined ? {} : edits[active] ?? {};
        const before = active === undefined ? last : {};
        last = edit;
        if (edit.breaks) return { broken: edit.breaks };
        if (before.controlBreaks) return { broken: 'timeout' };
        if (active === undefined && selected.some(file => checkBreaks.includes(file))) return { broken: 'worker-ended' };
        const reply: { files: unknown[]; activations: number; heapUsed: number } = { files: [], activations: active !== undefined && !edit.unhit ? 1 : 0, heapUsed };
        for (const file of selected) {
          const earlier = ran.get(file) ?? 0;
          ran.set(file, earlier + 1);
          runs++;
          const hidden = edit.hiddenAfterFirst && earlier > 0;
          const failed = dirty || (Boolean(edit.fails) && !hidden) || (earlier > 0 && rerunFails.includes(file));
          reply.files.push({
            file, failed, durationMs, problems: edit.problem ? [edit.problem] : [], exitListeners: earlier ? laterListeners : firstListeners, sharesState: Array.isArray(sharesState) ? sharesState.includes(file) : sharesState,
            changesGlobals: edit.changesGlobals === true || edit.changesGlobals === file || Boolean(before.controlChangesGlobals) || changers.includes(file),
            hits: Object.fromEntries(Object.entries(hits).map(([key, count]) => [key, varying.includes(key) && varyingIn.includes(file) ? count + runs : count + (before.controlDrifts && file === selected[0] ? 1 : 0)])),
            events: [{ type: 'test:start', file, name: 't', nesting: 0 }, failed
              ? { type: 'test:fail', file, name: 't', nesting: 0, line: 2, column: 1, testType: 'test', error: { message: 'no', failureType: 'testCodeFailure' } }
              : { type: 'test:pass', file, name: 't', nesting: 0, line: 2, column: 1, testType: 'test' }],
          });
          if (failed) break;
        }
        dirty ||= Boolean(edit.dirties);
        return reply;
      },
      recycle() { recycled++; ran = new Map(); dirty = false; },
      async close() { closed++; },
    };
  };
  const session = createPersistentSession({
    baseline: { tests: files.map(testOf) },
    observations: files.map(file => ({ file, childSpawned: ownProcess.includes(file), coverage: { static: hits, perTest: {} } })),
    openLane: openLane as never, timeoutMs: 1000, ...options,
  });
  return { session, log, limits, counts: () => ({ opened, closed, recycled }) };
}

const statusOf = answer => 'declined' in answer ? `declined: ${answer.declined}` : answer.status;

describe('persistent session', () => {
  it('checks once that the files can run again, and runs a control without the edit after each trial', async () => {
    const { session, log } = setup({ edits: { m1: { fails: true }, m2: {} } });
    assert.equal(statusOf(await session.trial({ files: ['a'], active: 'm1' })), 'killed');
    assert.equal(statusOf(await session.trial({ files: ['a'], active: 'm2', shift: -1 })), 'survived');
    assert.deepEqual(log, ['1:a:clean', '1:a:clean', '1:a:m1', '1:a:clean', '1:a:m2~-1', '1:a:clean']);
    assert.deepEqual(session.stats(), { workers: 1, inWorker: 2, declined: {} });
  });

  it('declines a trial whose control run fails and never uses that process again', async () => {
    const { session, log, counts } = setup({ edits: { m1: { dirties: true }, m2: {} } });
    assert.equal(statusOf(await session.trial({ files: ['a'], active: 'm1' })), 'declined: control-failed');
    assert.deepEqual(counts(), { opened: 1, closed: 1, recycled: 0 });
    assert.equal(statusOf(await session.trial({ files: ['a'], active: 'm2' })), 'survived');
    assert.deepEqual(log.slice(-2), ['2:a:m2', '2:a:clean']);
  });

  it('runs the control only for the files that the trial started', async () => {
    const { session, log } = setup({ files: ['a', 'b'], edits: { m1: { fails: true } } });
    const answer = await session.trial({ files: ['a', 'b'], active: 'm1' });
    assert.equal(statusOf(answer), 'killed');
    assert.deepEqual(log.slice(-2), ['1:a+b:m1', '1:a:clean']);
  });

  it('leaves files that do not pass twice in one process to processes of their own', async () => {
    const { session, log, counts } = setup({ files: ['a', 'b'], edits: { m1: {} }, rerunFails: ['a'] });
    assert.deepEqual(await session.trial({ files: ['a'], active: 'm1' }), { declined: 'cannot-run-again' });
    assert.deepEqual(counts(), { opened: 1, closed: 1, recycled: 0 });
    const answer = await session.trial({ files: ['a', 'b'], active: 'm1' });
    assert.equal(statusOf(answer), 'survived');
    assert.deepEqual(answer as object, { ...answer, rest: ['a'], restReason: 'cannot-run-again' });
    assert.equal(log.filter(entry => entry.includes(':a')).length, 2, 'the check is not repeated');
  });

  it('never runs a file that starts processes, and names it as what is left to run', async () => {
    const { session, log } = setup({ files: ['a', 'b'], edits: { m1: {} }, ownProcess: ['a'] });
    const answer = await session.trial({ files: ['a', 'b'], active: 'm1' });
    assert.deepEqual(answer as object, { ...answer, rest: ['a'], restReason: 'own-process' });
    assert.ok(log.every(entry => entry.startsWith('1:b:')));
    assert.deepEqual(await session.trial({ files: ['a'], active: 'm1' }), { declined: 'own-process' });
  });

  it('declines an edit whose switch is hit a different number of times in every run', async () => {
    const { session, log } = setup({ edits: { m1: {}, m2: {} }, varying: ['m1'] });
    assert.deepEqual(await session.trial({ files: ['a'], active: 'm1' }), { declined: 'hits-vary' });
    assert.equal(log.length, 2);
    assert.equal(statusOf(await session.trial({ files: ['a'], active: 'm2' })), 'survived');
  });

  it('declines a trial whose edit never ran in the process, whatever its tests did', async () => {
    const { session } = setup({ edits: { m1: { unhit: true }, m2: { unhit: true, fails: true } } });
    assert.deepEqual(await session.trial({ files: ['a'], active: 'm1' }), { declined: 'edit-not-reached' });
    assert.deepEqual(await session.trial({ files: ['a'], active: 'm2' }), { declined: 'edit-not-reached' });
  });

  it('confirms a survivor of files that share state in the first run of a new process', async () => {
    const { session, log, counts } = setup({ edits: { hidden: { fails: true, hiddenAfterFirst: true }, real: {}, killed: { fails: true } }, sharesState: true });
    assert.equal(statusOf(await session.trial({ files: ['a'], active: 'hidden' })), 'killed');
    assert.deepEqual(log.slice(2), ['1:a:hidden', '1:a:hidden', '1:a:clean'], 'the first process needs no control run');
    assert.equal(counts().recycled, 1);
    assert.equal(statusOf(await session.trial({ files: ['a'], active: 'real' })), 'survived');
    assert.equal(counts().recycled, 2);
    assert.equal(statusOf(await session.trial({ files: ['a'], active: 'killed' })), 'killed');
    assert.equal(counts().recycled, 2);
  });

  it('replaces a process that an edit broke, and blames no file for it', async () => {
    const edits = { b1: { breaks: 'timeout' }, b2: { problem: 'open-handles' }, b3: { breaks: 'worker-ended' }, ok: {} };
    const { session, counts } = setup({ edits });
    for (const active of ['b1', 'b2', 'b3', 'b1']) assert.match(statusOf(await session.trial({ files: ['a'], active })), /^declined/);
    assert.deepEqual(counts(), { opened: 4, closed: 4, recycled: 0 });
    assert.equal(statusOf(await session.trial({ files: ['a'], active: 'ok' })), 'survived');
    assert.deepEqual(session.stats().declined, { timeout: 2, 'open-handles': 1, 'worker-ended': 1 });
  });

  it('keeps files that change globals out of the shared processes', async () => {
    const { session, log, counts } = setup({ files: ['a', 'b'], edits: { m1: {} }, changers: ['a'] });
    assert.deepEqual(await session.trial({ files: ['a'], active: 'm1' }), { declined: 'changes-globals' });
    assert.deepEqual(counts(), { opened: 1, closed: 1, recycled: 0 });
    const answer = await session.trial({ files: ['a', 'b'], active: 'm1' });
    assert.deepEqual(answer as object, { ...answer, status: 'survived', rest: ['a'], restReason: 'changes-globals' });
    assert.equal(log.filter(entry => entry.includes(':a')).length, 1);
  });

  it('declines an edit that changes a global, whatever its tests did, and blames no file for it', async () => {
    const { session, counts } = setup({ edits: { s: { changesGlobals: true }, k: { changesGlobals: true, fails: true }, ok: {} } });
    for (const active of ['s', 'k', 's', 'k']) assert.deepEqual(await session.trial({ files: ['a'], active }), { declined: 'changes-globals' });
    assert.deepEqual(counts(), { opened: 4, closed: 4, recycled: 0 });
    assert.equal(statusOf(await session.trial({ files: ['a'], active: 'ok' })), 'survived');
  });

  it('takes a file out after three failed control runs in a row, and only that file', async () => {
    const { session, counts } = setup({ files: ['a', 'b'], edits: { d: { dirties: true }, ok: {} } });
    const trial = (active, files = ['a']) => session.trial({ files, active });
    for (const active of ['d', 'd']) await trial(active);
    assert.equal(statusOf(await trial('ok')), 'survived');
    for (const active of ['d', 'd']) await trial(active);
    assert.equal(statusOf(await trial('ok')), 'survived', 'an accepted answer starts the count again');
    for (const active of ['d', 'd', 'd']) assert.equal(statusOf(await trial(active)), 'declined: control-failed');
    const { opened } = counts();
    assert.deepEqual(await trial('ok'), { declined: 'too-many-failures' });
    assert.equal(counts().opened, opened);
    const answer = await trial('ok', ['a', 'b']);
    assert.equal(statusOf(answer), 'survived');
    assert.deepEqual(answer as object, { ...answer, rest: ['a'], restReason: 'too-many-failures' });
  });

  it('replaces the process after a number of trials and when its heap has grown', async () => {
    const many = setup({ edits: { m1: {} } }, { maxTrials: 2 });
    for (let i = 0; i < 5; i++) await many.session.trial({ files: ['a'], active: 'm1' });
    assert.deepEqual(many.counts(), { opened: 1, closed: 0, recycled: 2 });
    const large = setup({ edits: { m1: {} }, heapUsed: 100 }, { maxHeapBytes: 99 });
    await large.session.trial({ files: ['a'], active: 'm1' });
    assert.equal(large.counts().recycled, 1);
  });

  it('accepts the exit listeners that only the first run of a process adds', async () => {
    const { session } = setup({ edits: { m1: {} }, exitListeners: 1 }, { maxTrials: 1 });
    assert.equal(statusOf(await session.trial({ files: ['a'], active: 'm1' })), 'survived');
    assert.equal(statusOf(await session.trial({ files: ['a'], active: 'm1' })), 'survived');
  });

  it('shares one check of a file between trials that start together, and opens a process for each', async () => {
    const { session, log, counts } = setup({ edits: { m1: {}, m2: {} } });
    const answers = await Promise.all(['m1', 'm2'].map(active => session.trial({ files: ['a'], active })));
    assert.deepEqual(answers.map(statusOf), ['survived', 'survived']);
    assert.equal(counts().opened, 2);
    assert.equal(log.filter(entry => entry.endsWith('clean')).length, 4);
  });

  it('divides the checks of several files among trials that start together', async () => {
    const { session, log } = setup({ files: ['a', 'b', 'c'], edits: { m1: {}, m2: {} }, rerunFails: ['b'] });
    const answers = await Promise.all(['m1', 'm2'].map(active => session.trial({ files: ['a', 'b', 'c'], active })));
    assert.deepEqual(answers.map(answer => [statusOf(answer), (answer as { rest: string[] }).rest]), [['survived', ['b']], ['survived', ['b']]]);
    const checks = log.filter(entry => /^\d+:[abc]:clean$/.test(entry));
    assert.equal(checks.length, 6);
    assert.deepEqual(checks.slice(0, 2), ['1:a:clean', '2:b:clean']);
    assert.ok(log.some(entry => entry.endsWith(':a+c:m1')), 'the files keep their order');
  });

  it('gives up when no process can be started', async () => {
    const { session } = setup({ edits: { m1: {} }, cannotOpen: true });
    for (let i = 0; i < 3; i++) assert.equal(statusOf(await session.trial({ files: ['a'], active: 'm1' })), 'declined: worker-unavailable');
  });

  it('declines a trial when only one of its files changes a global or hits the switch differently every time', async () => {
    const changing = setup({ files: ['a', 'b'], edits: { m1: { changesGlobals: 'a' } } });
    assert.deepEqual(await changing.session.trial({ files: ['a', 'b'], active: 'm1' }), { declined: 'changes-globals' });
    const varying = setup({ files: ['a', 'b'], edits: { m1: {} }, varying: ['m1'], varyingIn: ['b'] });
    assert.deepEqual(await varying.session.trial({ files: ['a', 'b'], active: 'm1' }), { declined: 'hits-vary' });
    assert.equal(statusOf(await varying.session.trial({ files: ['a'], active: 'm1' })), 'survived');
  });

  it('names a file that starts processes first among the reasons for what is left', async () => {
    const { session } = setup({ files: ['a', 'b', 'c'], edits: { m1: {} }, rerunFails: ['a'], ownProcess: ['b'] });
    const answer = await session.trial({ files: ['a', 'b', 'c'], active: 'm1' });
    assert.deepEqual(answer as object, { ...answer, status: 'survived', rest: ['a', 'b'], restReason: 'own-process' });
  });

  it('stops trying to start processes after two failures', async () => {
    let attempts = 0;
    const { session } = setup({ edits: { m1: {} } }, { openLane: () => { attempts++; throw new Error('no process'); } });
    for (let i = 0; i < 4; i++) await session.trial({ files: ['a'], active: 'm1' });
    assert.equal(attempts, 2);
  });

  it('declines a trial whose control run ends the process, hits other switches or changes a global', async () => {
    for (const edit of [{ controlBreaks: true }, { controlDrifts: true }, { controlChangesGlobals: true }]) {
      const { session, counts } = setup({ files: ['a', 'b'], edits: { m1: edit } });
      for (let i = 0; i < 3; i++) assert.deepEqual(await session.trial({ files: ['a', 'b'], active: 'm1' }), { declined: 'control-failed' }, JSON.stringify(edit));
      assert.equal(counts().closed, 3);
      assert.notEqual(statusOf(await session.trial({ files: ['b'], active: 'm1' })), 'survived');
    }
  });

  it('keeps out a file that ends the process or adds exit listeners in every run of its check', async () => {
    for (const problem of [{ checkBreaks: ['a'] }, { exitListeners: [1, 1] }]) {
      const { session, counts } = setup({ edits: { m1: {} }, ...problem });
      assert.deepEqual(await session.trial({ files: ['a'], active: 'm1' }), { declined: 'cannot-run-again' });
      assert.equal(counts().closed, 1);
    }
  });

  it('confirms a survivor when only one of its files shares state', async () => {
    const { session, counts } = setup({ files: ['a', 'b'], edits: { m1: {} }, sharesState: ['b'] });
    assert.equal(statusOf(await session.trial({ files: ['a', 'b'], active: 'm1' })), 'survived');
    assert.equal(counts().recycled, 1);
    assert.equal(statusOf(await session.trial({ files: ['a'], active: 'm1' })), 'survived');
    assert.equal(counts().recycled, 1);
  });

  it('gives a trial time and hits in proportion to its files, within bounds', async () => {
    const limitsOf = async (project, options, files = ['a', 'b']) => {
      const { session, limits } = setup({ files: ['a', 'b'], edits: { m1: {} }, ...project }, options);
      await session.trial({ files, active: 'm1' });
      return limits.slice(-2);
    };
    assert.deepEqual(await limitsOf({}, { timeoutMs: 60_000 }), [{ hitLimit: 1_000, timeoutMs: 1_000 }, { hitLimit: undefined, timeoutMs: 60_000 }]);
    assert.equal((await limitsOf({ durationMs: 400 }, { timeoutMs: 60_000 }))[0].timeoutMs, 4_000);
    assert.equal((await limitsOf({ durationMs: 400 }, { timeoutMs: 3_000 }))[0].timeoutMs, 3_000);
    assert.equal((await limitsOf({ hitsPerRun: 30 }, {}))[0].hitLimit, 6_000);
  });

  it('declines a trial that was waiting for its checks when the session closed', async () => {
    const { session, log, counts } = setup({ files: ['a', 'b'], edits: { m1: {} } });
    const waiting = session.trial({ files: ['a', 'b'], active: 'm1' });
    await session.close();
    assert.deepEqual(await waiting, { declined: 'closed' });
    assert.equal(counts().opened, counts().closed);
    assert.ok(log.every(entry => entry.endsWith('clean')));
  });

  it('closes every process, also the one in use, and declines what comes later', async () => {
    const { session, counts } = setup({ edits: { m1: {}, m2: {} } });
    await Promise.all(['m1', 'm2'].map(active => session.trial({ files: ['a'], active })));
    const running = session.trial({ files: ['a'], active: 'm1' });
    await session.close();
    await running;
    assert.equal(counts().closed, 2);
    assert.deepEqual(await session.trial({ files: ['a'], active: 'm1' }), { declined: 'closed' });
  });
});
