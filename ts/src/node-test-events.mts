import { workspaceName } from './vitest-reporter.mjs';
import { realpathSync } from 'node:fs';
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
