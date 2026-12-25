import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import type { ByteSpan } from './types.mjs';
import { isRecordedValue, type RecordedValue, type ThresholdShift } from './value-threshold.mjs';

export const MAX_COMPARISON_ROWS_PER_TEST = 1024;

export function verifyBridgeToken(candidate: unknown, expected: unknown): boolean {
  if (typeof candidate !== 'string' || typeof expected !== 'string' || !expected.length) return false;
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface ProcessStartOptions {
  platform?: NodeJS.Platform;
  spawn?: typeof spawnSync;
}

// A recorded PID is stopped only while its creation time still matches, because the system hands a freed number
// to an unrelated process. POSIX `ps` reports the start time; on Windows, PowerShell reports the creation time.
export function readProcessStartSignature(pid: number, { platform = process.platform, spawn = spawnSync }: ProcessStartOptions = {}): string | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try {
    const res = platform === 'win32'
      ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],
      { encoding: 'utf8', timeout: 5_000, windowsHide: true })
      : spawn('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 1_500 });
    if (res.status !== 0) return null;
    const sig = String(res.stdout ?? '').trim();
    return sig || null;
  } catch {
    return null;
  }
}

// Per test: how often the edit agreed, differed, and could not be judged. The other keys are the first operands
// sampled (`agree`, `differ`, `unsure`) and flags of the probe.
export interface ObservedEntry {
  tests: Record<string, number[]>;
  [key: string]: unknown;
}

export interface RealmBucket {
  hitCount: number;
  mutantCoverage: {
    static: Record<string, number>;
    perTest: Record<string, Record<string, number>>;
  };
  observed: Record<string, ObservedEntry>;
  comparisons: Record<string, Record<string, ComparisonSlot>>;
  loadedComparisons: string[];
  loadedFiles: string[];
}

export type ComparisonPair = [number, number, boolean];

export interface ComparisonExtrema {
  altRhs?: ComparisonPair;
  minTrue?: ComparisonPair;
  maxTrue?: ComparisonPair;
  minFalse?: ComparisonPair;
  maxFalse?: ComparisonPair;
}

export interface ComparisonSlot {
  rows: ComparisonPair[];
  overflow: boolean;
  invalid: boolean;
  extrema?: ComparisonExtrema;
  // Evaluations with an operand that is no safe integer, and whether some of them could not be kept.
  values?: Array<[RecordedValue, RecordedValue, boolean]>;
  opaque?: boolean;
  negativeZero?: boolean;
}

// A bucket as another realm sent it (parsed JSON or a page binding). Each part may be missing or malformed, so
// the merge checks each one.
export interface RealmSnapshot {
  hitCount?: number;
  mutantCoverage?: {
    static?: Record<string, number>;
    perTest?: Record<string, Record<string, number>>;
  };
  observed?: Record<string, unknown>;
  comparisons?: Record<string, unknown>;
  loadedComparisons?: unknown[];
  loadedFiles?: unknown[];
}

// The `__stryker__` global that instrumented code writes to.
export interface RuntimeNamespace extends Partial<RealmBucket> {
  currentTestId?: string;
  activeMutant?: string;
  shift?: ThresholdShift;
  hitLimit?: number;
  tmtBeforeObservation?: () => void;
}

// One line of the worker records file.
export interface WorkerRecord {
  testId?: string;
  file?: string;
  project?: string;
  serverCooperating?: boolean;
  serverBootStatic?: Record<string, number>;
  serverCoverage?: string[];
  hitCount?: number;
  coverage?: RealmSnapshot['mutantCoverage'];
  observed?: Record<string, { tests?: Record<string, unknown> }>;
  comparisons?: Record<string, unknown>;
  loadedComparisons?: string[];
  loadedFiles?: string[];
}

export interface TestIdentity {
  id?: string;
  project?: string;
  file?: string;
  name?: string;
}

