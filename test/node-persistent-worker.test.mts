import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { openPersistentLane } from '../src/node-persistent-process.mjs';

const root = mkdtempSync(join(tmpdir(), 'tmt-persistent-'));
const copies = mkdtempSync(join(tmpdir(), 'tmt-copies-'));
after(() => { for (const dir of [root, copies]) rmSync(dir, { recursive: true, force: true }); });
const write = (path, text) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const esm = (body, imports = '') => `import { test, describe, it, beforeEach, mock } from 'node:test';\nimport assert from 'node:assert/strict';\n${imports}\n${body}\n`;

// The switch of a source file, written by hand: `edited` is what mutation `m` makes of it.
const ns = 'globalThis.__stryker__';
const hit = `(${ns}.mutantCoverage.static.m = (${ns}.mutantCoverage.static.m ?? 0) + 1)`;
const count = `(() => { if (++${ns}.hitCount > ${ns}.hitLimit) throw new Error('limit'); })()`;
const switched = (edited, original) => `(${ns}.activeMutant === 'm' ? (${count}, ${edited}) : (${hit}, ${original}))`;

write('package.json', '{"type":"module"}');
write('src/limit.js', `export const limit = ${switched(2, 1)};\nexport const size = n => ${switched('n + 1', 'n')};\n`);
write('src/limit.cjs', `exports.limit = ${switched(2, 1)};\n`);
write('src/helper.ts', `export const limit: number = ${switched(2, 1)};\n`);
write('test/esm.test.js', esm("test('limit', () => assert.equal(limit, 1));", "import { limit } from '../src/limit.js';"));
write('test/cjs.test.cjs', "const { test } = require('node:test');\nconst assert = require('node:assert');\nconst { limit } = require('../src/limit.cjs');\ntest('limit', () => assert.equal(limit, 1));\n");
write('test/mixed.test.js', esm("test('limit', () => assert.equal(lib.limit, 1));", "import lib from '../src/limit.cjs';"));
write('test/types.test.ts', esm("const one: number = 1;\ntest('limit', () => assert.equal(limit, one));", "import { limit } from '../src/helper.ts';"));
write('test/unawaited.test.js', esm(`test('first', async () => { await new Promise(done => setTimeout(done, 20)); });
describe('group', () => { it('inner', async () => { await new Promise(done => setTimeout(done, 20)); assert.equal(limit, 1); }); });
test('last', async () => { await new Promise(done => setTimeout(done, 20)); assert.equal(limit, 1); });`, "import { limit } from '../src/limit.js';"));
write('test/late.test.js', esm("test('starts a timer', () => { setTimeout(() => assert.equal(limit, 1), 60); });", "import { limit } from '../src/limit.js';"));
write('test/state.test.js', esm(`test('changes the process', () => {
  assert.equal(process.env.TMT_TEST_VALUE, undefined);
  process.env.TMT_TEST_VALUE = '1';
  process.chdir('src');
  mock.method(Math, 'max', () => 0);
  assert.equal(Math.max(1, 2), 0);
});
test.skip('skipped');
test('is at home', () => assert.match(process.argv[1], /state\\.test\\.js$/));`));
write('test/check.test.js', esm("test('nothing is left', () => { assert.equal(Math.max(1, 2), 2); assert.equal(process.cwd().endsWith('src'), false); });"));
write('test/loop.test.js', esm("test('ends', () => { for (let i = 0; i < size(1);) { if (size(1) === 1) break; } });", "import { size } from '../src/limit.js';"));
write('node_modules/shared/package.json', '{"name":"shared","main":"index.js"}');
write('node_modules/shared/index.js', 'module.exports = {};');
write('test/package.test.js', esm("test('uses it', () => { assert.ok(shared); });", "import shared from 'shared';"));
write('test/global.test.js', esm("test('adds one', () => { globalThis.tmtAdded = 1; });"));
write('test/replaced.test.js', esm("test('replaces one', () => { globalThis.structuredClone = value => value; });"));
write('test/prototype.test.js', esm("test('extends arrays', () => { Array.prototype.tmtAdded = 1; });"));
// Node puts these in place of a getter when they are first used.
write('test/lazy.test.js', esm("test('uses what Node loads late', () => { assert.ok([WebSocket, Blob, BroadcastChannel, CompressionStream, crypto.subtle].every(Boolean)); structuredClone(new Date()); 'a'.replace(/a/, 'b'); });"));
write('test/unloaded.test.js', esm("test('replaces one that Node loads late', () => { globalThis.DecompressionStream = class {}; });"));
const problems = {
  exits: "test('exits', () => process.exit(0));",
  port: "import net from 'node:net';\ntest('listens', async () => { const server = net.createServer(); await new Promise(done => server.listen(0, done)); await new Promise(done => server.close(done)); });",
  child: "import { spawnSync } from 'node:child_process';\ntest('starts', () => { spawnSync(process.execPath, ['-v']); });",
  listener: "test('checks at the end', () => { process.on('exit', () => {}); });",
  interval: "test('leaves an interval', () => { setInterval(() => {}, 1000); });",
  rejects: "test('loses a rejection', () => { Promise.reject(new Error('lost')); });",
  missing: "import './nowhere.js';\ntest('never runs', () => {});",
  code: "test('fails the process', () => { process.exitCode = 3; });",
};
for (const [name, body] of Object.entries(problems)) write(`test/${name}.test.js`, esm(body));

