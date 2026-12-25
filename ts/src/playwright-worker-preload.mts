import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import {
  createBindingRouter,
  createEmptyBucket,
  drainSpoolDirectory,
  mergeRealmSnapshots,
  snapshotCoverageIds,
  writeAtomicJson,
  type RealmSnapshot,
} from './playwright-bridge.mjs';
import { runnerPackage } from './vitest.mjs';
import type { ThresholdShift } from './value-threshold.mjs';

const selfUrl = import.meta.url;
const selfFlag = `--import ${selfUrl}`;
const isPlaywrightWorker = process.argv.some(arg => typeof arg === 'string' && arg.includes('workerProcessEntry'));
if (isPlaywrightWorker && process.env.NODE_OPTIONS?.includes(selfUrl)) {
  process.env.NODE_OPTIONS = process.env.NODE_OPTIONS
    .replaceAll(`--import=${selfUrl}`, '')
    .replaceAll(selfFlag, '')
    .trim();
}

const workspace = process.env.TMT_WORKSPACE;
const trialFile = process.env.TMT_PW_TRIAL_FILE;
const stateFile = process.env.TMT_PW_STATE_FILE;
const recordsFile = process.env.TMT_PW_RECORDS_FILE;
const spoolDir = process.env.TMT_PW_SPOOL_DIR;
const originsFile = process.env.TMT_PW_ORIGINS_FILE;
const token = process.env.TMT_PW_TOKEN;
const collectLocatorHints = process.env.TMT_PW_LOCATOR_HINTS === '1';

interface TrialSpec {
  phase: string;
  activeMutant?: string;
  shift: ThresholdShift;
  hitLimit?: number;
  origins: string[];
}

// The coverage bucket of the test that is running, which page flushes go to.
interface TestSlot {
  spec: TrialSpec;
  testId: string;
  bucket: ReturnType<typeof createEmptyBucket>;
  locatorSnapshot?: Record<string, string>;
}

// The parts of the workspace's own Playwright API this preload uses. The version is the project's, not ours.
type Navigation = 'close' | 'goto' | 'reload' | 'goBack' | 'goForward' | 'setContent';

interface FrameLike {
  evaluate<A>(callback: (arg: A) => unknown, arg?: A): Promise<unknown>;
}

interface PageLike extends Partial<Record<Navigation, (...args: unknown[]) => unknown>> {
  isClosed?: () => boolean;
  frames(): FrameLike[];
  evaluate<T>(callback: () => T): Promise<T>;
  context(): ContextLike;
}

interface ContextLike {
  pages(): PageLike[];
  on?: (event: 'page', listener: (page: PageLike) => void) => unknown;
  exposeBinding(name: string, callback: (source: unknown, payload: RealmSnapshot | undefined) => void): Promise<unknown>;
  addInitScript(script: { content: string }): Promise<unknown>;
  close(...args: unknown[]): Promise<unknown>;
}

interface BrowserLike {
  newContext(...args: unknown[]): Promise<ContextLike>;
  newPage(...args: unknown[]): Promise<PageLike>;
}

interface TestInfoLike {
  testId: string;
  file?: string;
  project?: { name?: string };
}

interface HarvestBody {
  snapshot?: RealmSnapshot;
}

function readTrialSpec(): TrialSpec {
  let spec: TrialSpec = { phase: 'baseline', activeMutant: undefined, shift: 0, hitLimit: undefined, origins: [] };
  if (trialFile && existsSync(trialFile)) {
    try {
      spec = { ...spec, ...JSON.parse(readFileSync(trialFile, 'utf8')) };
    } catch {}
  }
  if ((!spec.origins || !spec.origins.length) && originsFile && existsSync(originsFile)) {
    try {
      spec.origins = JSON.parse(readFileSync(originsFile, 'utf8'));
    } catch {}
  }
  return spec;
}

let stateSeq = 1000;
function publishState(spec: TrialSpec, currentTestId: string | undefined): void {
  if (!stateFile) return;
  stateSeq++;
  writeAtomicJson(stateFile, {
    seq: stateSeq,
    phase: spec.phase ?? 'baseline',
    currentTestId,
    activeMutant: spec.activeMutant,
    shift: spec.shift ?? 0,
    hitLimit: spec.hitLimit,
  });
}

const untrustedCertificateCodes = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_UNTRUSTED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);
const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

