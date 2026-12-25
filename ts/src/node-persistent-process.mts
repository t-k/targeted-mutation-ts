import { trialNodeOptions } from './trial-memory.mjs';
import { spawn, type ChildProcess } from 'node:child_process';
import { renameSync, writeFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import type { PersistentLane } from './node-persistent-session.mjs';
import type { WorkerReply, WorkerRequest } from './node-persistent-protocol.mjs';
import { copyEnvironment, createCopy, inside, type CopyOptions } from './vitest.mjs';

const workerScript = fileURLToPath(new URL('./node-persistent-worker.mjs', import.meta.url));
const reporterUrl = new URL('./node-persistent-reporter.mjs', import.meta.url).href;
const START_MS = 30_000;
const STOP_MS = 5_000;

// Loading a file again needs hooks that run in the thread of the tests.
export const canStayAlive = (): boolean => typeof (nodeModule as { registerHooks?: unknown }).registerHooks === 'function';

interface WorkerMessage {
  ready?: true;
  id?: number;
  reply?: WorkerReply;
}

type Settled = WorkerReply | { broken: string };

// One process and its two channels: requests go in, answers and its end come out.
function startWorker(root: string, temp: string, concurrency: number) {
  const manifest = resolve(temp, 'node-persistent.json');
  const pidFile = resolve(temp, 'node-persistent.pid');
  writeFileSync(manifest, JSON.stringify({ workspace: root, parentPid: process.pid }), 'utf8');
  const env: NodeJS.ProcessEnv = { ...process.env, ...copyEnvironment(temp), CI: 'true', NODE_ENV: 'test' };
  env.NODE_OPTIONS = trialNodeOptions(env.NODE_OPTIONS, concurrency);
  delete env.NODE_TEST_CONTEXT;
  delete env.TMT_NODE_TEST_FILE;
  const child: ChildProcess = spawn(process.execPath, [
    `--test-reporter=${reporterUrl}`, '--test-reporter-destination=stdout', workerScript, manifest,
  ], { cwd: root, env, detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
  // Named for the cleanup after an interruption, which ends every process with such a file.
  if (child.pid) writeFileSync(pidFile, String(child.pid));
  child.stdout!.resume();
  child.stderr!.resume();
  const channel = child.stdio[3] as Duplex;

  let waiting: { id: number; settle: (result: Settled) => void } | undefined;
  let markReady: (isReady: boolean) => void;
  const ready = new Promise<boolean>(done => { markReady = done; });
  let hasEnded = false;
  let requests = 0;
  const ended = new Promise<void>(done => {
    const finish = () => {
      if (hasEnded) return;
      hasEnded = true;
      // The number may soon belong to another process.
      try { renameSync(pidFile, pidFile + '.done'); } catch { /* The copy may be gone already. */ }
      markReady(false);
      waiting?.settle({ broken: 'worker-ended' });
      done();
    };
    child.once('error', finish);
    child.once('exit', finish);
  });

  let pending = '';
  channel.setEncoding('utf8');
  channel.on('error', () => {});
  channel.on('data', (chunk: string) => {
    pending += chunk;
    for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      let message: WorkerMessage;
      try {
        message = JSON.parse(line) as WorkerMessage;
      } catch {
        // Something else wrote to the channel, so no answer can be trusted any more.
        kill();
        return;
      }
      if (message.ready) markReady(true);
      else if (message.reply && message.id === waiting?.id) waiting!.settle(message.reply);
    }
  });

  function kill(): void {
    if (hasEnded || !child.pid) return;
    try {
      if (process.platform === 'win32') child.kill('SIGKILL');
      else process.kill(-child.pid, 'SIGKILL');
    } catch { /* It has just ended. */ }
  }

  return {
    async run(request: WorkerRequest, timeoutMs: number): Promise<Settled> {
      const startLimit = setTimeout(kill, START_MS);
      const isReady = await ready;
      clearTimeout(startLimit);
      if (!isReady || hasEnded) return { broken: 'worker-ended' };
      const id = ++requests;
      return new Promise<Settled>(done => {
        const limit = setTimeout(() => {
          waiting?.settle({ broken: 'timeout' });
          kill();
        }, timeoutMs);
        waiting = { id, settle: result => {
          clearTimeout(limit);
          waiting = undefined;
          done(result);
        } };
        channel.write(JSON.stringify({ id, ...request }) + '\n');
      });
    },
    async stop(): Promise<void> {
      kill();
      let limit: NodeJS.Timeout | undefined;
      await Promise.race([ended, new Promise<void>(done => { limit = setTimeout(done, STOP_MS); })]);
      clearTimeout(limit);
    },
  };
}

// A copy of the project with switches in its sources, and the process that works in it.
export function openPersistentLane(project: string, sources: Array<{ file: string; output: string }>, copyOptions: CopyOptions, concurrency = 1): PersistentLane {
  const copy = createCopy(project, copyOptions);
  let worker: ReturnType<typeof startWorker>;
  try {
    for (const { file, output } of sources) writeFileSync(inside(copy.root, file), output);
    worker = startWorker(copy.root, copy.temp, concurrency);
  } catch (error) {
    copy.dispose();
    throw error;
  }
  let replaced: Promise<void> = Promise.resolve();
  let isUsable = true;
  return {
    async run(request, timeoutMs) {
      await replaced;
      return isUsable ? worker.run(request, timeoutMs) : { broken: 'worker-ended' };
    },
    recycle() {
      const old = worker;
      replaced = replaced.then(() => old.stop())
        .then(() => { worker = startWorker(copy.root, copy.temp, concurrency); })
        .catch(() => { isUsable = false; });
    },
    async close() {
      await replaced;
      await worker.stop();
      copy.dispose();
    },
  };
}
