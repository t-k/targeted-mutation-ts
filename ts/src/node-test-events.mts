import type { NodeTestEvent } from './node-test.mjs';
import { workspaceName } from './vitest-reporter.mjs';
import { pathToFileURL } from 'node:url';
import { readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';

// The events of `node:test` in the form that `classifyNodeTestEvents` reads. The runner of a trial in processes of
// its own and the worker that stays alive both write them.

export interface SerializedError {
  message: string;
  failureType?: string;
  code?: string;
  exitCode?: number;
  signal?: string;
}

export interface RunnerEventEntry {
  type: string;
  file: string | undefined;
  name: string;
  nesting: number;
  testNumber: unknown;
  line: unknown;
  column: unknown;
  skip?: true | string;
  todo?: true | string;
  testType?: string;
  error?: SerializedError;
}

export interface NodeTestEventData {
  file?: unknown;
  name?: unknown;
  nesting?: unknown;
  testNumber?: unknown;
  line?: unknown;
  column?: unknown;
  skip?: unknown;
  todo?: unknown;
  details?: { type?: unknown; error?: unknown };
}

export function canonicalPath(path: string): string {
  try {
    const resolved = realpathSync(path);
    if (process.platform !== 'win32') return resolved;
    const native = realpathSync.native(resolved);
    return !resolved.startsWith('\\\\') && native.startsWith('\\\\') ? resolved : native;
  } catch {
    return path;
  }
}

export function normalizeFile(workspace: string, file: unknown): string | undefined {
  if (typeof file !== 'string' || !file) return undefined;
  const resolved = canonicalPath(resolve(workspace, file));
  const rel = relative(workspace, resolved);
  return sep === '/' ? rel : rel.replaceAll(sep, '/');
}

function serializeError(error: unknown): SerializedError | undefined {
  if (!error) return undefined;
  const err = error as { exitCode?: unknown; signal?: unknown; cause?: unknown; message?: unknown; failureType?: unknown; code?: unknown };
  const cause = err.cause && typeof err.cause === 'object'
    ? (err.cause as { message?: unknown; code?: unknown })
    : null;
  const rawMessage = cause?.message ?? err.message ?? String(error);
  return {
    message: String(rawMessage),
    ...(typeof err.exitCode === 'number' ? { exitCode: err.exitCode } : {}),
    ...(typeof err.signal === 'string' ? { signal: err.signal } : {}),
    ...(err.failureType ? { failureType: String(err.failureType) } : {}),
    ...(cause?.code ?? err.code ? { code: String(cause?.code ?? err.code) } : {}),
  };
}

export const isTestEvent = (type: string): boolean => type === 'test:start' || type === 'test:pass' || type === 'test:fail';

export function serializeTestEvent(workspace: string, type: string, data: NodeTestEventData): RunnerEventEntry {
  const name = String(data.name ?? '');
  const entry: RunnerEventEntry = {
    type,
    file: normalizeFile(workspace, data.file),
    name: /[\\/]/.test(name) ? workspaceName(name, workspace, canonicalPath(workspace)) : name,
    nesting: Number(data.nesting ?? 0),
    testNumber: data.testNumber,
    line: data.line,
    column: data.column,
  };
  if (type === 'test:start') return entry;
  if (data.skip !== undefined && data.skip !== false) entry.skip = data.skip === true ? true : String(data.skip);
  if (data.todo !== undefined && data.todo !== false) entry.todo = data.todo === true ? true : String(data.todo);
  if (data.details?.type) entry.testType = String(data.details.type);
  if (type === 'test:fail') entry.error = serializeError(data.details?.error);
  return entry;
}

// Node reports exceptions after a test has ended through a diagnostic and a separate file failure.
export const lateTestError = /triggered an (?:uncaughtException|unhandledRejection) event(?:, caught by the test runner)?\.$/;

// Check every chunk before the runner discards the middle of long diagnostics.
export const environmentError = /\b(?:EADDRINUSE|EADDRNOTAVAIL|ECONNREFUSED|ECONNRESET|ECONNABORTED|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|EMFILE|ENFILE|ENOSPC|ENOMEM|EAGAIN|ENOENT|EACCES|EPERM|EROFS|EIO|EISDIR|ENOTDIR|EBUSY|ERR_DLOPEN_FAILED|ERR_UNKNOWN_BUILTIN_MODULE|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_PACKAGE_[A-Z_]+|ERR_UNSUPPORTED_DIR_IMPORT|ERR_UNKNOWN_FILE_EXTENSION|Cannot find (?:module|package)|SyntaxError|TSError|TransformError|Unable to compile TypeScript|(?:Transform|Build) failed with \d+ errors?|socket hang up|out of memory)\b/i;

// Failures `node:test` attributes to a test or suite although no assertion in its body rejected.
export const runtimeFailureTypes = new Set(['hookFailed', 'uncaughtException', 'unhandledRejection']);

// A supervisor timeout can terminate the runner before it publishes the final report.
// Empty markers retain only the kind of failure, once per file. Report replay uses the same logic in memory.
export function timeoutRecorder(report?: string) {
  const seen = new Set<string>();
  let timedOut = false;
  function record(entry?: Pick<NodeTestEvent, 'type' | 'testType' | 'todo' | 'skip' | 'error'>) {
    if (timedOut) return;
    if (entry?.error?.failureType === 'testTimeoutFailure') {
      timedOut = true;
      return;
    }
    if (entry && (entry.type !== 'test:fail' || entry.todo !== undefined || entry.skip !== undefined)) return;
    const kind = entry?.error?.failureType;
    const runtime = !entry || (kind !== undefined && runtimeFailureTypes.has(kind));
    if (!runtime && (entry.testType !== 'test' || entry.error?.exitCode !== undefined || entry.error?.signal ||
      kind === 'cancelledByParent' || kind === 'subtestsFailed')) return;
    const suffix = runtime ? '.runtime' : '.failure';
    if (seen.has(suffix)) return;
    seen.add(suffix);
    if (!report) return;
    try { writeFileSync(report + suffix, ''); } catch { /* Diagnostics must not interrupt the run. */ }
  }
  record.resetFile = () => {
    if (timedOut) return;
    if (report) {
      for (const suffix of seen) {
        try { rmSync(report + suffix, { force: true }); } catch { /* Best-effort diagnostics. */ }
      }
    }
    seen.clear();
  };
  record.snapshot = () => ({ timedOut, priorFailure: seen.has('.failure'), priorRuntimeError: seen.has('.runtime') });
  return record;
}

// Trial entry point. The supervisor owns process-group cleanup, including escalation to SIGKILL.
async function runTrial(manifestPath: string) {
  const { run } = await import('node:test');
  const { workspace: root, files, timeout, report, bail, execArgv } = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    workspace: string; files: string[]; timeout: number; report: string; bail?: boolean; execArgv?: string[];
  };
  const workspace = canonicalPath(root);
  const recordTimeoutEvidence = timeoutRecorder(report);
  const events: Array<RunnerEventEntry | Record<string, unknown>> = [];
  const stderr = new Map<string, string>();
  const environmentFiles = new Set<string>();
  let suspectFailure = false;
  const pending = new Set(files.map(file => normalizeFile(workspace, file)));
  const suites = new Set<string>();
  const location = (data: NodeTestEventData) => JSON.stringify([data.file, data.line, data.column, data.name, data.nesting]);
  let success = true;
  let timer: NodeJS.Timeout | undefined;
  let fileHasFailedTest = false;

  function finishFile() {
    recordTimeoutEvidence.resetFile();
    clearTimeout(timer);
    timer = undefined;
    suspectFailure = false;
    fileHasFailedTest = false;
    suites.clear();
  }

  function publish(cut: boolean, error?: string) {
    const notRun = cut || bail ? [...pending] : [];
    const payload = { workspace, events, summary: { success: success && !cut }, notRun, error,
      environmentFiles: [...environmentFiles], fileStderr: Object.fromEntries(stderr), bailed: cut };
    writeFileSync(report + '.part', JSON.stringify(payload));
    renameSync(report + '.part', report);
    process.exitCode = success && !cut && !error ? 0 : 1;
  }

  try {
    for (const selected of bail && files.length ? files.map(file => [file]) : [files]) {
      let current = bail ? normalizeFile(workspace, selected[0]) : undefined;
      pending.delete(current);
      let passed: boolean | undefined;
      let runtimeFailure = false;
      const stream = run({ cwd: workspace, isolation: 'process', concurrency: 1, timeout, execArgv,
        ...(selected.length ? { files: selected } : {}) });
      for await (const { type, data } of stream) {
        if (type === 'test:dequeue') {
          // File-only results have no per-file summary. Track the process as it starts.
          if (!bail && data.nesting === 0 && data.line === 1 && data.column === 1) {
            const file = normalizeFile(workspace, data.file);
            if (pending.delete(file) || (!files.length && data.name === data.file)) {
              finishFile();
              current = file;
            }
          }
          if (data.type === 'suite') suites.add(location(data));
        } else if (type === 'test:stderr') {
          const file = normalizeFile(workspace, data.file) ?? current ?? '';
          const text = (stderr.get(file) ?? '') + data.message;
          if (environmentError.test(text)) {
            environmentFiles.add(file);
            if (!current || file === current) clearTimeout(timer);
          }
          stderr.set(file, text.length <= 2000 ? text : text.slice(0, 1000) + '\n' + text.slice(-1000));
        } else if (type === 'test:diagnostic' && lateTestError.test(data.message)) {
          recordTimeoutEvidence();
          events.push({ type, file: normalizeFile(workspace, data.file), message: data.message });
        } else if (type === 'test:summary') {
          if (!data.file) passed = data.success;
          else {
            // A failure in a completed file must never cut the next file.
            finishFile();
            events.push({ type: 'test:file-summary', file: normalizeFile(workspace, data.file), durationMs: data.duration_ms });
          }
        } else if (isTestEvent(type)) {
          const entry = serializeTestEvent(workspace, type, data);
          if (type === 'test:start' && suites.has(location(data))) entry.testType = 'suite';
          events.push(entry);
          if (type !== 'test:fail') continue;
          recordTimeoutEvidence(entry);
          if (entry.todo !== undefined || entry.skip !== undefined) continue;
          const error = entry.error;
          const kind = error?.failureType;
          const runtime = (kind !== undefined && runtimeFailureTypes.has(kind));
          runtimeFailure ||= runtime;
          const cause = (data.details?.error as { cause?: { name?: string } })?.cause;
          suspectFailure ||= environmentError.test([cause?.name, error?.code, error?.message].join(' '));
          const file = current ?? entry.file;
          if (suspectFailure || environmentFiles.has(file ?? '')) {
            clearTimeout(timer);
            continue;
          }
          const isFailedTest = entry.testType === 'test' &&
            error?.exitCode === undefined && !error?.signal && !(entry.name === entry.file && entry.line === 1);
          if (isFailedTest) fileHasFailedTest = true;
          if (!fileHasFailedTest) continue;
          if (!runtime && (!isFailedTest || kind !== 'testCodeFailure')) continue;
          // Drain simultaneous stderr and let a normally finishing file keep its complete inventory.
          timer ??= setTimeout(() => {
            events.push({ type: 'test:file-summary', file });
            publish(true);
            // Windows cannot enumerate descendants after their parent exits.
            if (process.platform === 'win32') {
              process.getBuiltinModule('node:child_process').spawnSync('taskkill', ['/PID', String(process.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
            }
            process.exit(1);
          }, 100);
        }
      }
      finishFile();
      if (passed === undefined) throw new Error('Node test runner did not report a final summary');
      success &&= passed === true;
      if (bail && (!passed || runtimeFailure)) break;
    }
  } catch (error) {
    finishFile();
    publish(false, String(error));
    return;
  }
  publish(false);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await runTrial(process.argv[2]);