export interface ComparisonSubject {
  file: string;
  sites?: Array<{ id: string; operator?: string; edit: ByteSpan; operatorEdit?: ByteSpan; unobserved?: boolean }>;
}

// A type alias, so that a row is also accepted where any trace record is (an interface has no implicit index signature).
export type BridgeTraceRow = {
  hit?: number;
  negativeZero?: boolean;
  site?: string;
  identity?: Pick<TestIdentity, 'id' | 'project' | 'file'> | null;
  operands?: [number, number] | null;
  values?: [RecordedValue, RecordedValue];
  result?: boolean | null;
  operator?: string;
  concurrent?: boolean;
  loaded?: string[];
  loadedFiles?: string[];
};

export function createEmptyBucket(): RealmBucket {
  return {
    hitCount: 0,
    mutantCoverage: { static: {}, perTest: {} },
    observed: {},
    comparisons: {},
    loadedComparisons: [],
    loadedFiles: [],
  };
}

export function snapshotAndResetNamespace(ns: RuntimeNamespace | null | undefined, { keepLoaded = true }: { keepLoaded?: boolean } = {}): RealmBucket {
  if (!ns || typeof ns !== 'object') return createEmptyBucket();
  const snapshot: RealmBucket = {
    hitCount: Number(ns.hitCount ?? 0),
    mutantCoverage: ns.mutantCoverage ?? { static: {}, perTest: {} },
    observed: ns.observed ?? {},
    comparisons: ns.comparisons ?? {},
    loadedComparisons: Array.isArray(ns.loadedComparisons) ? [...ns.loadedComparisons] : [],
    loadedFiles: Array.isArray(ns.loadedFiles) ? [...ns.loadedFiles] : [],
  };
  ns.hitCount = 0;
  ns.mutantCoverage = { static: {}, perTest: {} };
  ns.observed = {};
  ns.comparisons = {};
  if (!keepLoaded) {
    ns.loadedComparisons = [];
    ns.loadedFiles = [];
  }
  return snapshot;
}

export function compareSafeIntDiff(a1: number, b1: number, a2: number, b2: number): number {
  const r1 = ((a1 % 4) + 4) % 4;
  const q1 = (a1 - r1) / 4;
  const s1 = ((b1 % 4) + 4) % 4;
  const p1 = (b1 - s1) / 4;
  let dq1 = q1 - p1;
  let dr1 = r1 - s1;
  if (dr1 < 0) { dq1 -= 1; dr1 += 4; }

  const r2 = ((a2 % 4) + 4) % 4;
  const q2 = (a2 - r2) / 4;
  const s2 = ((b2 % 4) + 4) % 4;
  const p2 = (b2 - s2) / 4;
  let dq2 = q2 - p2;
  let dr2 = r2 - s2;
  if (dr2 < 0) { dq2 -= 1; dr2 += 4; }

  return dq1 < dq2 ? -1 : dq1 > dq2 ? 1 : dr1 < dr2 ? -1 : dr1 > dr2 ? 1 : 0;
}

function updateExtrema(ex: ComparisonExtrema, pair: ComparisonPair): void {
  const [lhs, rhs, result] = pair;
  if (result) {
    if (!ex.minTrue || compareSafeIntDiff(lhs, rhs, ex.minTrue[0], ex.minTrue[1]) < 0) ex.minTrue = [lhs, rhs, true];
    if (!ex.maxTrue || compareSafeIntDiff(lhs, rhs, ex.maxTrue[0], ex.maxTrue[1]) > 0) ex.maxTrue = [lhs, rhs, true];
  } else {
    if (!ex.minFalse || compareSafeIntDiff(lhs, rhs, ex.minFalse[0], ex.minFalse[1]) < 0) ex.minFalse = [lhs, rhs, false];
    if (!ex.maxFalse || compareSafeIntDiff(lhs, rhs, ex.maxFalse[0], ex.maxFalse[1]) > 0) ex.maxFalse = [lhs, rhs, false];
  }
}

