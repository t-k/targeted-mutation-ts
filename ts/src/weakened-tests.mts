import { execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AnalysisReport, ByteSpan, DiagnosticRecord, MutantRecord, TestCaseResult, TrialRunResult } from './types.mjs';
import { verdict } from './analysis.mjs';
import { inParallel } from './in-parallel.mjs';
import { rewrite } from './probe.mjs';
import { canonicalPath, checkRunnerBeforeCopy, copyEnvironment, copyPathIsExcluded, inside, resolveCopyExclusions, resolveCopyInclusions, runVitestAsync, withCopy } from './vitest.mjs';

interface SourceEditPayload {
  edit?: ByteSpan;
  replacement?: string;
}

interface WeakenedMutant extends MutantRecord {
  since?: unknown;
  site?: string;
  source?: SourceEditPayload;
  [sourceEditSymbol]?: SourceEditPayload;
}

interface WeakenedTestSpec {
  file: string;
  [key: string]: unknown;
}

interface WeakenedOptions {
  since?: string;
  'copy-exclude'?: string[];
  'copy-include'?: string[];
  concurrency?: number;
  testSpecs?: WeakenedTestSpec[];
  test?: string[];
  testProjects?: string[];
  config?: string;
  signal?: AbortSignal;
  timeout?: number;
  'isolated-trials'?: boolean;
  [key: string]: unknown;
}

interface WeakenedInfo {
  since: string;
  killedByOldTests: string[];
}

interface WeakenedRunResult extends TrialRunResult {
  tests?: TestCaseResult[];
}

interface WarmIpcMessage {
  ready?: boolean;
  id?: number;
  broken?: boolean;
  error?: string;
  result?: WeakenedRunResult;
  [key: string]: unknown;
}

type BaselineGateResult =
  | { ok: true; oldBaseline: WeakenedRunResult }
  | { ok: false; fallback: boolean };

const TEST_FILE_RE = /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/;
export const MAX_WEAKENED_TRIALS = 32;
const sourceEditSymbol = Symbol.for('targeted-mutation-ts/source-edit');
const weakenedSessionScript = fileURLToPath(new URL('./weakened-session.mjs', import.meta.url));

