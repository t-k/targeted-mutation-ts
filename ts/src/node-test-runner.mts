import { readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { run } from 'node:test';

interface SerializedError {
  message: string;
  failureType?: string;
  code?: string;
}

interface RunnerEventEntry {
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

function canonicalPath(path: string): string {
  try {
    const resolved = realpathSync(path);
    if (process.platform !== 'win32') return resolved;
    const native = realpathSync.native(resolved);
    return !resolved.startsWith('\\\\') && native.startsWith('\\\\') ? resolved : native;
  } catch {
    return path;
  }
}

function normalizeFile(workspace: string, file: unknown): string | undefined {
  if (typeof file !== 'string' || !file) return undefined;
  const resolved = canonicalPath(resolve(workspace, file));
  const rel = relative(workspace, resolved);
  return sep === '/' ? rel : rel.replaceAll(sep, '/');
}

function serializeError(error: unknown): SerializedError | undefined {
  if (!error) return undefined;
  const err = error as { cause?: unknown; message?: unknown; failureType?: unknown; code?: unknown };
  const cause = err.cause && typeof err.cause === 'object'
    ? (err.cause as { message?: unknown; code?: unknown })
    : null;
  const rawMessage = cause?.message ?? err.message ?? String(error);
  return {
    message: String(rawMessage),
    ...(err.failureType ? { failureType: String(err.failureType) } : {}),
    ...(cause?.code ?? err.code ? { code: String(cause?.code ?? err.code) } : {}),
  };
}

const manifestPath = process.argv[2];
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const workspace = canonicalPath(manifest.workspace);
const files = Array.isArray(manifest.files) ? manifest.files : [];
const reportPath = manifest.report;
const timeout = typeof manifest.timeout === 'number' && manifest.timeout > 0 ? manifest.timeout : undefined;
const execArgv = Array.isArray(manifest.execArgv) && manifest.execArgv.length ? manifest.execArgv : undefined;

// One run per file, in the given order, until a file fails: a trial needs one failure, not all of them.
const bail = manifest.bail === true && files.length > 0;

const RUNTIME_FAILURES = new Set(['hookFailed', 'uncaughtException', 'unhandledRejection']);
const events: Array<RunnerEventEntry | Record<string, unknown>> = [];
const stderrByFile = new Map();
const MAX_STDERR_PER_FILE = 2_000;
type RunSummary = { success: boolean; counts: Record<string, number> };
let summary: RunSummary | null = null;
let fatalError: string | null = null;
let notRun: string[] = [];

async function runFiles(selected: string[]): Promise<{ summary: RunSummary | null; failed: boolean }> {
  let ownSummary: RunSummary | null = null;
  let runtimeFailure = false;
  const stream = run({
    cwd: workspace,
    isolation: 'process',
    concurrency: 1,
    ...(selected.length ? { files: selected } : {}),
    ...(timeout ? { timeout } : {}),
    ...(execArgv ? { execArgv } : {}),
  });
  for await (const { type, data } of stream) {
    if (type === 'test:stderr') {
      const file = normalizeFile(workspace, data.file) ?? '';
      const current = stderrByFile.get(file) ?? '';
      if (current.length < MAX_STDERR_PER_FILE) {
        stderrByFile.set(file, (current + String(data.message ?? '')).slice(0, MAX_STDERR_PER_FILE));
      }
      continue;
    }
    if (type === 'test:summary') {
      if (!data.file) {
        ownSummary = { success: Boolean(data.success), counts: { ...data.counts } };
      } else {
        events.push({
          type: 'test:file-summary',
          file: normalizeFile(workspace, data.file),
          success: Boolean(data.success),
          counts: data.counts ?? {},
          durationMs: data.duration_ms,
        });
      }
      continue;
    }
    if (type !== 'test:start' && type !== 'test:pass' && type !== 'test:fail') continue;
    const file = normalizeFile(workspace, data.file);
    const entry: RunnerEventEntry = {
      type,
      file,
      name: String(data.name ?? ''),
      nesting: Number(data.nesting ?? 0),
      testNumber: data.testNumber,
      line: data.line,
      column: data.column,
    };
    if (type !== 'test:start') {
      if (data.skip !== undefined && data.skip !== false) entry.skip = data.skip === true ? true : String(data.skip);
      if (data.todo !== undefined && data.todo !== false) entry.todo = data.todo === true ? true : String(data.todo);
      if (data.details?.type) entry.testType = String(data.details.type);
      if (type === 'test:fail') entry.error = serializeError(data.details?.error);
      // Node 22 and 24 count a file whose suite failed in an `after` hook as successful.
      if (entry.todo === undefined && RUNTIME_FAILURES.has(entry.error?.failureType ?? '')) runtimeFailure = true;
    }
    events.push(entry);
  }
  return { summary: ownSummary, failed: ownSummary?.success !== true || runtimeFailure };
}

function addSummaries(left: RunSummary, right: RunSummary): RunSummary {
  const counts = { ...left.counts };
  for (const [name, count] of Object.entries(right.counts)) counts[name] = (counts[name] ?? 0) + count;
  return { success: left.success && right.success, counts };
}

try {
  const batches: string[][] = bail ? files.map((file: string) => [file]) : [files];
  for (const [index, batch] of batches.entries()) {
    const result = await runFiles(batch);
    // A file without a summary leaves the whole run without one.
    summary = index === 0 || !summary || !result.summary ? result.summary : addSummaries(summary, result.summary);
    if (bail && result.failed) {
      notRun = files.slice(index + 1).map((file: string) => normalizeFile(workspace, file) ?? file);
      break;
    }
  }
} catch (error) {
  fatalError = String((error as { message?: unknown })?.message ?? error);
}

const fileStderr = Object.fromEntries([...stderrByFile].filter(([, text]) => text.trim().length > 0));
const payload = { workspace, events, summary, ...(notRun.length ? { notRun } : {}), ...(Object.keys(fileStderr).length ? { fileStderr } : {}), ...(fatalError ? { error: fatalError } : {}) };
writeFileSync(reportPath + '.part', JSON.stringify(payload), 'utf8');
renameSync(reportPath + '.part', reportPath);
process.exitCode = !fatalError && summary?.success === true ? 0 : 1;