export function mergeComparisonSlot(targetSlot: ComparisonSlot, incomingSlot: Partial<ComparisonSlot> | null | undefined): ComparisonSlot {
  if (!incomingSlot || typeof incomingSlot !== 'object') return targetSlot;
  if (incomingSlot.invalid) targetSlot.invalid = true;
  if (incomingSlot.negativeZero) targetSlot.negativeZero = true;
  if (incomingSlot.opaque) targetSlot.opaque = true;
  for (const row of Array.isArray(incomingSlot.values) ? incomingSlot.values : []) {
    if (!Array.isArray(row) || !isRecordedValue(row[0]) || !isRecordedValue(row[1])) continue;
    const kept = targetSlot.values ?? (targetSlot.values = []);
    if (kept.length < MAX_COMPARISON_ROWS_PER_TEST) kept.push(row);
    else targetSlot.opaque = true;
  }
  const incomingRows = Array.isArray(incomingSlot.rows) ? incomingSlot.rows : [];
  for (const row of incomingRows) {
    if (!Array.isArray(row) || row.length < 3) continue;
    const pair = row as ComparisonPair;
    if (targetSlot.rows.length < MAX_COMPARISON_ROWS_PER_TEST && !targetSlot.overflow) {
      targetSlot.rows.push(pair);
    } else {
      targetSlot.overflow = true;
      const ex = targetSlot.extrema ?? (targetSlot.extrema = {});
      if (targetSlot.rows.length > 0 && pair[1] !== targetSlot.rows[0][1] && !ex.altRhs) ex.altRhs = pair;
      updateExtrema(ex, pair);
    }
  }
  if (incomingSlot.overflow) {
    targetSlot.overflow = true;
    const inEx = incomingSlot.extrema ?? {};
    const ex = targetSlot.extrema ?? (targetSlot.extrema = {});
    if (inEx.altRhs && !ex.altRhs) ex.altRhs = inEx.altRhs;
    for (const pair of [inEx.minTrue, inEx.maxTrue, inEx.minFalse, inEx.maxFalse]) {
      if (!pair) continue;
      if (targetSlot.rows.length > 0 && pair[1] !== targetSlot.rows[0][1] && !ex.altRhs) ex.altRhs = pair;
      updateExtrema(ex, pair);
    }
  }
  return targetSlot;
}

