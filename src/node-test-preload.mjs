import { randomUUID } from 'node:crypto';
import { realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { afterEach, beforeEach } from 'node:test';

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

  const testStack = [];
  const occurrences = new Map();
  let observedFile = normalizeFile(workspace, process.argv[1] ?? '');

  beforeEach(t => {
    const relFile = normalizeFile(workspace, t?.filePath) || observedFile;
    if (relFile && !observedFile) observedFile = relFile;
    const fullName = String(t?.fullName ?? t?.name ?? '');
    const occKey = JSON.stringify([relFile, fullName]);
    const occ = occurrences.get(occKey) ?? 0;
    occurrences.set(occKey, occ + 1);
    const testId = JSON.stringify([relFile, fullName, occ]);
    testStack.push(ns.currentTestId);
    ns.currentTestId = testId;
  });

  afterEach(() => {
    ns.currentTestId = testStack.length ? testStack.pop() : undefined;
  });

  let flushed = false;
  process.on('exit', () => {
    if (flushed) return;
    flushed = true;
    try {
      const payload = {
        file: observedFile,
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
