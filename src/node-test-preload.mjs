import cp from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync, renameSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, relative, resolve, sep } from 'node:path';

const obsDir = process.env.TMT_NODE_OBS_DIR;
const rawWorkspace = process.env.TMT_WORKSPACE;

function canonicalPath(p) {
  try {
    const resolved = realpathSync(p);
    if (process.platform !== 'win32') return resolved;
    const native = realpathSync.native(resolved);
    return !resolved.startsWith('\\\\') && native.startsWith('\\\\') ? resolved : native;
  } catch {
    return p;
  }
}

function normalizeFile(workspace, file) {
  if (typeof file !== 'string' || !file || !workspace) return '';
  const resolved = canonicalPath(resolve(workspace, file));
  const rel = relative(workspace, resolved);
  return sep === '/' ? rel : rel.replaceAll(sep, '/');
}

if (obsDir && rawWorkspace) {
  const workspace = canonicalPath(rawWorkspace);
  const sessionKey = Symbol.for('targeted-mutation-ts/session');
  globalThis[sessionKey] = { phase: 'baseline' };
  const ns = globalThis.__stryker__ || (globalThis.__stryker__ = {});
  ns.activeMutant = undefined;
  ns.currentTestId = undefined;
  ns.mutantCoverage = ns.mutantCoverage || { static: {}, perTest: {} };
  ns.observed = ns.observed || {};
  ns.comparisons = ns.comparisons || {};
  ns.loadedComparisons = ns.loadedComparisons || [];
  ns.loadedFiles = ns.loadedFiles || [];

  let untrackedChildSpawned = false;
  const checkSpawnArgs = args => {
    const opts = args.find(a => a && typeof a === 'object' && !Array.isArray(a));
    if (opts && Object.hasOwn(opts, 'env') && opts.env) {
      if (!opts.env.TMT_NODE_OBS_DIR || !String(opts.env.NODE_OPTIONS ?? '').includes('node-test-preload.mjs')) {
        untrackedChildSpawned = true;
      }
    }
  };
  for (const fnName of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
    const orig = cp[fnName];
    if (typeof orig !== 'function') continue;
    cp[fnName] = function wrappedChildProcess(...args) {
      try { checkSpawnArgs(args); } catch {}
      return orig.apply(this, args);
    };
  }
  try { syncBuiltinESMExports(); } catch {}

  const activeTests = [];
  let concurrentTestsDetected = false;
  const occurrences = new Map();
  let observedFile = normalizeFile(workspace, process.argv[1] ?? '');

  // Only register node:test hooks inside test runner processes (not child processes spawned by tests).
  if (process.env.NODE_TEST_CONTEXT) {
    const { afterEach, beforeEach } = await import('node:test');
    beforeEach(t => {
      const relFile = normalizeFile(workspace, t?.filePath) || observedFile;
      if (relFile && !observedFile) observedFile = relFile;
      const fullName = String(t?.fullName ?? t?.name ?? '');
      const occKey = JSON.stringify([relFile, fullName]);
      const occ = occurrences.get(occKey) ?? 0;
      occurrences.set(occKey, occ + 1);
      const testId = JSON.stringify([relFile, fullName, occ]);
      activeTests.push(testId);
      if (activeTests.length > 1) {
        concurrentTestsDetected = true;
        ns.currentTestId = '__tmt_concurrent__';
      } else {
        ns.currentTestId = testId;
      }
    });
    afterEach(() => {
      if (activeTests.length) activeTests.pop();
      ns.currentTestId = activeTests.length > 1 ? '__tmt_concurrent__'
        : activeTests.length === 1 ? (concurrentTestsDetected ? '__tmt_concurrent__' : activeTests[0])
          : undefined;
    });
  }

  let flushed = false;
  process.on('exit', () => {
    if (flushed) return;
    flushed = true;
    try {
      const payload = {
        file: observedFile,
        isChildProcess: !process.env.NODE_TEST_CONTEXT,
        ...(untrackedChildSpawned ? { untrackedChildSpawned: true } : {}),
        ...(concurrentTestsDetected ? { concurrentTestsDetected: true } : {}),
        coverage: ns.mutantCoverage ?? { static: {}, perTest: {} },
        observed: ns.observed ?? {},
        comparisons: ns.comparisons ?? {},
        loadedComparisons: ns.loadedComparisons ?? [],
        loadedFiles: ns.loadedFiles ?? [],
      };
      const outPath = join(obsDir, `${process.pid}-${randomUUID()}.json`);
      writeFileSync(outPath + '.part', JSON.stringify(payload), 'utf8');
      renameSync(outPath + '.part', outPath);
    } catch {
      // Missing observation file is detected by the parent and safely triggers fallback.
    }
  });
}