export function mergeRealmSnapshots(
  target: RealmBucket,
  incoming: RealmSnapshot | null | undefined,
  { defaultTestId }: { defaultTestId?: string; onSnapshot?: (snapshot: RealmSnapshot) => void } = {},
): RealmBucket {
  if (!incoming || typeof incoming !== 'object') return target;
  target.hitCount = (target.hitCount ?? 0) + Number(incoming.hitCount ?? 0);

  const inCov = incoming.mutantCoverage ?? {};
  for (const [id, count] of Object.entries(inCov.static ?? {})) {
    const n = Number(count);
    if (!n) continue;
    if (defaultTestId) {
      const per = target.mutantCoverage.perTest[defaultTestId] ?? (target.mutantCoverage.perTest[defaultTestId] = {});
      per[id] = (per[id] ?? 0) + n;
    } else {
      target.mutantCoverage.static[id] = (target.mutantCoverage.static[id] ?? 0) + n;
    }
  }
  for (const [rawTestId, counts] of Object.entries(inCov.perTest ?? {})) {
    const testId = rawTestId || defaultTestId || '';
    if (!testId) {
      for (const [id, count] of Object.entries((counts as Record<string, unknown>) ?? {})) {
        const n = Number(count);
        if (n) target.mutantCoverage.static[id] = (target.mutantCoverage.static[id] ?? 0) + n;
      }
      continue;
    }
    const per = target.mutantCoverage.perTest[testId] ?? (target.mutantCoverage.perTest[testId] = {});
    for (const [id, count] of Object.entries((counts as Record<string, unknown>) ?? {})) {
      const n = Number(count);
      if (n) per[id] = (per[id] ?? 0) + n;
    }
  }

  for (const [id, entry] of Object.entries(incoming.observed ?? {})) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Partial<ObservedEntry>;
    const dst = target.observed[id] ?? (target.observed[id] = { tests: {} });
    for (const [rawTestId, tuple] of Object.entries(e.tests ?? {})) {
      const t = tuple as unknown[];
      const testId = rawTestId || defaultTestId || '';
      const cur = dst.tests[testId] ?? (dst.tests[testId] = [0, 0, 0]);
      cur[0] += Number(t?.[0] ?? 0);
      cur[1] += Number(t?.[1] ?? 0);
      cur[2] += Number(t?.[2] ?? 0);
    }
    for (const sampleKey of ['agree', 'differ', 'unsure']) {
      if (dst[sampleKey] === undefined && e[sampleKey] !== undefined) dst[sampleKey] = e[sampleKey];
    }
    for (const flagKey of ['typed', 'realCopy', 'nonArray', 'nonPlain', 'sequence', 'nonSequence', 'threw', 'absorbed', 'sameValueSkip', 'valueDiffer']) {
      if (e[flagKey]) dst[flagKey] = true;
    }
  }

  for (const [cmpKey, byTest] of Object.entries(incoming.comparisons ?? {})) {
    if (!byTest || typeof byTest !== 'object') continue;
    const dstByTest = target.comparisons[cmpKey] ?? (target.comparisons[cmpKey] = {});
    for (const [rawTestId, slot] of Object.entries(byTest as Record<string, unknown>)) {
      const testId = rawTestId || defaultTestId || '';
      const dstSlot = dstByTest[testId] ?? (dstByTest[testId] = { rows: [], overflow: false, invalid: false });
      mergeComparisonSlot(dstSlot, slot as Partial<ComparisonSlot> | null | undefined);
    }
  }

  if (Array.isArray(incoming.loadedComparisons)) {
    const seen = new Set(target.loadedComparisons);
    for (const item of incoming.loadedComparisons) {
      if (typeof item === 'string' && !seen.has(item)) {
        seen.add(item);
        target.loadedComparisons.push(item);
      }
    }
  }
  if (Array.isArray(incoming.loadedFiles)) {
    target.loadedFiles ??= [];
    const seenFiles = new Set(target.loadedFiles);
    for (const file of incoming.loadedFiles) {
      if (typeof file === 'string' && !seenFiles.has(file)) {
        seenFiles.add(file);
        target.loadedFiles.push(file);
      }
    }
  }
  return target;
}

export interface BindingRouteOptions {
  slot?: { bucket?: RealmBucket; testId?: string } | null;
  fallbackBucket?: RealmBucket | null;
  initialTestId?: string;
  hookTestId?: string;
}

export function createBindingRouter() {
  const pending = new Map<string, RealmBucket>();
  return {
    route(payload: RealmSnapshot | null | undefined, { slot, fallbackBucket, initialTestId, hookTestId }: BindingRouteOptions = {}) {
      if (!payload || typeof payload !== 'object') return;
      if (slot?.bucket) {
        mergeRealmSnapshots(slot.bucket, payload, { defaultTestId: slot.testId });
      } else if (fallbackBucket) {
        mergeRealmSnapshots(fallbackBucket, payload, { defaultTestId: initialTestId });
      } else if (typeof hookTestId === 'string' && hookTestId) {
        let bucket = pending.get(hookTestId);
        if (!bucket) pending.set(hookTestId, bucket = createEmptyBucket());
        mergeRealmSnapshots(bucket, payload, { defaultTestId: hookTestId });
      }
    },
    drainPendingInto(target: RealmBucket, testId: string): boolean {
      const bucket = pending.get(testId);
      pending.clear();
      if (!bucket) return false;
      mergeRealmSnapshots(target, bucket, { defaultTestId: testId });
      return true;
    },
  };
}