const open = () => openPersistentLane(root, [], {});
const only = reply => {
  assert.ok(!('broken' in reply), JSON.stringify(reply));
  assert.equal(reply.files.length, 1);
  return reply.files[0];
};
const outcomes = run => run.events.filter(event => event.type !== 'test:start').map(({ type, name, nesting }) => `${type.slice(5)} ${nesting} ${name}`);

describe('persistent worker', { concurrency: 4 }, () => {
  for (const file of ['test/esm.test.js', 'test/cjs.test.cjs', 'test/mixed.test.js', 'test/types.test.ts']) {
    it(`loads the project again for each run and switches the edit off afterwards: ${file}`, async () => {
      const lane = open();
      try {
        for (const [active, expected] of [[undefined, 'pass'], ['m', 'fail'], [undefined, 'pass'], ['m', 'fail'], [undefined, 'pass']]) {
          const reply = await lane.run({ files: [file], ...(active ? { active, hitLimit: 100 } : {}) }, 10_000) as never as { activations: number };
          const run = only(reply);
          assert.deepEqual(outcomes(run), [`${expected} 0 limit`]);
          assert.deepEqual(run.problems, []);
          assert.equal(run.events[0].file, file);
          if (active) assert.ok(reply.activations > 0);
          else assert.ok(run.hits.m > 0);
        }
      } finally {
        await lane.close();
      }
    });
  }

  it('waits for tests that nothing awaited', async () => {
    const lane = open();
    try {
      assert.deepEqual(outcomes(only(await lane.run({ files: ['test/unawaited.test.js'] }, 10_000))), ['pass 0 first', 'pass 1 inner', 'pass 0 group', 'pass 0 last']);
      assert.deepEqual(outcomes(only(await lane.run({ files: ['test/unawaited.test.js'], active: 'm', hitLimit: 100 }, 10_000))), ['pass 0 first', 'fail 1 inner', 'fail 0 group', 'fail 0 last']);
    } finally {
      await lane.close();
    }
  });

  it('reports an error that comes after the last test, with the edit still on', async () => {
    const lane = open();
    try {
      assert.deepEqual(only(await lane.run({ files: ['test/late.test.js'] }, 10_000)).problems, []);
      assert.deepEqual(only(await lane.run({ files: ['test/late.test.js'], active: 'm', hitLimit: 100 }, 10_000)).problems, ['late-error', 'exit-code']);
    } finally {
      await lane.close();
    }
  });

  it('puts the environment, the directory and mocks back after each file', async () => {
    const lane = open();
    try {
      for (let i = 0; i < 2; i++) {
        const reply = await lane.run({ files: ['test/state.test.js', 'test/check.test.js'] }, 10_000);
        assert.ok(!('broken' in reply));
        assert.deepEqual(reply.files.map(file => [file.failed, file.problems]), [[false, []], [false, []]], JSON.stringify(reply));
      }
    } finally {
      await lane.close();
    }
  });

  it('notices a shared package, and a changed global or built-in object', async () => {
    const lane = open();
    try {
      const run = async file => only(await lane.run({ files: [file] }, 10_000));
      for (const file of ['test/types.test.ts', 'test/lazy.test.js', 'test/state.test.js']) {
        const { sharesState, changesGlobals } = await run(file);
        assert.deepEqual({ sharesState, changesGlobals }, { sharesState: false, changesGlobals: false }, file);
      }
      // The package is loaded once, and every later run uses it as well.
      for (let i = 0; i < 2; i++) assert.equal((await run('test/package.test.js')).sharesState, true);
      for (const file of ['test/global.test.js', 'test/replaced.test.js', 'test/unloaded.test.js', 'test/prototype.test.js']) assert.equal((await run(file)).changesGlobals, true, file);
    } finally {
      await lane.close();
    }
  });

  it('stops after the first file that fails', async () => {
    const lane = open();
    try {
      const reply = await lane.run({ files: ['test/esm.test.js', 'test/check.test.js'], active: 'm', hitLimit: 100 }, 10_000);
      assert.ok(!('broken' in reply));
      assert.deepEqual(reply.files.map(file => file.file), ['test/esm.test.js']);
    } finally {
      await lane.close();
    }
  });

  it('ends an edited loop at its hit limit, and without one at the time limit', async () => {
    const limited = open();
    const endless = open();
    try {
      const [atHits, atTime] = await Promise.all([
        limited.run({ files: ['test/loop.test.js'], active: 'm', hitLimit: 100 }, 10_000),
        endless.run({ files: ['test/loop.test.js'], active: 'm', hitLimit: Number.MAX_SAFE_INTEGER }, 1_500),
      ]);
      assert.deepEqual(only(atHits).problems, ['hit-limit']);
      assert.deepEqual(atTime, { broken: 'timeout' });
      assert.deepEqual(await endless.run({ files: ['test/check.test.js'] }, 10_000), { broken: 'worker-ended' });
      endless.recycle();
      assert.equal(only(await endless.run({ files: ['test/check.test.js'] }, 10_000)).failed, false);
    } finally {
      await Promise.all([limited.close(), endless.close()]);
    }
  });

  for (const [name, expected] of Object.entries({
    port: ['port'], child: ['child-process'], interval: ['open-handles'], rejects: ['late-error'], missing: ['load-error'], code: ['exit-code'],
  })) {
    it(`reports what a process of its own has to decide: ${name}`, async () => {
      const lane = open();
      try {
        const run = only(await lane.run({ files: [`test/${name}.test.js`] }, 10_000));
        for (const problem of expected) assert.ok(run.problems.includes(problem), JSON.stringify(run));
      } finally {
        await lane.close();
      }
    });
  }

  it('counts exit listeners and survives process.exit() as a broken process', async () => {
    const lane = open();
    try {
      assert.equal(only(await lane.run({ files: ['test/listener.test.js'] }, 10_000)).exitListeners, 1);
      assert.deepEqual(await lane.run({ files: ['test/exits.test.js'] }, 10_000), { broken: 'worker-ended' });
    } finally {
      await lane.close();
    }
  });

  it('removes its copy and its process when it closes, also while a run is going on', async () => {
    const before = process.env.TMT_TMPDIR;
    process.env.TMT_TMPDIR = copies;
    const lane = open();
    if (before === undefined) delete process.env.TMT_TMPDIR; else process.env.TMT_TMPDIR = before;
    const [copy] = readdirSync(copies);
    await lane.run({ files: ['test/check.test.js'] }, 10_000);
    assert.ok(existsSync(join(copies, copy, 'node-persistent.pid')));
    const running = lane.run({ files: ['test/loop.test.js'], active: 'm', hitLimit: Number.MAX_SAFE_INTEGER }, 60_000);
    await new Promise(done => setTimeout(done, 200));
    await lane.close();
    assert.deepEqual(await running, { broken: 'worker-ended' });
    assert.deepEqual(readdirSync(copies), []);
  });
});