// A managed webServer on loopback HTTPS commonly uses a self-signed certificate (the browser side then sets
// `ignoreHTTPSErrors`). Only for such an origin, and only after the certificate was the reason a verified request
// failed, the harvest is repeated without verification. Other origins keep certificate verification.
export function allowsUnverifiedHarvest(origin: string, error: unknown): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || !loopbackHosts.has(url.hostname)) return false;
  const err = error as { cause?: { code?: string }; code?: string } | null | undefined;
  const code = err?.cause?.code ?? err?.code;
  return typeof code === 'string' && untrustedCertificateCodes.has(code);
}

function harvestUnverified(origin: string, authToken: string | undefined): Promise<{ body: HarvestBody | null } | null> {
  return new Promise(resolveHarvest => {
    const request = httpsRequest(`${origin}/__tmt_harvest__`, {
      headers: { 'x-tmt-token': authToken },
      rejectUnauthorized: false,
      timeout: 3_000,
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        if (res.statusCode !== 200 || res.headers['x-tmt-harvested'] !== '1') {
          resolveHarvest(null);
          return;
        }
        try {
          resolveHarvest({ body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        } catch {
          resolveHarvest(null);
        }
      });
      res.on('error', () => resolveHarvest(null));
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolveHarvest(null));
    request.end();
  });
}

export async function harvestOrigins(origins: string[] | undefined, authToken: string | undefined = token) {
  const snapshots: RealmSnapshot[] = [];
  const list = origins ?? [];
  let cooperatedCount = 0;
  for (const origin of list) {
    try {
      const res = await fetch(`${origin}/__tmt_harvest__`, {
        headers: authToken ? { 'x-tmt-token': authToken } : {},
        redirect: 'error',
        signal: AbortSignal.timeout(3_000),
      });
      if (res.ok && res.headers.get('x-tmt-harvested') === '1') {
        const body = await res.json() as HarvestBody | null;
        cooperatedCount++;
        if (body?.snapshot) snapshots.push(body.snapshot);
      }
    } catch (error) {
      // Server may have redirected, exited, or be a static non-Node server.
      if (!allowsUnverifiedHarvest(origin, error)) continue;
      const harvested = await harvestUnverified(origin, authToken);
      if (!harvested) continue;
      cooperatedCount++;
      if (harvested.body?.snapshot) snapshots.push(harvested.body.snapshot);
    }
  }
  const serverCooperating = list.length > 0 && cooperatedCount === list.length;
  return { snapshots, serverCooperating, cooperatedCount, totalOrigins: list.length };
}

function buildBrowserInitScript(bindingName: string, spec: TrialSpec, testId?: string): string {
  const payload = JSON.stringify({
    bindingName,
    phase: spec.phase ?? 'baseline',
    testId,
    activeMutant: spec.activeMutant,
    shift: spec.shift ?? 0,
    hitLimit: spec.hitLimit,
  });
  return `(() => {
    const cfg = ${payload};
    const push = globalThis[cfg.bindingName];
    try { delete globalThis[cfg.bindingName]; } catch {}
    const sessionSym = Symbol.for('targeted-mutation-ts/session');
    const flushSym = Symbol.for('targeted-mutation-ts/flush');
    const syncSym = Symbol.for('targeted-mutation-ts/sync');
    function applyCfg(c) {
      try {
        Object.defineProperty(globalThis, sessionSym, { value: { phase: c.phase }, enumerable: false, writable: true, configurable: true });
      } catch {
        globalThis[sessionSym] = { phase: c.phase };
      }
      let ns = globalThis.__stryker__;
      if (!ns) {
        ns = {};
        try {
          Object.defineProperty(globalThis, '__stryker__', { value: ns, enumerable: false, writable: true, configurable: true });
        } catch {
          globalThis.__stryker__ = ns;
        }
      }
      ns.currentTestId = c.testId;
      ns.activeMutant = c.activeMutant;
      ns.shift = c.shift || 0;
      ns.hitLimit = c.hitLimit;
      ns.hitCount = ns.hitCount || 0;
      ns.mutantCoverage = ns.mutantCoverage || { static: {}, perTest: {} };
      ns.observed = ns.observed || {};
      ns.comparisons = ns.comparisons || {};
      ns.loadedComparisons = ns.loadedComparisons || [];
      ns.loadedFiles = ns.loadedFiles || [];
    }
    applyCfg(cfg);
    function flush() {
      if (typeof push !== 'function') return;
      const cur = globalThis.__stryker__;
      if (!cur) return;
      const hasHits = (cur.hitCount || 0) > 0 ||
        Object.keys(cur.mutantCoverage?.static || {}).length > 0 ||
        Object.keys(cur.mutantCoverage?.perTest || {}).length > 0 ||
        Object.keys(cur.observed || {}).length > 0 ||
        Object.keys(cur.comparisons || {}).length > 0 ||
        (cur.loadedComparisons && cur.loadedComparisons.length > 0) ||
        (cur.loadedFiles && cur.loadedFiles.length > 0);
      if (!hasHits) return;
      const out = {
        hitCount: cur.hitCount || 0,
        mutantCoverage: cur.mutantCoverage || { static: {}, perTest: {} },
        observed: cur.observed || {},
        comparisons: cur.comparisons || {},
        loadedComparisons: Array.isArray(cur.loadedComparisons) ? cur.loadedComparisons.slice() : [],
        loadedFiles: Array.isArray(cur.loadedFiles) ? cur.loadedFiles.slice() : [],
      };
      cur.hitCount = 0;
      cur.mutantCoverage = { static: {}, perTest: {} };
      cur.observed = {};
      cur.comparisons = {};
      try { return push(out); } catch {}
    }
    try {
      Object.defineProperty(globalThis, flushSym, { value: flush, enumerable: false, writable: true, configurable: true });
      Object.defineProperty(globalThis, syncSym, { value: applyCfg, enumerable: false, writable: true, configurable: true });
    } catch {
      globalThis[flushSym] = flush;
      globalThis[syncSym] = applyCfg;
    }
    if (typeof addEventListener === 'function') {
      addEventListener('pagehide', () => { flush(); }, true);
      addEventListener('beforeunload', () => { flush(); }, true);
    }
  })();`;
}

if (isPlaywrightWorker && workspace && recordsFile && token) {
  const pkgPath = runnerPackage(workspace, 'playwright', process.env.TMT_PW_CONFIG);
  const req = createRequire(pkgPath);
  const pw = req(resolve(dirname(pkgPath), 'index.js'));
  const testTypeSym = Object.getOwnPropertySymbols(pw.test).find(sym => String(sym).includes('testType'));

  if (testTypeSym && pw.test[testTypeSym]?.fixtures) {
    const instrumentedContexts = new WeakSet();
    const instrumentedPages = new WeakSet();
    // Persistent worker-wide set of manually created contexts (`browser.newContext()` in `beforeAll`, etc.)
    // so reused pages across tests always flush into the currently active test's bucket!
    const openManualContexts = new Set<ContextLike>();
    let bootChecked = false;
    let activeTestSlot: TestSlot | null = null;
    const bindingRouter = createBindingRouter();

    // The test Playwright reports as running. Playwright runs `beforeAll` hooks under the test they precede and
    // `afterAll` hooks under the test they follow, so this names the test a hook-time page flush belongs to.
    function runningTestId(): string | undefined {
      try {
        const id = pw.test.info()?.testId;
        return typeof id === 'string' && id ? id : undefined;
      } catch {
        return undefined;
      }
    }

    async function flushPageFrames(page: PageLike): Promise<void> {
      if (!page || (typeof page.isClosed === 'function' && page.isClosed())) return;
      for (const frame of page.frames()) {
        await frame.evaluate(async () => {
          const fn = (globalThis as { [key: symbol]: unknown })[Symbol.for('targeted-mutation-ts/flush')];
          if (typeof fn === 'function') await fn();
        }).catch(() => {});
      }
      if (collectLocatorHints && activeTestSlot) {
        const snap = await page.evaluate(() => {
          const out: Record<string, string> = {};
          const nodes = document.querySelectorAll('[role="status"], [role="alert"], [data-testid]');
          for (const el of nodes) {
            const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
            if (!text) continue;
            const testid = el.getAttribute('data-testid');
            const role = el.getAttribute('role');
            const key = testid ? `testid=${testid}` : `role=${role}`;
            if (!(key in out)) out[key] = text.slice(0, 160);
          }
          return out;
        }).catch(() => null);
        if (snap && Object.keys(snap).length) {
          activeTestSlot.locatorSnapshot = { ...(activeTestSlot.locatorSnapshot ?? {}), ...snap };
        }
      }
    }

    async function syncPageFrames(page: PageLike, spec: TrialSpec, testId: string | undefined): Promise<void> {
      if (!page || (typeof page.isClosed === 'function' && page.isClosed())) return;
      const syncPayload = {
        phase: spec.phase ?? 'baseline',
        testId,
        activeMutant: spec.activeMutant,
        shift: spec.shift ?? 0,
        hitLimit: spec.hitLimit,
      };
      for (const frame of page.frames()) {
        await frame.evaluate((nextCfg: typeof syncPayload) => {
          const fn = (globalThis as { [key: symbol]: unknown })[Symbol.for('targeted-mutation-ts/sync')];
          if (typeof fn === 'function') fn(nextCfg);
        }, syncPayload).catch(() => {});
      }
    }

    function wrapPageLifecycle(page: PageLike): void {
      if (!page || instrumentedPages.has(page)) return;
      instrumentedPages.add(page);
      for (const method of ['close', 'goto', 'reload', 'goBack', 'goForward', 'setContent'] as const) {
        if (typeof page[method] !== 'function') continue;
        const orig = page[method]!.bind(page);
        page[method] = async (...args: unknown[]) => {
          await flushPageFrames(page);
          return orig(...args);
        };
      }
    }

    async function instrumentContext(
      ctx: ContextLike,
      initialSpec: TrialSpec,
      initialTestId?: string,
      fallbackBucket?: ReturnType<typeof createEmptyBucket>,
    ): Promise<void> {
      if (!ctx || instrumentedContexts.has(ctx)) return;
      instrumentedContexts.add(ctx);
      const bindingName = `__tmtPush_${randomBytes(8).toString('hex')}`;
      // Route browser flushes dynamically to `activeTestSlot` so contexts reused across tests attribute each
      // test's evaluations to that test rather than a closed earlier test bucket.
      await ctx.exposeBinding(bindingName, (_source, payload) => {
        bindingRouter.route(payload, { slot: activeTestSlot, fallbackBucket, initialTestId, hookTestId: runningTestId() });
      });
      await ctx.addInitScript({ content: buildBrowserInitScript(bindingName, initialSpec, initialTestId) });
      for (const existingPage of ctx.pages()) wrapPageLifecycle(existingPage);
      if (typeof ctx.on === 'function') {
        ctx.on('page', page => {
          wrapPageLifecycle(page);
          if (activeTestSlot) {
            syncPageFrames(page, activeTestSlot.spec, activeTestSlot.testId).catch(() => {});
          }
        });
      }
    }

    async function flushContextFrames(ctx: ContextLike): Promise<void> {
      if (!ctx) return;
      for (const page of ctx.pages()) {
        await flushPageFrames(page);
      }
    }

    const extended = pw.test.extend({
      _tmtLifecycle: [async ({}: Record<string, never>, use: (slot: TestSlot) => Promise<void>, testInfo: TestInfoLike) => {
        const spec = readTrialSpec();
        const testId = testInfo.testId;
        const bucket = createEmptyBucket();
        let serverBootStatic: Record<string, number> | undefined = undefined;
        let serverCooperating = false;

        if (!bootChecked && spec.phase === 'baseline') {
          bootChecked = true;
          const bootBucket = createEmptyBucket();
          const bootHarvest = await harvestOrigins(spec.origins);
          const spoolHad = drainSpoolDirectory(spoolDir, bootBucket);
          serverCooperating = bootHarvest.serverCooperating || (bootHarvest.totalOrigins === 0 && spoolHad);
          for (const snap of bootHarvest.snapshots) mergeRealmSnapshots(bootBucket, snap);
          serverBootStatic = bootBucket.mutantCoverage.static;
          for (const item of bootBucket.loadedComparisons) {
            if (!bucket.loadedComparisons.includes(item)) bucket.loadedComparisons.push(item);
          }
          for (const file of bootBucket.loadedFiles) {
            if (!bucket.loadedFiles.includes(file)) bucket.loadedFiles.push(file);
          }
          mergeRealmSnapshots(bucket, {
            mutantCoverage: { static: {}, perTest: {} },
            observed: bootBucket.observed,
            comparisons: bootBucket.comparisons,
          });
        } else if (!bootChecked) {
          bootChecked = true;
          const preHarvest = await harvestOrigins(spec.origins);
          serverCooperating = preHarvest.serverCooperating;
          if (spec.phase === 'trial') {
            // Preserve server-startup `hitCount` during isolated trials so `serverStatic` activation is verified!
            for (const snap of preHarvest.snapshots) mergeRealmSnapshots(bucket, snap);
            drainSpoolDirectory(spoolDir, bucket);
          } else {
            drainSpoolDirectory(spoolDir, createEmptyBucket());
          }
        }

        // Flush any stale data on reused manual contexts before switching to `testId`, then sync `testId` + trial spec.
        for (const ctx of openManualContexts) {
          await flushContextFrames(ctx);
          for (const page of ctx.pages()) await syncPageFrames(page, spec, testId);
        }

        // Coverage that pages opened in `beforeAll` reported before this test's slot started belongs to this test.
        bindingRouter.drainPendingInto(bucket, testId);

        const slot: TestSlot = { spec, testId, bucket };
        activeTestSlot = slot;
        publishState(spec, testId);
        try {
          await use(slot);
        } finally {
          for (const ctx of openManualContexts) await flushContextFrames(ctx);
          activeTestSlot = null;
          publishState(spec, undefined);
          const harvest = await harvestOrigins(spec.origins);
          const serverSnapshots = [...harvest.snapshots];
          const spoolHad = drainSpoolDirectory(spoolDir, bucket, {
            defaultTestId: testId,
            onSnapshot: snapshot => serverSnapshots.push(snapshot),
          });
          if (harvest.totalOrigins > 0) {
            serverCooperating = harvest.serverCooperating;
          } else if (spoolHad) {
            serverCooperating = true;
          }
          for (const snap of harvest.snapshots) {
            mergeRealmSnapshots(bucket, snap, { defaultTestId: testId });
          }
          appendFileSync(recordsFile, JSON.stringify({
            testId,
            file: testInfo.file ?? undefined,
            project: testInfo.project?.name ?? '',
            serverCooperating,
            ...(serverBootStatic ? { serverBootStatic } : {}),
            serverCoverage: snapshotCoverageIds(serverSnapshots),
            hitCount: bucket.hitCount,
            coverage: bucket.mutantCoverage,
            observed: bucket.observed,
            comparisons: bucket.comparisons,
            loadedComparisons: bucket.loadedComparisons,
            loadedFiles: bucket.loadedFiles,
            ...(slot.locatorSnapshot ? { locatorSnapshot: slot.locatorSnapshot } : {}),
          }) + '\n');
        }
      }, { auto: true, box: true }],

      // A nested beforeAll can use a document that still names the preceding test. Playwright runs
      // all-hooks-included fixtures for each suite hook, including afterAll after the last test's teardown.
      _tmtManualHooks: [async ({}: Record<string, never>, use: () => Promise<void>, testInfo: TestInfoLike) => {
        if (activeTestSlot) return use();
        const spec = readTrialSpec();
        for (const ctx of openManualContexts) {
          for (const page of ctx.pages()) await syncPageFrames(page, spec, testInfo.testId);
        }
        try {
          await use();
        } finally {
          // Publish hook observations while the router can still identify the test owning this hook.
          for (const ctx of openManualContexts) await flushContextFrames(ctx);
        }
      }, { auto: 'all-hooks-included', box: true }],

      browser: [async ({ browser }: { browser: BrowserLike }, use: (browser: BrowserLike) => Promise<void>) => {
        if (!browser) {
          await use(browser);
          return;
        }
        const wrapped = new Proxy(browser, {
          get(target, prop, receiver) {
            if (prop === 'newContext') {
              return async (...args: unknown[]) => {
                const ctx = await target.newContext(...args);
                const cur = activeTestSlot;
                const initSpec = cur?.spec ?? readTrialSpec();
                // Manual contexts can outlive their creating test. A new document inherits the live slot on flush.
                await instrumentContext(ctx, initSpec);
                openManualContexts.add(ctx);
                const origClose = ctx.close.bind(ctx);
                ctx.close = async (...closeArgs: unknown[]) => {
                  await flushContextFrames(ctx);
                  openManualContexts.delete(ctx);
                  return origClose(...closeArgs);
                };
                return ctx;
              };
            }
            if (prop === 'newPage') {
              return async (...args: unknown[]) => {
                const page = await target.newPage(...args);
                const ctx = page.context();
                const cur = activeTestSlot;
                const initSpec = cur?.spec ?? readTrialSpec();
                await instrumentContext(ctx, initSpec);
                wrapPageLifecycle(page);
                openManualContexts.add(ctx);
                const origClose = ctx.close.bind(ctx);
                ctx.close = async (...closeArgs: unknown[]) => {
                  await flushContextFrames(ctx);
                  openManualContexts.delete(ctx);
                  return origClose(...closeArgs);
                };
                return page;
              };
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === 'function' ? val.bind(target) : val;
          },
        });
        await use(wrapped);
      }, { scope: 'worker', box: true }],

      context: [async ({ context, _tmtLifecycle }: { context: ContextLike; _tmtLifecycle: TestSlot }, use: (context: ContextLike) => Promise<void>) => {
        if (context && _tmtLifecycle) {
          await instrumentContext(context, _tmtLifecycle.spec, _tmtLifecycle.testId, _tmtLifecycle.bucket);
        }
        try {
          await use(context);
        } finally {
          await flushContextFrames(context);
        }
      }, { box: true }],
    });

    const addedFixtures = extended[testTypeSym].fixtures.at(-1);
    pw.test[testTypeSym].fixtures.push(addedFixtures);
  }
}