export function writeAtomicJson(filePath: string, value: unknown): void {
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), 'utf8');
  renameSync(tmp, filePath);
}

// The edit ids a set of webServer snapshots hit (static or in any test), each once, in first-seen order.
export function snapshotCoverageIds(snapshots: Iterable<RealmSnapshot | null | undefined>): string[] {
  const ids = new Set<string>();
  for (const snapshot of snapshots) {
    const coverage = snapshot?.mutantCoverage;
    for (const counts of [coverage?.static, ...Object.values(coverage?.perTest ?? {})]) {
      for (const [id, count] of Object.entries((counts as Record<string, unknown>) ?? {})) {
        if (Number(count) > 0) ids.add(id);
      }
    }
  }
  return [...ids];
}

// `options.onSnapshot` receives each spooled snapshot after it is merged, so a caller can tell webServer coverage apart.
export function drainSpoolDirectory(
  spoolDir: string | null | undefined,
  target: RealmBucket,
  options?: { defaultTestId?: string; onSnapshot?: (snapshot: RealmSnapshot) => void },
): boolean {
  if (!spoolDir || !existsSync(spoolDir)) return false;
  let any = false;
  for (const name of readdirSync(spoolDir)) {
    if (!name.endsWith('.json')) continue;
    const full = join(spoolDir, name);
    try {
      const parsed = JSON.parse(readFileSync(full, 'utf8'));
      rmSync(full, { force: true });
      mergeRealmSnapshots(target, parsed, options);
      options?.onSnapshot?.(parsed);
      any = true;
    } catch {
      rmSync(full, { force: true });
    }
  }
  return any;
}

// Convert dual-realm (browser + server) in-memory comparison snapshots into `analysis.mjs` trace rows.
export function comparisonRecordsToTrace(
  records: readonly unknown[] | undefined,
  tests: Map<string, TestIdentity>,
  subjects: ComparisonSubject[] | undefined,
): { rows: BridgeTraceRow[]; overflowSites: Set<string> } {
  const sitesByKey = new Map<string, NonNullable<ComparisonSubject['sites']>>();
  for (const subject of subjects ?? []) {
    for (const site of subject.sites ?? []) {
      if (site.unobserved || !['<', '<=', '>', '>='].includes(site.operator!)) continue;
      const at = (site.operatorEdit ?? site.edit)[0];
      const key = `${subject.file}:${at}`;
      if (!sitesByKey.has(key)) sitesByKey.set(key, []);
      sitesByKey.get(key)!.push(site);
    }
  }
  const rows: BridgeTraceRow[] = [];
  const loadedIds = new Set<string>();
  const loadedFiles = new Set<string>();
  const overflowSites = new Set<string>();

  // Records come from worker files and session events, and each caller has its own type for them.
  for (const record of (records ?? []) as Array<WorkerRecord | null | undefined>) {
    for (const file of record?.loadedFiles ?? []) loadedFiles.add(file);
    for (const cmpKey of record?.loadedComparisons ?? []) {
      for (const site of sitesByKey.get(cmpKey) ?? []) loadedIds.add(site.id);
    }
    for (const [cmpKey, byTest] of Object.entries(record?.comparisons ?? {})) {
      const targetSites = sitesByKey.get(cmpKey);
      if (!targetSites?.length || !byTest || typeof byTest !== 'object') continue;
      for (const site of targetSites) {
        loadedIds.add(site.id);
        for (const [testId, rawSlot] of Object.entries(byTest as Record<string, Partial<ComparisonSlot> | null | undefined>)) {
          const slot = rawSlot;
          const isConcurrent = testId === '__tmt_concurrent__';
          const test = testId && !isConcurrent ? tests.get(testId) : null;
          const identity = test ? { id: test.id, project: test.project, file: test.file } : null;
          const pairs = [...(slot?.rows ?? [])];
          if (slot?.overflow) {
            overflowSites.add(site.id);
            const ex = slot.extrema ?? {};
            for (const candidate of [ex.altRhs, ex.minTrue, ex.maxTrue, ex.minFalse, ex.maxFalse]) {
              if (candidate) pairs.push(candidate);
            }
          }
          for (const [lhs, rhs, result] of pairs) {
            rows.push({ site: site.id, identity, operands: [lhs, rhs], ...(slot?.negativeZero ? { negativeZero: true } : {}), result, operator: site.operator, ...(isConcurrent ? { concurrent: true } : {}) });
          }
          for (const [left, right, result] of slot?.values ?? []) {
            rows.push({ site: site.id, identity, operands: null, values: [left, right], result, operator: site.operator, ...(isConcurrent ? { concurrent: true } : {}) });
          }
          if (slot?.invalid && (slot.opaque || !slot.values?.length)) {
            rows.push({ site: site.id, identity, operands: null, result: null, operator: site.operator, ...(isConcurrent ? { concurrent: true } : {}) });
          }
        }
      }
    }
  }
  if (loadedFiles.size) rows.unshift({ loadedFiles: [...loadedFiles] });
  if (loadedIds.size) rows.unshift({ loaded: [...loadedIds] });
  return { rows, overflowSites };
}

