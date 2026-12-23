import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import { isLoopbackRemoteAddress, readProcessStartSignature, snapshotAndResetNamespace, verifyBridgeToken, type RealmBucket, type RuntimeNamespace } from './playwright-bridge.mjs';

const stateFile = process.env.TMT_PW_STATE_FILE;
const token = process.env.TMT_PW_TOKEN;
const spoolDir = process.env.TMT_PW_SPOOL_DIR;
const pidsFile = process.env.TMT_PW_PIDS_FILE;
const sessionKey = Symbol.for('targeted-mutation-ts/session');
const g = globalThis as typeof globalThis & { __stryker__?: RuntimeNamespace; [sessionKey]?: { phase: string } };

function ensureNamespace(): RuntimeNamespace & RealmBucket {
  let ns = g.__stryker__;
  if (!ns) {
    ns = {};
    try {
      Object.defineProperty(globalThis, '__stryker__', { value: ns, enumerable: false, writable: true, configurable: true });
    } catch {
      g.__stryker__ = ns;
    }
  }
  ns.mutantCoverage ??= { static: {}, perTest: {} };
  ns.observed ??= {};
  ns.comparisons ??= {};
  ns.loadedComparisons ??= [];
  ns.loadedFiles ??= [];
  if (ns.hitCount === undefined) ns.hitCount = 0;
  return ns as RuntimeNamespace & RealmBucket;
}

let lastSeq = -1;

function syncState(): void {
  const ns = ensureNamespace();
  if (!stateFile || !existsSync(stateFile)) return;
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return;
    if (typeof parsed.seq === 'number' && parsed.seq === lastSeq) return;
    if (typeof parsed.seq === 'number') lastSeq = parsed.seq;
    g[sessionKey] = { phase: parsed.phase ?? 'baseline' };
    ns.currentTestId = parsed.currentTestId || undefined;
    ns.activeMutant = parsed.activeMutant || undefined;
    ns.shift = Number.isSafeInteger(parsed.shift) || Array.isArray(parsed.shift?.to) ? parsed.shift : 0;
    ns.hitLimit = typeof parsed.hitLimit === 'number' ? parsed.hitLimit : undefined;
  } catch {
    // Transient atomic rename race or missing file: keep current state.
  }
}

let recordedSelf = false;
function recordServerPid(): void {
  if (!pidsFile || recordedSelf) return;
  recordedSelf = true;
  try {
    const lstart = readProcessStartSignature(process.pid);
    if (!lstart) return;
    appendFileSync(pidsFile, JSON.stringify({ kind: 'webServer', pid: process.pid, lstart }) + '\n', 'utf8');
  } catch {}
}

interface ServerPrototype {
  __tmtWrapped?: boolean;
  emit(this: unknown, event: unknown, ...args: unknown[]): boolean;
}

function wrapServerEmit(Proto: ServerPrototype | undefined): void {
  if (!Proto || Proto.__tmtWrapped) return;
  const origEmit = Proto.emit;
  Object.defineProperty(Proto, '__tmtWrapped', { value: true });
  Proto.emit = function tmtServerEmit(this: unknown, event: unknown, req?: http.IncomingMessage, res?: http.ServerResponse, ...rest: unknown[]) {
    if (event === 'listening') {
      recordServerPid();
    }
    if (event === 'request' && req && res) {
      if (req.url === '/__tmt_harvest__' &&
          isLoopbackRemoteAddress(req.socket?.remoteAddress) &&
          verifyBridgeToken(req.headers?.['x-tmt-token'], token)) {
        syncState();
        const snapshot = snapshotAndResetNamespace(ensureNamespace(), { keepLoaded: true });
        const payload = JSON.stringify({ ok: true, pid: process.pid, snapshot });
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-tmt-harvested': '1',
          'cache-control': 'no-store',
        });
        res.end(payload);
        return true;
      }
      syncState();
      // Ignore Playwright's pre-baseline `webServer` readiness HTTP probe (`phase === 'boot'` inside an HTTP request)
      // while keeping true top-level module-load (`phase === 'boot'` outside HTTP requests) recorded!
      if (g[sessionKey]?.phase === 'boot') {
        const ns = ensureNamespace();
        const savedStatic = ns.mutantCoverage.static;
        const savedPerTest = ns.mutantCoverage.perTest;
        const savedPhase = g[sessionKey];
        ns.mutantCoverage = { static: {}, perTest: {} };
        g[sessionKey] = { phase: 'healthcheck' };
        try {
          return origEmit.call(this, event, req, res, ...rest);
        } finally {
          ns.mutantCoverage = { static: savedStatic, perTest: savedPerTest };
          g[sessionKey] = savedPhase;
        }
      }
    }
    return origEmit.call(this, event, req, res, ...rest);
  };
}

if (pidsFile) {
  recordServerPid();
}

if (stateFile && token) {
  recordServerPid();
  syncState();
  wrapServerEmit(http.Server?.prototype);
  wrapServerEmit(https.Server?.prototype);

  process.on('exit', () => {
    if (!spoolDir || !existsSync(spoolDir)) return;
    const ns = g.__stryker__;
    if (!ns) return;
    const snapshot = snapshotAndResetNamespace(ns, { keepLoaded: true });
    const hasData = snapshot.hitCount > 0 ||
      Object.keys(snapshot.mutantCoverage.static).length > 0 ||
      Object.keys(snapshot.mutantCoverage.perTest).length > 0 ||
      Object.keys(snapshot.observed).length > 0 ||
      Object.keys(snapshot.comparisons).length > 0 ||
      snapshot.loadedComparisons.length > 0 ||
      snapshot.loadedFiles.length > 0;
    if (!hasData) return;
    try {
      writeFileSync(join(spoolDir, `exit-${process.pid}-${randomUUID()}.json`), JSON.stringify(snapshot), 'utf8');
    } catch {
      // Best-effort exit flush.
    }
  });
}