function git(root: string, args: string[]): Buffer {
  return execFileSync('git', ['--literal-pathspecs', '-C', root, ...args], {
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function toGitPath(file: string): string {
  return sep === '/' ? file : file.replaceAll(sep, '/');
}

function fromGitPath(file: string): string {
  return sep === '/' ? file : file.replaceAll('/', sep);
}

export function resolveRevision(root: string, revision: string): string | null {
  try {
    return git(root, ['rev-parse', '--verify', `${revision}^{commit}`]).toString('utf8').trim();
  } catch {
    return null;
  }
}

export interface ChangedTestFile {
  file: string;
  gitPath: string;
  oldContent: Buffer;
}

// Find test files modified since `revision` that also existed at `revision`.
export function changedTestFiles(root: string, revision: string): { revision: string | null; files: ChangedTestFile[] } {
  const rev = resolveRevision(root, revision);
  if (!rev) return { revision: null, files: [] };
  const raw = git(root, ['diff', '--name-only', '--relative', '--no-renames', '-z', rev, '--']);
  const paths = raw.toString('utf8').split('\0').filter(Boolean);
  const files: ChangedTestFile[] = [];
  for (const gitPath of paths) {
    if (!TEST_FILE_RE.test(gitPath)) continue;
    try {
      // `--relative` paths start at the project, which may be a subdirectory of the repository: `./` resolves them there.
      const oldContent = git(root, ['show', `${rev}:./${gitPath}`]);
      files.push({ file: fromGitPath(gitPath), gitPath, oldContent });
    } catch {
      // Newly added test file since `rev` has no older version to replay.
    }
  }
  return { revision: rev, files };
}

function mutantKey(mutant: WeakenedMutant): string {
  const file = mutant.location?.file ?? '';
  const edit = mutant.edit ?? [];
  return `${file}:${edit[0]}:${edit[1]}:${mutant.replacement ?? ''}`;
}

function isReplayableSurvivor(mutant: WeakenedMutant): boolean {
  return mutant?.status === 'survived' &&
    mutant.since === undefined &&
    Boolean(mutant.location?.file) &&
    Array.isArray(mutant.edit) && mutant.edit.length === 2 &&
    typeof mutant.replacement === 'string';
}

// Re-run surviving mutants against the test files as they were at `options.since`.
// Any survivor killed by the old tests is marked with `weakened: { since, killedByOldTests }`.
// The Vitest projects the run is limited to: those `--related` resolved the specs to, as in the main analysis.
export function weakenedTestProjects(options: WeakenedOptions = {}): string[] {
  return [...new Set((options.testProjects ?? []).filter(Boolean))];
}

export async function detectWeakenedTests(project: string, report: AnalysisReport, options: WeakenedOptions = {}): Promise<AnalysisReport> {
  if (!options.since || report?.evaluation !== 'evaluated' || report?.runner !== 'vitest') {
    return report;
  }
  const root = canonicalPath(project);
  const { revision, files: rawOldTests } = changedTestFiles(root, options.since);
  const exclusions = resolveCopyExclusions(root, options['copy-exclude'] ?? []);
  const inclusions = resolveCopyInclusions(root, options['copy-include'] ?? []);
  const oldTests = rawOldTests.filter(entry => !copyPathIsExcluded(root, resolve(root, entry.file), exclusions, inclusions));
  if (!revision || !oldTests.length) return report;

  const allSurvivors: WeakenedMutant[] = (report.mutants ?? []).filter(isReplayableSurvivor);
  const survivors: WeakenedMutant[] = allSurvivors.slice(0, MAX_WEAKENED_TRIALS);
  if (!survivors.length) return report;

  const safeWorkspaceTarget = (workspace: string, relFile: string): string => {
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

  const concurrency = Math.max(1, Math.min(options.concurrency ?? Math.max(1, availableParallelism() - 1), 8));
  // Only test files that actually changed since `revision` can catch a mutant that survived the current suite.
  // When `--test` is omitted, try narrowing to `oldTests` first (falling back to the full suite if Vitest
  // rejects any changed file as uncollected, e.g. a Playwright spec outside Vitest's include globs).
  const selected: WeakenedTestSpec[] | undefined = options.testSpecs?.length ? options.testSpecs : undefined;
  const explicit = options.test?.length || selected;
  const candidateTestFiles: string[] = selected ? [...new Set(selected.map(spec => spec.file))]
    : options.test?.length ? options.test : oldTests.map(entry => entry.file);
  let activeTestFiles: string[] | undefined = candidateTestFiles;
  // One project selection for the old-test baseline, each replay and the current-test control, warm or fresh: a
  // spec that two Vitest projects include would otherwise run under both in one of them and not in the other.
  checkRunnerBeforeCopy(root, 'vitest', options.config);
  const testProjects = weakenedTestProjects(options);
  const specsFor = (files?: string[]) => {
    if (!selected) return undefined;
    const allowed = new Set((files ?? []).map(file => resolve(root, file)));
    return selected.filter(spec => allowed.has(resolve(root, spec.file)));
  };

  const runWithOldTests = async (mutant: WeakenedMutant | null, testFilesOverride: string[] | undefined = activeTestFiles, { old = true } = {}): Promise<WeakenedRunResult> => {
    if (options.signal?.aborted) return { status: 'error', tests: [], errors: ['aborted'] };
    return withCopy(root, async (workspace: string, temp: string) => {
      if (old) {
        for (const entry of oldTests) {
          writeFileSync(safeWorkspaceTarget(workspace, entry.file), entry.oldContent);
        }
      }
      if (mutant) {
        const targetPath = inside(workspace, mutant.location.file);
        const originalBytes = readFileSync(targetPath);
        const srcEdit = mutant.source ?? mutant[sourceEditSymbol];
        const edit = srcEdit?.edit ?? mutant.edit;
        const replacement = srcEdit?.replacement ?? mutant.replacement;
        if (!edit || replacement === undefined) {
          throw new Error(`Missing source edit for mutant ${mutant.id}`);
        }
        writeFileSync(targetPath, rewrite(originalBytes, edit, replacement));
      }
      return runVitestAsync(workspace, temp, {
        concurrency: mutant ? concurrency : 1,
        product: true,
        config: options.config,
        testFiles: testFilesOverride,
        testProjects,
        testSpecs: specsFor(testFilesOverride),
        signal: options.signal,
        ...(options.timeout ? { timeout: options.timeout * 1000 } : {}),
      });
    }, { exclude: options['copy-exclude'], include: options['copy-include'] });
  };

  const checkedKeys = new Set<string>();
  const weakenedByKey = new Map<string, WeakenedInfo>();
  const weakenedBySite = new Map<string, WeakenedInfo>();
  const recordIfKilled = async (mutant: WeakenedMutant, run: WeakenedRunResult, oldBaseline: WeakenedRunResult) => {
    if (options.signal?.aborted || run.status === 'error' || run.status === 'timeout') return;
    const key = mutantKey(mutant);
    if (verdict(run, oldBaseline) === 'killed') {
      // The same selection with the current tests is the control: when it kills the mutant too, the kill comes from
      // which tests ran, not from a test that was weakened. Without a passing control nothing is claimed.
      // A selected test file deleted since the revision is not part of the current tests; when none is left, no
      // current test of the selection can kill the mutant.
      // Without a list (the full suite, after a narrowed baseline could not run) there is nothing to leave out.
      const currentTestFiles = activeTestFiles?.filter(file => existsSync(resolve(root, file)));
      const control = activeTestFiles?.length && !currentTestFiles?.length
        ? { status: 'passed' }
        : await runWithOldTests(mutant, currentTestFiles, { old: false });
      if (options.signal?.aborted) return;
      if (control.status === 'error' || control.status === 'timeout') return;
      checkedKeys.add(key);
      if (control.status !== 'passed') return;
      const killedByOldTests: string[] = (run.tests ?? [])
        .filter(t => t.status === 'failed')
        .map(t => `${t.file} > ${t.name}`);
      const info: WeakenedInfo = { since: revision, killedByOldTests };
      weakenedByKey.set(key, info);
      if (mutant.site) weakenedBySite.set(mutant.site, info);
    } else {
      checkedKeys.add(key);
    }
  };

  const startWarmWorker = (workspace: string, temp: string) => {
    for (const entry of oldTests) {
      writeFileSync(safeWorkspaceTarget(workspace, entry.file), entry.oldContent);
    }
    const timeoutMs = (options.timeout ?? 60) * 1000;
    const pidPath = resolve(temp, 'weakened.pid');
    const child = spawn(process.execPath, [weakenedSessionScript, workspace, options.config ?? '', JSON.stringify(testProjects)], {
      cwd: workspace,
      env: {
        ...process.env,
        ...copyEnvironment(temp),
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
    let childError: Error | null = null;
    const exitPromise = new Promise<void>(resolveExit => {
      child.once('exit', () => {
        childExited = true;
        // Cleanup stops whatever a PID file names; the number of a process that has ended can be reused.
        try { rmSync(pidPath, { force: true }); } catch {}
        resolveExit();
      });
      child.once('error', err => { childError = err; childExited = true; resolveExit(); });
    });
    const waitExit = (ms: number) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        exitPromise,
        new Promise<void>(r => { timer = setTimeout(r, ms); timer.unref?.(); }),
      ]).finally(() => clearTimeout(timer));
    };
    const terminate = async () => {
      if (child.pid) {
        try {
          if (process.platform !== 'win32') {
            // Always signal the process group even if the leader exited, so unref'd descendants are reaped.
            process.kill(-child.pid, 'SIGKILL');
          } else {
            try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
            if (!childExited) child.kill('SIGKILL');
          }
        } catch {}
        if (!childExited) await waitExit(2000);
      }
      rmSync(pidPath, { force: true });
    };
    let nextId = 1;
    const waitMessage = (predicate: (msg: WarmIpcMessage) => boolean, ms: number): Promise<WarmIpcMessage> => new Promise((resolveMsg, rejectMsg) => {
      if (options.signal?.aborted) { rejectMsg(new Error('aborted')); return; }
      if (childExited) { rejectMsg(childError ?? new Error('exit')); return; }
      const timer = setTimeout(() => { cleanup(); rejectMsg(new Error('timeout')); }, ms);
      const onMsg = (msg: WarmIpcMessage) => { if (predicate(msg)) { cleanup(); resolveMsg(msg); } };
      const onExit = () => { cleanup(); rejectMsg(new Error('exit')); };
      const onDisconnect = () => { cleanup(); rejectMsg(new Error('disconnect')); };
      const onError = (err: Error) => { cleanup(); rejectMsg(err); };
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
    const sendIpc = (payload: Record<string, unknown>) => new Promise<void>((resolveSend, rejectSend) => {
      if (childExited || !child.connected) { rejectSend(new Error('disconnect')); return; }
      try {
        child.send(payload, err => { if (err) rejectSend(err); else resolveSend(); });
      } catch (err) {
        rejectSend(err);
      }
    });
    return {
      async ready() {
        const msg = await waitMessage(m => m && 'ready' in m, timeoutMs);
        return Boolean(msg.ready);
      },
      async runWarm(payload: Record<string, unknown>): Promise<WeakenedRunResult> {
        const id = nextId++;
        await sendIpc({ id, testFiles: activeTestFiles, testSpecs: selected, ...payload });
        const res = await waitMessage(m => m && m.id === id, timeoutMs);
        if (res.broken || res.error || !res.result) throw new Error(res.error || 'warm session broken');
        return res.result;
      },
      async close() {
        try { await sendIpc({ close: true }); } catch {}
        await waitExit(1500);
        await terminate();
      },
      terminate,
    };
  };

  let handledWarm = false;
  if (!options['isolated-trials'] && !options.signal?.aborted) {
    const warmWorkerCount = Math.max(1, Math.min(concurrency, 4, survivors.length));
    let baselineResolve: (value: BaselineGateResult) => void = () => {};
    const baselineGate = new Promise<BaselineGateResult>(r => { baselineResolve = r; });
    let nextSurvivor = 0;

    const runLane = (laneIndex: number) => withCopy(root, async (workspace: string, temp: string) => {
      const worker = startWarmWorker(workspace, temp);
      let warmUsable = false;
      try {
        warmUsable = await worker.ready();
        if (laneIndex === 0) {
          if (!warmUsable) {
            baselineResolve({ ok: false, fallback: true });
            return false;
          }
          let oldBaseline = await worker.runWarm({});
          if ((oldBaseline.status === 'error' || oldBaseline.status === 'timeout') && !explicit && activeTestFiles?.length) {
            activeTestFiles = undefined;
            oldBaseline = await worker.runWarm({});
          }
          if (oldBaseline.status === 'error' || oldBaseline.status === 'timeout') {
            baselineResolve({ ok: false, fallback: true });
            return false;
          }
          if (oldBaseline.status !== 'passed') {
            // Retry baseline in isolated mode (e.g. if project uses pool:'forks' or process.chdir()).
            baselineResolve({ ok: false, fallback: true });
            await worker.close();
            return false;
          }
          baselineResolve({ ok: true, oldBaseline });
        }

        const gate = await baselineGate;
        if (!gate.ok) {
          if (warmUsable) await worker.close();
          return !('fallback' in gate && gate.fallback);
        }
        const { oldBaseline } = gate;

        while (!options.signal?.aborted) {
          const idx = nextSurvivor++;
          if (idx >= survivors.length) break;
          const mutant = survivors[idx];
          const srcEdit = mutant.source ?? mutant[sourceEditSymbol];
          const edit = srcEdit?.edit ?? mutant.edit;
          const replacement = srcEdit?.replacement ?? mutant.replacement;
          if (warmUsable) {
            try {
              const run = await worker.runWarm({ file: mutant.location.file, edit, replacement });
              if (run.status === 'error' || run.status === 'timeout') {
                throw new Error(`warm run ${run.status}`);
              }
              if (verdict(run, oldBaseline) === 'killed') {
                // Confirm warm kills in a fresh isolated copy so leftover filesystem/global state from
                // oldBaseline or an earlier trial can never cause a false-positive weakened report.
                const confirmed = await runWithOldTests(mutant);
                if (!options.signal?.aborted) await recordIfKilled(mutant, confirmed, oldBaseline);
              } else if (!options.signal?.aborted) {
                checkedKeys.add(mutantKey(mutant));
              }
              continue;
            } catch {
              warmUsable = false;
              await worker.terminate();
              if (options.signal?.aborted) break;
            }
          }
          const isolated = await runWithOldTests(mutant);
          if (!options.signal?.aborted) await recordIfKilled(mutant, isolated, oldBaseline);
        }

        if (warmUsable) await worker.close();
        return true;
      } catch {
        if (laneIndex === 0) baselineResolve({ ok: false, fallback: true });
        return false;
      } finally {
        await worker.terminate();
      }
    }, { exclude: options['copy-exclude'], include: options['copy-include'] });

    const laneResults = await Promise.all(Array.from({ length: warmWorkerCount }, (_, i) => runLane(i)));
    handledWarm = laneResults[0] === true;
  }

  if (!handledWarm && !options.signal?.aborted) {
    // Verify old tests compile and pass on the current production code before attributing weakened tests.
    let oldBaseline = await runWithOldTests(null, activeTestFiles);
    if ((oldBaseline.status === 'error' || oldBaseline.status === 'timeout') && !explicit && activeTestFiles?.length) {
      activeTestFiles = undefined;
      oldBaseline = await runWithOldTests(null, undefined);
    }
    if (options.signal?.aborted || oldBaseline.status !== 'passed') {
      return report;
    }

    await inParallel(survivors, concurrency, async (mutant: WeakenedMutant) => {
      if (options.signal?.aborted) return;
      const run = await runWithOldTests(mutant);
      if (options.signal?.aborted) return;
      await recordIfKilled(mutant, run, oldBaseline);
    });
  }

  const checkedCount = checkedKeys.size;
  const uncheckedCount = Math.max(0, allSurvivors.length - checkedCount);
  if (!weakenedByKey.size && (uncheckedCount === 0 || options.signal?.aborted)) return report;

  const mutants = (report.mutants ?? []).map((mutant: WeakenedMutant) => {
    const info = weakenedByKey.get(mutantKey(mutant));
    return info ? { ...mutant, weakened: info } : mutant;
  });

  const diagnostics = (report.diagnostics ?? []).map((diag: DiagnosticRecord) => {
    const byMutation = (diag.mutations ?? [])
      .map(m => {
        const edit = Array.isArray(m.edit) ? m.edit : undefined;
        return weakenedByKey.get(`${diag.location?.file ?? ''}:${edit?.[0]}:${edit?.[1]}:${m.replacement ?? ''}`);
      })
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
      checked: checkedCount,
      totalSurvivors: allSurvivors.length,
      unchecked: uncheckedCount,
      limit: MAX_WEAKENED_TRIALS,
      changedTests: oldTests.map(entry => entry.file),
    },
  };
}