export function isLoopbackRemoteAddress(remoteAddress: unknown): boolean {
  if (typeof remoteAddress !== 'string') return false;
  return remoteAddress === '127.0.0.1' || remoteAddress === '::1' || remoteAddress === '::ffff:127.0.0.1';
}

export interface PlaywrightCoordinatorState {
  seq: number;
  phase: string;
  currentTestId?: string;
  activeMutant?: string;
  shift: ThresholdShift;
  hitLimit?: number;
}

export async function createPlaywrightCoordinator(
  { maxBodyBytes = 8 * 1024 * 1024, stateFile, spoolDir }: { maxBodyBytes?: number; stateFile?: string; spoolDir?: string } = {},
) {
  const token = randomBytes(32).toString('hex');
  if (spoolDir) mkdirSync(spoolDir, { recursive: true });
  let state: PlaywrightCoordinatorState = { seq: 0, phase: 'baseline', currentTestId: undefined, activeMutant: undefined, shift: 0, hitLimit: undefined };
  if (stateFile) writeAtomicJson(stateFile, state);
  const records: WorkerRecord[] = [];

  const server = createServer((req, res) => {
    // Reject any browser-originated request (CORS/DNS-rebinding defense) or unauthenticated caller.
    if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined ||
        !verifyBridgeToken(req.headers['x-tmt-token'], token)) {
      res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":"forbidden"}');
      return;
    }
    if (req.method === 'GET' && req.url === '/state') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(state));
      return;
    }
    if (req.method === 'POST' && (req.url === '/state' || req.url === '/record')) {
      const chunks: Buffer[] = [];
      let total = 0;
      let aborted = false;
      req.on('data', (chunk: Buffer) => {
        if (aborted) return;
        total += chunk.length;
        if (total > maxBodyBytes) {
          aborted = true;
          res.writeHead(413, { 'content-type': 'application/json', connection: 'close' }).end('{"error":"payload_too_large"}');
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (aborted) return;
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          if (req.url === '/state') {
            state = { ...state, ...body, seq: state.seq + 1 };
            if (stateFile) writeAtomicJson(stateFile, state);
            res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(state));
          } else {
            records.push(body);
            res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
          }
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"bad_json"}');
        }
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"not_found"}');
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const url = `http://127.0.0.1:${port}`;

  return {
    url,
    port,
    token,
    createBucket: createEmptyBucket,
    getState: () => ({ ...state }),
    async setState(patch: Partial<PlaywrightCoordinatorState>) {
      state = { ...state, ...patch, seq: state.seq + 1 };
      if (stateFile) writeAtomicJson(stateFile, state);
      return state;
    },
    takeRecords() {
      const out = [...records];
      records.length = 0;
      return out;
    },
    async close() {
      await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    },
  };
}
