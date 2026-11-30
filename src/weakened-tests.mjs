import { execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verdict } from './analysis.mjs';
import { inParallel } from './in-parallel.mjs';
import { rewrite } from './probe.mjs';
import { canonicalPath, copyPathIsExcluded, inside, resolveCopyExclusions, resolveCopyInclusions, runVitestAsync, withCopy } from './vitest.mjs';

const TEST_FILE_RE = /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/;
const MAX_WEAKENED_TRIALS = 32;
const sourceEditSymbol = Symbol.for('targeted-mutation-ts/source-edit');
const weakenedSessionScript = fileURLToPath(new URL('./weakened-session.mjs', import.meta.url));

function git(root, args) {
  return execFileSync('git', ['--literal-pathspecs', '-C', root, ...args], {
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function toGitPath(file) {
  return sep === '/' ? file : file.replaceAll(sep, '/');
}

function fromGitPath(file) {
  return sep === '/' ? file : file.replaceAll('/', sep);
}

export function resolveRevision(root, revision) {
  try {
    return git(root, ['rev-parse', '--verify', `${revision}^{commit}`]).toString('utf8').trim();
  } catch {
    return null;
  }
}

// Find test files modified since `revision` that also existed at `revision`.
export function changedTestFiles(root, revision) {
  const rev = resolveRevision(root, revision);
  if (!rev) return { revision: null, files: [] };
  const raw = git(root, ['diff', '--name-only', '--relative', '--no-renames', '-z', rev, '--']);
  const paths = raw.toString('utf8').split('\0').filter(Boolean);
  const files = [];
  for (const gitPath of paths) {
    if (!TEST_FILE_RE.test(gitPath)) continue;
    try {
      const oldContent = git(root, ['show', `${rev}:${gitPath}`]);
      files.push({ file: fromGitPath(gitPath), gitPath, oldContent });
    } catch {
      // Newly added test file since `rev` has no older version to replay.
    }
  }
  return { revision: rev, files };
}

function mutantKey(mutant) {
  const file = mutant.location?.file ?? '';
  const edit = mutant.edit ?? [];
  return `${file}:${edit[0]}:${edit[1]}:${mutant.replacement ?? ''}`;
}

function isReplayableSurvivor(mutant) {
  return mutant?.status === 'survived' &&
    mutant.since === undefined &&
    mutant.location?.file &&
    Array.isArray(mutant.edit) && mutant.edit.length === 2 &&
    typeof mutant.replacement === 'string';
}

// Re-run surviving mutants against the test files as they were at `options.since`.
// Any survivor killed by the old tests is marked with `weakened: { since, killedByOldTests }`.
export async function detectWeakenedTests(project, report, options = {}) {
  if (!options.since || report?.evaluation !== 'evaluated' || report?.runner !== 'vitest') {
    return report;
  }
  const root = canonicalPath(project);
  const { revision, files: rawOldTests } = changedTestFiles(root, options.since);
  const exclusions = resolveCopyExclusions(root, options['copy-exclude'] ?? []);
  const inclusions = resolveCopyInclusions(root, options['copy-include'] ?? []);
  const oldTests = rawOldTests.filter(entry => !copyPathIsExcluded(root, resolve(root, entry.file), exclusions, inclusions));
  if (!revision || !oldTests.length) return report;

  const survivors = (report.mutants ?? []).filter(isReplayableSurvivor).slice(0, MAX_WEAKENED_TRIALS);
  if (!survivors.length) return report;

  const safeWorkspaceTarget = (workspace, relFile) => {
    const realWorkspace = canonicalPath(workspace);
    const target = resolve(realWorkspace, relFile);
    const fromRoot = relative(realWorkspace, target);
    if (!fromRoot || isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith('..' + sep)) {
      throw new Error(`Path escapes the workspace: ${relFile}`);
    }
    // Walk every path segment to ensure no existing parent or target is a symlink escaping the workspace.
    const parts = fromRoot.split(sep);
    let cursor = realWorkspace;
    for (let i = 0; i < parts.length; i++) {
      cursor = resolve(cursor, parts[i]);
      if (existsSync(cursor)) {
        const st = lstatSync(cursor);
        if (st.isSymbolicLink()) {
          throw new Error(`Refusing to write through symbolic link in workspace: ${relFile}`);
        }
        const realCursor = canonicalPath(cursor);
        const relCheck = relative(realWorkspace, realCursor);
        if (relCheck === '..' || relCheck.startsWith('..' + sep) || isAbsolute(relCheck)) {
          throw new Error(`Path escapes the workspace: ${relFile}`);
        }
      } else if (i < parts.length - 1) {
        mkdirSync(cursor);
      }
    }
    return target;
  };

  const runWithOldTests = async mutant => {
    if (options.signal?.aborted) return { status: 'error', tests: [], errors: ['aborted'] };
    return withCopy(root, async (workspace, temp) => {
      for (const entry of oldTests) {
        writeFileSync(safeWorkspaceTarget(workspace, entry.file), entry.oldContent);
      }
      if (mutant) {
        const targetPath = inside(workspace, mutant.location.file);
        const originalBytes = readFileSync(targetPath);
        const srcEdit = mutant.source ?? mutant[sourceEditSymbol];
        const edit = srcEdit?.edit ?? mutant.edit;
        const replacement = srcEdit?.replacement ?? mutant.replacement;
        writeFileSync(targetPath, rewrite(originalBytes, edit, replacement));
      }
      return runVitestAsync(workspace, temp, {
        product: true,
        config: options.config,
        testFiles: options.test,
        signal: options.signal,
        ...(options.timeout ? { timeout: options.timeout * 1000 } : {}),
      });
    }, { exclude: options['copy-exclude'], include: options['copy-include'] });
  };

  const weakenedByKey = new Map();
  const weakenedBySite = new Map();
  const recordIfKilled = (mutant, run, oldBaseline) => {
    if (verdict(run, oldBaseline) === 'killed') {
      const killedByOldTests = (run.tests ?? [])
        .filter(t => t.status === 'failed')
        .map(t => `${t.file} > ${t.name}`);
      const info = { since: revision, killedByOldTests };
      weakenedByKey.set(mutantKey(mutant), info);
      if (mutant.site) weakenedBySite.set(mutant.site, info);
    }
  };

  let handledWarm = false;
  if (!options['isolated-trials'] && !options.signal?.aborted) {
    handledWarm = await withCopy(root, async (workspace, temp) => {
      for (const entry of oldTests) {
        writeFileSync(safeWorkspaceTarget(workspace, entry.file), entry.oldContent);
      }
      const timeoutMs = (options.timeout ?? 60) * 1000;
      const pidPath = resolve(temp, 'weakened.pid');
      const child = spawn(process.execPath, [weakenedSessionScript, workspace, options.config ?? ''], {
        cwd: workspace,
        env: {
          ...process.env,
          CI: 'true',
          VITEST_FS_MODULE_CACHE: 'false',
          VITEST_FS_MODULE_CACHE_PATH: resolve(temp, 'fs-cache'),
        },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        detached: process.platform !== 'win32',
      });
      if (child.pid) {
        try { writeFileSync(pidPath, String(child.pid)); } catch {}
      }
      let childExited = false;
      let childError = null;
      const exitPromise = new Promise(resolveExit => {
        child.once('exit', () => { childExited = true; resolveExit(); });
        child.once('error', err => { childError = err; childExited = true; resolveExit(); });
      });
      const waitExit = ms => {
        let timer;
        return Promise.race([
          exitPromise,
          new Promise(r => { timer = setTimeout(r, ms); timer.unref?.(); }),
        ]).finally(() => clearTimeout(timer));
      };
      const terminateChild = async () => {
        if (!childExited && child.pid) {
          try {
            if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
            else child.kill('SIGKILL');
          } catch {}
          await waitExit(2000);
        }
        rmSync(pidPath, { force: true });
      };
      let nextId = 1;
      const waitMessage = (predicate, ms) => new Promise((resolveMsg, rejectMsg) => {
        if (options.signal?.aborted) { rejectMsg(new Error('aborted')); return; }
        if (childExited) { rejectMsg(childError ?? new Error('exit')); return; }
        const timer = setTimeout(() => { cleanup(); rejectMsg(new Error('timeout')); }, ms);
        const onMsg = msg => { if (predicate(msg)) { cleanup(); resolveMsg(msg); } };
        const onExit = () => { cleanup(); rejectMsg(new Error('exit')); };
        const onDisconnect = () => { cleanup(); rejectMsg(new Error('disconnect')); };
        const onError = err => { cleanup(); rejectMsg(err); };
        const onAbort = () => { cleanup(); rejectMsg(new Error('aborted')); };
        const cleanup = () => {
          clearTimeout(timer);
          child.off('message', onMsg);
          child.off('exit', onExit);
          child.off('disconnect', onDisconnect);
          child.off('error', onError);
          options.signal?.removeEventListener('abort', onAbort);
        };
        child.on('message', onMsg);
        child.on('exit', onExit);
        child.on('disconnect', onDisconnect);
        child.on('error', onError);
        options.signal?.addEventListener('abort', onAbort, { once: true });
      });
      const sendIpc = payload => new Promise((resolveSend, rejectSend) => {
        if (childExited || !child.connected) { rejectSend(new Error('disconnect')); return; }
        try {
          child.send(payload, err => { if (err) rejectSend(err); else resolveSend(); });
        } catch (err) {
          rejectSend(err);
        }
      });
      try {
        const ready = await waitMessage(m => m && 'ready' in m, timeoutMs);
        if (!ready.ready) return false;
        const runWarm = async payload => {
          const id = nextId++;
          await sendIpc({ id, testFiles: options.test, ...payload });
          const res = await waitMessage(m => m && m.id === id, timeoutMs);
          if (res.broken || res.error) throw new Error(res.error || 'warm session broken');
          return res.result;
        };
        const oldBaseline = await runWarm({});
        if (oldBaseline.status === 'error' || oldBaseline.status === 'timeout') {
          // Runner/session error on baseline: fall back to isolated baseline & trials.
          return false;
        }
        if (oldBaseline.status !== 'passed') {
          try { await sendIpc({ close: true }); } catch {}
          return true;
        }
        let warmUsable = true;
        for (const mutant of survivors) {
          if (options.signal?.aborted) break;
          const srcEdit = mutant.source ?? mutant[sourceEditSymbol];
          const edit = srcEdit?.edit ?? mutant.edit;
          const replacement = srcEdit?.replacement ?? mutant.replacement;
          if (warmUsable) {
            try {
              const run = await runWarm({ file: mutant.location.file, edit, replacement });
              if (run.status === 'error' || run.status === 'timeout') {
                throw new Error(`warm run ${run.status}`);
              }
              recordIfKilled(mutant, run, oldBaseline);
              continue;
            } catch {
              // Invalidate and terminate the warm child before switching remaining trials to isolated runs.
              warmUsable = false;
              await terminateChild();
              if (options.signal?.aborted) break;
            }
          }
          const isolated = await runWithOldTests(mutant);
          recordIfKilled(mutant, isolated, oldBaseline);
        }
        if (warmUsable) {
          try { await sendIpc({ close: true }); } catch {}
          await waitExit(1500);
        }
        return true;
      } catch {
        return false;
      } finally {
        await terminateChild();
      }
    }, { exclude: options['copy-exclude'], include: options['copy-include'] });
  }

  if (!handledWarm && !options.signal?.aborted) {
    // Verify old tests compile and pass on the current production code before attributing weakened tests.
    const oldBaseline = await runWithOldTests(null);
    if (options.signal?.aborted || oldBaseline.status !== 'passed') {
      return report;
    }

    const concurrency = Math.max(1, Math.min(options.concurrency ?? Math.max(1, availableParallelism() - 1), 8));
    await inParallel(survivors, concurrency, async mutant => {
      if (options.signal?.aborted) return;
      const run = await runWithOldTests(mutant);
      if (options.signal?.aborted) return;
      recordIfKilled(mutant, run, oldBaseline);
    });
  }

  if (!weakenedByKey.size) return report;

  const mutants = (report.mutants ?? []).map(mutant => {
    const info = weakenedByKey.get(mutantKey(mutant));
    return info ? { ...mutant, weakened: info } : mutant;
  });

  const diagnostics = (report.diagnostics ?? []).map(diag => {
    const byMutation = (diag.mutations ?? [])
      .map(m => weakenedByKey.get(`${diag.location?.file ?? ''}:${m.edit?.[0]}:${m.edit?.[1]}:${m.replacement ?? ''}`))
      .find(Boolean);
    return byMutation ? { ...diag, weakened: byMutation } : diag;
  });

  return {
    ...report,
    mutants,
    diagnostics,
    weakened: {
      since: revision,
      count: weakenedByKey.size,
      changedTests: oldTests.map(entry => entry.file),
    },
  };
}
